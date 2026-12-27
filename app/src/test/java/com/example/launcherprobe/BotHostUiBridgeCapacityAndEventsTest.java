package com.example.launcherprobe;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.app.Application;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Looper;

import com.example.launcherprobe.BotHostProcess.BridgeException;

import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Regression tests for the expanded 64-slot Android bridge concurrency limits,
 * {@code cancelObservation} cleanup-slot exemption, and best-effort {@code center-change}
 * event forwarding ({@code tasks-changed}, {@code bot-directory-changed}, {@code capabilities}).
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
public class BotHostUiBridgeCapacityAndEventsTest {

    private static Context stubBindContext(Application app) {
        return new ContextWrapper(app) {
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
                // No-op stub for unit testing client queueing without live Binder IPC.
            }
        };
    }

    private static BridgeException expectBridgeFailure(CompletableFuture<JSONObject> future,
                                                       String expectedCode,
                                                       String expectedOutcome) {
        assertTrue("expected future to complete exceptionally", future.isCompletedExceptionally());
        try {
            future.join();
            fail("expected BridgeException " + expectedCode);
            return null;
        } catch (CompletionException | IllegalStateException failure) {
            Throwable cause = failure;
            while ((cause instanceof CompletionException || cause instanceof ExecutionException)
                    && cause.getCause() != null) {
                cause = cause.getCause();
            }
            assertTrue("expected BridgeException, got " + cause, cause instanceof BridgeException);
            BridgeException bridge = (BridgeException) cause;
            assertEquals(expectedCode, bridge.code);
            if (expectedOutcome != null) {
                assertEquals(expectedOutcome, bridge.outcome);
            }
            return bridge;
        }
    }

    private static int readStaticInt(Class<?> cls, String fieldName) throws Exception {
        Field field = cls.getDeclaredField(fieldName);
        field.setAccessible(true);
        return field.getInt(null);
    }

    private static void shutdownClientControl(BotHostClient client) throws Exception {
        Field field = BotHostClient.class.getDeclaredField("control");
        field.setAccessible(true);
        ExecutorService executor = (ExecutorService) field.get(client);
        if (executor != null) {
            executor.shutdownNow();
        }
    }

    @Test
    public void protocolAndProcessConstantsMatchExpandedBridgeConcurrency() throws Exception {
        assertEquals(64, BotHostUiProtocol.MAX_IN_FLIGHT);
        assertEquals(32, BotHostUiProtocol.MAX_OUTPUT_FRAMES);
        assertEquals(80L * 1024L * 1024L, BotHostUiProtocol.MAX_OUTPUT_BYTES);
        assertEquals("center-change", BotHostUiProtocol.EVENT_CENTER_CHANGE);

        assertEquals(16, readStaticInt(BotHostUiBridgeClient.class, "MAX_CLIENT_CLEANUP_IN_FLIGHT"));
        assertEquals(64, readStaticInt(BotHostProcess.class, "MAX_REQUESTS"));
        assertEquals(32, readStaticInt(BotHostProcess.class, "QUEUE_CAPACITY"));
        assertEquals(64, readStaticInt(BotHostClient.class, "CONTROL_QUEUE_CAPACITY"));
        assertEquals(64, readStaticInt(BotHostManager.class, "CONTROL_QUEUE_CAPACITY"));

        // cancelObservation is exempt from ordinary 64 slots alongside other cleanup operations.
        assertTrue(BotHostUiProtocol.isClientCleanupOperation("cancelObservation"));
        assertTrue(BotHostUiProtocol.isCleanupOperation("cancelObservation"));
        assertTrue(BotHostUiProtocol.isClientCleanupOperation("clientUnobserve"));
        assertTrue(BotHostUiProtocol.isClientCleanupOperation("updateCancel"));
        assertTrue(BotHostUiProtocol.isClientCleanupOperation("centerFilesCancel"));
        assertTrue(BotHostUiProtocol.isCleanupOperation(BotHostUiProtocol.OP_PAUSE));
        assertFalse(BotHostUiProtocol.isClientCleanupOperation(BotHostUiProtocol.OP_PAUSE));

        for (String ordinaryOp : new String[]{"status", "snapshot", "observe", "call", "clientRequest", "clientObserve"}) {
            assertFalse("ordinary op must not be client cleanup: " + ordinaryOp,
                    BotHostUiProtocol.isClientCleanupOperation(ordinaryOp));
            assertFalse("ordinary op must not be cleanup: " + ordinaryOp,
                    BotHostUiProtocol.isCleanupOperation(ordinaryOp));
        }

        // EVENT_CENTER_CHANGE frame round-trips cleanly through BotHostUiProtocol.line/parse.
        JSONObject frame = BotHostUiProtocol.event(
                BotHostUiProtocol.EVENT_CENTER_CHANGE,
                BotHostUiProtocol.object("name", BotHostProcess.CENTER_EVENT_TASKS_CHANGED));
        JSONObject parsed = BotHostUiProtocol.parse(
                new String(BotHostUiProtocol.line(frame), StandardCharsets.UTF_8));
        assertEquals(BotHostUiProtocol.TYPE_EVENT, parsed.getString("type"));
        assertEquals(BotHostUiProtocol.EVENT_CENTER_CHANGE, parsed.getString("event"));
        assertEquals("tasks-changed", parsed.getJSONObject("data").getString("name"));
    }

    @Test
    public void uiBridgeClientAllows64OrdinaryInFlightAndExemptsCancelObservationAndPause() {
        Application app = RuntimeEnvironment.getApplication();
        BotHostUiBridgeClient client = new BotHostUiBridgeClient(stubBindContext(app), null);
        try {
            List<CompletableFuture<JSONObject>> ordinary = new ArrayList<>();
            for (int i = 0; i < BotHostUiProtocol.MAX_IN_FLIGHT; i++) {
                CompletableFuture<JSONObject> future = client.request("status", new JSONObject());
                assertFalse("ordinary request #" + i + " should be admitted", future.isDone());
                ordinary.add(future);
            }

            // 65th ordinary request rejects immediately with BUSY / not-sent.
            expectBridgeFailure(client.request("status", new JSONObject()), "BUSY", "not-sent");

            // While all 64 ordinary slots are saturated, 16 cancelObservation cleanups are admitted.
            List<CompletableFuture<JSONObject>> cleanups = new ArrayList<>();
            for (int i = 0; i < 16; i++) {
                CompletableFuture<JSONObject> future = client.request(
                        "cancelObservation",
                        BotHostUiProtocol.object("observationId", "obs-" + i));
                assertFalse("cancelObservation #" + i + " should bypass ordinary 64-slot cap", future.isDone());
                cleanups.add(future);
            }

            // 17th cleanup rejects cleanly with BUSY / not-sent without affecting ordinary requests.
            expectBridgeFailure(
                    client.request("cancelObservation", BotHostUiProtocol.object("observationId", "obs-overflow")),
                    "BUSY",
                    "not-sent");
            for (CompletableFuture<JSONObject> future : ordinary) {
                assertFalse(future.isDone());
            }

            // Reserved pause slot still admits and coalesces even when both 64 ordinary & 16 cleanup slots are full.
            CompletableFuture<JSONObject> pause1 = client.request(BotHostUiProtocol.OP_PAUSE, null);
            CompletableFuture<JSONObject> pause2 = client.request(BotHostUiProtocol.OP_PAUSE, null);
            assertFalse(pause1.isDone());
            assertSame("repeated pause requests should coalesce onto reserved slot", pause1, pause2);
        } finally {
            client.close();
            Shadows.shadowOf(Looper.getMainLooper()).idle();
        }
    }

    @Test
    public void uiBridgeClientDropsOverflowingCenterChangeEventsWithoutFailingSessionAndDeliversWhenHealthy()
            throws Exception {
        Application app = RuntimeEnvironment.getApplication();
        List<String> deliveredEvents = new ArrayList<>();
        AtomicReference<BridgeException> closedError = new AtomicReference<>();

        BotHostUiBridgeClient client = new BotHostUiBridgeClient(stubBindContext(app), new BotHostUiBridgeClient.Listener() {
            @Override
            public void onEvent(String event, JSONObject data) {
                deliveredEvents.add(event + ":" + data.optString("name", ""));
            }

            @Override
            public void onClosed(BridgeException error) {
                closedError.set(error);
            }
        });
        try {
            // 1. Trigger BINDING (attempt=1) without idling main looper yet.
            CompletableFuture<JSONObject> pendingReq = client.request("status", new JSONObject());
            assertFalse(pendingReq.isDone());

            Field attemptField = BotHostUiBridgeClient.class.getDeclaredField("attempt");
            attemptField.setAccessible(true);
            int session = attemptField.getInt(client);

            Method admitEvent = BotHostUiBridgeClient.class.getDeclaredMethod(
                    "admitEvent", int.class, String.class, JSONObject.class);
            admitEvent.setAccessible(true);

            // Fill all 32 inbound event slots (MAX_OUTPUT_FRAMES).
            for (int i = 0; i < BotHostUiProtocol.MAX_OUTPUT_FRAMES; i++) {
                boolean admitted = (Boolean) admitEvent.invoke(
                        client, session, BotHostUiProtocol.EVENT_HOST_FRAME, BotHostUiProtocol.object("seq", i));
                assertTrue("hostFrame #" + i + " should be admitted within 32-frame cap", admitted);
            }

            JSONObject picture = BotHostUiProtocol.object("frame", BotHostUiProtocol.object("type", "shower-frame"));
            assertTrue((Boolean) admitEvent.invoke(client, session, BotHostUiProtocol.EVENT_CLIENT_FRAME, picture));
            assertFalse(BotHostUiProtocol.isShowerPicture(BotHostUiProtocol.EVENT_CLIENT_FRAME,
                    BotHostUiProtocol.object("frame", BotHostUiProtocol.object("type", "shower-input-error"))));

            // Overflowing center-change events are silently dropped without failing the session.
            for (String name : new String[]{
                    BotHostProcess.CENTER_EVENT_TASKS_CHANGED,
                    BotHostProcess.CENTER_EVENT_BOT_DIRECTORY_CHANGED,
                    BotHostProcess.CENTER_EVENT_CAPABILITIES}) {
                boolean keptOpen = (Boolean) admitEvent.invoke(
                        client, session, BotHostUiProtocol.EVENT_CENTER_CHANGE, BotHostUiProtocol.object("name", name));
                assertTrue("center-change overflow must drop silently without closing session: " + name, keptOpen);
            }
            assertFalse("pending request must remain alive after droppable center-change overflow", pendingReq.isDone());
            assertNull("session must not latch closed on center-change overflow", closedError.get());

            // Contrast: overflowing non-droppable hostFrame DOES fail the session with BUSY.
            boolean overflowNonDroppable = (Boolean) admitEvent.invoke(
                    client, session, BotHostUiProtocol.EVENT_HOST_FRAME, BotHostUiProtocol.object("seq", 999));
            assertFalse("non-droppable hostFrame overflow must fail session", overflowNonDroppable);
            expectBridgeFailure(pendingReq, "BUSY", "not-sent");
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            assertNotNull(closedError.get());
            assertEquals("BUSY", closedError.get().code);
        } finally {
            client.close();
            Shadows.shadowOf(Looper.getMainLooper()).idle();
        }

        // 2. When queue has capacity and state is OPEN, center-change events deliver cleanly on main thread.
        deliveredEvents.clear();
        BotHostUiBridgeClient healthyClient = new BotHostUiBridgeClient(stubBindContext(app), new BotHostUiBridgeClient.Listener() {
            @Override
            public void onEvent(String event, JSONObject data) {
                deliveredEvents.add(event + ":" + data.optString("name", ""));
            }

            @Override
            public void onClosed(BridgeException error) {
                closedError.set(error);
            }
        });
        try {
            healthyClient.request("status", new JSONObject());
            Field attemptField = BotHostUiBridgeClient.class.getDeclaredField("attempt");
            attemptField.setAccessible(true);
            int session = attemptField.getInt(healthyClient);

            Field stateField = BotHostUiBridgeClient.class.getDeclaredField("state");
            stateField.setAccessible(true);
            @SuppressWarnings({"unchecked", "rawtypes"})
            Object openState = Enum.valueOf((Class<? extends Enum>) stateField.getType(), "OPEN");
            stateField.set(healthyClient, openState);

            Method admitEvent = BotHostUiBridgeClient.class.getDeclaredMethod(
                    "admitEvent", int.class, String.class, JSONObject.class);
            admitEvent.setAccessible(true);

            assertTrue((Boolean) admitEvent.invoke(
                    healthyClient, session, BotHostUiProtocol.EVENT_CENTER_CHANGE,
                    BotHostUiProtocol.object("name", "tasks-changed")));
            assertTrue((Boolean) admitEvent.invoke(
                    healthyClient, session, BotHostUiProtocol.EVENT_CENTER_CHANGE,
                    BotHostUiProtocol.object("name", "bot-directory-changed")));
            assertTrue((Boolean) admitEvent.invoke(
                    healthyClient, session, BotHostUiProtocol.EVENT_CENTER_CHANGE,
                    BotHostUiProtocol.object("name", "capabilities")));

            Shadows.shadowOf(Looper.getMainLooper()).idle();
            assertEquals(
                    Arrays.asList(
                            "center-change:tasks-changed",
                            "center-change:bot-directory-changed",
                            "center-change:capabilities"),
                    deliveredEvents);
        } finally {
            healthyClient.close();
            Shadows.shadowOf(Looper.getMainLooper()).idle();
        }
    }

    @Test
    public void androidClientForwardsShowerObservationsToTheBroker() throws Exception {
        var app = RuntimeEnvironment.getApplication();
        var client = BotHostProcess.createForTest(app, new JSONObject()
                .put("type", "init").put("mode", "client").put("protocol", 1), null);
        Field ready = BotHostProcess.class.getDeclaredField("ready");
        ready.setAccessible(true);
        ready.set(client, new JSONObject());
        // Capture the serialized line without starting a Node process or using a real profile.
        var sent = new AtomicReference<JSONObject>();
        Field output = BotHostProcess.class.getDeclaredField("outQueue");
        output.setAccessible(true);
        output.set(client, new java.util.concurrent.ArrayBlockingQueue<Object>(1) {
            @Override public boolean offer(Object frame, long timeout, java.util.concurrent.TimeUnit unit) {
                try {
                    Field bytes = frame.getClass().getDeclaredField("bytes");
                    bytes.setAccessible(true);
                    sent.set(new JSONObject(new String((byte[]) bytes.get(frame), StandardCharsets.UTF_8)));
                    Method release = frame.getClass().getDeclaredMethod("release");
                    release.setAccessible(true);
                    release.invoke(frame);
                    return true;
                } catch (Exception e) {
                    throw new AssertionError(e);
                }
            }
        });
        String id = java.util.UUID.randomUUID().toString();
        JSONObject target = new JSONObject().put("kind", "shower").put("botId", "bot")
                .put("sessionId", "screen").put("viewId", id).put("codec", "h264").put("fps", 30);
        assertEquals(id, client.observe(id, new JSONObject().put("targetDeviceId", "device")
                .put("target", target), frame -> {}, e -> fail(e.toString())));
        assertEquals("observe", sent.get().getString("type"));
        assertEquals(target.toString(), sent.get().getJSONObject("target").getJSONObject("target").toString());
        for (int i = 0; i < 8; i++) {
            String next = java.util.UUID.randomUUID().toString();
            assertEquals(next, client.observe(next, new JSONObject().put("targetDeviceId", "device")
                    .put("target", target.put("viewId", next)), frame -> {}, e -> fail(e.toString())));
        }
    }

    @Test
    public void botHostProcessAndClientForwardCenterChangeEventsWithSessionGuards() throws Exception {
        Application app = RuntimeEnvironment.getApplication();
        assertTrue(BotHostProcess.isCenterChangeEvent("tasks-changed"));
        assertTrue(BotHostProcess.isCenterChangeEvent("bot-directory-changed"));
        assertTrue(BotHostProcess.isCenterChangeEvent("capabilities"));
        assertFalse(BotHostProcess.isCenterChangeEvent("client-release-published"));
        assertFalse(BotHostProcess.isCenterChangeEvent("files-changed"));
        assertFalse(BotHostProcess.isCenterChangeEvent("config-changed"));
        assertFalse(BotHostProcess.isCenterChangeEvent(""));
        assertFalse(BotHostProcess.isCenterChangeEvent(null));

        AtomicBoolean activeFlag = new AtomicBoolean(true);
        AtomicInteger releaseCount = new AtomicInteger();
        AtomicInteger filesCount = new AtomicInteger();
        List<String> centerChanges = Collections.synchronizedList(new ArrayList<>());

        BotHostClient hostClient = new BotHostClient(
                app,
                activeFlag::get,
                releaseCount::incrementAndGet,
                filesCount::incrementAndGet,
                centerChanges::add);
        BotHostClient legacy3ArgClient = new BotHostClient(app, activeFlag::get, () -> {});
        BotHostClient legacy4ArgClient = new BotHostClient(app, activeFlag::get, () -> {}, () -> {});
        try {
            JSONObject clientInit = new JSONObject()
                    .put("type", "init")
                    .put("protocol", 1)
                    .put("mode", "client");
            JSONObject clientReady = new JSONObject()
                    .put("type", "ready")
                    .put("protocol", 1)
                    .put("deviceId", "client-change-1")
                    .put("url", JSONObject.NULL)
                    .put("nodeVersion", "v24.18.0")
                    .put("platform", "android")
                    .put("arch", "arm64");

            JSONObject tasksEvent = new JSONObject().put("type", "center_event").put("event", "tasks-changed");
            JSONObject dirEvent = new JSONObject().put("type", "center_event").put("event", "bot-directory-changed");
            JSONObject capsEvent = new JSONObject().put("type", "center_event").put("event", "capabilities");
            JSONObject releaseEvent = new JSONObject().put("type", "center_event").put("event", "client-release-published");
            JSONObject filesEvent = new JSONObject().put("type", "center_event").put("event", "files-changed");

            BotHostProcess process = BotHostProcess.createForTest(app, clientInit, hostClient.processListenerForTest());
            hostClient.setSessionStateForTest(process, true, false, true, false, false, false);

            // Ignored before ready without closing process.
            process.handleMessageForTest(tasksEvent);
            process.handleMessageForTest(dirEvent);
            process.handleMessageForTest(capsEvent);
            assertTrue(centerChanges.isEmpty());
            assertFalse(process.isClosedForTest());

            // After ready: all 3 center-change events route exclusively to centerChangeAction.
            process.handleMessageForTest(clientReady);
            process.handleMessageForTest(tasksEvent);
            process.handleMessageForTest(dirEvent);
            process.handleMessageForTest(capsEvent);
            assertEquals(Arrays.asList("tasks-changed", "bot-directory-changed", "capabilities"), centerChanges);
            assertEquals(0, releaseCount.get());
            assertEquals(0, filesCount.get());

            // Existing release & files-changed events continue routing to their own callbacks.
            process.handleMessageForTest(releaseEvent);
            process.handleMessageForTest(filesEvent);
            assertEquals(1, releaseCount.get());
            assertEquals(1, filesCount.get());
            assertEquals(3, centerChanges.size());

            // Session/generation/active guards block center-change events cleanly.
            BotHostProcess staleProcess = BotHostProcess.createForTest(app, clientInit, hostClient.processListenerForTest());
            staleProcess.handleMessageForTest(clientReady);
            staleProcess.handleMessageForTest(tasksEvent);
            assertEquals(3, centerChanges.size());

            hostClient.setSessionStateForTest(process, false, false, true, false, false, false);
            process.handleMessageForTest(tasksEvent);
            hostClient.setSessionStateForTest(process, true, true, true, false, false, false);
            process.handleMessageForTest(dirEvent);
            hostClient.setSessionStateForTest(process, true, false, false, false, false, false);
            process.handleMessageForTest(capsEvent);
            hostClient.setSessionStateForTest(process, true, false, true, true, false, false);
            process.handleMessageForTest(tasksEvent);
            hostClient.setSessionStateForTest(process, true, false, true, false, true, false);
            process.handleMessageForTest(dirEvent);
            hostClient.setSessionStateForTest(process, true, false, true, false, false, true);
            process.handleMessageForTest(capsEvent);
            hostClient.setSessionStateForTest(process, true, false, true, false, false, false);
            activeFlag.set(false);
            process.handleMessageForTest(tasksEvent);
            assertEquals(3, centerChanges.size());

            // Restore active/healthy state -> forwards again.
            activeFlag.set(true);
            process.handleMessageForTest(tasksEvent);
            assertEquals(4, centerChanges.size());
            assertEquals("tasks-changed", centerChanges.get(3));

            // Backwards-compatible 3-arg and 4-arg constructors handle center-change events without NPE.
            BotHostProcess legacy3Proc = BotHostProcess.createForTest(app, clientInit, legacy3ArgClient.processListenerForTest());
            legacy3ArgClient.setSessionStateForTest(legacy3Proc, true, false, true, false, false, false);
            legacy3Proc.handleMessageForTest(clientReady);
            legacy3Proc.handleMessageForTest(tasksEvent);
            legacy3Proc.handleMessageForTest(dirEvent);
            legacy3Proc.handleMessageForTest(capsEvent);
            assertFalse(legacy3Proc.isClosedForTest());

            BotHostProcess legacy4Proc = BotHostProcess.createForTest(app, clientInit, legacy4ArgClient.processListenerForTest());
            legacy4ArgClient.setSessionStateForTest(legacy4Proc, true, false, true, false, false, false);
            legacy4Proc.handleMessageForTest(clientReady);
            legacy4Proc.handleMessageForTest(tasksEvent);
            assertFalse(legacy4Proc.isClosedForTest());

            // Host-mode BotHostProcess ignores center-change events completely.
            AtomicInteger hostEvents = new AtomicInteger();
            JSONObject hostInit = new JSONObject().put("type", "init").put("protocol", 1).put("mode", "host");
            JSONObject hostReady = new JSONObject()
                    .put("type", "ready")
                    .put("protocol", 1)
                    .put("deviceId", "host-change-1")
                    .put("url", "http://127.0.0.1:4321")
                    .put("nodeVersion", "v24.18.0")
                    .put("platform", "android")
                    .put("arch", "arm64");
            List<Boolean> scheduleConnections = new ArrayList<>();
            BotHostProcess hostProcess = BotHostProcess.createForTest(app, hostInit, new BotHostProcess.Listener() {
                @Override public void onScheduleConnection(BotHostProcess p, boolean online) {
                    scheduleConnections.add(online);
                }
                @Override public void onReady(BotHostProcess p, JSONObject ready) { }
                @Override public void onNativeFrame(BotHostProcess p, JSONObject frame) { }
                @Override public void onCenterEvent(BotHostProcess p, String event) { hostEvents.incrementAndGet(); }
                @Override public void onExit(BotHostProcess p, int exitCode, boolean graceful) { }
            });
            JSONObject connection = new JSONObject().put("type", "schedule_connection");
            hostProcess.handleMessageForTest(connection.put("online", false));
            hostProcess.handleMessageForTest(hostReady);
            hostProcess.handleMessageForTest(connection.put("online", "false"));
            hostProcess.handleMessageForTest(connection.put("online", false));
            hostProcess.handleMessageForTest(connection.put("online", true));
            assertEquals(Arrays.asList(false, true), scheduleConnections);
            hostProcess.handleMessageForTest(tasksEvent);
            hostProcess.handleMessageForTest(dirEvent);
            hostProcess.handleMessageForTest(capsEvent);
            assertEquals(0, hostEvents.get());
            assertFalse(hostProcess.isClosedForTest());

            // BotHostUiBridgeService.notifyCenterChange is a safe no-op when no UI service is active.
            BotHostUiBridgeService.notifyCenterChange(null);
            BotHostUiBridgeService.notifyCenterChange("");
            BotHostUiBridgeService.notifyCenterChange("tasks-changed");
            assertNull("notifyCenterChange must never cold-start services",
                    Shadows.shadowOf(app).getNextStartedService());
        } finally {
            shutdownClientControl(hostClient);
            shutdownClientControl(legacy3ArgClient);
            shutdownClientControl(legacy4ArgClient);
        }
    }
}
