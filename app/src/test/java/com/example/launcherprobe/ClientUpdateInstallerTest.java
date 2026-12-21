package com.example.launcherprobe;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.app.Application;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;

import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
public class ClientUpdateInstallerTest {

    private Application app;

    @Before
    public void setUp() throws Exception {
        app = RuntimeEnvironment.getApplication();
        setInstalledVersion("1.0.0", 2L);
    }

    @Test
    public void reconcileMarksCommittedWaitingInstallCancelledWhenSessionAbandonedAndClearsConfirmation()
            throws Exception {
        PackageInstaller installer = app.getPackageManager().getPackageInstaller();
        int sessionId = createSession(installer);
        installer.abandonSession(sessionId);

        saveState(waitingInstallState(sessionId, "tok-abandoned", 5L)
                .put("confirmation", "stale-intent")
                .put("confirmationReceived", true));

        JSONObject status = ClientUpdateInstaller.status(app);
        assertNotNull(status);
        assertEquals("cancelled", status.getString("phase"));

        JSONObject persisted = readState();
        assertEquals("cancelled", persisted.getString("phase"));
        assertFalse(persisted.has("confirmation"));
        assertFalse(persisted.has("confirmationReceived"));
        assertFalse(persisted.has("cancelRequested"));
    }

    @Test
    public void reconcileChecksInstalledVersionBeforeMissingSession() throws Exception {
        PackageInstaller installer = app.getPackageManager().getPackageInstaller();
        int sessionId = createSession(installer);
        installer.abandonSession(sessionId);
        setInstalledVersion("1.3.0", 5L);

        saveState(waitingInstallState(sessionId, "tok-complete", 5L)
                .put("confirmation", "stale-intent"));

        JSONObject status = ClientUpdateInstaller.status(app);
        assertNotNull(status);
        assertEquals("complete", status.getString("phase"));
        assertFalse(readState().has("confirmation"));
    }

    @Test
    public void cancelAbandonsCommittedSessionAndReconcilesImmediately() throws Exception {
        PackageInstaller installer = app.getPackageManager().getPackageInstaller();
        int sessionId = createSession(installer);

        saveState(waitingInstallState(sessionId, "tok-cancel", 5L)
                .put("confirmation", "stale-intent"));

        assertEquals("waiting-install", ClientUpdateInstaller.status(app).getString("phase"));

        JSONObject cancelled = ClientUpdateInstaller.cancel(app);
        assertEquals("cancelled", cancelled.getString("phase"));
        assertFalse(readState().has("confirmation"));
    }

    @Test
    public void reopenReconcilesAbandonedSessionWithoutCreatingNewSession() throws Exception {
        PackageInstaller installer = app.getPackageManager().getPackageInstaller();
        int sessionId = createSession(installer);
        installer.abandonSession(sessionId);

        JSONObject release = sampleRelease(5L);
        saveState(waitingInstallState(sessionId, "tok-reopen", 5L));

        JSONObject result = ClientUpdateInstaller.reopen(app, release);
        assertNotNull(result);
        assertEquals("cancelled", result.getString("phase"));
        assertTrue(installer.getMySessions().isEmpty());
    }

    private int createSession(PackageInstaller installer) throws Exception {
        PackageInstaller.SessionParams params =
                new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(app.getPackageName());
        return installer.createSession(params);
    }

    private void setInstalledVersion(String versionName, long versionCode) throws Exception {
        PackageInfo info = app.getPackageManager().getPackageInfo(app.getPackageName(), 0);
        info.versionName = versionName;
        info.setLongVersionCode(versionCode);
        shadowOf(app.getPackageManager()).installPackage(info);
    }

    private static JSONObject sampleRelease(long versionCode) throws Exception {
        return new JSONObject()
                .put("id", "rel-" + versionCode)
                .put("version", "1.3.0")
                .put("versionCode", versionCode);
    }

    private static JSONObject waitingInstallState(int sessionId, String token, long expectedCode) throws Exception {
        return new JSONObject()
                .put("phase", "waiting-install")
                .put("committed", true)
                .put("sessionId", sessionId)
                .put("token", token)
                .put("expectedCode", expectedCode)
                .put("release", sampleRelease(expectedCode));
    }

    private SharedPreferences installerPrefs() {
        return app.getSharedPreferences("client_update_installer", Context.MODE_PRIVATE);
    }

    private void saveState(JSONObject state) {
        assertTrue(installerPrefs().edit().putString("state", state.toString()).commit());
    }

    private JSONObject readState() throws Exception {
        return new JSONObject(installerPrefs().getString("state", "{}"));
    }
}
