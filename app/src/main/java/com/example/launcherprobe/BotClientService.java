package com.example.launcherprobe;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.Manifest;
import android.net.Uri;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;

import java.util.HashMap;
import java.util.Map;
import java.util.Iterator;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.concurrent.atomic.AtomicInteger;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.json.JSONArray;
import org.json.JSONObject;

/** 客户端前台生命周期：持有本机 Host 退出监听，中心连接独立恢复。 */
public final class BotClientService extends Service {
    static final String ACTION_EXIT = "com.example.launcherprobe.action.CLIENT_EXIT";
    static final String ACTION_CLOSE_UI = "com.example.launcherprobe.action.CLIENT_CLOSE_UI";
    private static final String CHANNEL = "bot-client-connection";
    private static final int NOTIFICATION_ID = 3160;
    private static final long UPDATE_PERIODIC_MS = ClientUpdater.COOLDOWN_PERIODIC_MS;
    static final String PROACTIVE_RESULT_KIND = "proactive-google";
    static final String PROACTIVE_DEFAULT_TITLE = "邮件与日程管家";
    static final String PROACTIVE_DEFAULT_SUMMARY = "有新的邮件或日程待查看";
    static final String PROACTIVE_CHANNEL = "bot-client-tasks";
    static final int PROACTIVE_NOTIFICATION_ID = 3162;
    private static final long PROACTIVE_CONFIG_POLL_MS = 60_000L;
    private static final long PROACTIVE_BOARD_POLL_MS = 15_000L;
    private static volatile BotClientService activeService;
    private static final Map<String, String> visibleChats = new HashMap<>();
    private static final AtomicBoolean localPolling = new AtomicBoolean();
    private static final Handler localHandler = new Handler(Looper.getMainLooper());

    static synchronized void setVisibility(String owner, String deviceId, String botId, boolean visible) {
        String chat = deviceId + String.valueOf((char) 0) + botId;
        if (visible) visibleChats.put(owner, chat);
        else if (chat.equals(visibleChats.get(owner))) visibleChats.remove(owner);
    }

    static synchronized void clearVisibility(String owner) { visibleChats.remove(owner); }

    static synchronized boolean isVisible(String deviceId, String botId) {
        return visibleChats.containsValue(deviceId + String.valueOf((char) 0) + botId);
    }
    private final Handler main = new Handler(Looper.getMainLooper());
    private ConnectivityManager connectivity;
    private volatile boolean alive;
    private final AtomicInteger lifecycle = new AtomicInteger();
    private CompletableFuture<Void> exitCleanup;
    private volatile Consumer<Long> hostExitListener;
    private Runnable hostRetry;
    private boolean polling;
    private boolean scanHasPending;
    private boolean previousPending;
    private boolean rescanRequested;
    private boolean proactivePolling;
    private long lastProactiveConfigAt;
    private long lastProactiveBoardAt;
    private String proactiveDeviceId;
    private String proactiveBotId;
    private String proactiveBotName;
    private final ConnectivityManager.NetworkCallback network = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network network) {
            if (!alive) return;
            int epoch = lifecycle.get();
            Consumer<Long> listener = hostExitListener;
            BotHostClient.get(BotClientService.this).checkConnection(true);
            ClipboardSyncController.get(BotClientService.this).onNetworkAvailable();
            main.post(() -> {
                if (lifecycle.get() == epoch) retryHostOnConnection(listener);
            });
        }
    };
    private final Runnable check = new Runnable() {
        @Override public void run() {
            if (!alive) return;
            BotHostClient.get(BotClientService.this).checkConnection();
            if (!getSharedPreferences("bot_client_connection", MODE_PRIVATE).getBoolean("enabled", true)) {
                main.postDelayed(this, 15000);
                return;
            }
            if (!polling) {
                polling = true;
                previousPending = scanHasPending;
                scanHasPending = false;
                scanPage(null, lifecycle.get());
            }
        }
    };

    private final Runnable checkUpdatesPeriodic = new Runnable() {
        @Override public void run() {
            if (!alive) return;
            ClientUpdater.get(BotClientService.this).checkAutomatically(ClientUpdater.REASON_PERIODIC);
            main.postDelayed(this, UPDATE_PERIODIC_MS);
        }
    };

    static void exit(Context context) {
        context.startService(new Intent(context, BotClientService.class).setAction(ACTION_EXIT));
    }

    static boolean isActive() {
        BotClientService service = activeService;
        return service != null && service.alive;
    }

    static Context activeContext() { return activeService; }

    static BooleanSupplier ownerOpen() {
        BotClientService service = activeService;
        int epoch = service == null ? -1 : service.lifecycle.get();
        return () -> service != null && activeService == service && service.alive && service.lifecycle.get() == epoch;
    }

    static Consumer<Long> hostListener() {
        BotClientService service = activeService;
        return service != null && service.alive ? service.hostExitListener : null;
    }

    static boolean ownsHostListener(Consumer<Long> listener) {
        return listener != null && hostListener() == listener;
    }

    static void hostServiceFailed() {
        BotClientService service = activeService;
        if (service == null) return;
        int epoch = service.lifecycle.get();
        service.main.post(() -> {
            if (activeService == service && service.alive && service.lifecycle.get() == epoch)
                service.updateNotification("本机 Host 服务启动失败");
        });
    }

    private void attachHostListener() {
        Consumer<Long> listener = new Consumer<Long>() {
            @Override public void accept(Long generation) {
                main.post(() -> {
                    if (!ownsHostListener(this) || !BotHostManager.get(BotClientService.this).isCurrentExit(generation)) return;
                    Log.i("BotClientService", "Host child exited generation=" + generation + "; retry scheduled");
                    scheduleHostRetry(this, null, generation, true);
                });
            }
        };
        hostExitListener = listener;
        BotHostManager.get(this).setExitListener(listener);
    }

    private void detachHostListener() {
        Consumer<Long> listener = hostExitListener;
        hostExitListener = null;
        if (listener != null) BotHostManager.get(this).clearExitListener(listener);
        if (hostRetry != null) main.removeCallbacks(hostRetry);
        hostRetry = null;
        BotHostService.cancelPendingStart();
    }

    static void retryHost(Consumer<Long> listener, Object attempt) {
        BotClientService service = activeService;
        if (service != null) service.scheduleHostRetry(listener, attempt, null, true);
    }

    static void checkUpdatesSoon() {
        BotClientService service = activeService;
        if (service == null || !service.alive) return;
        int epoch = service.lifecycle.get();
        service.main.post(() -> {
            if (!service.alive || service.lifecycle.get() != epoch) return;
            ClientUpdater.get(service).checkAutomatically(ClientUpdater.REASON_STARTUP);
            service.main.removeCallbacks(service.checkUpdatesPeriodic);
            service.main.postDelayed(service.checkUpdatesPeriodic, UPDATE_PERIODIC_MS);
        });
    }

    static void centerReady() {
        checkUpdatesSoon();
        BotClientService service = activeService;
        if (service == null) return;
        ClipboardSyncController.get(service).onCenterStateChanged(false);
        int epoch = service.lifecycle.get();
        Consumer<Long> listener = service.hostExitListener;
        service.main.post(() -> {
            if (service.lifecycle.get() == epoch) {
                service.lastProactiveConfigAt = 0L;
                service.retryHostOnConnection(listener);
            }
        });
    }

    private void retryHostOnConnection(Consumer<Long> listener) {
        if (!ownsHostListener(listener)) return;
        Long generation = BotHostManager.get(this).configuredFailureGeneration();
        if (generation != null) scheduleHostRetry(listener, null, generation, false);
        else BotHostService.retryWhenStartFails(listener);
    }

    static void retryAfterConnection(Consumer<Long> listener) {
        BotClientService service = activeService;
        if (service != null) service.retryHostOnConnection(listener);
    }

    private void scheduleHostRetry(Consumer<Long> listener, Object attempt, Long failedGeneration, boolean recovering) {
        if (!ownsHostListener(listener)) return;
        if (!recovering && hostRetry != null) return;
        if (hostRetry != null) main.removeCallbacks(hostRetry);
        hostRetry = () -> {
            hostRetry = null;
            if (!ownsHostListener(listener)) return;
            if (attempt != null && !BotHostService.ownsAttempt(attempt)) return;
            if (failedGeneration != null && !BotHostManager.get(this).isCurrentFailure(failedGeneration)) return;
            Log.i("BotClientService", recovering ? "Retrying Host after child exit" : "Retrying Host after connection recovery");
            BotHostService.recover(listener, recovering);
        };
        main.postDelayed(hostRetry, 5000);
    }

    static CompletableFuture<JSONObject> saveHostCenterSettings(Context context, JSONObject input) {
        CompletableFuture<JSONObject> result = new CompletableFuture<>();
        BotClientService service = activeService;
        if (service == null) {
            try { result.complete(BotHostManager.get(context).saveCenterSettings(input)); }
            catch (Exception failure) { result.completeExceptionally(failure); }
            return result;
        }
        int epoch = service.lifecycle.get();
        service.main.post(() -> service.saveHostCenterSettings(input, result, epoch));
        return result;
    }

    private void saveHostCenterSettings(JSONObject input, CompletableFuture<JSONObject> result, int epoch) {
        if (!alive || lifecycle.get() != epoch || activeService != this || hostExitListener == null) {
            result.completeExceptionally(new IllegalStateException("客户端已关闭或配置正在更新"));
            return;
        }
        BotHostManager manager = BotHostManager.get(this);
        String phase = manager.snapshot().optString("phase");
        boolean wasRunning = "running".equals(phase) || "starting".equals(phase);
        detachHostListener();
        manager.stop().whenComplete((ignored, stopError) -> main.post(() -> {
            if (!alive || lifecycle.get() != epoch || activeService != this) {
                result.completeExceptionally(new IllegalStateException("客户端已关闭"));
                return;
            }
            if (stopError != null) {
                attachHostListener();
                result.completeExceptionally(stopError);
                return;
            }
            try {
                JSONObject saved = manager.saveCenterSettings(input);
                attachHostListener();
                BotHostService.startForClient(this);
                result.complete(saved);
            } catch (Exception failure) {
                attachHostListener();
                if (wasRunning && manager.centerSettingsConfirmed()) BotHostService.startForClient(this);
                result.completeExceptionally(failure);
            }
        }));
    }

    static void requestPoll() {
        BotClientService service = activeService;
        if (service == null || !service.alive) return;
        service.main.post(() -> {
            if (!service.alive) return;
            service.main.removeCallbacks(service.check);
            if (service.polling) service.rescanRequested = true;
            else service.main.post(service.check);
        });
    }

    @Override public void onCreate() {
        super.onCreate();
        activeService = this;
        NotificationManager notifications = getSystemService(NotificationManager.class);
        NotificationChannel connectionChannel = new NotificationChannel(CHANNEL, "中心连接", NotificationManager.IMPORTANCE_LOW);
        connectionChannel.setSound(null, null);
        connectionChannel.enableVibration(false);
        notifications.createNotificationChannel(connectionChannel);
        notifications.createNotificationChannel(new NotificationChannel("bot-client-tasks", "任务完成", NotificationManager.IMPORTANCE_DEFAULT));
        startForeground(NOTIFICATION_ID, notification("客户端运行中"));
        Thread cleanup = new Thread(() -> LegacySystemCleanup.run(this), "obsolete-system-cleanup");
        cleanup.setDaemon(true);
        cleanup.start();
        connectivity = getSystemService(ConnectivityManager.class);
        connectivity.registerDefaultNetworkCallback(network);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_EXIT.equals(intent.getAction())) {
            if (exitCleanup == null || exitCleanup.isDone()) beginExit();
            else sendBroadcast(new Intent(ACTION_CLOSE_UI).setPackage(getPackageName()));
            return START_NOT_STICKY;
        }
        if (exitCleanup != null) {
            sendBroadcast(new Intent(ACTION_CLOSE_UI).setPackage(getPackageName()));
            return START_NOT_STICKY;
        }
        if (!alive) {
            polling = false;
            scanHasPending = false;
            rescanRequested = false;
            proactivePolling = false;
            lastProactiveConfigAt = 0L;
            lastProactiveBoardAt = 0L;
            proactiveDeviceId = null;
            proactiveBotId = null;
            proactiveBotName = null;
            alive = true;
            lifecycle.incrementAndGet();
            Log.i("BotClientService", "Client lifecycle started");
            activeService = this;
            attachHostListener();
            ClipboardSyncController.get(this).onLifecycleStarted();
            main.post(check);
            checkUpdatesSoon();
        }
        if (hostExitListener != null) BotHostService.startForClient(this);
        return START_STICKY;
    }

    private void beginExit() {
        alive = false;
        proactivePolling = false;
        int epoch = lifecycle.incrementAndGet();
        Log.i("BotClientService", "Client exit requested");
        detachHostListener();
        main.removeCallbacks(check);
        main.removeCallbacks(checkUpdatesPeriodic);
        ClientUpdater.cancelPendingPushIfInitialized();
        CompletableFuture<Void> clipboardClosed = ClipboardSyncController.get(this).shutdown();
        CompletableFuture<Void> clientClosed = BotHostClient.get(this).shutdown();
        BotHostUiBridgeService.closeClientSessions();
        sendBroadcast(new Intent(ACTION_CLOSE_UI).setPackage(getPackageName()));
        updateNotification("正在退出客户端");
        CompletableFuture<Void> hostClosed = BotHostManager.get(this).stop();
        CompletableFuture<Void> cleanup = CompletableFuture.allOf(hostClosed, clientClosed, clipboardClosed);
        exitCleanup = cleanup;
        cleanup.whenComplete((ignored, error) -> main.post(() -> {
            if (activeService != this || exitCleanup != cleanup || alive || lifecycle.get() != epoch) return;
            if (error != null) {
                Log.e("BotClientService", "Client exit cleanup failed", error);
                updateNotification("退出失败，请再次点击退出客户端");
                return;
            }
            Log.i("BotClientService", "Client exit complete");
            stopService(new Intent(this, BotHostService.class));
            stopForeground(STOP_FOREGROUND_REMOVE);
            exitCleanup = null;
            stopSelf();
        }));
    }

    private Notification notification(String text) {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, TauriMainActivity.class),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE,
                MainDisplay.options());
        PendingIntent exit = PendingIntent.getService(this, 0, new Intent(this, BotClientService.class).setAction(ACTION_EXIT),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("PiBot 客户端")
                .setContentText(text)
                .setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true)
                .addAction(new Notification.Action.Builder(android.R.drawable.ic_menu_close_clear_cancel,
                        "退出客户端", exit).build())
                .setCategory(Notification.CATEGORY_SERVICE).build();
    }

    private void updateNotification(String text) {
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification(text));
    }

    @Override public void onDestroy() {
        alive = false;
        proactivePolling = false;
        lifecycle.incrementAndGet();
        ClipboardSyncController.get(this).shutdown();
        detachHostListener();
        if (activeService == this) {
            activeService = null;
            stopService(new Intent(this, BotHostService.class));
        }
        main.removeCallbacks(check);
        main.removeCallbacks(checkUpdatesPeriodic);
        ClientUpdater.cancelPendingPushIfInitialized();
        connectivity.unregisterNetworkCallback(network);
        super.onDestroy();
    }

    private void scanPage(JSONObject cursor, int epoch) {
        if (!alive || lifecycle.get() != epoch) return;
        JSONObject options = BotHostUiProtocol.object("limit", 200);
        try { if (cursor != null) options.put("cursor", cursor); } catch (Exception ignored) { }
        BotHostClient.get(this).request("background", () -> alive && lifecycle.get() == epoch, "pending_list",
                BotHostUiProtocol.object("options", options)).whenComplete((envelope, error) -> main.post(() -> {
            if (!alive || lifecycle.get() != epoch) return;
            JSONObject page = envelope == null ? null : envelope.optJSONObject("value");
            if (error != null || page == null) {
                scanHasPending = scanHasPending || previousPending;
                finishScan(epoch);
                return;
            }
            scanItem(page.optJSONArray("items"), 0, page.optJSONObject("nextCursor"), epoch);
        }));
    }

    private void finishScan(int epoch) {
        if (!alive || lifecycle.get() != epoch) return;
        polling = false;
        pollProactiveBoardIfDue(epoch);
        long delay = rescanRequested ? 0 : scanHasPending ? 2000 : 15000;
        rescanRequested = false;
        main.postDelayed(check, delay);
    }

    private void scanItem(JSONArray items, int index, JSONObject cursor, int epoch) {
        if (!alive || lifecycle.get() != epoch) return;
        if (items == null || index >= items.length()) {
            if (cursor != null) scanPage(cursor, epoch);
            else finishScan(epoch);
            return;
        }
        JSONObject item = items.optJSONObject(index);
        String state = item == null ? "" : item.optString("state");
        if (item == null || !"primary".equals(item.optString("kind"))
                || !("accepted".equals(state) || "sending".equals(state) || "unconfirmed".equals(state))) {
            scanItem(items, index + 1, cursor, epoch);
            return;
        }
        String deviceId = item.optString("targetDeviceId");
        String botId = item.optString("botId");
        String requestId = item.optString("requestId");
        String key = digest(deviceId + String.valueOf((char) 0) + botId + String.valueOf((char) 0) + requestId);
        if (deviceId.isEmpty() || botId.isEmpty() || requestId.isEmpty()
                || getSharedPreferences("bot_client_notifications", MODE_PRIVATE).getBoolean(key, false)) {
            scanItem(items, index + 1, cursor, epoch);
            return;
        }
        scanHasPending = true;
        JSONObject call = BotHostUiProtocol.object("targetDeviceId", deviceId, "method", "getSubmission",
                "params", BotHostUiProtocol.object("botId", botId, "requestId", requestId));
        BotHostClient.get(this).request("background", () -> alive && lifecycle.get() == epoch, "call", call).whenComplete((envelope, error) -> main.post(() -> {
            if (!alive || lifecycle.get() != epoch) return;
            JSONObject submission = envelope == null ? null : envelope.optJSONObject("value");
            String result = submission == null ? "" : submission.optString("status");
            if (error == null && ("done".equals(result) || "unanswered".equals(result))) {
                showTerminal(this, deviceId, botId, key, submission);
            }
            scanItem(items, index + 1, cursor, epoch);
        }));
    }

    private static boolean markNotificationSeen(Context context, String key) {
        boolean saved;
        try {
            saved = context.getSharedPreferences("bot_client_notifications", MODE_PRIVATE)
                    .edit().putBoolean(key, true).commit();
        } catch (RuntimeException failure) {
            saved = false;
        }
        if (!saved) Log.w("BotClientService", "Unable to persist notification deduplication marker");
        return saved;
    }

    private static String replyStream(String deviceId, String botId, JSONObject receipt) {
        String conversation = optNonNullString(receipt, "conversationId");
        String lineage = optNonNullString(receipt, "historyLineage");
        if (conversation.isEmpty() || !lineage.matches("[A-Za-z0-9_-]{22}")) return "";
        return digest(deviceId + "\0" + botId + "\0" + conversation + "\0" + lineage);
    }

    // A task notification slot is reused. Always compare its last posted branch and
    // entry under the same lock as notify(), including when a failure replaces it.
    private static void rememberPosted(SharedPreferences prefs, String tag, String stream, long entry) {
        prefs.edit().putString(tag, stream).putLong(tag + ":entry", entry).apply();
    }

    static synchronized void acknowledgeReply(Context context, String deviceId, String botId, JSONObject receipt) {
        String stream = replyStream(deviceId, botId, receipt);
        long entry = receipt.optLong("answerEntryId");
        long cutoff = receipt.optLong("clearedThroughEntryId", -1);
        if (stream.isEmpty() || cutoff < 0 || entry <= cutoff || entry > 9007199254740991L) {
            throw new IllegalArgumentException("invalid reply cursor");
        }
        SharedPreferences prefs = context.getSharedPreferences("bot_client_notifications", MODE_PRIVATE);
        String readKey = "read:" + stream;
        if (entry > prefs.getLong(readKey, 0)) prefs.edit().putLong(readKey, entry).apply();
        String chat = digest(deviceId + "\0" + botId);
        for (String tag : new String[] {"bot:" + chat, "bot-board:" + chat}) {
            long posted = prefs.getLong(tag + ":entry", 0);
            if (posted > cutoff && posted <= entry && stream.equals(prefs.getString(tag, ""))) {
                context.getSystemService(NotificationManager.class).cancel(tag,
                        tag.startsWith("bot:") ? 3161 : PROACTIVE_NOTIFICATION_ID);
                prefs.edit().remove(tag).remove(tag + ":entry").apply();
            }
        }
    }

    static synchronized boolean showTerminal(Context context, String deviceId, String botId, String key, JSONObject submission) {
        SharedPreferences prefs = context.getSharedPreferences("bot_client_notifications", MODE_PRIVATE);
        // A failed commit may leave the deduplication marker in memory.
        if (prefs.getBoolean(key, false)) return markNotificationSeen(context, key);
        boolean failed = "unanswered".equals(submission.optString("status"));
        String stream = failed ? "" : replyStream(deviceId, botId, submission);
        long entry = submission.optLong("answerEntryId");
        boolean read = !stream.isEmpty() && entry > 0 && prefs.getLong("read:" + stream, 0) >= entry;
        if (!read && !isVisible(deviceId, botId)) {
            if (context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false;
            Intent intent = new Intent(context, TauriMainActivity.class)
                    .setData(Uri.parse("assistant://bot/" + Uri.encode(deviceId) + "/" + Uri.encode(botId)))
                    .putExtra("assistant_device_id", deviceId).putExtra("assistant_bot_id", botId)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent open = PendingIntent.getActivity(context, 0, intent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE,
                    MainDisplay.options());
            context.getSystemService(NotificationManager.class).createNotificationChannel(
                    new NotificationChannel("bot-client-tasks", "任务完成", NotificationManager.IMPORTANCE_DEFAULT));
            Notification notification = new Notification.Builder(context, "bot-client-tasks")
                    .setSmallIcon(android.R.drawable.stat_notify_more)
                    .setContentTitle("PiBot 任务")
                    .setContentText(failed ? "任务未完成" : "任务已完成")
                    .setContentIntent(open).setAutoCancel(true).build();
            try {
                String tag = "bot:" + digest(deviceId + "\0" + botId);
                context.getSystemService(NotificationManager.class).notify(tag, 3161, notification);
                rememberPosted(prefs, tag, stream, entry);
            } catch (SecurityException denied) { return false; }
        }
        return markNotificationSeen(context, key);
    }

    private void pollProactiveBoardIfDue(int epoch) {
        if (!alive || lifecycle.get() != epoch || proactivePolling) return;
        BotHostClient.ClipboardCredentials creds = BotHostClient.get(this).clipboardSyncCredentials();
        if (creds == null || !creds.linkAllowed) return;
        long now = SystemClock.elapsedRealtime();
        if (lastProactiveConfigAt == 0L || now - lastProactiveConfigAt >= PROACTIVE_CONFIG_POLL_MS) {
            proactivePolling = true;
            lastProactiveConfigAt = now;
            JSONObject params = BotHostUiProtocol.object("method", "GET", "path", "/api/google/assistant");
            BotHostClient.get(this).request("background", () -> alive && lifecycle.get() == epoch,
                    "center_admin_request", params).whenComplete((envelope, error) -> main.post(() -> {
                if (!alive || lifecycle.get() != epoch) {
                    proactivePolling = false;
                    return;
                }
                if (error != null || envelope == null) {
                    proactivePolling = false;
                    return;
                }
                JSONObject payload = unwrapCenterAdminPayload(envelope.optJSONObject("value"));
                JSONObject assistant = payload == null ? null : payload.optJSONObject("assistant");
                if (assistant == null || !assistant.optBoolean("enabled", false)) {
                    proactiveDeviceId = null;
                    proactiveBotId = null;
                    proactiveBotName = null;
                    proactivePolling = false;
                    return;
                }
                String deviceId = optNonNullString(assistant, "deviceId");
                String botId = optNonNullString(assistant, "botId");
                if (deviceId.isEmpty() || botId.isEmpty()) {
                    proactiveDeviceId = null;
                    proactiveBotId = null;
                    proactiveBotName = null;
                    proactivePolling = false;
                    return;
                }
                boolean targetChanged = !deviceId.equals(proactiveDeviceId) || !botId.equals(proactiveBotId);
                proactiveDeviceId = deviceId;
                proactiveBotId = botId;
                String name = optNonNullString(assistant, "botName");
                if (name.isEmpty()) name = optNonNullString(assistant, "role");
                if (!name.isEmpty()) {
                    proactiveBotName = name;
                } else if (targetChanged) {
                    proactiveBotName = null;
                }
                if (proactiveBotName == null || proactiveBotName.isEmpty()) {
                    resolveProactiveBotNameAndPoll(deviceId, botId, epoch);
                } else {
                    pollProactiveBoardNow(epoch, SystemClock.elapsedRealtime());
                }
            }));
            return;
        }
        if (proactiveDeviceId != null && proactiveBotId != null
                && (lastProactiveBoardAt == 0L || now - lastProactiveBoardAt >= PROACTIVE_BOARD_POLL_MS)) {
            proactivePolling = true;
            pollProactiveBoardNow(epoch, now);
        }
    }

    private void resolveProactiveBotNameAndPoll(String deviceId, String botId, int epoch) {
        if (!alive || lifecycle.get() != epoch) {
            proactivePolling = false;
            return;
        }
        BotHostClient.get(this).request("background", () -> alive && lifecycle.get() == epoch,
                "bot_directory", new JSONObject()).whenComplete((envelope, error) -> main.post(() -> {
            if (!alive || lifecycle.get() != epoch) {
                proactivePolling = false;
                return;
            }
            if (error == null && envelope != null) {
                JSONObject dir = envelope.optJSONObject("value");
                JSONArray bots = dir == null ? null : dir.optJSONArray("bots");
                if (bots != null) {
                    for (int i = 0; i < bots.length(); i++) {
                        JSONObject item = bots.optJSONObject(i);
                        if (item == null) continue;
                        if (deviceId.equals(optNonNullString(item, "deviceId"))
                                && botId.equals(optNonNullString(item, "botId"))) {
                            String role = optNonNullString(item, "role");
                            if (!role.isEmpty()) {
                                proactiveBotName = role;
                            }
                            break;
                        }
                    }
                }
            }
            pollProactiveBoardNow(epoch, SystemClock.elapsedRealtime());
        }));
    }

    private void pollProactiveBoardNow(int epoch, long now) {
        String deviceId = proactiveDeviceId;
        String botId = proactiveBotId;
        String botName = proactiveBotName;
        if (!alive || lifecycle.get() != epoch || deviceId == null || botId == null) {
            proactivePolling = false;
            return;
        }
        lastProactiveBoardAt = now;
        JSONObject params = BotHostUiProtocol.object("botIds", new JSONArray().put(botId));
        BotHostManager hostManager = BotHostManager.get(this);
        JSONObject hostSnapshot = hostManager.snapshot();
        boolean useLocalHost = "running".equals(hostSnapshot.optString("phase"))
                && deviceId.equals(optNonNullString(hostSnapshot, "deviceId"));
        CompletableFuture<JSONObject> future = useLocalHost
                ? hostManager.call("getBotBoard", params)
                : BotHostClient.get(this).request("background", () -> alive && lifecycle.get() == epoch,
                        "call", BotHostUiProtocol.object("targetDeviceId", deviceId, "method", "getBotBoard", "params", params));
        future.whenComplete((envelope, error) -> main.post(() -> {
            proactivePolling = false;
            if (!alive || lifecycle.get() != epoch || error != null || envelope == null) return;
            JSONObject board = useLocalHost ? envelope.optJSONObject("result") : envelope.optJSONObject("value");
            evaluateProactiveBoardResult(this, deviceId, botId, botName, board);
        }));
    }

    static JSONObject unwrapCenterAdminPayload(JSONObject value) {
        if (value == null) return null;
        if (value.has("ok") && !value.optBoolean("ok", true)) return null;
        JSONObject data = value.optJSONObject("data");
        return data != null ? data : value;
    }

    private static String optNonNullString(JSONObject obj, String key) {
        if (obj == null || obj.isNull(key)) return "";
        Object value = obj.opt(key);
        return value instanceof String ? ((String) value).trim() : "";
    }

    static String proactiveBoardDedupeKey(String deviceId, String botId, String resultId) {
        return digest("board" + String.valueOf((char) 0) + deviceId
                + String.valueOf((char) 0) + botId
                + String.valueOf((char) 0) + resultId);
    }

    /**
     * Evaluates a {@code getBotBoard} snapshot for the bound proactive Google assistant Bot.
     * Returns {@code true} only when a new {@code proactive-google} notification was posted.
     */
    static boolean evaluateProactiveBoardResult(
            Context context,
            String deviceId,
            String botId,
            String botName,
            JSONObject boardSnapshot) {
        if (context == null || deviceId == null || deviceId.isEmpty()
                || botId == null || botId.isEmpty() || boardSnapshot == null) {
            return false;
        }
        JSONArray items = boardSnapshot.optJSONArray("items");
        if (items == null) return false;
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null || !botId.equals(optNonNullString(item, "botId"))) continue;
            JSONObject lastResult = item.optJSONObject("lastResult");
            if (lastResult == null) return false;
            String kind = optNonNullString(lastResult, "kind");
            String resultId = optNonNullString(lastResult, "id");
            if (!PROACTIVE_RESULT_KIND.equals(kind) || resultId.isEmpty()) return false;
            String summary = optNonNullString(lastResult, "summary");
            return showProactiveBoardNotification(context, deviceId, botId, botName, resultId, summary,
                    replyStream(deviceId, botId, item), lastResult.optLong("id"));
        }
        return false;
    }

    /**
     * Posts a lock-screen-private notification for a proactive Google assistant Board result,
     * suppressing duplicates (in {@code bot_client_notifications}) and currently visible chats.
     * Returns {@code true} only when a notification is actually posted.
     */
    static synchronized boolean showProactiveBoardNotification(
            Context context,
            String deviceId,
            String botId,
            String botName,
            String resultId,
            String summary,
            String stream,
            long entry) {
        if (context == null || deviceId == null || deviceId.isEmpty()
                || botId == null || botId.isEmpty() || resultId == null || resultId.isEmpty()) {
            return false;
        }
        String key = proactiveBoardDedupeKey(deviceId, botId, resultId);
        if (context.getSharedPreferences("bot_client_notifications", MODE_PRIVATE).getBoolean(key, false)) {
            return false;
        }
        SharedPreferences prefs = context.getSharedPreferences("bot_client_notifications", MODE_PRIVATE);
        if (isVisible(deviceId, botId) ||
                (!stream.isEmpty() && entry > 0 && prefs.getLong("read:" + stream, 0) >= entry)) {
            markNotificationSeen(context, key);
            return false;
        }
        if (context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        String title = botName != null && !botName.trim().isEmpty() ? botName.trim() : PROACTIVE_DEFAULT_TITLE;
        String body = summary != null && !summary.trim().isEmpty() ? summary.trim() : PROACTIVE_DEFAULT_SUMMARY;
        if (body.length() > 200) {
            body = body.substring(0, 200);
        }
        Intent intent = new Intent(context, TauriMainActivity.class)
                .setData(Uri.parse("assistant://bot/" + Uri.encode(deviceId) + "/" + Uri.encode(botId)))
                .putExtra("assistant_device_id", deviceId)
                .putExtra("assistant_bot_id", botId)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent open = PendingIntent.getActivity(
                context,
                PROACTIVE_NOTIFICATION_ID,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE,
                MainDisplay.options());
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(
                new NotificationChannel(PROACTIVE_CHANNEL, "任务完成", NotificationManager.IMPORTANCE_DEFAULT));
        Notification notification = new Notification.Builder(context, PROACTIVE_CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_more)
                .setContentTitle(title)
                .setContentText(body)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build();
        try {
            String tag = "bot-board:" + digest(deviceId + "\0" + botId);
            manager.notify(tag, PROACTIVE_NOTIFICATION_ID, notification);
            rememberPosted(prefs, tag, stream, entry);
        } catch (SecurityException denied) {
            return false;
        }
        markNotificationSeen(context, key);
        return true;
    }

    static void trackLocalResult(Context context, String deviceId, String botId, String requestId, Throwable failure) {
        if (failure != null && !"unconfirmed".equals(BotHostUiProtocol.errorOutcome(failure))) return;
        if (deviceId.isEmpty() || botId.isEmpty() || requestId.isEmpty()) return;
        String key = digest(deviceId + String.valueOf((char) 0) + botId + String.valueOf((char) 0) + requestId);
        JSONObject value = BotHostUiProtocol.object("deviceId", deviceId, "botId", botId, "requestId", requestId);
        if (context.getSharedPreferences("bot_local_submissions", MODE_PRIVATE).edit().putString(key, value.toString()).commit()) {
            Context app = context.getApplicationContext();
            BotHostService.wakeLocalPolling();
            localHandler.post(() -> pollLocal(app));
        }
    }

    static void pollLocal(Context context) {
        BotHostManager manager = BotHostManager.get(context);
        if (!"running".equals(manager.snapshot().optString("phase")) || !localPolling.compareAndSet(false, true)) return;
        pollLocalItem(context.getApplicationContext(), manager,
                context.getSharedPreferences("bot_local_submissions", MODE_PRIVATE).getAll().entrySet().iterator());
    }

    private static void pollLocalItem(Context context, BotHostManager manager, Iterator<? extends Map.Entry<String, ?>> entries) {
        if (!entries.hasNext() || !"running".equals(manager.snapshot().optString("phase"))) {
            localPolling.set(false);
            return;
        }
        Map.Entry<String, ?> entry = entries.next();
        try {
            JSONObject value = new JSONObject((String) entry.getValue());
            String deviceId = value.getString("deviceId"), botId = value.getString("botId");
            String requestId = value.getString("requestId"), key = entry.getKey();
            manager.call("getSubmission", BotHostUiProtocol.object("botId", botId, "requestId", requestId))
                    .whenComplete((envelope, error) -> {
                        JSONObject submission = envelope == null ? null : envelope.optJSONObject("result");
                        String status = submission == null ? "" : submission.optString("status");
                        if (error == null && ("done".equals(status) || "unanswered".equals(status))
                                && showTerminal(context, deviceId, botId, key, submission)) {
                            context.getSharedPreferences("bot_local_submissions", MODE_PRIVATE).edit().remove(key).apply();
                        }
                        localHandler.post(() -> pollLocalItem(context, manager, entries));
                    });
        } catch (Exception ignored) {
            localHandler.post(() -> pollLocalItem(context, manager, entries));
        }
    }

    private static String digest(String text) {
        try {
            byte[] bytes = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
            StringBuilder result = new StringBuilder();
            for (byte b : bytes) result.append(String.format("%02x", b & 0xff));
            return result.toString();
        } catch (java.security.NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
