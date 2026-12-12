package com.example.launcherprobe;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.text.format.Formatter;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.Toast;

import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 中心文件外部「打开方式 / 分享」原生轻量确认页（默认进程、非导出，经独立 alias 暴露）：
 * - 绝不启动 {@link MainActivity}、{@code :tauri_ui}、Host 或任何文件网络请求；
 * - 严格校验动作、组件、URI 数量（<= 16）、scheme（仅 {@code content://}）、拒绝自身/敏感 provider、
 *   目录/树 URI、畸形 Parcelable 与纯 {@code EXTRA_TEXT}，绝不解析 {@code _data} 或访问 URL；
 * - 窗口启用 {@code FLAG_SECURE}，确认按钮启用 {@code setFilterTouchesWhenObscured(true)}；
 * - 点击确认后立即打开只读 FD 并移交短生命周期 {@link CenterFileTransferService}，确认服务已接妥后再退出。
 */
public final class CenterFileImportActivity extends Activity {

    private static final int MAX_PREVIEW_LINES = 5;
    private static final long HANDOFF_TIMEOUT_SECONDS = 5L;

    private final AtomicBoolean confirming = new AtomicBoolean();
    private volatile boolean destroyed;
    private AlertDialog activeDialog;

    static final class ParsedImportIntent {
        final boolean ok;
        final int errorResId;
        final List<Uri> uris;

        private ParsedImportIntent(boolean ok, int errorResId, List<Uri> uris) {
            this.ok = ok;
            this.errorResId = errorResId;
            this.uris = uris;
        }

        static ParsedImportIntent success(List<Uri> uris) {
            return new ParsedImportIntent(true, 0, uris);
        }

        static ParsedImportIntent error(int errorResId) {
            return new ParsedImportIntent(false, errorResId, new ArrayList<>());
        }
    }

    private static final class DisplayItem {
        final Uri uri;
        final String displayName;
        final long sizeBytes;

        DisplayItem(Uri uri, String displayName, long sizeBytes) {
            this.uri = uri;
            this.displayName = displayName;
            this.sizeBytes = sizeBytes;
        }
    }

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);

        ParsedImportIntent parsed = parseImportIntent(this, getIntent());
        if (!parsed.ok) {
            finishWithToast(parsed.errorResId);
            return;
        }

        // 冷启动外部导入仅读取默认进程本地凭据快照以展示可信 Center 主机名，绝不发任何网络请求。
        BotHostClient.CenterFilesCredentials creds = CenterFileClient.tryReadCredentialsSnapshot(this);
        if (creds == null) {
            finishWithToast(R.string.center_file_import_not_configured);
            return;
        }

        final String trustedHost = creds.hostDisplay;
        final List<Uri> candidateUris = parsed.uris;
        Thread inspector = new Thread(() -> inspectAndConfirm(candidateUris, trustedHost),
                "center-file-import-inspect");
        inspector.setDaemon(true);
        inspector.start();
    }

    /**
     * 静态校验外部 Intent：区分 VIEW/SEND alias，限制 <= 16 个去重 {@code content://} URI，
     * 拒绝裸 {@code file://}、目录树、自身/敏感 provider、畸形 Parcelable 与纯文本。
     */
    static ParsedImportIntent parseImportIntent(Context context, Intent intent) {
        if (context == null || intent == null) {
            return ParsedImportIntent.error(R.string.center_file_import_invalid);
        }
        String action = intent.getAction();
        if (!Intent.ACTION_VIEW.equals(action)
                && !Intent.ACTION_SEND.equals(action)
                && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            return ParsedImportIntent.error(R.string.center_file_import_invalid);
        }
        ComponentName component = intent.getComponent();
        if (component != null) {
            String className = component.getClassName();
            if (CenterFileClient.VIEW_ALIAS_CLASS.equals(className) && !Intent.ACTION_VIEW.equals(action)) {
                return ParsedImportIntent.error(R.string.center_file_import_invalid);
            }
            if (CenterFileClient.SHARE_ALIAS_CLASS.equals(className)
                    && !Intent.ACTION_SEND.equals(action)
                    && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
                return ParsedImportIntent.error(R.string.center_file_import_invalid);
            }
        }

        LinkedHashSet<Uri> collected = new LinkedHashSet<>();
        boolean hasTextExtra = false;
        try {
            if (Intent.ACTION_VIEW.equals(action)) {
                Uri data = intent.getData();
                if (data != null) {
                    collected.add(data);
                }
            } else if (Intent.ACTION_SEND.equals(action)) {
                Uri stream = intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
                if (stream != null) {
                    collected.add(stream);
                }
                collectClipUris(intent.getClipData(), collected);
                hasTextExtra = intent.hasExtra(Intent.EXTRA_TEXT);
            } else {
                ArrayList<Uri> streams = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class);
                if (streams != null) {
                    for (Uri uri : streams) {
                        if (uri != null) collected.add(uri);
                    }
                }
                collectClipUris(intent.getClipData(), collected);
                hasTextExtra = intent.hasExtra(Intent.EXTRA_TEXT);
            }
        } catch (RuntimeException malformed) {
            // 调用方可能传入畸形 Parcelable 或非法 extra，绝不崩溃或回显原始异常。
            return ParsedImportIntent.error(R.string.center_file_import_invalid);
        }

        if (collected.isEmpty()) {
            return ParsedImportIntent.error(hasTextExtra
                    ? R.string.center_file_import_text_only
                    : R.string.center_file_import_invalid);
        }
        if (collected.size() > CenterFileClient.MAX_BATCH_FILES) {
            return ParsedImportIntent.error(R.string.center_file_import_too_many);
        }
        List<Uri> validated = new ArrayList<>(collected.size());
        for (Uri uri : collected) {
            if (!CenterFileClient.isAllowedExternalContentUri(context, uri)) {
                return ParsedImportIntent.error(R.string.center_file_import_invalid);
            }
            validated.add(uri);
        }
        return ParsedImportIntent.success(validated);
    }

    private static void collectClipUris(ClipData clip, LinkedHashSet<Uri> out) {
        if (clip == null) return;
        int count = clip.getItemCount();
        // 避免超长 ClipData 消耗无界内存；超过上限 + 1 即可触发 TOO_MANY 拦截。
        int limit = Math.min(count, CenterFileClient.MAX_BATCH_FILES + 1);
        for (int i = 0; i < limit; i++) {
            ClipData.Item item = clip.getItemAt(i);
            if (item != null && item.getUri() != null) {
                out.add(item.getUri());
            }
        }
    }

    /** 仅查询 OpenableColumns.DISPLAY_NAME / SIZE 与 getType；绝不读取 _data，绝不发网络请求。 */
    private void inspectAndConfirm(List<Uri> uris, String trustedHost) {
        ContentResolver resolver = getContentResolver();
        List<DisplayItem> items = new ArrayList<>(uris.size());
        for (Uri uri : uris) {
            if (destroyed) return;
            String mime = null;
            try {
                mime = resolver.getType(uri);
            } catch (RuntimeException ignored) {
                mime = null;
            }
            if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                runOnUiThread(() -> finishWithToast(R.string.center_file_import_invalid));
                return;
            }
            String displayName = null;
            long sizeBytes = -1L;
            try (Cursor cursor = resolver.query(
                    uri,
                    new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE},
                    null,
                    null,
                    null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                        displayName = cursor.getString(nameIdx);
                    }
                    int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                        long value = cursor.getLong(sizeIdx);
                        if (value >= 0) sizeBytes = value;
                    }
                }
            } catch (SecurityException denied) {
                runOnUiThread(() -> finishWithToast(R.string.center_file_import_invalid));
                return;
            } catch (RuntimeException ignored) {
                // 部分 provider 不支持 OpenableColumns 查询，保留兜底文件名，待用户确认后再实际打开流。
            }
            String fallback = uri.getLastPathSegment();
            String safeName = CenterFileClient.sanitizeUploadFileName(
                    displayName != null && !displayName.trim().isEmpty() ? displayName : fallback,
                    mime);
            items.add(new DisplayItem(uri, safeName, sizeBytes));
        }

        runOnUiThread(() -> {
            if (destroyed || isFinishing() || isDestroyed()) return;
            showConfirmDialog(items, trustedHost);
        });
    }

    private void showConfirmDialog(List<DisplayItem> items, String trustedHost) {
        String message = buildConfirmMessage(items, trustedHost);
        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(R.string.center_file_import_title)
                .setMessage(message)
                .setNegativeButton(android.R.string.cancel, (d, which) -> finish())
                .setPositiveButton(R.string.center_file_import_upload_button, null)
                .setOnCancelListener(d -> finish())
                .create();
        if (dialog.getWindow() != null) {
            dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        }
        activeDialog = dialog;
        dialog.show();

        Button positive = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        Button negative = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
        if (positive != null) {
            positive.setFilterTouchesWhenObscured(true);
            positive.setOnClickListener(view -> {
                if (!confirming.compareAndSet(false, true)) return;
                positive.setEnabled(false);
                if (negative != null) negative.setEnabled(false);
                dialog.setCancelable(false);
                startHandoffAsync(items);
            });
        }
    }

    private String buildConfirmMessage(List<DisplayItem> items, String trustedHost) {
        int total = items.size();
        if (total == 1) {
            DisplayItem item = items.get(0);
            return getString(
                    R.string.center_file_import_confirm_single,
                    trustedHost,
                    item.displayName,
                    formatSize(item.sizeBytes));
        }
        StringBuilder listText = new StringBuilder();
        int shown = Math.min(total, MAX_PREVIEW_LINES);
        for (int i = 0; i < shown; i++) {
            DisplayItem item = items.get(i);
            if (i > 0) listText.append('\n');
            listText.append("• ")
                    .append(item.displayName)
                    .append(" (")
                    .append(formatSize(item.sizeBytes))
                    .append(')');
        }
        int remaining = total - shown;
        if (remaining > 0) {
            listText.append('\n').append(getResources().getQuantityString(
                    R.plurals.center_file_import_more_files, remaining, remaining));
        }
        return getResources().getQuantityString(
                R.plurals.center_file_import_confirm_multi,
                total,
                total,
                trustedHost,
                listText.toString());
    }

    private String formatSize(long sizeBytes) {
        if (sizeBytes < 0) {
            return getString(R.string.center_file_import_size_unknown);
        }
        return Formatter.formatShortFileSize(this, sizeBytes);
    }

    /**
     * 仅在用户点击确认后执行：
     * 1) 在本 Activity 存活期间先打开所有只读 FD，确保退出后内核文件描述符仍可读；
     * 2) 启动非导出短生命周期 {@link CenterFileTransferService}（同时附带 ClipData 只读授权），
     *    等待服务进入前台态并接管批次后再结束本确认页。
     */
    private void startHandoffAsync(List<DisplayItem> items) {
        Thread handoff = new Thread(() -> {
            if (CenterFileClient.tryReadCredentialsSnapshot(this) == null) {
                runOnUiThread(() -> finishWithToast(R.string.center_file_import_not_configured));
                return;
            }
            List<CenterFileClient.OpenedUploadSource> opened = new ArrayList<>(items.size());
            try {
                for (DisplayItem item : items) {
                    opened.add(CenterFileClient.openUploadSource(this, item.uri));
                }
            } catch (IOException | SecurityException unreadable) {
                for (CenterFileClient.OpenedUploadSource source : opened) {
                    source.close();
                }
                runOnUiThread(() -> finishWithToast(R.string.center_file_import_invalid));
                return;
            }

            CountDownLatch ack = new CountDownLatch(1);
            String batchId = CenterFileTransferService.stageBatch(opened, ack);
            Intent serviceIntent = new Intent(this, CenterFileTransferService.class)
                    .setAction(CenterFileTransferService.ACTION_START_BATCH)
                    .putExtra(CenterFileTransferService.EXTRA_BATCH_ID, batchId)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            ClipData clip = buildUriClipData(items);
            if (clip != null) {
                serviceIntent.setClipData(clip);
            }

            boolean started = false;
            try {
                startForegroundService(serviceIntent);
                started = ack.await(HANDOFF_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } catch (RuntimeException failure) {
                started = false;
            }

            if (!started) {
                CenterFileTransferService.reclaimUnclaimedBatch(batchId);
                runOnUiThread(() -> finishWithToast(R.string.center_file_import_start_failed));
                return;
            }
            runOnUiThread(() -> finishWithToast(R.string.center_file_import_started));
        }, "center-file-import-handoff");
        handoff.setDaemon(true);
        handoff.start();
    }

    private static ClipData buildUriClipData(List<DisplayItem> items) {
        if (items.isEmpty()) return null;
        ClipData clip = ClipData.newRawUri("center-files", items.get(0).uri);
        for (int i = 1; i < items.size(); i++) {
            clip.addItem(new ClipData.Item(items.get(i).uri));
        }
        return clip;
    }

    private void finishWithToast(int messageResId) {
        if (destroyed || isFinishing() || isDestroyed()) return;
        dismissDialogQuietly();
        Toast.makeText(this, messageResId, Toast.LENGTH_SHORT).show();
        finish();
    }

    private void dismissDialogQuietly() {
        AlertDialog dialog = activeDialog;
        activeDialog = null;
        if (dialog != null && dialog.isShowing()) {
            try {
                dialog.dismiss();
            } catch (RuntimeException ignored) {
            }
        }
    }

    @Override protected void onDestroy() {
        destroyed = true;
        dismissDialogQuietly();
        super.onDestroy();
    }
}
