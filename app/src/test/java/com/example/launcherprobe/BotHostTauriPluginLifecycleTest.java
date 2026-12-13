package com.example.launcherprobe;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Looper;
import android.webkit.WebView;

import app.tauri.plugin.Invoke;

import com.fasterxml.jackson.databind.ObjectMapper;

import kotlin.Unit;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Verifies that {@link BotHostTauriPlugin} survives in-process {@link TauriMainActivity}
 * configuration-change recreations without permanently latching {@code destroyed = true} or
 * closing {@link BotHostUiBridgeClient}, ignores stale callbacks from a replaced Activity, and
 * still performs full teardown on a genuine final destroy.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
public class BotHostTauriPluginLifecycleTest {

    private Context appContext;

    @Before
    public void setUp() {
        BotHostTauriPlugin.resetActiveStateForTest();
        Application app = RuntimeEnvironment.getApplication();
        appContext = new ContextWrapper(app) {
            @Override
            public Context getApplicationContext() {
                return this;
            }

            @Override
            public boolean bindService(Intent service, ServiceConnection conn, int flags) {
                return true;
            }

            @Override
            public void unbindService(ServiceConnection conn) {
                // No-op stub for unit tests without live Binder IPC.
            }
        };
    }

    @After
    public void tearDown() {
        BotHostTauriPlugin.resetActiveStateForTest();
    }

    private static final class FakeTauriActivity extends TauriMainActivity {
        private final Context appCtx;
        boolean changingConfigurations;
        boolean finishing;
        boolean activityDestroyed;
        boolean uiResumed;

        FakeTauriActivity(Context appCtx) {
            this.appCtx = appCtx;
            attachBaseContext(appCtx);
        }

        @Override
        public Context getApplicationContext() {
            return appCtx;
        }

        @Override
        public boolean isChangingConfigurations() {
            return changingConfigurations;
        }

        @Override
        public boolean isFinishing() {
            return finishing;
        }

        @Override
        public boolean isDestroyed() {
            return activityDestroyed;
        }

        @Override
        public boolean isUiResumed() {
            return uiResumed && !finishing && !activityDestroyed;
        }
    }

    private static JSONObject invokeRequest(BotHostTauriPlugin plugin, String method) throws Exception {
        AtomicReference<String> rawReply = new AtomicReference<>();
        String payload = new JSONObject().put("method", method).put("params", new JSONObject()).toString();
        Invoke invoke = new Invoke(
                1L,
                "request",
                0L,
                1L,
                (cb, data) -> {
                    rawReply.set(data);
                    return Unit.INSTANCE;
                },
                payload,
                new ObjectMapper()
        );
        plugin.request(invoke);
        Shadows.shadowOf(Looper.getMainLooper()).idle();
        assertNotNull("expected synchronous NativeReply after main looper idle", rawReply.get());
        return new JSONObject(rawReply.get());
    }

    private static Object readField(Object target, String name) throws Exception {
        Field field = target.getClass().getDeclaredField(name);
        field.setAccessible(true);
        return field.get(target);
    }

    private static boolean invokeBoolean(Object target, String methodName) throws Exception {
        Method method = target.getClass().getDeclaredMethod(methodName);
        method.setAccessible(true);
        return (Boolean) method.invoke(target);
    }

    private static BotHostUiBridgeClient ensureBridge(BotHostTauriPlugin plugin) throws Exception {
        Method bridgeMethod = BotHostTauriPlugin.class.getDeclaredMethod("bridge");
        bridgeMethod.setAccessible(true);
        return (BotHostUiBridgeClient) bridgeMethod.invoke(plugin);
    }

    private static String bridgeState(BotHostUiBridgeClient client) throws Exception {
        Field stateField = BotHostUiBridgeClient.class.getDeclaredField("state");
        stateField.setAccessible(true);
        return String.valueOf(stateField.get(client));
    }

    @Test
    public void survivesConfigurationChangeRecreationAndRebindsNewActivityAndWebView() throws Exception {
        FakeTauriActivity first = new FakeTauriActivity(appContext);
        first.uiResumed = true;
        WebView firstWebView = new WebView(first);

        BotHostTauriPlugin plugin = new BotHostTauriPlugin(first);
        plugin.load(firstWebView);
        BotHostUiBridgeClient bridge = ensureBridge(plugin);
        assertTrue(invokeBoolean(plugin, "uiReady"));

        // Simulate configuration-change destruction of the first Activity.
        first.uiResumed = false;
        first.changingConfigurations = true;
        first.activityDestroyed = true;
        plugin.onDestroy(first);

        assertFalse("config-change destroy must not latch destroyed=true", (Boolean) readField(plugin, "destroyed"));
        assertSame("config-change destroy must keep bridge client alive", bridge, readField(plugin, "client"));
        assertFalse("config-change destroy must not close bridge client", "CLOSED".equals(bridgeState(bridge)));
        assertNull("old WebView reference must be cleared on reconfiguration", readField(plugin, "mainWebView"));

        // Simulate new Activity + WebView attaching in the same :tauri_ui process.
        FakeTauriActivity second = new FakeTauriActivity(appContext);
        second.uiResumed = true;
        WebView secondWebView = new WebView(second);
        BotHostTauriPlugin.attachActivity(second);
        BotHostTauriPlugin.attachWebView(second, secondWebView);
        plugin.onResume(second);
        Shadows.shadowOf(Looper.getMainLooper()).idle();

        assertSame(second, readField(plugin, "currentActivity"));
        assertSame(secondWebView, readField(plugin, "mainWebView"));
        assertTrue("recreated Activity + WebView should report uiReady=true", invokeBoolean(plugin, "uiReady"));
        assertTrue("recreated Activity should report foregroundUi=true", invokeBoolean(plugin, "foregroundUi"));

        JSONObject reply = invokeRequest(plugin, "onboardingStatus");
        assertTrue("request after config change must succeed instead of CANCELLED", reply.getBoolean("ok"));

        // Clean up background writer thread in bridge client.
        second.changingConfigurations = false;
        second.finishing = true;
        second.activityDestroyed = true;
        plugin.onDestroy(second);
        assertEquals("CLOSED", bridgeState(bridge));
    }

    @Test
    public void staleOldActivityDestroyAfterReplacementDoesNotKillNewSession() throws Exception {
        FakeTauriActivity first = new FakeTauriActivity(appContext);
        first.uiResumed = true;
        WebView firstWebView = new WebView(first);

        BotHostTauriPlugin plugin = new BotHostTauriPlugin(first);
        plugin.load(firstWebView);
        BotHostUiBridgeClient bridge = ensureBridge(plugin);

        // Replacement Activity attaches BEFORE the old Activity's onDestroy arrives.
        FakeTauriActivity second = new FakeTauriActivity(appContext);
        second.uiResumed = true;
        WebView secondWebView = new WebView(second);
        BotHostTauriPlugin.attachActivity(second);
        BotHostTauriPlugin.attachWebView(second, secondWebView);

        // Late onPause / onDestroy from the replaced Activity must be ignored.
        first.uiResumed = false;
        first.changingConfigurations = false;
        first.activityDestroyed = true;
        plugin.onPause(first);
        plugin.onDestroy(first);
        Shadows.shadowOf(Looper.getMainLooper()).idle();

        assertFalse((Boolean) readField(plugin, "destroyed"));
        assertSame(second, readField(plugin, "currentActivity"));
        assertSame(secondWebView, readField(plugin, "mainWebView"));
        assertSame(bridge, readField(plugin, "client"));
        assertFalse("CLOSED".equals(bridgeState(bridge)));
        assertTrue(invokeBoolean(plugin, "uiReady"));

        JSONObject reply = invokeRequest(plugin, "onboardingStatus");
        assertTrue(reply.getBoolean("ok"));

        second.finishing = true;
        second.activityDestroyed = true;
        plugin.onDestroy(second);
        assertEquals("CLOSED", bridgeState(bridge));
    }

    @Test
    public void genuineFinalDestroyClosesBridgeAndRejectsSubsequentRequests() throws Exception {
        FakeTauriActivity activity = new FakeTauriActivity(appContext);
        activity.uiResumed = true;
        WebView webView = new WebView(activity);

        BotHostTauriPlugin plugin = new BotHostTauriPlugin(activity);
        plugin.load(webView);
        BotHostUiBridgeClient bridge = ensureBridge(plugin);

        activity.uiResumed = false;
        activity.changingConfigurations = false;
        activity.finishing = true;
        activity.activityDestroyed = true;
        plugin.onDestroy(activity);

        assertTrue((Boolean) readField(plugin, "destroyed"));
        assertNull(readField(plugin, "client"));
        assertEquals("CLOSED", bridgeState(bridge));

        JSONObject reply = invokeRequest(plugin, "onboardingStatus");
        assertFalse(reply.getBoolean("ok"));
        JSONObject error = reply.getJSONObject("error");
        assertEquals("CANCELLED", error.getString("code"));
        assertEquals("not-sent", error.getString("outcome"));
    }

    @Test
    public void manifestTauriMainActivityDeclaresComprehensiveConfigChanges() throws Exception {
        Path manifestPath = Paths.get("src/main/AndroidManifest.xml");
        if (!Files.exists(manifestPath)) {
            manifestPath = Paths.get("app/src/main/AndroidManifest.xml");
        }
        String xml = new String(Files.readAllBytes(manifestPath), StandardCharsets.UTF_8);
        int activityStart = xml.indexOf("android:name=\".TauriMainActivity\"");
        assertTrue("TauriMainActivity declaration must exist in AndroidManifest.xml", activityStart >= 0);
        int activityEnd = xml.indexOf("/>", activityStart);
        String block = xml.substring(activityStart, activityEnd);

        for (String flag : new String[]{
                "mcc", "mnc", "locale", "touchscreen", "keyboard", "keyboardHidden",
                "navigation", "screenLayout", "fontScale", "uiMode", "orientation",
                "density", "screenSize", "smallestScreenSize", "layoutDirection",
                "colorMode", "fontWeightAdjustment", "grammaticalGender"
        }) {
            assertTrue("TauriMainActivity android:configChanges missing " + flag, block.contains(flag));
        }
    }
}
