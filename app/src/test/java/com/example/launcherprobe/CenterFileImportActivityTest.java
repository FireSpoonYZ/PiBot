package com.example.launcherprobe;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.app.AlertDialog;
import android.app.Application;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ProviderInfo;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.BadParcelableException;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.WindowManager;
import android.widget.Button;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowAlertDialog;
import org.robolectric.shadows.ShadowContentResolver;
import org.robolectric.shadows.ShadowToast;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyStoreSpi;
import java.security.Provider;
import java.security.SecureRandom;
import java.security.Security;
import java.security.cert.Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Date;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

import okhttp3.OkHttpClient;

/**
 * Verifies {@link CenterFileImportActivity} intent parsing and security guards, {@code FLAG_SECURE}
 * window protection, obscured-touch filtering on the confirmation button, zero pre-confirmation
 * upload/open behavior, clean cancellation, and independent {@code CenterFileViewAlias} toggling.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class CenterFileImportActivityTest {

    private static final String EXTERNAL_AUTHORITY = "com.thirdparty.files";
    private static final String TRUSTED_CENTER_ORIGIN = "https://center.example.test";

    private Application app;
    private SecretKey testKey;
    private Provider previousAndroidKeyStoreProvider;

    @Before
    public void setUp() throws Exception {
        app = RuntimeEnvironment.getApplication();
        resetSingletonsAndCaches();

        KeyGenerator generator = KeyGenerator.getInstance("AES");
        generator.init(256);
        testKey = generator.generateKey();

        previousAndroidKeyStoreProvider = Security.getProvider("AndroidKeyStore");
        Security.removeProvider("AndroidKeyStore");
        Security.addProvider(new FakeAndroidKeyStoreProvider(testKey));
    }

    @After
    public void tearDown() throws Exception {
        Security.removeProvider("AndroidKeyStore");
        if (previousAndroidKeyStoreProvider != null) {
            Security.addProvider(previousAndroidKeyStoreProvider);
        }
        resetSingletonsAndCaches();
    }

    // ---------- 1. Intent parsing & security guards ----------

    @Test
    public void parseImportIntentAcceptsValidViewSendAndDeduplicatedBoundedSendMultiple() {
        Uri uri1 = Uri.parse("content://" + EXTERNAL_AUTHORITY + "/doc/1");
        Intent viewIntent = new Intent(Intent.ACTION_VIEW)
                .setComponent(new ComponentName(app.getPackageName(), CenterFileClient.VIEW_ALIAS_CLASS))
                .setData(uri1);
        CenterFileImportActivity.ParsedImportIntent parsedView =
                CenterFileImportActivity.parseImportIntent(app, viewIntent);
        assertTrue(parsedView.ok);
        assertEquals(0, parsedView.errorResId);
        assertEquals(Collections.singletonList(uri1), parsedView.uris);

        // ACTION_SEND deduplicates identical URIs present in both EXTRA_STREAM and ClipData.
        Uri uri2 = Uri.parse("content://" + EXTERNAL_AUTHORITY + "/doc/2");
        Intent sendIntent = new Intent(Intent.ACTION_SEND)
                .setComponent(new ComponentName(app.getPackageName(), CenterFileClient.SHARE_ALIAS_CLASS))
                .setType("application/pdf")
                .putExtra(Intent.EXTRA_STREAM, uri2)
                .putExtra(Intent.EXTRA_TEXT, "optional caption ignored when stream is present");
        sendIntent.setClipData(ClipData.newRawUri("shared", uri2));
        CenterFileImportActivity.ParsedImportIntent parsedSend =
                CenterFileImportActivity.parseImportIntent(app, sendIntent);
        assertTrue(parsedSend.ok);
        assertEquals(Collections.singletonList(uri2), parsedSend.uris);

        // ACTION_SEND carrying the URI only in ClipData is also accepted.
        Intent sendClipOnly = new Intent(Intent.ACTION_SEND).setType("image/png");
        sendClipOnly.setClipData(ClipData.newRawUri("clip-only", uri2));
        CenterFileImportActivity.ParsedImportIntent parsedClipOnly =
                CenterFileImportActivity.parseImportIntent(app, sendClipOnly);
        assertTrue(parsedClipOnly.ok);
        assertEquals(Collections.singletonList(uri2), parsedClipOnly.uris);

        // ACTION_SEND_MULTIPLE accepts up to 16 distinct URIs and deduplicates duplicates across
        // EXTRA_STREAM and ClipData while preserving insertion order.
        ArrayList<Uri> streams = new ArrayList<>();
        List<Uri> expected = new ArrayList<>();
        for (int i = 0; i < CenterFileClient.MAX_BATCH_FILES; i++) {
            Uri item = Uri.parse("content://" + EXTERNAL_AUTHORITY + "/batch/" + i);
            expected.add(item);
            streams.add(item);
        }
        // Append duplicates beyond 16 raw entries; distinct count remains 16.
        streams.add(expected.get(0));
        streams.add(expected.get(5));
        Intent sendMultiple = new Intent(Intent.ACTION_SEND_MULTIPLE)
                .setComponent(new ComponentName(app.getPackageName(), CenterFileClient.SHARE_ALIAS_CLASS))
                .setType("*/*")
                .putParcelableArrayListExtra(Intent.EXTRA_STREAM, streams);
        ClipData dupClip = ClipData.newRawUri("dup", expected.get(1));
        dupClip.addItem(new ClipData.Item(expected.get(15)));
        sendMultiple.setClipData(dupClip);

        CenterFileImportActivity.ParsedImportIntent parsedMulti =
                CenterFileImportActivity.parseImportIntent(app, sendMultiple);
        assertTrue(parsedMulti.ok);
        assertEquals(CenterFileClient.MAX_BATCH_FILES, parsedMulti.uris.size());
        assertEquals(expected, parsedMulti.uris);
    }

    @Test
    public void parseImportIntentRejectsFileSchemeTextOnlyOverLimitAliasMismatchAndMalformedExtras() {
        // Null context / intent and unsupported actions.
        assertInvalid(CenterFileImportActivity.parseImportIntent(null, new Intent(Intent.ACTION_VIEW)));
        assertInvalid(CenterFileImportActivity.parseImportIntent(app, null));
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app,
                new Intent(Intent.ACTION_MAIN).setData(Uri.parse("content://" + EXTERNAL_AUTHORITY + "/doc/1"))));
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app,
                new Intent(Intent.ACTION_PROCESS_TEXT).putExtra(Intent.EXTRA_PROCESS_TEXT, "hello")));

        // Alias / action mismatch.
        Uri validUri = Uri.parse("content://" + EXTERNAL_AUTHORITY + "/doc/valid");
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app,
                new Intent(Intent.ACTION_SEND)
                        .setComponent(new ComponentName(app.getPackageName(), CenterFileClient.VIEW_ALIAS_CLASS))
                        .putExtra(Intent.EXTRA_STREAM, validUri)));
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app,
                new Intent(Intent.ACTION_VIEW)
                        .setComponent(new ComponentName(app.getPackageName(), CenterFileClient.SHARE_ALIAS_CLASS))
                        .setData(validUri)));

        // Bare file:// and non-content:// schemes across VIEW, SEND, SEND_MULTIPLE.
        Uri fileUri = Uri.parse("file:///sdcard/Download/secret.pdf");
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_VIEW).setData(fileUri)));
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_VIEW).setData(Uri.parse("https://evil.example/file.pdf"))));
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, fileUri)));
        ArrayList<Uri> mixedBatch = new ArrayList<>(Arrays.asList(validUri, fileUri));
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, mixedBatch)));

        // Pure EXTRA_TEXT without file URIs -> dedicated text-only rejection.
        CenterFileImportActivity.ParsedImportIntent sendTextOnly = CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "plain note"));
        assertFalse(sendTextOnly.ok);
        assertEquals(R.string.center_file_import_text_only, sendTextOnly.errorResId);

        CenterFileImportActivity.ParsedImportIntent multiTextOnly = CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_SEND_MULTIPLE).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "plain"));
        assertFalse(multiTextOnly.ok);
        assertEquals(R.string.center_file_import_text_only, multiTextOnly.errorResId);

        // > 16 distinct URIs in EXTRA_STREAM or ClipData -> TOO_MANY rejection.
        ArrayList<Uri> seventeenStreams = new ArrayList<>();
        for (int i = 0; i < CenterFileClient.MAX_BATCH_FILES + 1; i++) {
            seventeenStreams.add(Uri.parse("content://" + EXTERNAL_AUTHORITY + "/over/" + i));
        }
        CenterFileImportActivity.ParsedImportIntent tooManyStreams = CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, seventeenStreams));
        assertFalse(tooManyStreams.ok);
        assertEquals(R.string.center_file_import_too_many, tooManyStreams.errorResId);

        ClipData seventeenClip = ClipData.newRawUri("clip", seventeenStreams.get(0));
        for (int i = 1; i < seventeenStreams.size(); i++) {
            seventeenClip.addItem(new ClipData.Item(seventeenStreams.get(i)));
        }
        Intent overClipIntent = new Intent(Intent.ACTION_SEND_MULTIPLE);
        overClipIntent.setClipData(seventeenClip);
        CenterFileImportActivity.ParsedImportIntent tooManyClip =
                CenterFileImportActivity.parseImportIntent(app, overClipIntent);
        assertFalse(tooManyClip.ok);
        assertEquals(R.string.center_file_import_too_many, tooManyClip.errorResId);

        // Malformed extras: wrong extra types and BadParcelableException while reading extras.
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, "not-a-uri")));
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, new Intent("wrong.parcelable"))));
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_SEND_MULTIPLE).putExtra(Intent.EXTRA_STREAM, "not-an-array-list")));
        assertInvalid(CenterFileImportActivity.parseImportIntent(
                app, new Intent(Intent.ACTION_SEND_MULTIPLE).putExtra(Intent.EXTRA_STREAM, validUri)));

        Intent corruptSend = new Intent(Intent.ACTION_SEND) {
            @Override
            public <T> T getParcelableExtra(String name, Class<T> clazz) {
                throw new BadParcelableException("corrupt EXTRA_STREAM");
            }
        };
        assertInvalid(CenterFileImportActivity.parseImportIntent(app, corruptSend));

        Intent corruptMulti = new Intent(Intent.ACTION_SEND_MULTIPLE) {
            @Override
            public <T> ArrayList<T> getParcelableArrayListExtra(String name, Class<? extends T> clazz) {
                throw new BadParcelableException("corrupt EXTRA_STREAM list");
            }
        };
        assertInvalid(CenterFileImportActivity.parseImportIntent(app, corruptMulti));
    }

    @Test
    public void parseImportIntentRejectsOwnInternalSensitiveAndTreeProviderUris() {
        String pkg = app.getPackageName();

        // Register a custom-authority provider owned by PiBot's package to verify PackageManager check.
        ProviderInfo customOwn = new ProviderInfo();
        customOwn.packageName = pkg;
        customOwn.name = pkg + ".CustomOwnProvider";
        customOwn.authority = "com.custom.aliased.internal";
        customOwn.enabled = true;
        customOwn.applicationInfo = app.getApplicationInfo();
        Shadows.shadowOf(app.getPackageManager()).addOrUpdateProvider(customOwn);

        Uri treeUri = DocumentsContract.buildTreeDocumentUri(
                "com.android.externalstorage.documents", "primary:Documents");

        Uri[] blockedUris = {
                Uri.parse("content://" + pkg + "/private/1"),
                Uri.parse("content://" + pkg + ".imagepicker/camera/photo.jpg"),
                Uri.parse("content://" + pkg + ".shizuku/bridge"),
                Uri.parse("content://" + pkg + ".tauri-startup/init"),
                Uri.parse("content://0@" + pkg + ".imagepicker/camera/photo.jpg"),
                Uri.parse("content://" + pkg.toUpperCase(Locale.ROOT) + ".IMAGEPICKER/camera/photo.jpg"),
                Uri.parse("content://com.custom.aliased.internal/secret/1"),
                Uri.parse("content://settings/secure"),
                Uri.parse("content://0@settings/system"),
                Uri.parse("content://com.android.contacts/contacts/1"),
                Uri.parse("content://sms/inbox"),
                Uri.parse("content://com.android.keychain/keys/1"),
                Uri.parse("content:///missing-authority/file.txt"),
                treeUri
        };
        for (Uri blocked : blockedUris) {
            CenterFileImportActivity.ParsedImportIntent viewResult = CenterFileImportActivity.parseImportIntent(
                    app, new Intent(Intent.ACTION_VIEW).setData(blocked));
            assertFalse("VIEW should reject " + blocked, viewResult.ok);
            assertEquals(R.string.center_file_import_invalid, viewResult.errorResId);

            CenterFileImportActivity.ParsedImportIntent sendResult = CenterFileImportActivity.parseImportIntent(
                    app, new Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, blocked));
            assertFalse("SEND should reject " + blocked, sendResult.ok);
            assertEquals(R.string.center_file_import_invalid, sendResult.errorResId);
        }
    }

    // ---------- 2. FLAG_SECURE, obscured-touch filter, and zero pre-confirm upload ----------

    @Test
    public void confirmDialogEnforcesFlagSecureObscuredTouchFilterAndZeroUploadBeforeConfirmation()
            throws Exception {
        seedCenterCredentials(TRUSTED_CENTER_ORIGIN);
        TestExternalProvider provider = registerExternalProvider("quarterly-report.pdf", 4096L, "application/pdf");

        Uri uri = Uri.parse("content://" + EXTERNAL_AUTHORITY + "/doc/report");
        Intent intent = new Intent(Intent.ACTION_VIEW)
                .setComponent(new ComponentName(app.getPackageName(), CenterFileClient.VIEW_ALIAS_CLASS))
                .setData(uri);

        ActivityController<CenterFileImportActivity> controller =
                Robolectric.buildActivity(CenterFileImportActivity.class, intent).create().start().resume();
        try {
            CenterFileImportActivity activity = controller.get();
            assertTrue(
                    "Activity window must enforce FLAG_SECURE",
                    (activity.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);

            AlertDialog dialog = waitForConfirmDialog(activity);
            assertNotNull(dialog.getWindow());
            assertTrue(
                    "Confirmation dialog window must enforce FLAG_SECURE",
                    (dialog.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);

            Button positive = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
            assertNotNull(positive);
            assertTrue(
                    "Positive confirmation button must filter touches when obscured",
                    positive.getFilterTouchesWhenObscured());

            CharSequence message = Shadows.shadowOf(dialog).getMessage();
            assertNotNull(message);
            assertTrue(message.toString().contains("center.example.test"));
            assertTrue(message.toString().contains("quarterly-report.pdf"));

            // Only OpenableColumns metadata may be queried; never _data.
            assertFalse(provider.queriedProjections.isEmpty());
            for (String[] projection : provider.queriedProjections) {
                assertNotNull(projection);
                for (String col : projection) {
                    assertFalse("Must never query _data", "_data".equalsIgnoreCase(col));
                }
            }

            // Strictly zero file open, service start, activity launch, staged batch, or network client before confirmation.
            assertFalse(activity.isFinishing());
            assertEquals(0, provider.openCount.get());
            assertNull(Shadows.shadowOf(app).getNextStartedService());
            assertNull(Shadows.shadowOf(app).getNextStartedActivity());
            assertEquals(0, stagedBatchCount());
            assertEquals(0, httpClientCacheSize());
        } finally {
            controller.destroy();
        }
    }

    @Test
    public void cancellingConfirmationViaNegativeButtonFinishesCleanlyWithoutUpload() throws Exception {
        seedCenterCredentials(TRUSTED_CENTER_ORIGIN);
        TestExternalProvider provider = registerExternalProvider("notes.txt", 128L, "text/plain");

        Uri uri = Uri.parse("content://" + EXTERNAL_AUTHORITY + "/doc/notes");
        Intent intent = new Intent(Intent.ACTION_SEND)
                .setComponent(new ComponentName(app.getPackageName(), CenterFileClient.SHARE_ALIAS_CLASS))
                .setType("text/plain")
                .putExtra(Intent.EXTRA_STREAM, uri);

        ActivityController<CenterFileImportActivity> controller =
                Robolectric.buildActivity(CenterFileImportActivity.class, intent).create().start().resume();
        try {
            CenterFileImportActivity activity = controller.get();
            AlertDialog dialog = waitForConfirmDialog(activity);
            Button negative = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
            assertNotNull(negative);

            negative.performClick();
            Shadows.shadowOf(Looper.getMainLooper()).idle();

            assertTrue(activity.isFinishing());
            assertEquals(0, provider.openCount.get());
            assertNull(Shadows.shadowOf(app).getNextStartedService());
            assertNull(Shadows.shadowOf(app).getNextStartedActivity());
            assertEquals(0, stagedBatchCount());
            assertEquals(0, httpClientCacheSize());
        } finally {
            controller.destroy();
        }
    }

    @Test
    public void cancellingConfirmationViaDialogCancelFinishesCleanlyWithoutUpload() throws Exception {
        seedCenterCredentials(TRUSTED_CENTER_ORIGIN);
        TestExternalProvider provider = registerExternalProvider("photo.jpg", 2048L, "image/jpeg");

        ArrayList<Uri> uris = new ArrayList<>(Arrays.asList(
                Uri.parse("content://" + EXTERNAL_AUTHORITY + "/doc/p1"),
                Uri.parse("content://" + EXTERNAL_AUTHORITY + "/doc/p2")));
        Intent intent = new Intent(Intent.ACTION_SEND_MULTIPLE)
                .setComponent(new ComponentName(app.getPackageName(), CenterFileClient.SHARE_ALIAS_CLASS))
                .setType("image/jpeg")
                .putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);

        ActivityController<CenterFileImportActivity> controller =
                Robolectric.buildActivity(CenterFileImportActivity.class, intent).create().start().resume();
        try {
            CenterFileImportActivity activity = controller.get();
            AlertDialog dialog = waitForConfirmDialog(activity);

            dialog.cancel();
            Shadows.shadowOf(Looper.getMainLooper()).idle();

            assertTrue(activity.isFinishing());
            assertEquals(0, provider.openCount.get());
            assertNull(Shadows.shadowOf(app).getNextStartedService());
            assertNull(Shadows.shadowOf(app).getNextStartedActivity());
            assertEquals(0, stagedBatchCount());
            assertEquals(0, httpClientCacheSize());
        } finally {
            controller.destroy();
        }
    }

    @Test
    public void unconfiguredOrInvalidOrDirectoryIntentFinishesWithoutDialogOrNetwork() throws Exception {
        // 1) Bare file:// intent finishes immediately without showing dialog.
        ActivityController<CenterFileImportActivity> badController = Robolectric.buildActivity(
                CenterFileImportActivity.class,
                new Intent(Intent.ACTION_VIEW).setData(Uri.parse("file:///sdcard/a.txt"))).create();
        try {
            CenterFileImportActivity badActivity = badController.get();
            assertTrue((badActivity.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);
            assertTrue(badActivity.isFinishing());
            assertEquals(app.getString(R.string.center_file_import_invalid), ShadowToast.getTextOfLatestToast());
            AlertDialog latest = ShadowAlertDialog.getLatestAlertDialog();
            assertTrue(latest == null || !latest.isShowing());
            assertNull(Shadows.shadowOf(app).getNextStartedService());
            assertEquals(0, httpClientCacheSize());
        } finally {
            badController.destroy();
        }

        // 2) Valid content:// intent without configured Center credentials finishes cleanly with not-configured toast.
        TestExternalProvider provider = registerExternalProvider("doc.pdf", 512L, "application/pdf");
        Uri validUri = Uri.parse("content://" + EXTERNAL_AUTHORITY + "/doc/unconfigured");
        ActivityController<CenterFileImportActivity> unconfiguredController = Robolectric.buildActivity(
                CenterFileImportActivity.class,
                new Intent(Intent.ACTION_VIEW).setData(validUri)).create();
        try {
            assertTrue(unconfiguredController.get().isFinishing());
            assertEquals(app.getString(R.string.center_file_import_not_configured), ShadowToast.getTextOfLatestToast());
            assertEquals(0, provider.openCount.get());
            assertNull(Shadows.shadowOf(app).getNextStartedService());
            assertEquals(0, httpClientCacheSize());
        } finally {
            unconfiguredController.destroy();
        }

        // 3) Configured Center + provider returning directory MIME finishes asynchronously without dialog.
        seedCenterCredentials(TRUSTED_CENTER_ORIGIN);
        provider.mimeType = DocumentsContract.Document.MIME_TYPE_DIR;
        ActivityController<CenterFileImportActivity> dirController = Robolectric.buildActivity(
                CenterFileImportActivity.class,
                new Intent(Intent.ACTION_VIEW).setData(validUri)).create().start().resume();
        try {
            waitForFinishing(dirController.get());
            assertEquals(app.getString(R.string.center_file_import_invalid), ShadowToast.getTextOfLatestToast());
            AlertDialog latest = ShadowAlertDialog.getLatestAlertDialog();
            assertTrue(latest == null || !latest.isShowing());
            assertEquals(0, provider.openCount.get());
            assertNull(Shadows.shadowOf(app).getNextStartedService());
            assertEquals(0, httpClientCacheSize());
        } finally {
            dirController.destroy();
        }
    }

    // ---------- 3. Independent CenterFileViewAlias toggle ----------

    @Test
    @SuppressWarnings("deprecation")
    public void viewAliasToggleChangesOnlyViewAliasWhileKeepingShareAliasEnabled() throws Exception {
        PackageManager pm = app.getPackageManager();
        ComponentName viewAlias = new ComponentName(app.getPackageName(), CenterFileClient.VIEW_ALIAS_CLASS);
        ComponentName shareAlias = new ComponentName(app.getPackageName(), CenterFileClient.SHARE_ALIAS_CLASS);

        assertTrue(CenterFileClient.isViewImportAliasEnabled(app));
        assertEquals(PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, pm.getComponentEnabledSetting(viewAlias));
        assertEquals(PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, pm.getComponentEnabledSetting(shareAlias));

        // Disabling VIEW alias must not alter SHARE alias state.
        assertFalse(CenterFileClient.setViewImportAliasEnabled(app, false));
        assertFalse(CenterFileClient.isViewImportAliasEnabled(app));
        assertEquals(PackageManager.COMPONENT_ENABLED_STATE_DISABLED, pm.getComponentEnabledSetting(viewAlias));
        assertEquals(PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, pm.getComponentEnabledSetting(shareAlias));

        // Re-enabling VIEW alias restores enabled state while SHARE alias stays untouched.
        assertTrue(CenterFileClient.setViewImportAliasEnabled(app, true));
        assertTrue(CenterFileClient.isViewImportAliasEnabled(app));
        assertEquals(PackageManager.COMPONENT_ENABLED_STATE_ENABLED, pm.getComponentEnabledSetting(viewAlias));
        assertEquals(PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, pm.getComponentEnabledSetting(shareAlias));

        // Underlying import activity and foreground transfer service remain non-exported.
        assertFalse(pm.getActivityInfo(new ComponentName(app, CenterFileImportActivity.class), 0).exported);
        assertFalse(pm.getServiceInfo(new ComponentName(app, CenterFileTransferService.class), 0).exported);
    }

    // ---------- Test helpers ----------

    private static void assertInvalid(CenterFileImportActivity.ParsedImportIntent result) {
        assertFalse(result.ok);
        assertEquals(R.string.center_file_import_invalid, result.errorResId);
        assertTrue(result.uris.isEmpty());
    }

    private void seedCenterCredentials(String url) throws Exception {
        JSONObject record = new JSONObject()
                .put("url", url)
                .put("deviceId", "dev-test-1")
                .put("deviceToken", "tok-test-secret")
                .put("ca", "");
        byte[] iv = new byte[12];
        new SecureRandom().nextBytes(iv);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, testKey, new GCMParameterSpec(128, iv));
        byte[] ciphertext = cipher.doFinal(record.toString().getBytes(StandardCharsets.UTF_8));
        JSONObject encrypted = new JSONObject()
                .put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
                .put("ciphertext", Base64.encodeToString(ciphertext, Base64.NO_WRAP));

        File dir = app.getNoBackupFilesDir();
        if (!dir.exists()) {
            assertTrue(dir.mkdirs());
        }
        File target = new File(dir, "center_client_credentials_v1.json");
        try (FileOutputStream out = new FileOutputStream(target)) {
            out.write(encrypted.toString().getBytes(StandardCharsets.UTF_8));
        }
        assertTrue(app.getSharedPreferences("bot_client_connection", Context.MODE_PRIVATE)
                .edit().putBoolean("enabled", true).commit());
    }

    private TestExternalProvider registerExternalProvider(String displayName, long sizeBytes, String mimeType) {
        TestExternalProvider provider = new TestExternalProvider(displayName, sizeBytes, mimeType);
        ProviderInfo info = new ProviderInfo();
        info.authority = EXTERNAL_AUTHORITY;
        info.packageName = EXTERNAL_AUTHORITY;
        provider.attachInfo(app, info);
        ShadowContentResolver.registerProviderInternal(EXTERNAL_AUTHORITY, provider);
        return provider;
    }

    private static AlertDialog waitForConfirmDialog(CenterFileImportActivity activity) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (System.nanoTime() < deadline) {
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            AlertDialog dialog = ShadowAlertDialog.getLatestAlertDialog();
            if (dialog != null && dialog.isShowing()) {
                return dialog;
            }
            if (activity.isFinishing()) {
                fail("Activity finished unexpectedly before showing confirmation dialog (toast="
                        + ShadowToast.getTextOfLatestToast() + ")");
            }
            Thread.sleep(10L);
        }
        fail("Timed out waiting for CenterFileImportActivity confirmation dialog");
        return null;
    }

    private static void waitForFinishing(CenterFileImportActivity activity) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (System.nanoTime() < deadline) {
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            if (activity.isFinishing()) {
                return;
            }
            Thread.sleep(10L);
        }
        fail("Timed out waiting for CenterFileImportActivity to finish");
    }

    @SuppressWarnings("unchecked")
    private static void resetSingletonsAndCaches() throws Exception {
        Field botHostClientInstance = BotHostClient.class.getDeclaredField("instance");
        botHostClientInstance.setAccessible(true);
        botHostClientInstance.set(null, null);

        Field centerFileClientInstance = CenterFileClient.class.getDeclaredField("instance");
        centerFileClientInstance.setAccessible(true);
        centerFileClientInstance.set(null, null);

        Field lockField = CenterFileClient.class.getDeclaredField("HTTP_CLIENTS_LOCK");
        lockField.setAccessible(true);
        Object lock = lockField.get(null);
        Field mapField = CenterFileClient.class.getDeclaredField("HTTP_CLIENTS");
        mapField.setAccessible(true);
        Map<String, OkHttpClient> clients = (Map<String, OkHttpClient>) mapField.get(null);
        synchronized (lock) {
            for (OkHttpClient client : clients.values()) {
                client.connectionPool().evictAll();
            }
            clients.clear();
        }

        Field stagedField = CenterFileTransferService.class.getDeclaredField("STAGED_BATCHES");
        stagedField.setAccessible(true);
        Map<?, ?> staged = (Map<?, ?>) stagedField.get(null);
        staged.clear();
    }

    private static int httpClientCacheSize() throws Exception {
        Field lockField = CenterFileClient.class.getDeclaredField("HTTP_CLIENTS_LOCK");
        lockField.setAccessible(true);
        Object lock = lockField.get(null);
        Field mapField = CenterFileClient.class.getDeclaredField("HTTP_CLIENTS");
        mapField.setAccessible(true);
        Map<?, ?> clients = (Map<?, ?>) mapField.get(null);
        synchronized (lock) {
            return clients.size();
        }
    }

    private static int stagedBatchCount() throws Exception {
        Field stagedField = CenterFileTransferService.class.getDeclaredField("STAGED_BATCHES");
        stagedField.setAccessible(true);
        Map<?, ?> staged = (Map<?, ?>) stagedField.get(null);
        return staged.size();
    }

    private static final class TestExternalProvider extends ContentProvider {
        volatile String displayName;
        volatile long sizeBytes;
        volatile String mimeType;
        final AtomicInteger openCount = new AtomicInteger();
        final List<String[]> queriedProjections = new CopyOnWriteArrayList<>();

        TestExternalProvider(String displayName, long sizeBytes, String mimeType) {
            this.displayName = displayName;
            this.sizeBytes = sizeBytes;
            this.mimeType = mimeType;
        }

        @Override
        public boolean onCreate() {
            return true;
        }

        @Override
        public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
            queriedProjections.add(projection == null ? new String[0] : projection.clone());
            MatrixCursor cursor = new MatrixCursor(new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
            cursor.addRow(new Object[]{displayName, sizeBytes});
            return cursor;
        }

        @Override
        public String getType(Uri uri) {
            return mimeType;
        }

        @Override
        public AssetFileDescriptor openAssetFile(Uri uri, String mode) throws FileNotFoundException {
            openCount.incrementAndGet();
            throw new FileNotFoundException("unexpected pre-confirm openAssetFile");
        }

        @Override
        public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
            openCount.incrementAndGet();
            throw new FileNotFoundException("unexpected pre-confirm openFile");
        }

        @Override
        public Uri insert(Uri uri, ContentValues values) {
            return null;
        }

        @Override
        public int delete(Uri uri, String selection, String[] selectionArgs) {
            return 0;
        }

        @Override
        public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
            return 0;
        }
    }

    private static final class FakeAndroidKeyStoreProvider extends Provider {
        private static final long serialVersionUID = 1L;

        @SuppressWarnings("deprecation")
        FakeAndroidKeyStoreProvider(SecretKey secretKey) {
            super("AndroidKeyStore", 1.0, "Robolectric test AndroidKeyStore");
            putService(new Service(
                    this,
                    "KeyStore",
                    "AndroidKeyStore",
                    FakeKeyStoreSpi.class.getName(),
                    null,
                    null) {
                @Override
                public Object newInstance(Object constructorParameter) {
                    return new FakeKeyStoreSpi(secretKey);
                }
            });
        }
    }

    private static final class FakeKeyStoreSpi extends KeyStoreSpi {
        private static final String CREDENTIAL_ALIAS = "center_client.credentials.v1";
        private final SecretKey secretKey;

        FakeKeyStoreSpi(SecretKey secretKey) {
            this.secretKey = secretKey;
        }

        @Override
        public Key engineGetKey(String alias, char[] password) {
            return CREDENTIAL_ALIAS.equals(alias) ? secretKey : null;
        }

        @Override
        public Certificate[] engineGetCertificateChain(String alias) {
            return null;
        }

        @Override
        public Certificate engineGetCertificate(String alias) {
            return null;
        }

        @Override
        public Date engineGetCreationDate(String alias) {
            return CREDENTIAL_ALIAS.equals(alias) ? new Date(0L) : null;
        }

        @Override
        public void engineSetKeyEntry(String alias, Key key, char[] password, Certificate[] chain) {
        }

        @Override
        public void engineSetKeyEntry(String alias, byte[] key, Certificate[] chain) {
        }

        @Override
        public void engineSetCertificateEntry(String alias, Certificate cert) {
        }

        @Override
        public void engineDeleteEntry(String alias) {
        }

        @Override
        public Enumeration<String> engineAliases() {
            return Collections.enumeration(Collections.singletonList(CREDENTIAL_ALIAS));
        }

        @Override
        public boolean engineContainsAlias(String alias) {
            return CREDENTIAL_ALIAS.equals(alias);
        }

        @Override
        public int engineSize() {
            return 1;
        }

        @Override
        public boolean engineIsKeyEntry(String alias) {
            return CREDENTIAL_ALIAS.equals(alias);
        }

        @Override
        public boolean engineIsCertificateEntry(String alias) {
            return false;
        }

        @Override
        public String engineGetCertificateAlias(Certificate cert) {
            return null;
        }

        @Override
        public void engineStore(OutputStream stream, char[] password) {
        }

        @Override
        public void engineLoad(InputStream stream, char[] password) {
        }
    }
}
