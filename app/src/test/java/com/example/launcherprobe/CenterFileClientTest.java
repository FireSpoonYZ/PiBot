package com.example.launcherprobe;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.content.ComponentName;
import android.content.Intent;
import android.net.Uri;
import android.provider.DocumentsContract;

import com.example.launcherprobe.BotHostProcess.BridgeException;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

import javax.net.ssl.X509TrustManager;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Verifies {@link CenterFileClient} filename validation and safe download naming, loop-free
 * read-only {@code openDownloaded} chooser construction, private-CA OkHttp redirect/TLS settings
 * and LRU caching, and fixed Center HTTP error code mapping.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class CenterFileClientTest {

    private Application app;

    @Before
    public void setUp() throws Exception {
        app = RuntimeEnvironment.getApplication();
        clearHttpClientCache();
    }

    @After
    public void tearDown() throws Exception {
        clearHttpClientCache();
    }

    // ---------- 1. Filename validation & safe download naming ----------

    @Test
    public void validateCenterFileNameNormalizesNfcAndRejectsTraversalControlBidiAndOverlong()
            throws Exception {
        assertEquals("report.pdf", CenterFileClient.validateCenterFileName("report.pdf"));
        assertEquals("会议纪要 2026.md", CenterFileClient.validateCenterFileName("会议纪要 2026.md"));
        // NFD decomposed e + combining acute normalizes to NFC.
        assertEquals("caf\u00e9.txt", CenterFileClient.validateCenterFileName("cafe\u0301.txt"));
        // Exact 255-byte UTF-8 boundaries (ASCII and 3-byte CJK).
        String maxAscii = "a".repeat(CenterFileClient.MAX_FILE_NAME_BYTES);
        assertEquals(maxAscii, CenterFileClient.validateCenterFileName(maxAscii));
        String maxCjk = "中".repeat(CenterFileClient.MAX_FILE_NAME_BYTES / 3);
        assertEquals(maxCjk, CenterFileClient.validateCenterFileName(maxCjk));

        String[] invalidNames = {
                null,
                "",
                ".",
                "..",
                "../secret.txt",
                "dir/file.txt",
                "dir\\file.txt",
                "sub\\..\\file.txt",
                "nul\0.txt",
                "line\nbreak.txt",
                "cr\r.txt",
                "tab\t.txt",
                "low\u0001.txt",
                "us\u001F.txt",
                "del\u007F.txt",
                "bidi\u202A.txt",
                "bidi\u202B.txt",
                "bidi\u202C.txt",
                "bidi\u202D.txt",
                "invoice\u202Efdp.exe",
                "bidi\u2066.txt",
                "bidi\u2067.txt",
                "bidi\u2068.txt",
                "bidi\u2069.txt",
                "a".repeat(CenterFileClient.MAX_FILE_NAME_BYTES + 1),
                "中".repeat((CenterFileClient.MAX_FILE_NAME_BYTES / 3) + 1)
        };
        for (String invalid : invalidNames) {
            BridgeException error = assertThrows(
                    "Expected rejection for name: " + invalid,
                    BridgeException.class,
                    () -> CenterFileClient.validateCenterFileName(invalid));
            assertEquals("INVALID_ARGUMENT", error.code);
            assertEquals("not-sent", error.outcome);
        }
    }

    @Test
    public void safeDownloadFileNameSanitizesUnsafeCharsReservedNamesTraversalBidiAndFallbacks() {
        // Windows & Android unsafe characters replaced with '_'.
        assertEquals(
                "a_b_c_d_e_f_g_h_i_j.txt",
                CenterFileClient.safeDownloadFileName("a/b\\c:d*e?f\"g<h>i|j.txt"));

        // Path traversal separators neutralized.
        String traversal = CenterFileClient.safeDownloadFileName("../../etc/passwd");
        assertEquals(".._.._etc_passwd", traversal);
        assertFalse(traversal.contains("/"));
        assertFalse(traversal.contains("\\"));

        // Control characters and Unicode bidi overrides/isolates replaced with '_'.
        assertEquals(
                "re_port_____fdp.pdf",
                CenterFileClient.safeDownloadFileName("re\0port\n\t\u007F\u202E\u2066fdp.pdf"));

        // Trailing dots and whitespace stripped; NFC normalized.
        assertEquals("report.pdf", CenterFileClient.safeDownloadFileName("report.pdf...  "));
        assertEquals("notes.txt", CenterFileClient.safeDownloadFileName("  notes.txt. "));
        assertEquals("caf\u00e9.txt", CenterFileClient.safeDownloadFileName("cafe\u0301.txt"));

        // Fallback names for null, blank, dots-only inputs.
        assertEquals("download", CenterFileClient.safeDownloadFileName(null));
        assertEquals("download", CenterFileClient.safeDownloadFileName(""));
        assertEquals("download", CenterFileClient.safeDownloadFileName("   "));
        assertEquals("download", CenterFileClient.safeDownloadFileName("."));
        assertEquals("download", CenterFileClient.safeDownloadFileName(".."));
        assertEquals("download", CenterFileClient.safeDownloadFileName("...   ..."));

        // Windows reserved device names guarded case-insensitively with or without extension.
        assertEquals("_CON", CenterFileClient.safeDownloadFileName("CON"));
        assertEquals("_con.txt", CenterFileClient.safeDownloadFileName("con.txt"));
        assertEquals("_PRN", CenterFileClient.safeDownloadFileName("PRN"));
        assertEquals("_AUX.log", CenterFileClient.safeDownloadFileName("AUX.log"));
        assertEquals("_NUL.tar.gz", CenterFileClient.safeDownloadFileName("NUL.tar.gz"));
        assertEquals("_COM1", CenterFileClient.safeDownloadFileName("COM1"));
        assertEquals("_com9.bin", CenterFileClient.safeDownloadFileName("com9.bin"));
        assertEquals("_LPT1.pdf", CenterFileClient.safeDownloadFileName("LPT1.pdf"));
        assertEquals("_lpt9", CenterFileClient.safeDownloadFileName("lpt9"));
        assertEquals("COM0.txt", CenterFileClient.safeDownloadFileName("COM0.txt"));

        // UTF-8 200-byte truncation preserves file extension without splitting multi-byte code points.
        String longAscii = CenterFileClient.safeDownloadFileName("a".repeat(250) + ".pdf");
        assertTrue(longAscii.endsWith(".pdf"));
        assertEquals(200, longAscii.getBytes(StandardCharsets.UTF_8).length);

        String longCjk = CenterFileClient.safeDownloadFileName("中".repeat(100) + ".png");
        assertTrue(longCjk.endsWith(".png"));
        assertTrue(longCjk.getBytes(StandardCharsets.UTF_8).length <= 200);
        assertFalse(longCjk.contains("\uFFFD"));
    }

    @Test
    public void sanitizeUploadFileNameHandlesUnsafeCharsFallbacksAndByteLimit() {
        assertEquals("file", CenterFileClient.sanitizeUploadFileName(null, null));
        assertEquals("file", CenterFileClient.sanitizeUploadFileName("   ", "application/octet-stream"));
        assertEquals("file", CenterFileClient.sanitizeUploadFileName(".", null));
        assertEquals("file", CenterFileClient.sanitizeUploadFileName("..", null));
        assertEquals(
                ".._sub_a_b__.txt",
                CenterFileClient.sanitizeUploadFileName("../sub\\a\0b\n\u202E.txt", null));

        String longUpload = CenterFileClient.sanitizeUploadFileName("a".repeat(300) + ".pdf", null);
        assertTrue(longUpload.endsWith(".pdf"));
        assertEquals(CenterFileClient.MAX_FILE_NAME_BYTES, longUpload.getBytes(StandardCharsets.UTF_8).length);
    }

    // ---------- 2. openDownloaded chooser & read-only URI permission ----------

    @Test
    public void openDownloadedChooserExcludesOwnImportAliasesAndGrantsReadOnlyPermission() throws Exception {
        Uri downloadUri = Uri.parse("content://media/external/downloads/42");
        CenterFileClient.openDownloaded(app, downloadUri, "application/pdf; charset=utf-8");

        Intent chooser = Shadows.shadowOf(app).getNextStartedActivity();
        assertNotNull(chooser);
        assertEquals(Intent.ACTION_CHOOSER, chooser.getAction());
        assertEquals(
                app.getString(R.string.center_file_open_chooser_title),
                String.valueOf(chooser.getCharSequenceExtra(Intent.EXTRA_TITLE)));
        assertTrue((chooser.getFlags() & Intent.FLAG_ACTIVITY_NEW_TASK) != 0);
        assertEquals(0, chooser.getFlags() & Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        assertEquals(0, chooser.getFlags() & Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);

        ComponentName[] excluded = chooser.getParcelableArrayExtra(
                Intent.EXTRA_EXCLUDE_COMPONENTS, ComponentName.class);
        assertNotNull(excluded);
        String pkg = app.getPackageName();
        Set<ComponentName> expectedExcluded = new HashSet<>(Arrays.asList(
                new ComponentName(pkg, CenterFileClient.VIEW_ALIAS_CLASS),
                new ComponentName(pkg, CenterFileClient.SHARE_ALIAS_CLASS),
                new ComponentName(pkg, CenterFileImportActivity.class.getName()),
                new ComponentName(pkg, ClipboardSyncShareActivity.class.getName())));
        assertEquals(expectedExcluded.size(), excluded.length);
        assertEquals(expectedExcluded, new HashSet<>(Arrays.asList(excluded)));

        Intent target = chooser.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class);
        assertNotNull(target);
        assertEquals(Intent.ACTION_VIEW, target.getAction());
        assertEquals(downloadUri, target.getData());
        assertEquals("application/pdf", target.getType());
        assertTrue((target.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0);
        assertEquals(0, target.getFlags() & Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        assertEquals(0, target.getFlags() & Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        assertEquals(0, target.getFlags() & Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);

        // Null or header-injected MIME falls back to "*/*" while keeping read-only grant and exclusions.
        for (String badMime : new String[]{null, "not-a-mime", "application/pdf\r\nX-Injected: 1"}) {
            CenterFileClient.openDownloaded(app, downloadUri, badMime);
            Intent fallbackChooser = Shadows.shadowOf(app).getNextStartedActivity();
            assertNotNull(fallbackChooser);
            Intent fallbackTarget = fallbackChooser.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class);
            assertNotNull(fallbackTarget);
            assertEquals("*/*", fallbackTarget.getType());
            assertTrue((fallbackTarget.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0);
            assertEquals(0, fallbackTarget.getFlags() & Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            ComponentName[] fallbackExcluded = fallbackChooser.getParcelableArrayExtra(
                    Intent.EXTRA_EXCLUDE_COMPONENTS, ComponentName.class);
            assertNotNull(fallbackExcluded);
            assertEquals(expectedExcluded, new HashSet<>(Arrays.asList(fallbackExcluded)));
        }
    }

    @Test
    public void openDownloadedRejectsNonDownloadsAndTraversalUrisWithoutStartingActivity() {
        Uri[] rejectedUris = {
                null,
                Uri.parse("file:///storage/emulated/0/Download/PiBot/report.pdf"),
                Uri.parse("content://com.thirdparty.files/downloads/42"),
                Uri.parse("content://media/external/images/media/42"),
                Uri.parse("content://media/external/downloads/../images/42"),
                Uri.parse("content://" + app.getPackageName() + ".imagepicker/downloads/42")
        };
        BridgeException nullCtxErr = assertThrows(
                BridgeException.class,
                () -> CenterFileClient.openDownloaded(
                        null, Uri.parse("content://media/external/downloads/1"), "application/pdf"));
        assertEquals("INVALID_ARGUMENT", nullCtxErr.code);
        assertEquals("not-sent", nullCtxErr.outcome);

        for (Uri uri : rejectedUris) {
            BridgeException error = assertThrows(
                    "Expected INVALID_ARGUMENT for " + uri,
                    BridgeException.class,
                    () -> CenterFileClient.openDownloaded(app, uri, "application/pdf"));
            assertEquals("INVALID_ARGUMENT", error.code);
            assertEquals("not-sent", error.outcome);
        }
        assertNull(Shadows.shadowOf(app).getNextStartedActivity());
    }

    // ---------- 3. Private-CA OkHttp client & Center error code mapping ----------

    @Test
    public void httpClientWithPrivateCaDisablesRedirectsCachesNormalizedPemAndEvictsLru() throws Exception {
        OkHttpClient nullCa = CenterFileClient.httpClient(null);
        OkHttpClient emptyCa = CenterFileClient.httpClient("");
        OkHttpClient blankCa = CenterFileClient.httpClient("  \n\t  ");
        assertSame(nullCa, emptyCa);
        assertSame(nullCa, blankCa);
        assertFalse(nullCa.followRedirects());
        assertFalse(nullCa.followSslRedirects());
        assertEquals(15_000, nullCa.connectTimeoutMillis());
        assertEquals(60_000, nullCa.readTimeoutMillis());
        assertEquals(60_000, nullCa.writeTimeoutMillis());

        String ca1 = selfSignedTestCertPem("PiBot Center Files CA 1", 101);
        String ca2 = selfSignedTestCertPem("PiBot Center Files CA 2", 102);
        String ca3 = selfSignedTestCertPem("PiBot Center Files CA 3", 103);
        String ca4 = selfSignedTestCertPem("PiBot Center Files CA 4", 104);

        OkHttpClient c1 = CenterFileClient.httpClient(ca1);
        OkHttpClient c1Padded = CenterFileClient.httpClient(" \n" + ca1.trim() + "\t\n ");
        OkHttpClient c2 = CenterFileClient.httpClient(ca2);
        OkHttpClient c3 = CenterFileClient.httpClient(ca3);

        assertSame(c1, c1Padded);
        assertNotSame(nullCa, c1);
        assertNotSame(c1, c2);
        assertFalse(c1.followRedirects());
        assertFalse(c1.followSslRedirects());
        assertFalse(c2.followRedirects());
        assertFalse(c2.followSslRedirects());
        assertEquals(15_000, c1.connectTimeoutMillis());
        assertEquals(60_000, c1.readTimeoutMillis());
        assertEquals(60_000, c1.writeTimeoutMillis());
        // Custom SSLSocketFactory trusts the private CA while preserving OkHttp's strict HostnameVerifier.
        assertNotSame(nullCa.sslSocketFactory(), c1.sslSocketFactory());
        assertNotNull(c1.hostnameVerifier());
        assertSame(nullCa.hostnameVerifier(), c1.hostnameVerifier());

        // Invalid CA PEM throws without corrupting or evicting cached clients.
        assertThrows(IllegalStateException.class, () -> CenterFileClient.httpClient("not-a-valid-pem"));
        assertThrows(IllegalStateException.class, () -> CenterFileClient.httpClient(
                "-----BEGIN CERTIFICATE-----\nINVALID\n-----END CERTIFICATE-----\n"));

        // Touch default client so c1 becomes the least recently used among the 4 cached entries.
        assertSame(nullCa, CenterFileClient.httpClient(null));

        // Adding a 5th distinct CA evicts c1 (LRU) while retaining default, c2, c3, and c4.
        OkHttpClient c4 = CenterFileClient.httpClient(ca4);
        assertSame(nullCa, CenterFileClient.httpClient(""));
        assertSame(c2, CenterFileClient.httpClient(ca2));
        assertSame(c3, CenterFileClient.httpClient(ca3));
        assertSame(c4, CenterFileClient.httpClient(ca4));
        assertNotSame(c1, CenterFileClient.httpClient(ca1));
    }

    @Test
    public void centerTlsTrustsOnlyThePairedPrivateCertificateAndOnlyForServers() throws Exception {
        String ca = selfSignedTestCertPem("PiBot paired CA", 201);
        String other = selfSignedTestCertPem("PiBot unrelated CA", 202);
        CertificateFactory factory = CertificateFactory.getInstance("X.509");
        X509Certificate[] paired = { (X509Certificate) factory.generateCertificate(
                new ByteArrayInputStream(ca.getBytes(StandardCharsets.US_ASCII))) };
        X509Certificate[] unrelated = { (X509Certificate) factory.generateCertificate(
                new ByteArrayInputStream(other.getBytes(StandardCharsets.US_ASCII))) };

        for (CenterTls.Order order : CenterTls.Order.values()) {
            X509TrustManager manager = CenterTls.trustManager(ca, order);
            manager.checkServerTrusted(paired, "ECDHE_ECDSA");
            assertThrows(CertificateException.class,
                    () -> manager.checkServerTrusted(unrelated, "ECDHE_ECDSA"));
            assertThrows(CertificateException.class, () -> manager.checkClientTrusted(paired, "EC"));
            X509Certificate[] issuers = manager.getAcceptedIssuers();
            assertEquals(paired[0], issuers[order == CenterTls.Order.PRIVATE_FIRST ? 0 : issuers.length - 1]);
        }
    }

    @Test
    public void parseHttpErrorMapsFixedCenterErrorCodesHttpStatusesRedirectsAndSanitizesMessages()
            throws Exception {
        // Nested Center error envelope preserves all fixed Center file error codes.
        String[][] structuredCases = {
                {"401", "UNAUTHORIZED", "Device token rejected"},
                {"403", "FORBIDDEN", "Access denied"},
                {"404", "FILE_NOT_FOUND", "File missing"},
                {"409", "FILE_CONFLICT", "Quota below used bytes"},
                {"409", "FILE_IN_USE", "File currently referenced"},
                {"409", "REVISION_CONFLICT", "Policy revision stale"},
                {"413", "FILE_TOO_LARGE", "Exceeds max single file size"},
                {"413", "MCP_TRANSFER_TOO_LARGE", "Exceeds 16 MiB MCP limit"},
                {"415", "FILE_PREVIEW_UNAVAILABLE", "Preview unsupported"},
                {"507", "FILE_QUOTA_EXCEEDED", "Library quota exceeded"},
                {"507", "STORAGE_FULL", "Disk storage full"}
        };
        for (String[] row : structuredCases) {
            int status = Integer.parseInt(row[0]);
            String expectedCode = row[1];
            String expectedMsg = row[2];
            String payload = new JSONObject()
                    .put("error", new JSONObject().put("code", expectedCode).put("message", expectedMsg))
                    .toString();
            try (Response response = jsonResponse(status, payload)) {
                BridgeException err = invokeParseHttpError(response);
                assertEquals(expectedCode, err.code);
                assertEquals("responded", err.outcome);
                assertEquals(expectedMsg, err.getMessage());
            }
        }

        // Flat JSON error shape is also accepted.
        try (Response flat = jsonResponse(
                409, new JSONObject().put("code", "FILE_CONFLICT").put("message", "conflict").toString())) {
            BridgeException err = invokeParseHttpError(flat);
            assertEquals("FILE_CONFLICT", err.code);
            assertEquals("responded", err.outcome);
            assertEquals("conflict", err.getMessage());
        }

        // Control chars are stripped and oversized messages are capped at 256 chars.
        try (Response dirty = jsonResponse(
                400,
                new JSONObject()
                        .put("error", new JSONObject()
                                .put("code", "INVALID_ARGUMENT")
                                .put("message", "bad\r\nline\0\u007Fmsg"))
                        .toString())) {
            BridgeException err = invokeParseHttpError(dirty);
            assertEquals("INVALID_ARGUMENT", err.code);
            assertEquals("badlinemsg", err.getMessage());
        }
        try (Response overlongMsg = jsonResponse(
                400,
                new JSONObject()
                        .put("error", new JSONObject()
                                .put("code", "INVALID_ARGUMENT")
                                .put("message", "x".repeat(400)))
                        .toString())) {
            BridgeException err = invokeParseHttpError(overlongMsg);
            assertEquals(256, err.getMessage().length());
        }

        // Blank message keeps fixed error code and falls back to safe non-empty default message.
        try (Response blankMsg = jsonResponse(
                507,
                new JSONObject()
                        .put("error", new JSONObject().put("code", "STORAGE_FULL").put("message", " \n\t "))
                        .toString())) {
            BridgeException err = invokeParseHttpError(blankMsg);
            assertEquals("STORAGE_FULL", err.code);
            assertNotNull(err.getMessage());
            assertFalse(err.getMessage().isEmpty());
        }

        // Malformed / untrusted error codes fall back cleanly to HTTP status mapping.
        String[] invalidCodes = {"bad_code", "X", "BAD CODE", "<script>", "A".repeat(65)};
        for (String badCode : invalidCodes) {
            String payload = new JSONObject()
                    .put("error", new JSONObject().put("code", badCode).put("message", "err"))
                    .toString();
            try (Response response = jsonResponse(404, payload)) {
                BridgeException err = invokeParseHttpError(response);
                assertEquals("FILE_NOT_FOUND", err.code);
                assertEquals("responded", err.outcome);
            }
        }

        // Non-JSON, HTML, empty, and redirect responses map cleanly by HTTP status code.
        Object[][] statusMappings = {
                {401, "UNAUTHORIZED"},
                {403, "FORBIDDEN"},
                {404, "FILE_NOT_FOUND"},
                {409, "FILE_CONFLICT"},
                {413, "FILE_TOO_LARGE"},
                {415, "FILE_PREVIEW_UNAVAILABLE"},
                {507, "FILE_QUOTA_EXCEEDED"},
                {301, "REDIRECT_BLOCKED"},
                {302, "REDIRECT_BLOCKED"},
                {307, "REDIRECT_BLOCKED"},
                {308, "REDIRECT_BLOCKED"},
                {500, "HTTP_ERROR"},
                {502, "HTTP_ERROR"},
                {503, "HTTP_ERROR"}
        };
        for (Object[] row : statusMappings) {
            int status = (Integer) row[0];
            String expectedCode = (String) row[1];
            try (Response html = textResponse(status, "<html><body>error " + status + "</body></html>")) {
                BridgeException err = invokeParseHttpError(html);
                assertEquals("HTTP " + status + " mapping", expectedCode, err.code);
                assertEquals("responded", err.outcome);
                assertNotNull(err.getMessage());
                assertFalse(err.getMessage().isEmpty());
            }
        }

        // Oversized (>16 KiB) JSON error body falls back to HTTP status mapping without failure.
        String oversizedBody = "{\"error\":{\"code\":\"FILE_TOO_LARGE\",\"message\":\"" + "z".repeat(20_000) + "\"}}";
        try (Response oversized = jsonResponse(503, oversizedBody)) {
            BridgeException err = invokeParseHttpError(oversized);
            assertEquals("HTTP_ERROR", err.code);
            assertEquals("responded", err.outcome);
            assertTrue(err.getMessage().contains("503"));
        }
    }

    @Test
    public void isUuidAndExternalContentUriGuardsValidateStrictly() {
        assertTrue(CenterFileClient.isUuid("01234567-89ab-cdef-0123-456789abcdef"));
        assertTrue(CenterFileClient.isUuid("01234567-89AB-CDEF-0123-456789ABCDEF"));
        assertFalse(CenterFileClient.isUuid(null));
        assertFalse(CenterFileClient.isUuid(""));
        assertFalse(CenterFileClient.isUuid("not-a-uuid"));
        assertFalse(CenterFileClient.isUuid("01234567-89ab-cdef-0123-456789abcdeg"));

        assertTrue(CenterFileClient.isAllowedExternalContentUri(
                app, Uri.parse("content://com.thirdparty.files/doc/1")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(null, Uri.parse("content://com.thirdparty.files/1")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(app, null));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(app, Uri.parse("file:///sdcard/a.txt")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(app, Uri.parse("https://center.example.test/a.txt")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(app, Uri.parse("content:///no-authority")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(
                app, Uri.parse("content://" + app.getPackageName() + "/private")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(
                app, Uri.parse("content://" + app.getPackageName() + ".imagepicker/photo.jpg")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(
                app, Uri.parse("content://0@" + app.getPackageName() + ".shizuku/a")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(app, Uri.parse("content://settings/secure")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(app, Uri.parse("content://com.android.contacts/1")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(app, Uri.parse("content://sms/inbox")));
        assertFalse(CenterFileClient.isAllowedExternalContentUri(
                app,
                DocumentsContract.buildTreeDocumentUri("com.android.externalstorage.documents", "primary:Docs")));
    }

    // ---------- Test helpers ----------

    private static Response jsonResponse(int status, String json) {
        Request request = new Request.Builder().url("https://center.example.test/api/host/files").build();
        return new Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(status)
                .message("HTTP " + status)
                .body(ResponseBody.create(MediaType.parse("application/json; charset=utf-8"), json))
                .build();
    }

    private static Response textResponse(int status, String body) {
        Request request = new Request.Builder().url("https://center.example.test/api/host/files").build();
        ResponseBody responseBody = body == null
                ? ResponseBody.create((MediaType) null, new byte[0])
                : ResponseBody.create(MediaType.parse("text/html; charset=utf-8"), body);
        return new Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(status)
                .message("HTTP " + status)
                .body(responseBody)
                .build();
    }

    private static BridgeException invokeParseHttpError(Response response) throws Exception {
        Method method = CenterFileClient.class.getDeclaredMethod("parseHttpError", Response.class);
        method.setAccessible(true);
        try {
            return (BridgeException) method.invoke(null, response);
        } catch (InvocationTargetException wrapped) {
            if (wrapped.getCause() instanceof Exception) {
                throw (Exception) wrapped.getCause();
            }
            throw wrapped;
        }
    }

    @SuppressWarnings("unchecked")
    private static void clearHttpClientCache() throws Exception {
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
    }

    /** Generates a self-signed X.509 v3 ECDSA P-256 test certificate PEM using standard JDK APIs. */
    private static String selfSignedTestCertPem(String commonName, int serialNumber) throws Exception {
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
        kpg.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair keyPair = kpg.generateKeyPair();

        // AlgorithmIdentifier: ecdsa-with-SHA256 (OID 1.2.840.10045.4.3.2), parameters omitted per RFC 5758.
        byte[] algId = new byte[] {
                0x30, 0x0a,
                0x06, 0x08, 0x2a, (byte) 0x86, 0x48, (byte) 0xce, 0x3d, 0x04, 0x03, 0x02
        };
        // OID 2.5.4.3 (id-at-commonName).
        byte[] cnOid = new byte[] { 0x06, 0x03, 0x55, 0x04, 0x03 };
        byte[] name = derSeq(derSet(derSeq(cnOid, derTag(0x0c, commonName.getBytes(StandardCharsets.UTF_8)))));
        byte[] validity = derSeq(
                derTag(0x17, "250101000000Z".getBytes(StandardCharsets.US_ASCII)),
                derTag(0x17, "450101000000Z".getBytes(StandardCharsets.US_ASCII)));
        byte[] version = derTag(0xa0, derInt(2)); // v3
        byte[] serial = derInt(serialNumber);
        byte[] spki = keyPair.getPublic().getEncoded();

        byte[] tbs = derSeq(version, serial, algId, name, validity, name, spki);
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(keyPair.getPrivate());
        signer.update(tbs);
        byte[] signatureBytes = signer.sign();

        byte[] certDer = derSeq(tbs, algId, derBitString(signatureBytes));
        String encoded = Base64.getMimeEncoder(64, new byte[] { '\n' }).encodeToString(certDer);
        return "-----BEGIN CERTIFICATE-----\n" + encoded + "\n-----END CERTIFICATE-----\n";
    }

    private static byte[] derTag(int tag, byte[] content) {
        int len = content.length;
        ByteArrayOutputStream out = new ByteArrayOutputStream(len + 6);
        out.write(tag);
        if (len < 128) {
            out.write(len);
        } else if (len < 256) {
            out.write(0x81);
            out.write(len);
        } else if (len < 65536) {
            out.write(0x82);
            out.write((len >> 8) & 0xff);
            out.write(len & 0xff);
        } else {
            throw new IllegalArgumentException("DER length too large: " + len);
        }
        out.write(content, 0, len);
        return out.toByteArray();
    }

    private static byte[] derInt(int value) {
        return derTag(0x02, BigInteger.valueOf(value).toByteArray());
    }

    private static byte[] derBitString(byte[] bytes) {
        byte[] body = new byte[bytes.length + 1];
        body[0] = 0;
        System.arraycopy(bytes, 0, body, 1, bytes.length);
        return derTag(0x03, body);
    }

    private static byte[] derSeq(byte[]... parts) {
        return derTag(0x30, concat(parts));
    }

    private static byte[] derSet(byte[]... parts) {
        return derTag(0x31, concat(parts));
    }

    private static byte[] concat(byte[]... parts) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] part : parts) {
            out.write(part, 0, part.length);
        }
        return out.toByteArray();
    }
}
