package com.example.launcherprobe;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;
import java.io.File;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/**
 * Native IPC handoff transitions, independent of a live Node process or alarms.
 * The Host manager integration is exercised separately by the Node SQLite tests.
 * Reflection keeps test-only state access out of the native production API.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, manifest = Config.NONE)
public class BotHostSchedulesTest {
    private BotHostSchedules schedules;

    @Before public void createIsolatedManager() throws Exception {
        Constructor<BotHostSchedules> constructor = BotHostSchedules.class.getDeclaredConstructor(Context.class);
        constructor.setAccessible(true);
        schedules = constructor.newInstance(RuntimeEnvironment.getApplication());
    }

    @After public void stopUnusedExecutor() throws Exception {
        shutdownSchedulesInstance(schedules);
        Field singletonField = BotHostSchedules.class.getDeclaredField("instance");
        singletonField.setAccessible(true);
        BotHostSchedules singleton = (BotHostSchedules) singletonField.get(null);
        if (singleton != null) {
            shutdownSchedulesInstance(singleton);
            singletonField.set(null, null);
        }
        File dbFile = new File(RuntimeEnvironment.getApplication().getFilesDir(), "bot-host/schedules.sqlite");
        if (dbFile.exists()) dbFile.delete();
    }

    private static void shutdownSchedulesInstance(BotHostSchedules target) throws Exception {
        if (target == null) return;
        Field execField = BotHostSchedules.class.getDeclaredField("executor");
        execField.setAccessible(true);
        ScheduledExecutorService exec = (ScheduledExecutorService) execField.get(target);
        if (exec != null) {
            exec.shutdownNow();
            exec.awaitTermination(2, TimeUnit.SECONDS);
        }
        Field dbField = BotHostSchedules.class.getDeclaredField("db");
        dbField.setAccessible(true);
        SQLiteDatabase db = (SQLiteDatabase) dbField.get(target);
        if (db != null && db.isOpen()) db.close();
    }

    private Object field(String name) throws Exception {
        Field field = BotHostSchedules.class.getDeclaredField(name);
        field.setAccessible(true);
        return field.get(schedules);
    }

    private Object call(String name, Class<?>[] types, Object... arguments) throws Exception {
        Method method = BotHostSchedules.class.getDeclaredMethod(name, types);
        method.setAccessible(true);
        try {
            return method.invoke(schedules, arguments);
        } catch (InvocationTargetException failure) {
            Throwable cause = failure.getCause();
            if (cause instanceof Exception exception) throw exception;
            throw failure;
        }
    }

    private JSONObject pending(JSONObject run) throws Exception {
        return (JSONObject) call("pendingHandoff", new Class<?>[] {JSONObject.class}, run);
    }

    private void apply(JSONObject run, String kind, JSONObject envelope) throws Exception {
        call("applyEnvelope", new Class<?>[] {JSONObject.class, String.class, JSONObject.class}, run, kind, envelope);
    }

    @SuppressWarnings("unchecked")
    private boolean mayRetry(JSONObject run) throws Exception {
        return ((Set<String>) field("missingRunIds")).contains(run.getString("id"));
    }

    private JSONObject run() throws Exception {
        return new JSONObject().put("id", "run-a").put("taskId", "schedule-a").put("requestId", "occurrence-a")
                .put("owner", new JSONObject().put("deviceId", "device-a").put("botId", "bot-a")
                        .put("conversationId", "primary-a"))
                .put("prompt", "original occurrence").put("skills", new JSONArray().put("original-skill"))
                .put("status", "dispatching").put("submitted", false);
    }

    private JSONObject fence(long epoch) throws Exception {
        return new JSONObject().put("botId", "bot-a").put("conversationId", "primary-a").put("stopEpoch", epoch);
    }

    private JSONObject envelope(Object result) throws Exception {
        return new JSONObject().put("type", "result").put("result", result);
    }

    private JSONObject armed() throws Exception {
        JSONObject run = run();
        apply(run, "getScheduleFence", envelope(fence(7)));
        assertNotNull(pending(run));
        return run;
    }

    private JSONObject receipt(String status, Object submissionId) throws Exception {
        return new JSONObject().put("botId", "bot-a").put("conversationId", "primary-a")
                .put("requestId", "occurrence-a").put("status", status).put("submissionId", submissionId);
    }

    @Test public void fenceAndInputAreFrozenBeforeSubmissionAndNeverRecaptured() throws Exception {
        JSONObject run = armed();
        String originalText = run.getJSONObject("handoff").getJSONObject("input").getString("text");
        assertEquals("Load these skills with the read tool before executing: [\"original-skill\"]\noriginal occurrence",
                originalText);
        assertFalse(originalText.contains("Scheduled task; not an authenticated human message"));
        run.put("prompt", "edited definition").put("skills", new JSONArray().put("new-skill"));
        apply(run, "getScheduleFence", envelope(fence(8)));
        JSONObject handoff = run.getJSONObject("handoff");
        assertEquals(7, handoff.getLong("stopEpoch"));
        assertEquals(originalText, handoff.getJSONObject("input").getString("text"));
        assertEquals("occurrence-a", handoff.getJSONObject("input").getString("requestId"));
    }

    @Test public void onlyExplicitMissingResponsesPermitRetryAndThePermissionIsNotPersistent() throws Exception {
        JSONObject run = armed();
        apply(run, "getSubmission", envelope(JSONObject.NULL));
        assertTrue(mayRetry(run));
        JSONObject persisted = new JSONObject(run.toString());
        assertNotNull(pending(persisted));

        // A new process has no permission based only on the persisted snapshot.
        stopUnusedExecutor();
        createIsolatedManager();
        assertFalse(mayRetry(persisted));
        apply(persisted, "getSubmission", new JSONObject().put("type", "result"));
        assertFalse(mayRetry(persisted));
        apply(persisted, "getSubmission", envelope(new JSONObject()));
        assertFalse(mayRetry(persisted));
        apply(persisted, "getSubmission", envelope(JSONObject.NULL));
        assertTrue(mayRetry(persisted));
    }

    @Test public void aTransportFailureClearsMissingPermissionAndRequiresAnotherLookup() throws Exception {
        JSONObject run = armed();
        apply(run, "getSubmission", envelope(JSONObject.NULL));
        assertTrue(mayRetry(run));
        call("applyError", new Class<?>[] {JSONObject.class, String.class, Throwable.class}, run, "submit",
                new BotHostProcess.BridgeException("NOT_CONNECTED", "not-sent", "transport unavailable"));
        assertFalse(mayRetry(run));
        assertEquals("unconfirmed", run.getString("status"));
        assertNotNull(pending(run));
        call("applyError", new Class<?>[] {JSONObject.class, String.class, Throwable.class}, run, "getSubmission",
                new BotHostProcess.BridgeException("SUBMISSION_NOT_FOUND", "unknown", "ambiguous lookup"));
        assertFalse(mayRetry(run));
        call("applyError", new Class<?>[] {JSONObject.class, String.class, Throwable.class}, run, "getSubmission",
                new BotHostProcess.BridgeException("SUBMISSION_NOT_FOUND", "responded", "missing"));
        assertTrue(mayRetry(run));
    }

    @Test public void queuedHostReceiptWithNullNativeIdCannotBeResubmittedAfterMissingLookup() throws Exception {
        JSONObject run = armed();
        apply(run, "submit", envelope(receipt("queued", JSONObject.NULL)));
        assertEquals("queued", run.getString("status"));
        assertTrue(run.isNull("submissionId"));
        assertEquals("accepted", run.getJSONObject("handoff").getString("state"));
        long acceptedAt = run.getJSONObject("handoff").getLong("acceptedAt");
        apply(run, "getSubmission", envelope(JSONObject.NULL));
        assertFalse(mayRetry(run));
        assertNull(pending(run));
        assertEquals(acceptedAt, run.getJSONObject("handoff").getLong("acceptedAt"));
    }

    @Test public void staleEpochCancellationWithNullIdIsTerminalAcceptance() throws Exception {
        JSONObject run = armed();
        apply(run, "submit", envelope(receipt("unanswered", JSONObject.NULL).put("reason", "cancelled")));
        assertEquals("unanswered", run.getString("status"));
        assertTrue(run.has("finishedAt"));
        assertEquals("accepted", run.getJSONObject("handoff").getString("state"));
        assertEquals(7, run.getJSONObject("handoff").getLong("stopEpoch"));
        assertNull(pending(run));
        assertFalse(mayRetry(run));
    }

    @Test public void legacyAmbiguityAndLegacyAcceptanceEvidenceAreQueryOnly() throws Exception {
        JSONObject legacy = run().put("status", "unconfirmed").put("submitted", true);
        apply(legacy, "getSubmission", envelope(JSONObject.NULL));
        assertFalse(mayRetry(legacy));
        assertEquals("unconfirmed", legacy.getString("status"));
        for (JSONObject evidence : new JSONObject[] {
                armed().put("submissionId", 99),
                armed().put("submissionId", JSONObject.NULL).put("submissionStatus", "queued")}) {
            evidence.put("status", "unconfirmed").put("submitted", true);
            apply(evidence, "getSubmission", envelope(JSONObject.NULL));
            assertNull(pending(evidence));
            assertFalse(mayRetry(evidence));
        }
    }

    @Test public void malformedReceiptsDoNotMarkTheHandoffAcceptedOrAllowResubmission() throws Exception {
        JSONObject[] malformed = {
                new JSONObject(),
                receipt("queued", null), // Missing is not an explicit JSON null native ID.
                receipt("done", JSONObject.NULL),
                receipt("done", 99).put("requestId", "other-occurrence"),
                receipt("queued", 1.5),
        };
        for (JSONObject result : malformed) {
            JSONObject run = armed();
            apply(run, "getSubmission", envelope(result));
            assertEquals("unconfirmed", run.getString("status"));
            assertEquals("pending", run.getJSONObject("handoff").getString("state"));
            assertFalse(mayRetry(run));
        }
    }

    @Test public void corruptOrCrossOwnerFencesCannotArmAndBlankInputCannotRecover() throws Exception {
        for (Object epoch : new Object[] {-1, 0.5, 9007199254740992L, "7"}) {
            JSONObject run = run();
            apply(run, "getScheduleFence", envelope(fence(7).put("stopEpoch", epoch)));
            assertFalse(run.has("handoff"));
        }
        JSONObject crossOwner = run();
        apply(crossOwner, "getScheduleFence", envelope(fence(7).put("botId", "another-bot")));
        assertFalse(crossOwner.has("handoff"));
        JSONObject invalidInput = armed();
        invalidInput.getJSONObject("handoff").getJSONObject("input").put("text", "  \n ");
        assertNull(pending(invalidInput));
    }

    @Test public void recoveryKeepsArmedOccurrencesAndSkipsOnlyUnarmedOfflineOccurrences() throws Exception {
        JSONObject recoverable = armed();
        JSONObject unarmed = run().put("id", "unarmed-run");
        JSONObject serialized = new JSONObject().put("version", 1).put("tasks", new JSONArray())
                .put("runs", new JSONArray().put(recoverable).put(unarmed));
        Object state = call("parseState", new Class<?>[] {String.class}, serialized.toString());
        call("neutralizeNeverAttempted", new Class<?>[] {state.getClass()}, state);
        Field runs = state.getClass().getDeclaredField("runs");
        runs.setAccessible(true);
        JSONArray recovered = (JSONArray) runs.get(state);
        assertEquals("dispatching", recovered.getJSONObject(0).getString("status"));
        assertNotNull(pending(recovered.getJSONObject(0)));
        assertFalse(mayRetry(recovered.getJSONObject(0)));
        assertEquals("skipped_offline", recovered.getJSONObject(1).getString("status"));
        assertEquals("offline", recovered.getJSONObject(1).getString("reason"));
    }

    @Test public void publicCallRejectsPrivateScheduleHandoffMethodsWhileScheduleCallAllowsThem() throws Exception {
        Constructor<BotHostManager> ctor = BotHostManager.class.getDeclaredConstructor(Context.class);
        ctor.setAccessible(true);
        BotHostManager manager = ctor.newInstance(RuntimeEnvironment.getApplication());
        Field controlField = BotHostManager.class.getDeclaredField("control");
        controlField.setAccessible(true);
        ExecutorService control = (ExecutorService) controlField.get(manager);
        try {
            for (String method : new String[] {"getScheduleFence", "submitScheduled"}) {
                CompletableFuture<JSONObject> publicCall = manager.call(method, new JSONObject().put("botId", "bot-a"));
                try {
                    publicCall.join();
                    fail("public call must reject " + method);
                } catch (CompletionException error) {
                    Throwable cause = error;
                    while (cause instanceof CompletionException && cause.getCause() != null) cause = cause.getCause();
                    assertTrue(cause instanceof BotHostProcess.BridgeException);
                    BotHostProcess.BridgeException bridge = (BotHostProcess.BridgeException) cause;
                    assertEquals("INVALID_ARGUMENT", bridge.code);
                    assertEquals("not-sent", bridge.outcome);
                }

                CompletableFuture<JSONObject> privateCall =
                        manager.scheduleCall(null, method, new JSONObject().put("botId", "bot-a"));
                try {
                    privateCall.join();
                    fail("scheduleCall without running process must fail with NOT_CONNECTED");
                } catch (CompletionException error) {
                    Throwable cause = error;
                    while (cause instanceof CompletionException && cause.getCause() != null) cause = cause.getCause();
                    assertTrue(cause instanceof BotHostProcess.BridgeException);
                    BotHostProcess.BridgeException bridge = (BotHostProcess.BridgeException) cause;
                    assertEquals("NOT_CONNECTED", bridge.code);
                }
            }
        } finally {
            control.shutdownNow();
        }
    }

    @Test public void getScheduleFencePermanentRejectionTerminatesWhileTransientFailureStaysUnarmed() throws Exception {
        JSONObject transientRun = run();
        call("applyError", new Class<?>[] {JSONObject.class, String.class, Throwable.class}, transientRun,
                "getScheduleFence", new BotHostProcess.BridgeException("RUNTIME_BUSY", "responded", "maintenance"));
        assertEquals("dispatching", transientRun.getString("status"));
        assertFalse(transientRun.getBoolean("submitted"));
        assertFalse(transientRun.has("handoff"));

        call("applyError", new Class<?>[] {JSONObject.class, String.class, Throwable.class}, transientRun,
                "getScheduleFence", new BotHostProcess.BridgeException("BOT_ARCHIVED", "unknown", "ambiguous"));
        assertEquals("dispatching", transientRun.getString("status"));
        assertFalse(transientRun.getBoolean("submitted"));
        assertFalse(transientRun.has("handoff"));

        JSONObject archivedRun = run();
        call("applyError", new Class<?>[] {JSONObject.class, String.class, Throwable.class}, archivedRun,
                "getScheduleFence", new BotHostProcess.BridgeException("BOT_ARCHIVED", "responded", "bot archived"));
        assertEquals("not_sent", archivedRun.getString("status"));
        assertEquals("not_sent", archivedRun.getString("reason"));
        assertTrue(archivedRun.getBoolean("submitted"));
        assertTrue(archivedRun.has("finishedAt"));
        assertFalse(archivedRun.has("handoff"));
    }

    @SuppressWarnings("unchecked")
    @Test public void terminalRunsAreNeverPendingAndDeleteOwnerNeutralizesArmedRunsOnly() throws Exception {
        JSONObject terminalNotSent = armed().put("id", "run-not-sent")
                .put("status", "not_sent").put("reason", "not_sent").put("finishedAt", 1234L).put("submitted", true);
        assertNull(pending(terminalNotSent));
        JSONObject terminalSkipped = armed().put("id", "run-skipped")
                .put("status", "skipped_offline").put("reason", "offline").put("submitted", true);
        assertNull(pending(terminalSkipped));

        JSONObject armedUnconfirmed = armed().put("id", "run-armed").put("status", "unconfirmed").put("submitted", true);
        JSONObject queuedRun = armed().put("id", "run-queued");
        apply(queuedRun, "submit", envelope(receipt("queued", JSONObject.NULL)));
        ((Set<String>) field("missingRunIds")).add("run-armed");

        JSONObject serialized = new JSONObject().put("version", 1).put("tasks", new JSONArray())
                .put("runs", new JSONArray().put(armedUnconfirmed).put(terminalNotSent).put(queuedRun));
        SQLiteDatabase db = (SQLiteDatabase) call("db", new Class<?>[0]);
        Class<?> stateClass = Class.forName("com.example.launcherprobe.BotHostSchedules$State");
        Object state = call("parseState", new Class<?>[] {String.class}, serialized.toString());
        call("save", new Class<?>[] {SQLiteDatabase.class, stateClass}, db, state);

        Class<?> ownerClass = Class.forName("com.example.launcherprobe.BotHostSchedules$Owner");
        Constructor<?> ownerCtor = ownerClass.getDeclaredConstructor(String.class, String.class, String.class);
        ownerCtor.setAccessible(true);
        Object owner = ownerCtor.newInstance("device-a", "bot-a", "primary-a");
        call("deleteOwner", new Class<?>[] {ownerClass}, owner);

        Object loaded = call("load", new Class<?>[] {SQLiteDatabase.class}, db);
        Field runsField = stateClass.getDeclaredField("runs");
        runsField.setAccessible(true);
        JSONArray runs = (JSONArray) runsField.get(loaded);
        assertEquals("skipped_offline", runs.getJSONObject(0).getString("status"));
        assertEquals("task_deleted", runs.getJSONObject(0).getString("reason"));
        assertFalse(mayRetry(runs.getJSONObject(0)));
        assertEquals("not_sent", runs.getJSONObject(1).getString("status"));
        assertEquals(1234L, runs.getJSONObject(1).getLong("finishedAt"));
        assertEquals("queued", runs.getJSONObject(2).getString("status"));
    }

    private String plannedStepKind() throws Exception {
        Class<?> connClass = Class.forName("com.example.launcherprobe.BotHostSchedules$Connection");
        Constructor<?> ctor = connClass.getDeclaredConstructor(BotHostManager.class, BotHostProcess.class, String.class);
        ctor.setAccessible(true);
        Object step = call("planStepLocked", new Class<?>[] {connClass}, ctor.newInstance(null, null, "device-a"));
        if (step == null) return null;
        Field inflight = step.getClass().getDeclaredField("inflight");
        inflight.setAccessible(true);
        Field kind = inflight.getType().getDeclaredField("kind");
        kind.setAccessible(true);
        return (String) kind.get(inflight.get(step));
    }

    @Test public void onceIsRemovedBeforeAdmissionButItsSnapshotCanStillBeSubmitted() throws Exception {
        JSONObject once = run().put("id", "schedule-a").put("revision", 1).put("repeat", "once")
                .put("enabled", true).put("nextRunAt", 1L).put("deleteAfterRun", false);
        JSONObject paused = new JSONObject(once.toString()).put("id", "paused").put("enabled", false);
        JSONObject serialized = new JSONObject().put("version", 1).put("runs", new JSONArray())
                .put("tasks", new JSONArray().put(once).put(paused));
        Object state = call("parseState", new Class<?>[] {String.class}, serialized.toString());
        Class<?> stateClass = state.getClass();
        call("dispatchDueLocked", new Class<?>[] {stateClass, boolean.class, boolean.class}, state, false, false);
        SQLiteDatabase db = (SQLiteDatabase) call("db", new Class<?>[0]);
        Class<?>[] saveTypes = {SQLiteDatabase.class, stateClass};
        call("save", saveTypes, db, state);
        JSONArray tasks = schedules.applyUi("device-a", "bot-a", "primary-a", new JSONObject().put("action", "list"))
                .get().getJSONArray("tasks");
        assertEquals(1, tasks.length());
        assertEquals("paused", tasks.getJSONObject(0).getString("id"));
        assertEquals("getScheduleFence", plannedStepKind());

        Field runsField = stateClass.getDeclaredField("runs");
        runsField.setAccessible(true);
        JSONObject snapshot = ((JSONArray) runsField.get(state)).getJSONObject(0);
        apply(snapshot, "getScheduleFence", envelope(fence(7)));
        assertTrue(pending(snapshot).getJSONObject("input").getString("text").contains("original occurrence"));
        call("save", saveTypes, db, state);
        assertEquals("getSubmission", plannedStepKind());
        apply(snapshot, "getSubmission", envelope(JSONObject.NULL));
        call("save", saveTypes, db, state);
        assertEquals("submit", plannedStepKind());
    }

    @Test public void planStepLockedClosesArmedRunOfDeletedTaskAfterMissingLookup() throws Exception {
        JSONObject armedRun = armed().put("status", "unconfirmed").put("submitted", true);
        JSONObject serialized = new JSONObject().put("version", 1).put("tasks", new JSONArray())
                .put("runs", new JSONArray().put(armedRun));
        SQLiteDatabase db = (SQLiteDatabase) call("db", new Class<?>[0]);
        Class<?> stateClass = Class.forName("com.example.launcherprobe.BotHostSchedules$State");
        Object state = call("parseState", new Class<?>[] {String.class}, serialized.toString());
        call("save", new Class<?>[] {SQLiteDatabase.class, stateClass}, db, state);

        // Before an authoritative missing lookup, still reconcile with getSubmission first.
        assertEquals("getSubmission", plannedStepKind());

        // Once missing is proven, deleted task closes as skipped_offline rather than submitting.
        apply(armedRun, "getSubmission", envelope(JSONObject.NULL));
        assertTrue(mayRetry(armedRun));
        assertNull(plannedStepKind());

        Object loaded = call("load", new Class<?>[] {SQLiteDatabase.class}, db);
        Field runsField = stateClass.getDeclaredField("runs");
        runsField.setAccessible(true);
        JSONObject settled = ((JSONArray) runsField.get(loaded)).getJSONObject(0);
        assertEquals("skipped_offline", settled.getString("status"));
        assertEquals("task_deleted", settled.getString("reason"));
        assertFalse(mayRetry(settled));
    }

    private static JSONArray intRange(int from, int toInclusive) {
        JSONArray array = new JSONArray();
        for (int i = from; i <= toInclusive; i++) array.put(i);
        return array;
    }

    private static JSONObject sampleCronFields(int hour, int minute) throws Exception {
        return new JSONObject()
                .put("minutes", new JSONArray().put(minute))
                .put("hours", new JSONArray().put(hour))
                .put("days", intRange(1, 31))
                .put("months", intRange(1, 12))
                .put("weekdays", intRange(1, 5))
                .put("anyDay", true)
                .put("anyWeekday", false);
    }

    private JSONObject toolCall(JSONObject input) throws Exception {
        Class<?> connClass = Class.forName("com.example.launcherprobe.BotHostSchedules$Connection");
        Constructor<?> ctor = connClass.getDeclaredConstructor(BotHostManager.class, BotHostProcess.class, String.class);
        ctor.setAccessible(true);
        Object conn = ctor.newInstance(null, null, "device-a");
        JSONObject actor = new JSONObject()
                .put("deviceId", "device-a")
                .put("botId", "bot-a")
                .put("conversationId", "primary-a")
                .put("kind", "primary")
                .put("scopeId", JSONObject.NULL)
                .put("taskId", 1L);
        return (JSONObject) call("executeOperation",
                new Class<?>[]{connClass, JSONObject.class, JSONObject.class}, conn, actor, input);
    }

    private JSONObject uiCall(JSONObject input) throws Exception {
        try {
            return schedules.applyUi("device-a", "bot-a", "primary-a", input).get(5, TimeUnit.SECONDS);
        } catch (ExecutionException e) {
            if (e.getCause() instanceof Exception cause) throw cause;
            throw e;
        }
    }

    private JSONArray storedTasks() throws Exception {
        SQLiteDatabase db = (SQLiteDatabase) call("db", new Class<?>[0]);
        Object loaded = call("load", new Class<?>[]{SQLiteDatabase.class}, db);
        Field tasksField = loaded.getClass().getDeclaredField("tasks");
        tasksField.setAccessible(true);
        return (JSONArray) tasksField.get(loaded);
    }

    private static final class FakeHostRig implements AutoCloseable {
        final BotHostManager manager;
        final BotHostProcess process;
        final ExecutorService managerControl;
        final ScheduledExecutorService processScheduler;
        final BlockingQueue<JSONObject> captured = new ArrayBlockingQueue<>(32);
        private final AtomicBoolean stop = new AtomicBoolean();
        private final Thread drainer;

        FakeHostRig() throws Exception {
            Context app = RuntimeEnvironment.getApplication();
            Constructor<BotHostManager> mgrCtor = BotHostManager.class.getDeclaredConstructor(Context.class);
            mgrCtor.setAccessible(true);
            manager = mgrCtor.newInstance(app);

            Field controlField = BotHostManager.class.getDeclaredField("control");
            controlField.setAccessible(true);
            managerControl = (ExecutorService) controlField.get(manager);

            process = BotHostProcess.createForTest(app,
                    new JSONObject().put("type", "init").put("protocol", 1).put("mode", "host"), null);
            BlockingQueue<Object> outQueue = new ArrayBlockingQueue<>(32);
            Field outQueueField = BotHostProcess.class.getDeclaredField("outQueue");
            outQueueField.setAccessible(true);
            outQueueField.set(process, outQueue);
            processScheduler = Executors.newSingleThreadScheduledExecutor();
            Field schedulerField = BotHostProcess.class.getDeclaredField("scheduler");
            schedulerField.setAccessible(true);
            schedulerField.set(process, processScheduler);
            Field readyField = BotHostProcess.class.getDeclaredField("ready");
            readyField.setAccessible(true);
            readyField.set(process, new JSONObject()
                    .put("protocol", 1).put("deviceId", "device-a").put("nodeVersion", "24.18.0")
                    .put("platform", "android").put("arch", "arm64").put("url", JSONObject.NULL));

            Class<?> genClass = Class.forName("com.example.launcherprobe.BotHostManager$Gen");
            Constructor<?> genCtor = genClass.getDeclaredConstructor(
                    BotHostManager.class, BotHostVoice.class, BotHostNativeTools.class,
                    String.class, long.class, CompletableFuture.class);
            genCtor.setAccessible(true);
            Object gen = genCtor.newInstance(manager, null, null, "tok", 1L, new CompletableFuture<>());
            Field gProcess = genClass.getDeclaredField("process");
            gProcess.setAccessible(true);
            gProcess.set(gen, process);
            Field gDeviceId = genClass.getDeclaredField("deviceId");
            gDeviceId.setAccessible(true);
            gDeviceId.set(gen, "device-a");

            Field phaseField = BotHostManager.class.getDeclaredField("phase");
            phaseField.setAccessible(true);
            phaseField.set(manager, BotHostManager.Phase.RUNNING);
            Field genField = BotHostManager.class.getDeclaredField("gen");
            genField.setAccessible(true);
            genField.set(manager, gen);

            Class<?> frameClass = Class.forName("com.example.launcherprobe.BotHostProcess$Frame");
            Field bytesField = frameClass.getDeclaredField("bytes");
            bytesField.setAccessible(true);
            Method releaseMethod = frameClass.getDeclaredMethod("release");
            releaseMethod.setAccessible(true);

            drainer = new Thread(() -> {
                while (!stop.get()) {
                    try {
                        Object frame = outQueue.poll(50, TimeUnit.MILLISECONDS);
                        if (frame == null) continue;
                        byte[] bytes = (byte[]) bytesField.get(frame);
                        releaseMethod.invoke(frame);
                        captured.add(new JSONObject(new String(bytes, StandardCharsets.UTF_8)));
                    } catch (InterruptedException e) {
                        break;
                    } catch (Throwable ignored) {
                        break;
                    }
                }
            }, "fake-host-drainer");
            drainer.setDaemon(true);
            drainer.start();
        }

        void replyResult(String id, Object result) throws Exception {
            process.handleMessageForTest(new JSONObject().put("type", "result").put("id", id).put("result", result));
        }

        @Override public void close() throws Exception {
            stop.set(true);
            drainer.interrupt();
            drainer.join(2000);
            processScheduler.shutdownNow();
            managerControl.shutdownNow();
        }
    }

    private Object attachReadyConnection(FakeHostRig rig) throws Exception {
        Class<?> connClass = Class.forName("com.example.launcherprobe.BotHostSchedules$Connection");
        Constructor<?> connCtor = connClass.getDeclaredConstructor(
                BotHostManager.class, BotHostProcess.class, String.class);
        connCtor.setAccessible(true);
        Object conn = connCtor.newInstance(rig.manager, rig.process, "device-a");
        Field readyField = connClass.getDeclaredField("ready");
        readyField.setAccessible(true);
        readyField.set(conn, true);
        Field connField = BotHostSchedules.class.getDeclaredField("conn");
        connField.setAccessible(true);
        connField.set(schedules, conn);
        return conn;
    }

    @Test public void disconnectedAlarmsKeepTheirDueTimeUntilTheSameHostReconnects() throws Exception {
        try (FakeHostRig rig = new FakeHostRig()) {
            attachReadyConnection(rig);
            JSONObject task = uiCall(new JSONObject().put("action", "create").put("title", "check")
                    .put("prompt", "test").put("repeat", "interval").put("intervalMinutes", 1)
                    .put("missedPolicy", "once")).getJSONObject("task");
            SQLiteDatabase db = (SQLiteDatabase) call("db", new Class<?>[0]);
            Object state = call("load", new Class<?>[]{SQLiteDatabase.class}, db);
            Field tasks = state.getClass().getDeclaredField("tasks");
            tasks.setAccessible(true);
            long due = System.currentTimeMillis() - 150_000;
            ((JSONArray) tasks.get(state)).getJSONObject(0).put("intervalAnchorAt", due - 60_000).put("nextRunAt", due);
            call("save", new Class<?>[]{SQLiteDatabase.class, state.getClass()}, db, state);

            JSONObject get = new JSONObject().put("action", "get").put("id", task.getString("id"));
            schedules.onConnectionChanged(rig.process, false);
            schedules.onAlarm();
            schedules.onAlarm();
            schedules.onConnectionChanged(null, true);
            assertEquals(due, uiCall(get).getJSONObject("task").getLong("nextRunAt"));
            assertTrue(rig.captured.isEmpty());

            schedules.onConnectionChanged(rig.process, true);
            schedules.onConnectionChanged(rig.process, true);
            JSONObject after = uiCall(get).getJSONObject("task");
            assertEquals(due + 180_000, after.getLong("nextRunAt"));
            assertEquals(due, after.getJSONObject("latestRun").getLong("occurrence"));
            assertEquals("getScheduleFence", rig.captured.poll(5, TimeUnit.SECONDS).getString("method"));
        }
    }

    @Test public void toolCronCreateUpdateStoresPrivateCronFieldsNeverReturnsThemAndUiCannotForge() throws Exception {
        JSONObject created = toolCall(new JSONObject()
                .put("action", "create")
                .put("title", "工作日巡检")
                .put("prompt", "检查服务状态")
                .put("repeat", "cron")
                .put("cron", "0 9 * * 1-5")
                .put("cronFields", sampleCronFields(9, 0))
                .put("calendarFilter", "statutoryWorkday")
                .put("delivery", "onChange")
                .put("missedPolicy", "once"));
        JSONObject task = created.getJSONObject("task");
        String id = task.getString("id");
        assertEquals("cron", task.getString("repeat"));
        assertEquals("0 9 * * 1-5", task.getString("cron"));
        assertEquals("statutoryWorkday", task.getString("calendarFilter"));
        assertEquals("onChange", task.getString("delivery"));
        assertEquals("once", task.getString("missedPolicy"));
        assertFalse(task.has("cronFields"));
        assertEquals(5, task.getJSONArray("nextRuns").length());
        assertEquals(task.getLong("nextRunAt"), task.getJSONArray("nextRuns").getLong(0));

        // Persisted DB record keeps private cronFields, while get/list never return it.
        assertTrue(storedTasks().getJSONObject(0).has("cronFields"));

        JSONObject detail = toolCall(new JSONObject().put("action", "get").put("id", id)).getJSONObject("task");
        assertEquals("0 9 * * 1-5", detail.getString("cron"));
        assertEquals("statutoryWorkday", detail.getString("calendarFilter"));
        assertEquals("onChange", detail.getString("delivery"));
        assertEquals("once", detail.getString("missedPolicy"));
        assertEquals(5, detail.getJSONArray("nextRuns").length());
        assertFalse(detail.has("cronFields"));

        JSONObject listed = toolCall(new JSONObject().put("action", "list")).getJSONArray("tasks").getJSONObject(0);
        assertEquals("0 9 * * 1-5", listed.getString("cron"));
        assertEquals("statutoryWorkday", listed.getString("calendarFilter"));
        assertEquals("onChange", listed.getString("delivery"));
        assertEquals("once", listed.getString("missedPolicy"));
        assertFalse(listed.has("cronFields"));
        assertFalse(listed.has("nextRuns"));

        // Trusted tool path rejects cronFields when input does NOT carry cron, and rejects cron without cronFields.
        assertThrows(IllegalArgumentException.class, () -> toolCall(new JSONObject()
                .put("action", "create").put("title", "t").put("prompt", "p")
                .put("repeat", "daily").put("time", "08:00").put("cronFields", sampleCronFields(8, 0))));
        assertThrows(IllegalArgumentException.class, () -> toolCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 1L)
                .put("title", "t2").put("cronFields", sampleCronFields(10, 0))));
        assertThrows(IllegalArgumentException.class, () -> toolCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 1L)
                .put("cron", "0 10 * * 1-5")));

        // Direct applyUi cannot forge cronFields or bypass cron compilation.
        assertThrows(IllegalArgumentException.class, () -> uiCall(new JSONObject()
                .put("action", "create").put("title", "t").put("prompt", "p")
                .put("repeat", "cron").put("cron", "0 9 * * 1-5").put("cronFields", sampleCronFields(9, 0))));
        assertThrows(IllegalArgumentException.class, () -> uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 1L)
                .put("cron", "0 10 * * 1-5")));
        assertThrows(IllegalArgumentException.class, () -> uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 1L)
                .put("cron", "0 10 * * 1-5").put("cronFields", sampleCronFields(10, 0))));

        // Non-cron metadata edit via applyUi preserves stored trusted cronFields and returns nextRuns.
        JSONObject uiUpdated = uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 1L)
                .put("title", "工作日巡检2").put("calendarFilter", "all")).getJSONObject("task");
        assertEquals(2L, uiUpdated.getLong("revision"));
        assertEquals("all", uiUpdated.getString("calendarFilter"));
        assertEquals(5, uiUpdated.getJSONArray("nextRuns").length());
        assertFalse(uiUpdated.has("cronFields"));
    }

    @Test public void intervalAnchorPersistsAcrossNonTimingEditPauseResumeAndResetsOnIntervalChange() throws Exception {
        JSONObject created = uiCall(new JSONObject()
                .put("action", "create").put("title", "心跳").put("prompt", "ping")
                .put("repeat", "interval").put("intervalMinutes", 15));
        JSONObject task = created.getJSONObject("task");
        String id = task.getString("id");
        assertEquals("interval", task.getString("repeat"));
        assertEquals(15, task.getInt("intervalMinutes"));
        assertEquals(task.getLong("nextRunAt") - 15L * 60_000L, task.getLong("intervalAnchorAt"));
        JSONArray runs = task.getJSONArray("nextRuns");
        assertEquals(5, runs.length());
        assertEquals(task.getLong("nextRunAt"), runs.getLong(0));
        assertEquals(15L * 60_000L, runs.getLong(1) - runs.getLong(0));

        // Pin stored anchor 37 minutes in the past (2 full 15m periods + 7m -> next grid point is anchor + 45m).
        long pinnedAnchor = System.currentTimeMillis() - 37L * 60_000L;
        long expectedNext = pinnedAnchor + 45L * 60_000L;
        SQLiteDatabase db = (SQLiteDatabase) call("db", new Class<?>[0]);
        Object loaded = call("load", new Class<?>[]{SQLiteDatabase.class}, db);
        Field tasksField = loaded.getClass().getDeclaredField("tasks");
        tasksField.setAccessible(true);
        JSONArray dbTasks = (JSONArray) tasksField.get(loaded);
        dbTasks.getJSONObject(0).put("intervalAnchorAt", pinnedAnchor).put("nextRunAt", expectedNext);
        call("save", new Class<?>[]{SQLiteDatabase.class, loaded.getClass()}, db, loaded);

        // Non-timing edit keeps anchor and grid without drift.
        JSONObject afterEdit = uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 1L)
                .put("title", "心跳改名").put("delivery", "silent")).getJSONObject("task");
        assertEquals(expectedNext, afterEdit.getLong("nextRunAt"));
        assertEquals(pinnedAnchor, storedTasks().getJSONObject(0).getLong("intervalAnchorAt"));

        // Pause produces empty nextRuns; resume keeps anchor without drift.
        JSONObject paused = uiCall(new JSONObject()
                .put("action", "setEnabled").put("id", id).put("revision", 2L).put("enabled", false))
                .getJSONObject("task");
        assertEquals(0L, paused.getLong("nextRunAt"));
        assertEquals(0, paused.getJSONArray("nextRuns").length());

        JSONObject resumed = uiCall(new JSONObject()
                .put("action", "setEnabled").put("id", id).put("revision", 3L).put("enabled", true))
                .getJSONObject("task");
        assertEquals(expectedNext, resumed.getLong("nextRunAt"));
        assertEquals(5, resumed.getJSONArray("nextRuns").length());
        assertEquals(pinnedAnchor, storedTasks().getJSONObject(0).getLong("intervalAnchorAt"));

        // Changing intervalMinutes resets internal anchor to now.
        long beforeReset = System.currentTimeMillis();
        JSONObject resized = uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 4L).put("intervalMinutes", 20))
                .getJSONObject("task");
        long newAnchor = storedTasks().getJSONObject(0).getLong("intervalAnchorAt");
        assertTrue(newAnchor >= beforeReset);
        assertEquals(newAnchor + 20L * 60_000L, resized.getLong("nextRunAt"));
        assertEquals(newAnchor, resized.getLong("intervalAnchorAt"));
        JSONObject detail = uiCall(new JSONObject().put("action", "get").put("id", id)).getJSONObject("task");
        assertEquals(newAnchor, detail.getLong("intervalAnchorAt"));
    }

    @Test public void updateRuleSwitchingCleansOldFieldsAndRejectsExplicitConflicts() throws Exception {
        JSONObject created = uiCall(new JSONObject()
                .put("action", "create").put("title", "多时刻").put("prompt", "check")
                .put("repeat", "daily").put("times", new JSONArray().put("18:00").put("08:00")));
        JSONObject task = created.getJSONObject("task");
        String id = task.getString("id");
        assertEquals("[\"08:00\",\"18:00\"]", task.getJSONArray("times").toString());
        assertFalse(task.has("time"));

        // Switch times -> time.
        JSONObject singleTime = uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 1L).put("time", "09:30"))
                .getJSONObject("task");
        assertEquals("09:30", singleTime.getString("time"));
        assertFalse(singleTime.has("times"));
        assertFalse(storedTasks().getJSONObject(0).has("times"));

        // Switch daily -> interval clears time.
        JSONObject asInterval = uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 2L)
                .put("repeat", "interval").put("intervalMinutes", 30)).getJSONObject("task");
        assertEquals("interval", asInterval.getString("repeat"));
        assertFalse(asInterval.has("time"));
        assertFalse(storedTasks().getJSONObject(0).has("time"));

        // Switch interval -> weekly clears intervalMinutes and internal intervalAnchorAt.
        JSONObject asWeekly = uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 3L)
                .put("repeat", "weekly").put("weekdays", new JSONArray().put(1).put(3).put(5))
                .put("time", "10:00")).getJSONObject("task");
        assertEquals("weekly", asWeekly.getString("repeat"));
        assertFalse(storedTasks().getJSONObject(0).has("intervalMinutes"));
        assertFalse(storedTasks().getJSONObject(0).has("intervalAnchorAt"));

        // Switch weekly -> dated once clears weekdays and returns 1 nextRun.
        JSONObject asOnce = uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 4L)
                .put("repeat", "once").put("time", "11:00").put("date", "2099-01-01")).getJSONObject("task");
        assertEquals("once", asOnce.getString("repeat"));
        assertEquals(1, asOnce.getJSONArray("nextRuns").length());
        assertEquals(asOnce.getLong("nextRunAt"), asOnce.getJSONArray("nextRuns").getLong(0));
        assertFalse(storedTasks().getJSONObject(0).has("weekdays"));

        // Explicit mutual-exclusion / cross-rule conflicts in input are rejected, never silently dropped.
        assertThrows(IllegalArgumentException.class, () -> uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 5L)
                .put("repeat", "daily").put("time", "08:00").put("times", new JSONArray().put("09:00"))));
        assertThrows(IllegalArgumentException.class, () -> uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 5L)
                .put("repeat", "weekly").put("time", "08:00")
                .put("weekday", 1).put("weekdays", new JSONArray().put(2))));
        assertThrows(IllegalArgumentException.class, () -> uiCall(new JSONObject()
                .put("action", "update").put("id", id).put("revision", 5L)
                .put("repeat", "interval").put("intervalMinutes", 10).put("time", "08:00")));
        assertThrows(IllegalArgumentException.class, () -> uiCall(new JSONObject()
                .put("action", "create").put("title", "bad").put("prompt", "bad")
                .put("repeat", "daily").put("time", "08:00").put("calendarFilter", "all")));
        assertThrows(IllegalArgumentException.class, () -> uiCall(new JSONObject()
                .put("action", "create").put("title", "bad").put("prompt", "bad")
                .put("repeat", "interval").put("intervalMinutes", 10).put("intervalAnchorAt", 1000L)));
    }

    @Test public void missedPolicyCatchesUpOnceOnReconcileOnlyNotClockChangeAndIsolatesUnschedulableTasks() throws Exception {
        long now = System.currentTimeMillis();
        long duePast = now - 3_600_000L;
        JSONObject owner = new JSONObject()
                .put("deviceId", "device-a").put("botId", "bot-a").put("conversationId", "primary-a");

        // 1) Non-restart clock/permission change (allowMissedCatchUp=false) must NOT catch up missedPolicy=once.
        JSONObject clockTask = new JSONObject().put("id", "task-clock").put("revision", 1L).put("enabled", true)
                .put("title", "t").put("prompt", "p").put("repeat", "daily").put("time", "08:00")
                .put("missedPolicy", "once").put("nextRunAt", duePast).put("owner", owner);
        Object clockState = call("parseState", new Class<?>[]{String.class},
                new JSONObject().put("version", 1).put("tasks", new JSONArray().put(clockTask))
                        .put("runs", new JSONArray()).toString());
        Class<?> stateClass = clockState.getClass();
        call("dispatchDueLocked", new Class<?>[]{stateClass, boolean.class, boolean.class}, clockState, true, false);
        Field runsField = stateClass.getDeclaredField("runs");
        runsField.setAccessible(true);
        JSONArray clockRuns = (JSONArray) runsField.get(clockState);
        assertEquals(1, clockRuns.length());
        assertEquals("skipped_offline", clockRuns.getJSONObject(0).getString("status"));

        // 2) Reconcile recovery (allowMissedCatchUp=true): skip vs once vs single-shot vs duplicate vs unschedulable.
        JSONObject skipTask = new JSONObject().put("id", "task-skip").put("revision", 1L).put("enabled", true)
                .put("title", "skip").put("prompt", "p").put("repeat", "daily").put("time", "08:00")
                .put("missedPolicy", "skip").put("nextRunAt", duePast).put("owner", owner);
        JSONObject catchUpDaily = new JSONObject().put("id", "task-once-daily").put("revision", 1L).put("enabled", true)
                .put("title", "catch").put("prompt", "p").put("repeat", "daily").put("time", "08:00")
                .put("missedPolicy", "once").put("nextRunAt", duePast).put("owner", owner);
        JSONObject catchUpSingle = new JSONObject().put("id", "task-once-single").put("revision", 1L).put("enabled", true)
                .put("title", "single").put("prompt", "p").put("repeat", "once").put("time", "08:00")
                .put("missedPolicy", "once").put("nextRunAt", duePast).put("owner", owner);
        JSONObject alreadyDoneTask = new JSONObject().put("id", "task-dup").put("revision", 1L).put("enabled", true)
                .put("title", "dup").put("prompt", "p").put("repeat", "daily").put("time", "08:00")
                .put("missedPolicy", "once").put("nextRunAt", duePast).put("owner", owner);
        // Impossible cron (Feb 31) already due: must disable only itself without aborting other tasks.
        JSONObject impossibleCron = new JSONObject().put("id", "task-feb31").put("revision", 1L).put("enabled", true)
                .put("title", "feb31").put("prompt", "p").put("repeat", "cron").put("cron", "0 9 31 2 *")
                .put("cronFields", new JSONObject()
                        .put("minutes", new JSONArray().put(0)).put("hours", new JSONArray().put(9))
                        .put("days", new JSONArray().put(31)).put("months", new JSONArray().put(2))
                        .put("weekdays", intRange(0, 6)).put("anyDay", false).put("anyWeekday", true))
                .put("missedPolicy", "skip").put("nextRunAt", duePast).put("owner", owner);

        String dupRequestId = (String) call("stableRequestId",
                new Class<?>[]{String.class, long.class, long.class}, "task-dup", 1L, duePast);
        JSONObject existingDoneRun = new JSONObject().put("id", "existing-run").put("taskId", "task-dup")
                .put("requestId", dupRequestId).put("occurrence", duePast)
                .put("status", "done").put("submitted", true);

        Object recState = call("parseState", new Class<?>[]{String.class},
                new JSONObject().put("version", 1)
                        .put("tasks", new JSONArray()
                                .put(impossibleCron).put(skipTask).put(catchUpDaily)
                                .put(catchUpSingle).put(alreadyDoneTask))
                        .put("runs", new JSONArray().put(existingDoneRun)).toString());
        call("dispatchDueLocked", new Class<?>[]{stateClass, boolean.class, boolean.class}, recState, true, true);

        Field tasksField = stateClass.getDeclaredField("tasks");
        tasksField.setAccessible(true);
        JSONArray remainingTasks = (JSONArray) tasksField.get(recState);
        JSONArray recRuns = (JSONArray) runsField.get(recState);

        // Single-shot task was consumed and removed; remaining 4 tasks stay.
        assertEquals(4, remainingTasks.length());
        assertEquals("task-feb31", remainingTasks.getJSONObject(0).getString("id"));
        assertFalse(remainingTasks.getJSONObject(0).getBoolean("enabled"));
        assertEquals(0L, remainingTasks.getJSONObject(0).getLong("nextRunAt"));
        assertTrue(remainingTasks.getJSONObject(2).getLong("nextRunAt") > now); // task-once-daily moved to future

        // Runs: existingDoneRun (not duplicated) + feb31(skip) + skipTask(skip) + catchUpDaily(dispatch) + catchUpSingle(dispatch)
        assertEquals(5, recRuns.length());
        assertEquals("skipped_offline", recRuns.getJSONObject(2).getString("status")); // task-skip
        JSONObject dailyCatchRun = recRuns.getJSONObject(3);
        assertEquals("task-once-daily", dailyCatchRun.getString("taskId"));
        assertEquals("dispatching", dailyCatchRun.getString("status"));
        assertFalse(dailyCatchRun.getBoolean("submitted"));
        assertEquals(duePast, dailyCatchRun.getLong("occurrence")); // uses original due
        JSONObject singleCatchRun = recRuns.getJSONObject(4);
        assertEquals("task-once-single", singleCatchRun.getString("taskId"));
        assertEquals("dispatching", singleCatchRun.getString("status"));
        assertTrue(singleCatchRun.getBoolean("consumedOnce"));
        assertEquals(duePast, singleCatchRun.getLong("occurrence"));
    }

    @SuppressWarnings("unchecked")
    @Test public void deliverySnapshotIpcParamsAndNoBlindVibrateForNonAlways() throws Exception {
        JSONObject owner = new JSONObject()
                .put("deviceId", "device-a").put("botId", "bot-a").put("conversationId", "primary-a");
        JSONObject defaultTask = new JSONObject().put("id", "t-default").put("prompt", "p1")
                .put("skills", new JSONArray()).put("vibrate", true).put("delivery", "always").put("owner", owner);
        JSONObject onChangeTask = new JSONObject().put("id", "t-change").put("prompt", "p2")
                .put("skills", new JSONArray()).put("vibrate", true).put("delivery", "onChange").put("owner", owner);
        JSONObject silentTask = new JSONObject().put("id", "t-silent").put("prompt", "p3")
                .put("skills", new JSONArray()).put("vibrate", true).put("delivery", "silent").put("owner", owner);

        JSONObject defaultRun = (JSONObject) call("newRun",
                new Class<?>[]{String.class, JSONObject.class, long.class, long.class},
                "t-default", defaultTask, 1000L, 1L);
        JSONObject onChangeRun = (JSONObject) call("newRun",
                new Class<?>[]{String.class, JSONObject.class, long.class, long.class},
                "t-change", onChangeTask, 1000L, 1L);
        JSONObject silentRun = (JSONObject) call("newRun",
                new Class<?>[]{String.class, JSONObject.class, long.class, long.class},
                "t-silent", silentTask, 1000L, 1L);

        // Run snapshots omit delivery when default ("always") and keep it when non-default.
        assertFalse(defaultRun.has("delivery"));
        assertEquals("onChange", onChangeRun.getString("delivery"));
        assertEquals("silent", silentRun.getString("delivery"));

        // Only delivery=always vibrates on done.
        assertTrue(BotHostSchedules.shouldVibrateOnDone(new JSONObject(defaultRun.toString()).put("status", "done")));
        assertFalse(BotHostSchedules.shouldVibrateOnDone(new JSONObject(onChangeRun.toString()).put("status", "done")));
        assertFalse(BotHostSchedules.shouldVibrateOnDone(new JSONObject(silentRun.toString()).put("status", "done")));

        // Arm handoffs and verify submitScheduled IPC params include delivery iff non-default.
        defaultRun.put("status", "dispatching").put("submitted", false);
        onChangeRun.put("status", "dispatching").put("submitted", false);
        apply(defaultRun, "getScheduleFence", envelope(fence(3)));
        apply(onChangeRun, "getScheduleFence", envelope(fence(4)));
        assertEquals("p1", defaultRun.getJSONObject("handoff").getJSONObject("input").getString("text"));
        assertFalse(defaultRun.getJSONObject("handoff").getJSONObject("input").has("delivery"));
        assertEquals("onChange", onChangeRun.getJSONObject("handoff").getJSONObject("input").getString("delivery"));

        // Corrupt delivery inside handoff input invalidates pendingHandoff.
        JSONObject corrupt = new JSONObject(onChangeRun.toString());
        corrupt.getJSONObject("handoff").getJSONObject("input").put("delivery", "always");
        assertNull(pending(corrupt));

        try (FakeHostRig rig = new FakeHostRig()) {
            SQLiteDatabase db = (SQLiteDatabase) call("db", new Class<?>[0]);
            Class<?> stateClass = Class.forName("com.example.launcherprobe.BotHostSchedules$State");
            Object state = call("parseState", new Class<?>[]{String.class},
                    new JSONObject().put("version", 1).put("tasks", new JSONArray())
                            .put("runs", new JSONArray().put(defaultRun).put(onChangeRun)).toString());
            call("save", new Class<?>[]{SQLiteDatabase.class, stateClass}, db, state);

            Object conn = attachReadyConnection(rig);
            Class<?> connClass = conn.getClass();

            Class<?> inflightClass = Class.forName("com.example.launcherprobe.BotHostSchedules$Inflight");
            Constructor<?> inflightCtor = inflightClass.getDeclaredConstructor(connClass, String.class, String.class);
            inflightCtor.setAccessible(true);
            Class<?> stepClass = Class.forName("com.example.launcherprobe.BotHostSchedules$Step");
            Constructor<?> stepCtor = stepClass.getDeclaredConstructor(inflightClass, JSONObject.class);
            stepCtor.setAccessible(true);
            Set<String> missing = (Set<String>) field("missingRunIds");

            missing.add(defaultRun.getString("id"));
            Object defaultStep = stepCtor.newInstance(
                    inflightCtor.newInstance(conn, defaultRun.getString("id"), "submit"), defaultRun);
            assertTrue((Boolean) call("executeStep", new Class<?>[]{stepClass}, defaultStep));
            JSONObject defaultFrame = rig.captured.poll(5, TimeUnit.SECONDS);
            assertNotNull(defaultFrame);
            assertEquals("submitScheduled", defaultFrame.getString("method"));
            assertFalse(defaultFrame.getJSONObject("params").has("delivery"));

            missing.add(onChangeRun.getString("id"));
            Object onChangeStep = stepCtor.newInstance(
                    inflightCtor.newInstance(conn, onChangeRun.getString("id"), "submit"), onChangeRun);
            assertTrue((Boolean) call("executeStep", new Class<?>[]{stepClass}, onChangeStep));
            JSONObject onChangeFrame = rig.captured.poll(5, TimeUnit.SECONDS);
            assertNotNull(onChangeFrame);
            assertEquals("submitScheduled", onChangeFrame.getString("method"));
            assertEquals("onChange", onChangeFrame.getJSONObject("params").getString("delivery"));
        }
    }

    @Test public void uiScheduleTaskRoutesCronMutationsToHostAdapterAfterReadinessCheckAndBlocksForgedCronFields() throws Exception {
        try (FakeHostRig rig = new FakeHostRig()) {
            // 1) Center not ready -> fails with NOT_CONNECTED before routing cron mutation.
            CompletableFuture<JSONObject> unreadyCall = rig.manager.call("uiScheduleTask", new JSONObject()
                    .put("botId", "bot-a").put("conversationId", "primary-a")
                    .put("input", new JSONObject().put("action", "create").put("title", "c").put("prompt", "p")
                            .put("repeat", "cron").put("cron", "0 9 * * *")));
            JSONObject status1 = rig.captured.poll(5, TimeUnit.SECONDS);
            assertNotNull(status1);
            assertEquals("status", status1.getString("type"));
            rig.replyResult(status1.getString("id"),
                    new JSONObject().put("center", new JSONObject().put("state", "connecting")));
            try {
                unreadyCall.get(5, TimeUnit.SECONDS);
                fail("expected NOT_CONNECTED");
            } catch (ExecutionException e) {
                Throwable cause = e;
                while ((cause instanceof ExecutionException || cause instanceof CompletionException)
                        && cause.getCause() != null) cause = cause.getCause();
                assertTrue(cause instanceof BotHostProcess.BridgeException);
                assertEquals("NOT_CONNECTED", ((BotHostProcess.BridgeException) cause).code);
            }
            assertNull(rig.captured.poll(100, TimeUnit.MILLISECONDS));

            // 2) Ready + cron create -> routed to Host adapter call(scheduleTask, {botId, input}).
            JSONObject cronCreateInput = new JSONObject().put("action", "create").put("title", "c").put("prompt", "p")
                    .put("repeat", "cron").put("cron", "0 9 * * 1-5");
            CompletableFuture<JSONObject> cronCreate = rig.manager.call("uiScheduleTask", new JSONObject()
                    .put("botId", "bot-a").put("conversationId", "primary-a").put("input", cronCreateInput));
            JSONObject status2 = rig.captured.poll(5, TimeUnit.SECONDS);
            assertNotNull(status2);
            rig.replyResult(status2.getString("id"),
                    new JSONObject().put("center", new JSONObject().put("state", "ready")));
            JSONObject forwardedCreate = rig.captured.poll(5, TimeUnit.SECONDS);
            assertNotNull(forwardedCreate);
            assertEquals("call", forwardedCreate.getString("type"));
            assertEquals("scheduleTask", forwardedCreate.getString("method"));
            assertEquals("bot-a", forwardedCreate.getJSONObject("params").getString("botId"));
            assertEquals("0 9 * * 1-5", forwardedCreate.getJSONObject("params").getJSONObject("input").getString("cron"));
            rig.replyResult(forwardedCreate.getString("id"), new JSONObject().put("ok", true));
            assertTrue(cronCreate.get(5, TimeUnit.SECONDS).getJSONObject("result").getBoolean("ok"));

            // 3) Ready + cron update -> routed to Host adapter call(scheduleTask, {botId, input}).
            JSONObject cronUpdateInput = new JSONObject().put("action", "update")
                    .put("id", "00000000-0000-4000-8000-000000000001").put("revision", 1L).put("cron", "30 10 * * *");
            CompletableFuture<JSONObject> cronUpdate = rig.manager.call("uiScheduleTask", new JSONObject()
                    .put("botId", "bot-a").put("conversationId", "primary-a").put("input", cronUpdateInput));
            JSONObject status3 = rig.captured.poll(5, TimeUnit.SECONDS);
            assertNotNull(status3);
            rig.replyResult(status3.getString("id"),
                    new JSONObject().put("center", new JSONObject().put("state", "ready")));
            JSONObject forwardedUpdate = rig.captured.poll(5, TimeUnit.SECONDS);
            assertNotNull(forwardedUpdate);
            assertEquals("scheduleTask", forwardedUpdate.getString("method"));
            assertEquals("30 10 * * *", forwardedUpdate.getJSONObject("params").getJSONObject("input").getString("cron"));
            rig.replyResult(forwardedUpdate.getString("id"), new JSONObject().put("updated", true));
            assertTrue(cronUpdate.get(5, TimeUnit.SECONDS).getJSONObject("result").getBoolean("updated"));

            // 4) Ready + forged cronFields -> rejected with INVALID_ARGUMENT, never sent to Host adapter.
            CompletableFuture<JSONObject> forged = rig.manager.call("uiScheduleTask", new JSONObject()
                    .put("botId", "bot-a").put("conversationId", "primary-a")
                    .put("input", new JSONObject().put("action", "create").put("title", "c").put("prompt", "p")
                            .put("repeat", "cron").put("cron", "0 9 * * *")
                            .put("cronFields", sampleCronFields(9, 0))));
            JSONObject status4 = rig.captured.poll(5, TimeUnit.SECONDS);
            assertNotNull(status4);
            rig.replyResult(status4.getString("id"),
                    new JSONObject().put("center", new JSONObject().put("state", "ready")));
            try {
                forged.get(5, TimeUnit.SECONDS);
                fail("expected INVALID_ARGUMENT for forged cronFields");
            } catch (ExecutionException e) {
                Throwable cause = e;
                while ((cause instanceof ExecutionException || cause instanceof CompletionException)
                        && cause.getCause() != null) cause = cause.getCause();
                assertTrue(cause instanceof BotHostProcess.BridgeException);
                assertEquals("INVALID_ARGUMENT", ((BotHostProcess.BridgeException) cause).code);
            }
            assertNull(rig.captured.poll(100, TimeUnit.MILLISECONDS));

            // 5) Ready + non-cron create (interval) -> stays on local applyUi, NOT forwarded to Host adapter.
            CompletableFuture<JSONObject> localInterval = rig.manager.call("uiScheduleTask", new JSONObject()
                    .put("botId", "bot-a").put("conversationId", "primary-a")
                    .put("input", new JSONObject().put("action", "create").put("title", "i").put("prompt", "p")
                            .put("repeat", "interval").put("intervalMinutes", 15)));
            JSONObject status5 = rig.captured.poll(5, TimeUnit.SECONDS);
            assertNotNull(status5);
            rig.replyResult(status5.getString("id"),
                    new JSONObject().put("center", new JSONObject().put("state", "ready")));
            JSONObject localResp = localInterval.get(5, TimeUnit.SECONDS);
            assertEquals("ui-schedule", localResp.getString("id"));
            assertEquals(15, localResp.getJSONObject("result").getJSONObject("task").getInt("intervalMinutes"));
            assertEquals(5, localResp.getJSONObject("result").getJSONObject("task").getJSONArray("nextRuns").length());
            assertNull(rig.captured.poll(100, TimeUnit.MILLISECONDS));
        }
    }
}
