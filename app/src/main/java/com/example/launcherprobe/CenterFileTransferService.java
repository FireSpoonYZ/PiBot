package com.example.launcherprobe;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;

import com.example.launcherprobe.BotHostProcess.BridgeException;

import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 中心文件外部导入的极简短生命周期 {@code dataSync} 前台服务（默认进程、非导出、纯内存）：
 * - 仅在用户在 {@link CenterFileImportActivity} 明确点击确认后启动；
 * - {@link #onStartCommand} 立即 {@code startForeground(..., FOREGROUND_SERVICE_TYPE_DATA_SYNC)}
 *   并接管已打开的只读 FD 批次，随后放行确认页退出，用户可切回微信/文件管理器继续传完；
 * - {@code START_NOT_STICKY}，无持久化任务账本，进程被杀后绝不自动重传；
 * - 完成、失败、用户取消或 API 35+ {@code onTimeout} 时立即取消活跃 OkHttp Call、关闭 FD 并 {@code stopSelf()}。
 */
public final class CenterFileTransferService extends Service {

    static final String ACTION_START_BATCH = "com.example.launcherprobe.action.CENTER_FILE_START_BATCH";
    static final String ACTION_CANCEL_ALL = "com.example.launcherprobe.action.CENTER_FILE_CANCEL_ALL";
    static final String EXTRA_BATCH_ID = "batch_id";

    private static final String CHANNEL_ID = "center-file-transfers";
    private static final int NOTIFICATION_ID_PROGRESS = 3170;
    private static final int NOTIFICATION_ID_RESULT = 3171;
    private static final long NOTIFY_THROTTLE_MS = 350L;

    private static final ConcurrentHashMap<String, StagedBatch> STAGED_BATCHES = new ConcurrentHashMap<>();

    static final class StagedBatch {
        final String batchId;
        final List<CenterFileClient.OpenedUploadSource> sources;
        final CountDownLatch handoffAck;
        final AtomicBoolean claimed = new AtomicBoolean();

        StagedBatch(String batchId, List<CenterFileClient.OpenedUploadSource> sources, CountDownLatch handoffAck) {
            this.batchId = batchId;
            this.sources = sources;
            this.handoffAck = handoffAck;
        }

        void closeAll() {
            for (CenterFileClient.OpenedUploadSource source : sources) {
                if (source != null) source.close();
            }
        }
    }

    /** 由同进程确认页在 startForegroundService 前暂存已打开的只读文件源。 */
    static String stageBatch(List<CenterFileClient.OpenedUploadSource> sources, CountDownLatch handoffAck) {
        String batchId = UUID.randomUUID().toString();
        STAGED_BATCHES.put(batchId, new StagedBatch(batchId, new ArrayList<>(sources), handoffAck));
        return batchId;
    }

    /** 启动失败或超时时由确认页回收未接管的 FD，避免句柄泄漏。 */
    static void reclaimUnclaimedBatch(String batchId) {
        if (batchId == null) return;
        StagedBatch batch = STAGED_BATCHES.remove(batchId);
        if (batch != null && batch.claimed.compareAndSet(false, true)) {
            batch.closeAll();
        }
    }

    private final Object lock = new Object();
    private final ArrayDeque<StagedBatch> queue = new ArrayDeque<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    private ExecutorService worker;
    private boolean running;
    private boolean foregroundStarted;
    private volatile boolean cancelledAll;
    private volatile boolean timedOut;
    private volatile String activeTaskId;
    private volatile long lastProgressNotifyAt;

    @Override public void onCreate() {
        super.onCreate();
        ensureChannel();
        worker = Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "center-file-fgs-upload");
            thread.setDaemon(true);
            return thread;
        });
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_CANCEL_ALL.equals(action)) {
            cancelAllAndStop();
            return START_NOT_STICKY;
        }
        if (ACTION_START_BATCH.equals(action)) {
            ensureForeground(getString(R.string.center_file_transfer_preparing), 0, 0, true);
            String batchId = intent.getStringExtra(EXTRA_BATCH_ID);
            StagedBatch batch = batchId == null ? null : STAGED_BATCHES.remove(batchId);
            if (batch == null || !batch.claimed.compareAndSet(false, true)) {
                stopIfIdle();
                return START_NOT_STICKY;
            }
            boolean shouldKick;
            synchronized (lock) {
                cancelledAll = false;
                timedOut = false;
                queue.addLast(batch);
                shouldKick = !running;
                if (shouldKick) running = true;
            }
            // 服务已进入 dataSync 前台态并接管本批只读 FD，通知确认页可安全结束。
            batch.handoffAck.countDown();
            if (shouldKick) {
                worker.execute(this::drainBatches);
            }
            return START_NOT_STICKY;
        }
        stopIfIdle();
        return START_NOT_STICKY;
    }

    @Override public void onTimeout(int startId) {
        handleTimeout();
    }

    @Override public void onTimeout(int startId, int fgsType) {
        handleTimeout();
    }

    private void handleTimeout() {
        timedOut = true;
        cancelAllAndStop();
    }

    private void cancelAllAndStop() {
        cancelledAll = true;
        String taskId = activeTaskId;
        if (taskId != null) {
            CenterFileClient.get(this).cancel(taskId);
        }
        List<StagedBatch> pending = new ArrayList<>();
        synchronized (lock) {
            while (!queue.isEmpty()) {
                pending.add(queue.pollFirst());
            }
        }
        for (StagedBatch batch : pending) {
            batch.closeAll();
        }
        if (timedOut) {
            finishForegroundAndStop(null);
        } else {
            finishForegroundAndStop(getString(R.string.center_file_transfer_cancelled));
        }
    }

    private void drainBatches() {
        while (true) {
            StagedBatch batch;
            synchronized (lock) {
                batch = queue.pollFirst();
                if (batch == null) {
                    running = false;
                    break;
                }
            }
            processBatch(batch);
        }
        main.post(this::stopIfIdle);
    }

    private void processBatch(StagedBatch batch) {
        int total = batch.sources.size();
        int succeeded = 0;
        int failed = 0;
        boolean cancelled = false;
        String lastSucceededName = null;
        String firstError = null;
        CenterFileClient client = CenterFileClient.get(this);

        try {
            for (int index = 0; index < total; index++) {
                CenterFileClient.OpenedUploadSource source = batch.sources.get(index);
                if (source == null) continue;
                if (cancelledAll || timedOut) {
                    cancelled = true;
                    source.close();
                    continue;
                }
                final int fileNumber = index + 1;
                final String displayName = source.displayName;
                updateProgressNotification(displayName, fileNumber, total, 0L, source.knownSizeBytes, true);
                String taskId = UUID.randomUUID().toString();
                activeTaskId = taskId;
                try {
                    JSONObject uploaded = client.uploadSource(source, taskId, progress -> {
                        if ("uploading".equals(progress.optString("status"))) {
                            long loaded = progress.optLong("loadedBytes", 0L);
                            long knownTotal = progress.isNull("totalBytes") ? -1L : progress.optLong("totalBytes", -1L);
                            updateProgressNotification(displayName, fileNumber, total, loaded, knownTotal, false);
                        }
                    });
                    succeeded++;
                    lastSucceededName = uploaded.optString("name", displayName);
                } catch (BridgeException error) {
                    if ("CANCELLED".equals(error.code) || cancelledAll || timedOut) {
                        cancelled = true;
                    } else {
                        failed++;
                        if (firstError == null) {
                            firstError = BotHostUiProtocol.safeMessage(error);
                        }
                    }
                } finally {
                    if (taskId.equals(activeTaskId)) {
                        activeTaskId = null;
                    }
                    source.close();
                }
            }
        } finally {
            batch.closeAll();
        }

        if (succeeded > 0) {
            CenterFileClient.notifyFilesChanged(this);
        }

        final String summary;
        if (timedOut) {
            summary = null;
        } else if (cancelled) {
            summary = getString(R.string.center_file_transfer_cancelled);
        } else if (succeeded == total && total == 1) {
            summary = getString(R.string.center_file_transfer_done_single,
                    lastSucceededName != null ? lastSucceededName : "");
        } else if (succeeded == total && total > 1) {
            summary = getResources().getQuantityString(
                    R.plurals.center_file_transfer_done_multi, total, total);
        } else if (succeeded > 0 && failed > 0) {
            summary = getResources().getQuantityString(
                    R.plurals.center_file_transfer_partial, total, succeeded, total);
        } else {
            summary = getString(R.string.center_file_transfer_failed,
                    firstError != null && !firstError.isEmpty() ? firstError : "网络或服务异常");
        }

        boolean moreQueued;
        synchronized (lock) {
            moreQueued = !queue.isEmpty();
        }
        if (moreQueued && !cancelledAll && !timedOut) {
            if (summary != null) {
                main.post(() -> postResultNotificationIfAllowed(summary));
            }
        } else {
            finishForegroundAndStop(summary);
        }
    }

    private void ensureForeground(String contentText, int max, int progress, boolean indeterminate) {
        Notification notification = buildProgressNotification(contentText, max, progress, indeterminate);
        startForeground(NOTIFICATION_ID_PROGRESS, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        foregroundStarted = true;
    }

    private void updateProgressNotification(String fileName, int index, int total,
                                            long loadedBytes, long totalBytes, boolean force) {
        long now = SystemClock.elapsedRealtime();
        if (!force && now - lastProgressNotifyAt < NOTIFY_THROTTLE_MS) return;
        lastProgressNotifyAt = now;
        String text = getString(R.string.center_file_transfer_progress, fileName, index, total);
        boolean indeterminate = totalBytes <= 0;
        int percent = indeterminate ? 0 : (int) Math.min(100L, Math.max(0L, (loadedBytes * 100L) / totalBytes));
        main.post(() -> {
            if (!foregroundStarted || cancelledAll || timedOut) return;
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                return;
            }
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager == null) return;
            try {
                manager.notify(NOTIFICATION_ID_PROGRESS,
                        buildProgressNotification(text, indeterminate ? 0 : 100, percent, indeterminate));
            } catch (SecurityException ignored) {
                // 用户关闭通知权限时静默跳过更新，传输仍继续完成。
            }
        });
    }

    private Notification buildProgressNotification(String contentText, int max, int progress, boolean indeterminate) {
        Intent cancelIntent = new Intent(this, CenterFileTransferService.class).setAction(ACTION_CANCEL_ALL);
        PendingIntent cancelPending = PendingIntent.getService(
                this,
                0,
                cancelIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Action cancelAction = new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                getString(R.string.center_file_transfer_cancel),
                cancelPending).build();
        return new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentTitle(getString(R.string.center_file_transfer_title))
                .setContentText(contentText)
                .setProgress(max, progress, indeterminate)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_PROGRESS)
                .addAction(cancelAction)
                .build();
    }

    private void finishForegroundAndStop(String resultSummary) {
        main.post(() -> {
            boolean stillBusy;
            synchronized (lock) {
                stillBusy = running && !cancelledAll && !timedOut && !queue.isEmpty();
            }
            if (stillBusy) {
                if (resultSummary != null && !resultSummary.isEmpty()) {
                    postResultNotificationIfAllowed(resultSummary);
                }
                return;
            }
            if (foregroundStarted) {
                foregroundStarted = false;
                stopForeground(STOP_FOREGROUND_REMOVE);
            }
            if (resultSummary != null && !resultSummary.isEmpty()) {
                postResultNotificationIfAllowed(resultSummary);
            }
            stopSelf();
        });
    }

    private void stopIfIdle() {
        boolean idle;
        synchronized (lock) {
            idle = !running && queue.isEmpty();
        }
        if (idle) {
            if (foregroundStarted) {
                foregroundStarted = false;
                stopForeground(STOP_FOREGROUND_REMOVE);
            }
            stopSelf();
        }
    }

    private void postResultNotificationIfAllowed(String summary) {
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null || !manager.areNotificationsEnabled()) return;
        ensureChannel();
        Notification notification = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_upload_done)
                .setContentTitle(getString(R.string.center_file_import_title))
                .setContentText(summary)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .build();
        try {
            manager.notify(NOTIFICATION_ID_RESULT, notification);
        } catch (SecurityException ignored) {
            // 权限在检查后被撤销时静默忽略。
        }
    }

    private void ensureChannel() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                getString(R.string.center_file_transfer_channel),
                NotificationManager.IMPORTANCE_LOW);
        channel.setSound(null, null);
        channel.enableVibration(false);
        manager.createNotificationChannel(channel);
    }

    @Override public void onDestroy() {
        cancelledAll = true;
        String taskId = activeTaskId;
        if (taskId != null) {
            CenterFileClient.get(this).cancel(taskId);
        }
        List<StagedBatch> remaining = new ArrayList<>();
        synchronized (lock) {
            while (!queue.isEmpty()) {
                remaining.add(queue.pollFirst());
            }
        }
        for (StagedBatch batch : remaining) {
            batch.closeAll();
        }
        if (worker != null) {
            worker.shutdownNow();
        }
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }
}
