package com.example.launcherprobe;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ProviderInfo;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.os.SystemClock;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.MimeTypeMap;

import com.example.launcherprobe.BotHostProcess.BridgeException;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

import okhttp3.Call;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.BufferedSink;

/**
 * Center Files Android 原生客户端（默认进程）：
 * - 凭据仅从默认进程 {@link BotHostClient#centerFilesCredentials()} 取得（不依赖活 broker 或剪贴板开关，
 *   支持冷启动外部 Intent，同时在显式断连/凭据阻断/切换中心时拒绝返回陈旧凭据）；
 * - 复用系统根 + 私有 CA 的 OkHttp 构造（禁重定向、保留主机名校验、流式读写）；
 * - 上传经自定义 {@link RequestBody#writeTo(BufferedSink)} 分块读取 {@link ContentResolver} 流/FD，
 *   绝不整文件入内存；下载直接流式写入 {@link MediaStore.Downloads}（{@code Downloads/PiBot/}，
 *   {@code IS_PENDING = 1 -> 验长度与 SHA-256 -> IS_PENDING = 0}）；
 * - 打开已下载文件使用只读 {@code ACTION_VIEW} chooser 并排除 PiBot 自身导入 alias 防循环。
 */
final class CenterFileClient {

    static final String ACTION_FILES_CHANGED = "com.example.launcherprobe.action.CENTER_FILES_CHANGED";
    static final String VIEW_ALIAS_CLASS = "com.example.launcherprobe.CenterFileViewAlias";
    static final String SHARE_ALIAS_CLASS = "com.example.launcherprobe.CenterFileShareAlias";

    static final int MAX_BATCH_FILES = 16;
    static final int MAX_RESOLVE_IDS = 32;
    static final int MAX_FILE_NAME_BYTES = 255;
    static final int MAX_PREVIEW_JSON_BYTES = 256 * 1024;
    static final int MAX_PREVIEW_IMAGE_BYTES = 4 * 1024 * 1024;

    private static final int MAX_LIST_JSON_BYTES = 2 * 1024 * 1024;
    private static final int MAX_META_JSON_BYTES = 256 * 1024;
    private static final int MAX_ERROR_BODY_BYTES = 16 * 1024;
    private static final int STREAM_BUFFER_BYTES = 32 * 1024;
    private static final long PROGRESS_THROTTLE_MS = 150L;
    private static final int MAX_HTTP_CLIENTS = 4;

    private static final MediaType MEDIA_TYPE_JSON = MediaType.parse("application/json; charset=utf-8");
    private static final MediaType MEDIA_TYPE_OCTET_STREAM = MediaType.parse("application/octet-stream");

    private static final Pattern UUID_PATTERN = Pattern.compile(
            "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");
    private static final Pattern SHA256_HEX_PATTERN = Pattern.compile("^[0-9a-fA-F]{64}$");
    private static final Pattern ERROR_CODE_PATTERN = Pattern.compile("^[A-Z0-9_]{2,64}$");
    private static final Pattern WINDOWS_RESERVED_NAME = Pattern.compile(
            "^(?i)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\\..*)?$");

    private static final Set<String> ALLOWED_KINDS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
            "all", "image", "text", "pdf", "media", "archive", "other")));

    private static final Set<String> SENSITIVE_PROVIDERS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
            "settings",
            "com.android.providers.settings",
            "contacts",
            "com.android.contacts",
            "call_log",
            "sms",
            "mms",
            "mms-sms",
            "telephony",
            "com.android.providers.telephony",
            "com.android.voicemail",
            "com.android.calendar",
            "user_dictionary",
            "com.android.providers.userdictionary",
            "com.android.keychain",
            "com.android.blockednumber")));

    private static final Object INSTANCE_LOCK = new Object();
    private static CenterFileClient instance;

    private static final Object HTTP_CLIENTS_LOCK = new Object();
    private static final LinkedHashMap<String, OkHttpClient> HTTP_CLIENTS =
            new LinkedHashMap<>(8, 0.75f, true);

    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private final Context context;
    private final ExecutorService metaExecutor;
    private final ExecutorService transferExecutor;
    private final ConcurrentHashMap<String, ActiveTransfer> activeTransfers = new ConcurrentHashMap<>();

    interface ProgressListener {
        void onProgress(JSONObject progress);
    }

    /** 活跃传输的纯内存句柄（支持即时取消 OkHttp Call 与底层流/FD）。 */
    static final class ActiveTransfer {
        final String taskId;
        private final AtomicBoolean cancelled = new AtomicBoolean();
        private volatile Call call;
        private volatile Closeable closeable;

        ActiveTransfer(String taskId) {
            this.taskId = taskId;
        }

        boolean isCancelled() {
            return cancelled.get();
        }

        void attachCall(Call call) {
            this.call = call;
            if (cancelled.get() && call != null) {
                call.cancel();
            }
        }

        void attachCloseable(Closeable closeable) {
            this.closeable = closeable;
            if (cancelled.get() && closeable != null) {
                closeQuietly(closeable);
            }
        }

        void cancel() {
            cancelled.set(true);
            Call activeCall = call;
            if (activeCall != null) {
                activeCall.cancel();
            }
            Closeable activeStream = closeable;
            if (activeStream != null) {
                closeQuietly(activeStream);
            }
        }
    }

    /** 已接管读取权的只读文件源（打开后的 kernel FD/InputStream 不依赖原 Activity 生命周期）。 */
    static final class OpenedUploadSource implements Closeable {
        final String displayName;
        final String mimeType;
        final long knownSizeBytes;
        private AssetFileDescriptor afd;
        private InputStream fallbackStream;
        private boolean consumed;
        private boolean closed;

        OpenedUploadSource(String displayName, String mimeType, long knownSizeBytes,
                           AssetFileDescriptor afd, InputStream fallbackStream) {
            this.displayName = displayName;
            this.mimeType = mimeType;
            this.knownSizeBytes = knownSizeBytes;
            this.afd = afd;
            this.fallbackStream = fallbackStream;
        }

        synchronized InputStream openStreamOnce() throws IOException {
            if (closed) throw new IOException("文件源已关闭");
            if (consumed) throw new IOException("文件流不可重复读取");
            consumed = true;
            if (afd != null) {
                AssetFileDescriptor descriptor = afd;
                afd = null;
                try {
                    return descriptor.createInputStream();
                } catch (IOException | RuntimeException failure) {
                    closeQuietly(descriptor);
                    throw failure;
                }
            }
            if (fallbackStream != null) {
                InputStream stream = fallbackStream;
                fallbackStream = null;
                return stream;
            }
            throw new IOException("文件源不可读");
        }

        @Override public synchronized void close() {
            closed = true;
            AssetFileDescriptor descriptor = afd;
            afd = null;
            InputStream stream = fallbackStream;
            fallbackStream = null;
            closeQuietly(stream);
            closeQuietly(descriptor);
        }
    }

    static CenterFileClient get(Context context) {
        synchronized (INSTANCE_LOCK) {
            if (instance == null) {
                instance = new CenterFileClient(context.getApplicationContext());
            }
            return instance;
        }
    }

    private CenterFileClient(Context context) {
        this.context = context;
        this.metaExecutor = Executors.newFixedThreadPool(4, runnable -> {
            Thread thread = new Thread(runnable, "center-files-meta");
            thread.setDaemon(true);
            return thread;
        });
        this.transferExecutor = Executors.newFixedThreadPool(2, runnable -> {
            Thread thread = new Thread(runnable, "center-files-transfer");
            thread.setDaemon(true);
            return thread;
        });
    }

    // ---------- 凭据快照与事件广播 ----------

    static BotHostClient.CenterFilesCredentials readCredentialsSnapshot(Context context) throws BridgeException {
        return BotHostClient.get(context.getApplicationContext()).centerFilesCredentials();
    }

    static BotHostClient.CenterFilesCredentials tryReadCredentialsSnapshot(Context context) {
        try {
            return readCredentialsSnapshot(context);
        } catch (BridgeException ignored) {
            return null;
        }
    }

    static void notifyFilesChanged(Context context) {
        BotHostUiBridgeService.emitCenterFilesChanged();
        broadcastFilesChanged(context);
    }

    static void broadcastFilesChanged(Context context) {
        if (context == null) return;
        try {
            context.getApplicationContext().sendBroadcast(
                    new Intent(ACTION_FILES_CHANGED).setPackage(context.getPackageName()));
        } catch (RuntimeException ignored) {
            // 仅通知已活跃的 :tauri_ui 进程，绝不因广播异常影响主流程。
        }
    }

    // ---------- 异步桥接入口（仅默认进程调用） ----------

    CompletableFuture<JSONObject> listAsync(JSONObject params) {
        return runAsync(metaExecutor, () -> {
            JSONObject safe = params == null ? new JSONObject() : params;
            rejectUnknownKeys(safe, "q", "kind", "cursor", "limit");
            String q = optionalNullableString(safe, "q", 256);
            String kind = optionalNullableString(safe, "kind", 32);
            if (kind != null && !kind.isEmpty() && !ALLOWED_KINDS.contains(kind)) {
                throw invalidArgument("kind 无效");
            }
            String cursor = optionalNullableString(safe, "cursor", 512);
            Integer limit = optionalNullableInt(safe, "limit", 1, 100);
            return list(q, kind, cursor, limit);
        });
    }

    CompletableFuture<JSONObject> resolveAsync(JSONObject params) {
        return runAsync(metaExecutor, () -> {
            if (params == null) throw invalidArgument("ids 不能为空");
            rejectUnknownKeys(params, "ids");
            JSONArray rawIds = params.optJSONArray("ids");
            if (rawIds == null) throw invalidArgument("ids 必须是数组");
            if (rawIds.length() > MAX_RESOLVE_IDS) {
                throw invalidArgument("ids 数量不能超过 " + MAX_RESOLVE_IDS);
            }
            List<String> ids = new ArrayList<>(rawIds.length());
            for (int i = 0; i < rawIds.length(); i++) {
                Object item = rawIds.opt(i);
                if (!(item instanceof String) || !isUuid((String) item)) {
                    throw invalidArgument("ids 包含无效的 fileId");
                }
                ids.add((String) item);
            }
            return resolve(ids);
        });
    }

    CompletableFuture<JSONObject> policyAsync(JSONObject params) {
        return runAsync(metaExecutor, () -> {
            if (params != null && params.length() != 0) {
                throw invalidArgument("centerFilesPolicy 不接受参数");
            }
            return policy();
        });
    }

    CompletableFuture<JSONObject> previewAsync(JSONObject params) {
        return runAsync(metaExecutor, () -> {
            if (params == null) throw invalidArgument("fileId 不能为空");
            rejectUnknownKeys(params, "fileId");
            String fileId = requiredUuid(params, "fileId");
            return preview(fileId);
        });
    }

    CompletableFuture<JSONObject> renameAsync(JSONObject params) {
        return runAsync(metaExecutor, () -> {
            if (params == null) throw invalidArgument("重命名参数无效");
            rejectUnknownKeys(params, "fileId", "name");
            String fileId = requiredUuid(params, "fileId");
            String rawName = requiredString(params, "name", 512);
            String validName = validateCenterFileName(rawName);
            return rename(fileId, validName);
        });
    }

    CompletableFuture<JSONObject> deleteAsync(JSONObject params) {
        return runAsync(metaExecutor, () -> {
            if (params == null) throw invalidArgument("fileId 不能为空");
            rejectUnknownKeys(params, "fileId");
            String fileId = requiredUuid(params, "fileId");
            return delete(fileId);
        });
    }

    CompletableFuture<JSONObject> downloadAsync(JSONObject params) {
        return runAsync(transferExecutor, () -> {
            if (params == null) throw invalidArgument("下载参数无效");
            rejectUnknownKeys(params, "fileId", "name", "mime", "taskId");
            String fileId = requiredUuid(params, "fileId");
            String name = requiredString(params, "name", 512);
            String mime = optionalNullableString(params, "mime", 256);
            String taskId = optionalNullableString(params, "taskId", 128);
            if (taskId == null || taskId.isEmpty()) {
                taskId = UUID.randomUUID().toString();
            }
            return downloadToDownloads(fileId, name, mime, taskId);
        });
    }

    CompletableFuture<JSONObject> cancelAsync(JSONObject params) {
        try {
            if (params == null) throw invalidArgument("taskId 不能为空");
            rejectUnknownKeys(params, "taskId");
            String taskId = requiredString(params, "taskId", 128);
            boolean cancelled = cancel(taskId);
            return CompletableFuture.completedFuture(BotHostUiProtocol.object("cancelled", cancelled));
        } catch (Throwable failure) {
            CompletableFuture<JSONObject> failed = new CompletableFuture<>();
            failed.completeExceptionally(failure);
            return failed;
        }
    }

    /**
     * 内部桥接方法（仅 {@link BotHostTauriPlugin} 在原生 {@code ACTION_OPEN_DOCUMENT} 返回后调用，
     * 绝不暴露给 WebView）：先立即打开本批所有可读 FD，再逐一流式直传到 Center。
     */
    CompletableFuture<JSONObject> uploadPickedUrisAsync(JSONObject params, ProgressListener listener) {
        return runAsync(transferExecutor, () -> {
            if (params == null) throw invalidArgument("uris 不能为空");
            rejectUnknownKeys(params, "uris", "skipped");
            JSONArray rawUris = params.optJSONArray("uris");
            if (rawUris == null || rawUris.length() == 0) {
                throw invalidArgument("未选择可上传文件");
            }
            if (rawUris.length() > MAX_BATCH_FILES) {
                throw new BridgeException("TOO_MANY", "not-sent", "一次最多选择 16 个文件");
            }
            JSONArray skipped = new JSONArray();
            JSONArray rawSkipped = params.optJSONArray("skipped");
            if (rawSkipped != null) {
                for (int i = 0; i < rawSkipped.length() && skipped.length() < MAX_BATCH_FILES; i++) {
                    String item = rawSkipped.optString(i, "").trim();
                    if (!item.isEmpty()) skipped.put(item);
                }
            }
            List<OpenedUploadSource> opened = new ArrayList<>(rawUris.length());
            try {
                // 尽快打开所有 kernel FD，避免后续 UI 切换导致临时 URI 权限被系统收回。
                for (int i = 0; i < rawUris.length(); i++) {
                    Object raw = rawUris.opt(i);
                    if (!(raw instanceof String) || ((String) raw).isEmpty()) continue;
                    Uri uri = Uri.parse((String) raw);
                    if (!isAllowedExternalContentUri(context, uri)) {
                        skipped.put(safeLabelForSkipped(uri));
                        continue;
                    }
                    try {
                        opened.add(openUploadSource(context, uri));
                    } catch (IOException | SecurityException unreadable) {
                        skipped.put(safeLabelForSkipped(uri));
                    }
                }
                if (opened.isEmpty()) {
                    throw new BridgeException("INVALID_ARGUMENT", "not-sent", "所选文件不可读取或不受支持");
                }
                JSONArray uploaded = new JSONArray();
                BridgeException firstFailure = null;
                boolean anyCancelled = false;
                for (OpenedUploadSource source : opened) {
                    String taskId = UUID.randomUUID().toString();
                    try {
                        JSONObject file = uploadSource(source, taskId, listener);
                        uploaded.put(file);
                    } catch (BridgeException error) {
                        if ("CANCELLED".equals(error.code)) {
                            anyCancelled = true;
                        } else if (firstFailure == null) {
                            firstFailure = error;
                        }
                    } finally {
                        source.close();
                    }
                }
                if (uploaded.length() > 0) {
                    notifyFilesChanged(context);
                } else if (firstFailure != null) {
                    throw firstFailure;
                }
                return new JSONObject()
                        .put("files", uploaded)
                        .put("skipped", skipped)
                        .put("cancelled", uploaded.length() == 0 && anyCancelled);
            } finally {
                for (OpenedUploadSource source : opened) {
                    closeQuietly(source);
                }
            }
        });
    }

    // ---------- 同步核心 API ----------

    JSONObject list(String q, String kind, String cursor, Integer limit) throws BridgeException {
        BotHostClient.CenterFilesCredentials creds = readCredentialsSnapshot(context);
        HttpUrl base = HttpUrl.parse(creds.origin + "/api/host/files");
        if (base == null) throw new BridgeException("CREDENTIALS", "not-sent", "中心地址无效");
        HttpUrl.Builder url = base.newBuilder();
        if (q != null && !q.isEmpty()) url.addQueryParameter("q", q);
        if (kind != null && !kind.isEmpty() && !"all".equals(kind)) url.addQueryParameter("kind", kind);
        if (cursor != null && !cursor.isEmpty()) url.addQueryParameter("cursor", cursor);
        if (limit != null) url.addQueryParameter("limit", String.valueOf(limit));
        Request request = authorizedRequest(creds, url.build()).get().build();
        return executeJson(creds, request, MAX_LIST_JSON_BYTES);
    }

    JSONObject resolve(List<String> ids) throws BridgeException {
        if (ids == null || ids.isEmpty()) {
            return BotHostUiProtocol.object("libraryId", "", "items", new JSONArray());
        }
        if (ids.size() > MAX_RESOLVE_IDS) {
            throw invalidArgument("ids 数量不能超过 " + MAX_RESOLVE_IDS);
        }
        StringBuilder joined = new StringBuilder();
        for (int i = 0; i < ids.size(); i++) {
            String id = ids.get(i);
            if (!isUuid(id)) throw invalidArgument("fileId 无效");
            if (i > 0) joined.append(',');
            joined.append(id);
        }
        BotHostClient.CenterFilesCredentials creds = readCredentialsSnapshot(context);
        HttpUrl base = HttpUrl.parse(creds.origin + "/api/host/files/resolve");
        if (base == null) throw new BridgeException("CREDENTIALS", "not-sent", "中心地址无效");
        HttpUrl url = base.newBuilder().addQueryParameter("ids", joined.toString()).build();
        Request request = authorizedRequest(creds, url).get().build();
        return executeJson(creds, request, MAX_LIST_JSON_BYTES);
    }

    JSONObject policy() throws BridgeException {
        BotHostClient.CenterFilesCredentials creds = readCredentialsSnapshot(context);
        HttpUrl url = HttpUrl.parse(creds.origin + "/api/host/files/policy");
        if (url == null) throw new BridgeException("CREDENTIALS", "not-sent", "中心地址无效");
        Request request = authorizedRequest(creds, url).get().build();
        return executeJson(creds, request, MAX_META_JSON_BYTES);
    }

    JSONObject preview(String fileId) throws BridgeException {
        if (!isUuid(fileId)) throw invalidArgument("fileId 无效");
        BotHostClient.CenterFilesCredentials creds = readCredentialsSnapshot(context);
        HttpUrl url = HttpUrl.parse(creds.origin + "/api/host/files/" + fileId + "/preview");
        if (url == null) throw new BridgeException("CREDENTIALS", "not-sent", "中心地址无效");
        Request request = authorizedRequest(creds, url).get().build();
        Call call = httpClient(creds.caPem).newCall(request);
        try (Response response = call.execute()) {
            if (response.code() == 415) {
                return BotHostUiProtocol.object("kind", "none");
            }
            if (!response.isSuccessful()) {
                throw parseHttpError(response);
            }
            ResponseBody body = response.body();
            if (body == null) {
                return BotHostUiProtocol.object("kind", "none");
            }
            String contentType = baseMime(response.header("Content-Type"));
            if ("application/json".equals(contentType)) {
                byte[] raw = readBoundedBytes(body, MAX_PREVIEW_JSON_BYTES);
                JSONObject json = parseJsonObject(new String(raw, StandardCharsets.UTF_8));
                if ("text".equals(json.optString("previewKind"))) {
                    return new JSONObject()
                            .put("kind", "text")
                            .put("text", json.optString("text", ""))
                            .put("truncated", json.optBoolean("truncated", false));
                }
                return BotHostUiProtocol.object("kind", "none");
            }
            if ("image/jpeg".equals(contentType) || "image/png".equals(contentType)) {
                long declaredLength = body.contentLength();
                if (declaredLength > MAX_PREVIEW_IMAGE_BYTES) {
                    return BotHostUiProtocol.object("kind", "none");
                }
                byte[] imageBytes = readBoundedBytes(body, MAX_PREVIEW_IMAGE_BYTES);
                if (!matchesImageSignature(contentType, imageBytes)) {
                    return BotHostUiProtocol.object("kind", "none");
                }
                return new JSONObject()
                        .put("kind", "image")
                        .put("mime", contentType)
                        .put("dataBase64", Base64.encodeToString(imageBytes, Base64.NO_WRAP));
            }
            // HTML / SVG / PDF / 任意未知二进制绝不以活动文档或图片返回。
            return BotHostUiProtocol.object("kind", "none");
        } catch (BridgeException error) {
            throw error;
        } catch (SSLException ssl) {
            throw new BridgeException("CERTIFICATE_ERROR", "not-sent", "中心证书校验失败");
        } catch (IOException io) {
            throw new BridgeException("NETWORK", "unconfirmed", "预览加载失败");
        } catch (JSONException invalid) {
            throw new BridgeException("PROTOCOL", "responded", "预览响应格式无效");
        }
    }

    JSONObject rename(String fileId, String validName) throws BridgeException {
        if (!isUuid(fileId)) throw invalidArgument("fileId 无效");
        String checkedName = validateCenterFileName(validName);
        BotHostClient.CenterFilesCredentials creds = readCredentialsSnapshot(context);
        HttpUrl url = HttpUrl.parse(creds.origin + "/api/host/files/" + fileId);
        if (url == null) throw new BridgeException("CREDENTIALS", "not-sent", "中心地址无效");
        JSONObject payload = BotHostUiProtocol.object("name", checkedName);
        RequestBody body = RequestBody.create(MEDIA_TYPE_JSON, payload.toString());
        Request request = authorizedRequest(creds, url).patch(body).build();
        JSONObject result = executeJson(creds, request, MAX_META_JSON_BYTES);
        notifyFilesChanged(context);
        return result;
    }

    JSONObject delete(String fileId) throws BridgeException {
        if (!isUuid(fileId)) throw invalidArgument("fileId 无效");
        BotHostClient.CenterFilesCredentials creds = readCredentialsSnapshot(context);
        HttpUrl url = HttpUrl.parse(creds.origin + "/api/host/files/" + fileId);
        if (url == null) throw new BridgeException("CREDENTIALS", "not-sent", "中心地址无效");
        Request request = authorizedRequest(creds, url).delete().build();
        JSONObject result = executeJson(creds, request, MAX_META_JSON_BYTES);
        notifyFilesChanged(context);
        return result;
    }

    /**
     * 流式 multipart 上传（绝不将完整文件读入内存；支持未知长度分块发送与随时取消）。
     */
    JSONObject uploadSource(OpenedUploadSource source, String taskId, ProgressListener listener)
            throws BridgeException {
        if (source == null) throw invalidArgument("文件源为空");
        String effectiveTaskId = (taskId == null || taskId.isEmpty()) ? UUID.randomUUID().toString() : taskId;
        String safeName = sanitizeUploadFileName(source.displayName, source.mimeType);
        Long totalBytes = source.knownSizeBytes >= 0 ? source.knownSizeBytes : null;
        BotHostClient.CenterFilesCredentials creds = readCredentialsSnapshot(context);
        HttpUrl base = HttpUrl.parse(creds.origin + "/api/host/files");
        if (base == null) throw new BridgeException("CREDENTIALS", "not-sent", "中心地址无效");
        HttpUrl url = base.newBuilder().addQueryParameter("name", safeName).build();

        ActiveTransfer transfer = new ActiveTransfer(effectiveTaskId);
        activeTransfers.put(effectiveTaskId, transfer);
        long[] loadedRef = new long[]{0L};
        InputStream openedStream = null;
        emitProgress(listener, effectiveTaskId, safeName, 0L, totalBytes, "uploading", null, null);
        try {
            final InputStream stream = source.openStreamOnce();
            openedStream = stream;
            transfer.attachCloseable(stream);
            MediaType partType = parseSafeMediaType(source.mimeType);
            RequestBody streamingBody = new RequestBody() {
                @Override public MediaType contentType() {
                    return partType;
                }

                @Override public long contentLength() {
                    // 始终使用分块传输，避免第三方 ContentProvider 虚报 OpenableColumns.SIZE 导致协议异常。
                    return -1L;
                }

                @Override public void writeTo(BufferedSink sink) throws IOException {
                    byte[] buffer = new byte[STREAM_BUFFER_BYTES];
                    long loaded = 0L;
                    long lastEmit = SystemClock.elapsedRealtime();
                    try {
                        int read;
                        while ((read = stream.read(buffer)) >= 0) {
                            if (transfer.isCancelled()) {
                                throw new IOException("upload cancelled");
                            }
                            if (read == 0) continue;
                            sink.write(buffer, 0, read);
                            loaded += read;
                            loadedRef[0] = loaded;
                            long now = SystemClock.elapsedRealtime();
                            if (now - lastEmit >= PROGRESS_THROTTLE_MS) {
                                lastEmit = now;
                                emitProgress(listener, effectiveTaskId, safeName, loaded, totalBytes,
                                        "uploading", null, null);
                            }
                        }
                    } finally {
                        closeQuietly(stream);
                    }
                }
            };

            MultipartBody multipart = new MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart("file", safeName, streamingBody)
                    .build();

            Request request = authorizedRequest(creds, url).post(multipart).build();
            OkHttpClient uploadClient = httpClient(creds.caPem).newBuilder()
                    .retryOnConnectionFailure(false)
                    .build();
            Call call = uploadClient.newCall(request);
            transfer.attachCall(call);

            try (Response response = call.execute()) {
                if (transfer.isCancelled()) {
                    throw new BridgeException("CANCELLED", "unconfirmed", "上传已取消");
                }
                if (!response.isSuccessful()) {
                    throw parseHttpError(response);
                }
                ResponseBody body = response.body();
                if (body == null) {
                    throw new BridgeException("PROTOCOL", "responded", "上传响应为空");
                }
                byte[] raw = readBoundedBytes(body, MAX_META_JSON_BYTES);
                JSONObject json = parseJsonObject(new String(raw, StandardCharsets.UTF_8));
                JSONObject file = json.optJSONObject("file");
                if (file == null || file.optString("fileId").isEmpty()) {
                    throw new BridgeException("PROTOCOL", "responded", "上传响应缺少文件元数据");
                }
                long finalSize = file.optLong("sizeBytes", loadedRef[0]);
                emitProgress(listener, effectiveTaskId, file.optString("name", safeName),
                        finalSize, finalSize, "done", file, null);
                return file;
            }
        } catch (BridgeException error) {
            if ("CANCELLED".equals(error.code) || transfer.isCancelled()) {
                emitProgress(listener, effectiveTaskId, safeName, loadedRef[0], totalBytes,
                        "cancelled", null, null);
                throw new BridgeException("CANCELLED", "unconfirmed", "上传已取消");
            }
            emitProgress(listener, effectiveTaskId, safeName, loadedRef[0], totalBytes,
                    "error", null, safeErrorMessage(error));
            throw error;
        } catch (SSLException ssl) {
            BridgeException error = new BridgeException("CERTIFICATE_ERROR", "not-sent", "中心证书校验失败");
            emitProgress(listener, effectiveTaskId, safeName, loadedRef[0], totalBytes,
                    "error", null, error.getMessage());
            throw error;
        } catch (IOException io) {
            if (transfer.isCancelled()) {
                emitProgress(listener, effectiveTaskId, safeName, loadedRef[0], totalBytes,
                        "cancelled", null, null);
                throw new BridgeException("CANCELLED", "unconfirmed", "上传已取消");
            }
            BridgeException error = new BridgeException("NETWORK", "unconfirmed", "文件上传失败，请检查网络");
            emitProgress(listener, effectiveTaskId, safeName, loadedRef[0], totalBytes,
                    "error", null, error.getMessage());
            throw error;
        } finally {
            activeTransfers.remove(effectiveTaskId, transfer);
            closeQuietly(openedStream);
            source.close();
        }
    }

    /**
     * 流式下载到系统 {@link MediaStore.Downloads}（{@code Downloads/PiBot/}）。
     * 先写 {@code IS_PENDING = 1}，逐块校验长度与 SHA-256，校验通过后置 {@code IS_PENDING = 0}；
     * 失败或取消仅删除本次由本应用创建的 pending URI。不申请传统存储权限，不使用 {@code DownloadManager}。
     */
    JSONObject downloadToDownloads(String fileId, String requestedName, String requestedMime, String taskId)
            throws BridgeException {
        if (!isUuid(fileId)) throw invalidArgument("fileId 无效");
        String safeName = safeDownloadFileName(requestedName);
        String effectiveTaskId = (taskId == null || taskId.isEmpty()) ? UUID.randomUUID().toString() : taskId;
        BotHostClient.CenterFilesCredentials creds = readCredentialsSnapshot(context);
        HttpUrl url = HttpUrl.parse(creds.origin + "/api/host/files/" + fileId + "/content");
        if (url == null) throw new BridgeException("CREDENTIALS", "not-sent", "中心地址无效");

        ActiveTransfer transfer = new ActiveTransfer(effectiveTaskId);
        activeTransfers.put(effectiveTaskId, transfer);
        ContentResolver resolver = context.getContentResolver();
        Uri pendingUri = null;
        boolean published = false;
        try {
            Request request = authorizedRequest(creds, url).get().build();
            OkHttpClient downloadClient = httpClient(creds.caPem).newBuilder()
                    .retryOnConnectionFailure(false)
                    .build();
            Call call = downloadClient.newCall(request);
            transfer.attachCall(call);

            try (Response response = call.execute()) {
                if (transfer.isCancelled()) {
                    throw new BridgeException("CANCELLED", "unconfirmed", "下载已取消");
                }
                if (!response.isSuccessful()) {
                    throw parseHttpError(response);
                }
                ResponseBody body = response.body();
                if (body == null) {
                    throw new BridgeException("PROTOCOL", "responded", "下载响应为空");
                }
                long expectedLength = parseExpectedLength(response.header("Content-Length"), body.contentLength());
                String expectedSha256 = parseExpectedSha256(
                        response.header("ETag"), response.header("X-File-Sha256"));
                String safeMime = resolveDownloadMime(requestedMime, response.header("Content-Type"));

                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
                values.put(MediaStore.MediaColumns.MIME_TYPE, safeMime);
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/PiBot/");
                values.put(MediaStore.MediaColumns.IS_PENDING, 1);

                pendingUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (pendingUri == null) {
                    throw new BridgeException("IO_ERROR", "not-sent", "无法在系统下载目录创建文件");
                }

                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long written = 0L;
                try (InputStream in = body.byteStream();
                     OutputStream out = resolver.openOutputStream(pendingUri, "w")) {
                    if (out == null) {
                        throw new BridgeException("IO_ERROR", "not-sent", "无法写入系统下载文件");
                    }
                    transfer.attachCloseable(in);
                    byte[] buffer = new byte[STREAM_BUFFER_BYTES];
                    int count;
                    while ((count = in.read(buffer)) >= 0) {
                        if (transfer.isCancelled()) {
                            throw new BridgeException("CANCELLED", "unconfirmed", "下载已取消");
                        }
                        if (count == 0) continue;
                        out.write(buffer, 0, count);
                        digest.update(buffer, 0, count);
                        written += count;
                    }
                    out.flush();
                }

                if (transfer.isCancelled()) {
                    throw new BridgeException("CANCELLED", "unconfirmed", "下载已取消");
                }
                if (expectedLength >= 0 && written != expectedLength) {
                    throw new BridgeException("DOWNLOAD_CORRUPT", "responded", "下载文件大小不完整");
                }
                String actualSha256 = toHex(digest.digest());
                if (expectedSha256 != null && !expectedSha256.equalsIgnoreCase(actualSha256)) {
                    throw new BridgeException("DOWNLOAD_CORRUPT", "responded", "下载文件校验和不匹配");
                }

                ContentValues publishValues = new ContentValues();
                publishValues.put(MediaStore.MediaColumns.IS_PENDING, 0);
                int updated = resolver.update(pendingUri, publishValues, null, null);
                if (updated <= 0) {
                    throw new BridgeException("IO_ERROR", "unconfirmed", "无法提交已下载文件");
                }
                published = true;

                String finalName = queryDisplayName(resolver, pendingUri);
                if (finalName == null || finalName.trim().isEmpty()) {
                    finalName = safeName;
                }
                return new JSONObject()
                        .put("contentUri", pendingUri.toString())
                        .put("displayName", finalName)
                        .put("sha256", actualSha256)
                        .put("sizeBytes", written);
            }
        } catch (BridgeException error) {
            if (!published && pendingUri != null) {
                deleteOwnedPendingUri(resolver, pendingUri);
            }
            throw error;
        } catch (NoSuchAlgorithmException impossible) {
            if (!published && pendingUri != null) {
                deleteOwnedPendingUri(resolver, pendingUri);
            }
            throw new AssertionError(impossible);
        } catch (SSLException ssl) {
            if (!published && pendingUri != null) {
                deleteOwnedPendingUri(resolver, pendingUri);
            }
            throw new BridgeException("CERTIFICATE_ERROR", "not-sent", "中心证书校验失败");
        } catch (IOException | RuntimeException | JSONException failure) {
            if (!published && pendingUri != null) {
                deleteOwnedPendingUri(resolver, pendingUri);
            }
            if (transfer.isCancelled()) {
                throw new BridgeException("CANCELLED", "unconfirmed", "下载已取消");
            }
            throw new BridgeException("NETWORK", "unconfirmed", "文件下载失败");
        } finally {
            activeTransfers.remove(effectiveTaskId, transfer);
        }
    }

    boolean cancel(String taskId) {
        if (taskId == null || taskId.isEmpty()) return false;
        ActiveTransfer transfer = activeTransfers.get(taskId);
        if (transfer == null) return false;
        transfer.cancel();
        return true;
    }

    void cancelAll() {
        for (ActiveTransfer transfer : activeTransfers.values()) {
            transfer.cancel();
        }
    }

    // ---------- 打开已下载文件与本机 VIEW alias 开关（可在 :tauri_ui 调用） ----------

    /**
     * 对已完成的系统下载 URI 发起只读 {@code ACTION_VIEW} chooser，并排除 PiBot 自身所有外部导入入口，
     * 防止「下载 -> 打开 -> 再次上传到 PiBot」循环。
     */
    static void openDownloaded(Context context, Uri contentUri, String mime) throws BridgeException {
        if (context == null || contentUri == null || !"content".equals(contentUri.getScheme())) {
            throw invalidArgument("无效的下载文件 URI");
        }
        String authority = normalizedAuthority(contentUri);
        String path = contentUri.getPath();
        if (!MediaStore.AUTHORITY.equals(authority)
                || path == null || !path.contains("/downloads/") || path.contains("..")) {
            throw invalidArgument("仅允许打开系统下载目录中的已保存文件");
        }
        String resolvedMime = sanitizeMimeForView(mime);
        if (resolvedMime == null) {
            try {
                resolvedMime = sanitizeMimeForView(context.getContentResolver().getType(contentUri));
            } catch (RuntimeException ignored) {
                resolvedMime = null;
            }
        }
        if (resolvedMime == null) {
            resolvedMime = "*/*";
        }
        Intent viewIntent = new Intent(Intent.ACTION_VIEW);
        viewIntent.setDataAndType(contentUri, resolvedMime);
        // 严格只读授权，绝不附带 FLAG_GRANT_WRITE_URI_PERMISSION。
        viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

        Intent chooser = Intent.createChooser(
                viewIntent, context.getString(R.string.center_file_open_chooser_title));
        String pkg = context.getPackageName();
        chooser.putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, new ComponentName[]{
                new ComponentName(pkg, VIEW_ALIAS_CLASS),
                new ComponentName(pkg, SHARE_ALIAS_CLASS),
                new ComponentName(pkg, CenterFileImportActivity.class.getName()),
                new ComponentName(pkg, ClipboardSyncShareActivity.class.getName())
        });
        if (!(context instanceof Activity)) {
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        try {
            context.startActivity(chooser);
        } catch (ActivityNotFoundException none) {
            throw new BridgeException("NOT_AVAILABLE", "not-sent", "没有可打开该文件的应用");
        } catch (SecurityException | IllegalArgumentException failure) {
            throw new BridgeException("NOT_AVAILABLE", "not-sent", "无法打开已下载文件");
        }
    }

    static boolean isViewImportAliasEnabled(Context context) {
        PackageManager pm = context.getPackageManager();
        ComponentName alias = new ComponentName(context.getPackageName(), VIEW_ALIAS_CLASS);
        int state = pm.getComponentEnabledSetting(alias);
        return state == PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                || state == PackageManager.COMPONENT_ENABLED_STATE_DEFAULT;
    }

    static boolean setViewImportAliasEnabled(Context context, boolean enabled) {
        PackageManager pm = context.getPackageManager();
        ComponentName alias = new ComponentName(context.getPackageName(), VIEW_ALIAS_CLASS);
        int nextState = enabled
                ? PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                : PackageManager.COMPONENT_ENABLED_STATE_DISABLED;
        pm.setComponentEnabledSetting(alias, nextState, PackageManager.DONT_KILL_APP);
        return isViewImportAliasEnabled(context);
    }

    // ---------- 外部 URI 与元数据安全校验 ----------

    /**
     * 校验外部或系统文档选择器返回的 URI：仅允许 {@code content://}，拒绝自身/敏感 provider 与目录树 URI，
     * 绝不解析 {@code _data} 或访问 URL。
     */
    static boolean isAllowedExternalContentUri(Context context, Uri uri) {
        if (context == null || uri == null) return false;
        if (!"content".equals(uri.getScheme())) return false;
        String authority = normalizedAuthority(uri);
        if (authority == null || authority.isEmpty()) return false;
        if (authority.contains("..") || authority.contains("/") || authority.contains("\\")) {
            return false;
        }
        for (int i = 0; i < authority.length(); i++) {
            char ch = authority.charAt(i);
            if (ch <= 0x20 || ch == 0x7F) return false;
        }
        String pkg = context.getPackageName().toLowerCase(Locale.ROOT);
        if (authority.equals(pkg) || authority.startsWith(pkg + ".")) {
            return false;
        }
        if (SENSITIVE_PROVIDERS.contains(authority)) {
            return false;
        }
        if (DocumentsContract.isTreeUri(uri)) {
            return false;
        }
        PackageManager pm = context.getPackageManager();
        String rawAuthority = rawAuthorityWithoutUserInfo(uri);
        ProviderInfo info = resolveProviderInfo(pm, rawAuthority);
        if (info == null && !authority.equals(rawAuthority)) {
            info = resolveProviderInfo(pm, authority);
        }
        if (info != null && pkg.equalsIgnoreCase(info.packageName)) {
            return false;
        }
        return true;
    }

    @SuppressWarnings("deprecation")
    private static ProviderInfo resolveProviderInfo(PackageManager pm, String authority) {
        if (pm == null || authority == null || authority.isEmpty()) return null;
        try {
            ProviderInfo info = pm.resolveContentProvider(authority, PackageManager.ComponentInfoFlags.of(0));
            if (info != null) return info;
        } catch (RuntimeException ignored) {
            // 部分测试环境（如 Robolectric）仅 shadow 旧的 int flags 重载，回退查询以保持一致。
        }
        try {
            return pm.resolveContentProvider(authority, 0);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    /** 仅查询 OpenableColumns.DISPLAY_NAME / SIZE 与 ContentResolver.getType；绝不查询 _data。 */
    static OpenedUploadSource openUploadSource(Context context, Uri uri) throws IOException {
        if (!isAllowedExternalContentUri(context, uri)) {
            throw new SecurityException("不支持的内容来源");
        }
        ContentResolver resolver = context.getContentResolver();
        String mimeType = null;
        try {
            mimeType = resolver.getType(uri);
        } catch (RuntimeException ignored) {
            mimeType = null;
        }
        if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mimeType)) {
            throw new IOException("不支持上传目录");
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
                int nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIndex >= 0 && !cursor.isNull(nameIndex)) {
                    displayName = cursor.getString(nameIndex);
                }
                int sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) {
                    long value = cursor.getLong(sizeIndex);
                    if (value >= 0) sizeBytes = value;
                }
            }
        } catch (RuntimeException ignored) {
            // 元数据查询失败不阻塞，只要后续可打开可读流即可。
        }

        AssetFileDescriptor afd = null;
        InputStream fallbackStream = null;
        try {
            afd = resolver.openAssetFileDescriptor(uri, "r");
        } catch (FileNotFoundException | SecurityException | IllegalArgumentException e) {
            afd = null;
        }
        if (afd != null) {
            long declared = afd.getDeclaredLength();
            if (sizeBytes < 0 && declared >= 0) {
                sizeBytes = declared;
            } else if (sizeBytes < 0 && afd.getLength() >= 0) {
                sizeBytes = afd.getLength();
            }
        } else {
            fallbackStream = resolver.openInputStream(uri);
            if (fallbackStream == null) {
                throw new FileNotFoundException("无法打开所选文件");
            }
        }
        String finalName = sanitizeUploadFileName(
                displayName != null && !displayName.trim().isEmpty() ? displayName : fallbackSegment(uri),
                mimeType);
        return new OpenedUploadSource(finalName, mimeType, sizeBytes, afd, fallbackStream);
    }

    // ---------- 名称与参数校验（与 center-contract/files.js 严格一致） ----------

    static boolean isUuid(String value) {
        return value != null && UUID_PATTERN.matcher(value).matches();
    }

    static String validateCenterFileName(String raw) throws BridgeException {
        if (raw == null) throw invalidArgument("文件名不能为空");
        String normalized = Normalizer.normalize(raw, Normalizer.Form.NFC);
        if (normalized.isEmpty() || ".".equals(normalized) || "..".equals(normalized)) {
            throw invalidArgument("文件名无效");
        }
        if (normalized.getBytes(StandardCharsets.UTF_8).length > MAX_FILE_NAME_BYTES) {
            throw invalidArgument("文件名过长");
        }
        for (int i = 0; i < normalized.length(); i++) {
            char c = normalized.charAt(i);
            if (c == '/' || c == '\\' || c == '\0' || c < 0x20 || c == 0x7F || isBidiOverride(c)) {
                throw invalidArgument("文件名包含非法字符");
            }
        }
        return normalized;
    }

    static String sanitizeUploadFileName(String rawName, String mimeType) {
        String source = rawName == null ? "" : Normalizer.normalize(rawName.trim(), Normalizer.Form.NFC);
        StringBuilder cleaned = new StringBuilder(source.length());
        for (int i = 0; i < source.length(); i++) {
            char c = source.charAt(i);
            if (c == '/' || c == '\\' || c == '\0' || c < 0x20 || c == 0x7F || isBidiOverride(c)) {
                cleaned.append('_');
            } else {
                cleaned.append(c);
            }
        }
        String candidate = cleaned.toString().trim();
        if (candidate.isEmpty() || ".".equals(candidate) || "..".equals(candidate)) {
            String ext = extensionForMime(mimeType);
            candidate = ext == null ? "file" : "file." + ext;
        }
        return truncateUtf8PreservingExtension(candidate, MAX_FILE_NAME_BYTES);
    }

    static String safeDownloadFileName(String rawName) {
        String source = rawName == null ? "" : Normalizer.normalize(rawName.trim(), Normalizer.Form.NFC);
        StringBuilder cleaned = new StringBuilder(source.length());
        for (int i = 0; i < source.length(); i++) {
            char c = source.charAt(i);
            if (c == '/' || c == '\\' || c == ':' || c == '*' || c == '?' || c == '"'
                    || c == '<' || c == '>' || c == '|' || c == '\0'
                    || c < 0x20 || c == 0x7F || isBidiOverride(c)) {
                cleaned.append('_');
            } else {
                cleaned.append(c);
            }
        }
        String candidate = cleaned.toString().trim();
        while (candidate.endsWith(".") || candidate.endsWith(" ")) {
            candidate = candidate.substring(0, candidate.length() - 1);
        }
        if (candidate.isEmpty() || ".".equals(candidate) || "..".equals(candidate)) {
            candidate = "download";
        }
        if (WINDOWS_RESERVED_NAME.matcher(candidate).matches()) {
            candidate = "_" + candidate;
        }
        return truncateUtf8PreservingExtension(candidate, 200);
    }

    private static boolean isBidiOverride(char c) {
        return (c >= '\u202A' && c <= '\u202E') || (c >= '\u2066' && c <= '\u2069');
    }

    private static String extensionForMime(String mimeType) {
        String base = baseMime(mimeType);
        if (base == null || base.isEmpty() || "application/octet-stream".equals(base)) return null;
        String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(base);
        return (ext == null || ext.isEmpty() || ext.length() > 12) ? null : ext;
    }

    private static String truncateUtf8PreservingExtension(String name, int maxBytes) {
        if (name.getBytes(StandardCharsets.UTF_8).length <= maxBytes) return name;
        String ext = "";
        String stem = name;
        int dot = name.lastIndexOf('.');
        if (dot > 0 && dot < name.length() - 1) {
            String possibleExt = name.substring(dot);
            if (possibleExt.getBytes(StandardCharsets.UTF_8).length <= 32) {
                ext = possibleExt;
                stem = name.substring(0, dot);
            }
        }
        int budget = maxBytes - ext.getBytes(StandardCharsets.UTF_8).length;
        StringBuilder sb = new StringBuilder();
        int bytes = 0;
        int index = 0;
        while (index < stem.length()) {
            int cp = Character.codePointAt(stem, index);
            String ch = new String(Character.toChars(cp));
            int len = ch.getBytes(StandardCharsets.UTF_8).length;
            if (bytes + len > budget) break;
            sb.append(ch);
            bytes += len;
            index += Character.charCount(cp);
        }
        String result = (sb.length() == 0 ? "file" : sb.toString()) + ext;
        return result.isEmpty() ? "file" : result;
    }

    // ---------- HTTP / TLS（与 ClientUpdater 保持一致：系统根 + 私有 CA，禁重定向） ----------

    private static String normalizeCaPem(String caPem) {
        return caPem == null ? "" : caPem.trim();
    }

    static OkHttpClient httpClient(String caPem) {
        String key = normalizeCaPem(caPem);
        synchronized (HTTP_CLIENTS_LOCK) {
            OkHttpClient cached = HTTP_CLIENTS.get(key);
            if (cached != null) return cached;
        }
        OkHttpClient created = buildHttpClient(key);
        OkHttpClient result = created;
        OkHttpClient evicted = null;
        synchronized (HTTP_CLIENTS_LOCK) {
            OkHttpClient existing = HTTP_CLIENTS.get(key);
            if (existing != null) {
                result = existing;
            } else {
                HTTP_CLIENTS.put(key, created);
                if (HTTP_CLIENTS.size() > MAX_HTTP_CLIENTS) {
                    Iterator<Map.Entry<String, OkHttpClient>> it = HTTP_CLIENTS.entrySet().iterator();
                    if (it.hasNext()) {
                        evicted = it.next().getValue();
                        it.remove();
                    }
                }
            }
        }
        if (evicted != null) {
            evicted.connectionPool().evictAll();
        }
        return result;
    }

    /** 自定义 CA 与系统信任库并存；两者均保留证书链和主机名校验，禁用自动重定向。 */
    private static OkHttpClient buildHttpClient(String normalizedCaPem) {
        OkHttpClient.Builder builder = new OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)
                .writeTimeout(60, TimeUnit.SECONDS);
        if (!normalizedCaPem.isEmpty()) {
            try {
                CertificateFactory factory = CertificateFactory.getInstance("X.509");
                Collection<? extends Certificate> certs = factory.generateCertificates(
                        new ByteArrayInputStream((normalizedCaPem + "\n").getBytes(StandardCharsets.UTF_8)));
                if (certs.isEmpty()) throw new IllegalArgumentException("空 CA");
                KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
                store.load(null, null);
                int index = 0;
                for (Certificate cert : certs) {
                    store.setCertificateEntry("ca-" + index++, cert);
                }
                TrustManagerFactory customFactory =
                        TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
                customFactory.init(store);
                TrustManagerFactory systemFactory =
                        TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
                systemFactory.init((KeyStore) null);
                X509TrustManager custom = (X509TrustManager) customFactory.getTrustManagers()[0];
                X509TrustManager system = (X509TrustManager) systemFactory.getTrustManagers()[0];
                X509TrustManager combined = new X509TrustManager() {
                    @Override public void checkClientTrusted(X509Certificate[] chain, String authType)
                            throws CertificateException {
                        system.checkClientTrusted(chain, authType);
                    }

                    @Override public void checkServerTrusted(X509Certificate[] chain, String authType)
                            throws CertificateException {
                        try {
                            system.checkServerTrusted(chain, authType);
                        } catch (CertificateException untrustedBySystem) {
                            custom.checkServerTrusted(chain, authType);
                        }
                    }

                    @Override public X509Certificate[] getAcceptedIssuers() {
                        X509Certificate[] systemIssuers = system.getAcceptedIssuers();
                        X509Certificate[] customIssuers = custom.getAcceptedIssuers();
                        X509Certificate[] all = Arrays.copyOf(
                                systemIssuers, systemIssuers.length + customIssuers.length);
                        System.arraycopy(customIssuers, 0, all, systemIssuers.length, customIssuers.length);
                        return all;
                    }
                };
                SSLContext ssl = SSLContext.getInstance("TLS");
                ssl.init(null, new TrustManager[]{combined}, new SecureRandom());
                builder.sslSocketFactory(ssl.getSocketFactory(), combined);
            } catch (Exception failure) {
                throw new IllegalStateException("中心 CA 无效", failure);
            }
        }
        return builder.build();
    }

    private static Request.Builder authorizedRequest(BotHostClient.CenterFilesCredentials creds, HttpUrl url) {
        return new Request.Builder()
                .url(url)
                .header("Authorization", "Bearer " + creds.deviceToken)
                .header("X-Device-Id", creds.deviceId)
                .header("Accept", "application/json, image/jpeg, image/png, */*");
    }

    private JSONObject executeJson(BotHostClient.CenterFilesCredentials creds, Request request, int maxBytes)
            throws BridgeException {
        Call call = httpClient(creds.caPem).newCall(request);
        try (Response response = call.execute()) {
            if (!response.isSuccessful()) {
                throw parseHttpError(response);
            }
            ResponseBody body = response.body();
            if (body == null) {
                throw new BridgeException("PROTOCOL", "responded", "响应体为空");
            }
            byte[] raw = readBoundedBytes(body, maxBytes);
            return parseJsonObject(new String(raw, StandardCharsets.UTF_8));
        } catch (BridgeException error) {
            throw error;
        } catch (SSLException ssl) {
            throw new BridgeException("CERTIFICATE_ERROR", "not-sent", "中心证书校验失败");
        } catch (IOException io) {
            throw new BridgeException("NETWORK", "unconfirmed", "中心请求失败，请检查网络");
        }
    }

    private static BridgeException parseHttpError(Response response) {
        int status = response.code();
        String code = null;
        String message = null;
        ResponseBody body = response.body();
        if (body != null) {
            try {
                byte[] raw = readBoundedBytes(body, MAX_ERROR_BODY_BYTES);
                JSONObject json = parseJsonObject(new String(raw, StandardCharsets.UTF_8));
                JSONObject errorObj = json.optJSONObject("error");
                JSONObject source = errorObj != null ? errorObj : json;
                String candidateCode = source.optString("code", "").trim();
                if (ERROR_CODE_PATTERN.matcher(candidateCode).matches()) {
                    code = candidateCode;
                }
                String candidateMsg = sanitizeMessage(source.optString("message", ""));
                if (!candidateMsg.isEmpty()) {
                    message = candidateMsg;
                }
            } catch (Exception ignored) {
                // 非 JSON 错误体按 HTTP 状态码映射。
            }
        }
        if (code == null) {
            code = mapHttpStatusCode(status);
        }
        if (message == null || message.isEmpty()) {
            message = defaultErrorMessage(code, status);
        }
        return new BridgeException(code, "responded", message);
    }

    private static String mapHttpStatusCode(int status) {
        if (status == 401) return "UNAUTHORIZED";
        if (status == 403) return "FORBIDDEN";
        if (status == 404) return "FILE_NOT_FOUND";
        if (status == 409) return "FILE_CONFLICT";
        if (status == 413) return "FILE_TOO_LARGE";
        if (status == 415) return "FILE_PREVIEW_UNAVAILABLE";
        if (status == 507) return "FILE_QUOTA_EXCEEDED";
        if (status >= 300 && status < 400) return "REDIRECT_BLOCKED";
        return "HTTP_ERROR";
    }

    private static String defaultErrorMessage(String code, int status) {
        switch (code) {
            case "UNAUTHORIZED":
                return "设备认证已失效，请重新连接中心";
            case "FORBIDDEN":
                return "没有操作中心文件的权限";
            case "FILE_NOT_FOUND":
                return "文件不存在或已从中心移除";
            case "FILE_TOO_LARGE":
                return "文件超过中心单文件大小上限";
            case "FILE_QUOTA_EXCEEDED":
            case "STORAGE_FULL":
                return "中心文件存储配额不足";
            case "FILE_CONFLICT":
            case "FILE_IN_USE":
                return "文件状态发生冲突，请刷新重试";
            case "FILE_PREVIEW_UNAVAILABLE":
                return "该文件类型不支持在线预览";
            case "REDIRECT_BLOCKED":
                return "中心响应了不受信任的重定向";
            default:
                return "中心服务请求失败（HTTP " + status + "）";
        }
    }

    // ---------- 内部辅助 ----------

    private interface ThrowingSupplier<T> {
        T get() throws Exception;
    }

    private static CompletableFuture<JSONObject> runAsync(ExecutorService executor, ThrowingSupplier<JSONObject> task) {
        CompletableFuture<JSONObject> future = new CompletableFuture<>();
        try {
            executor.execute(() -> {
                try {
                    future.complete(task.get());
                } catch (Throwable failure) {
                    future.completeExceptionally(failure);
                }
            });
        } catch (RuntimeException rejected) {
            future.completeExceptionally(new BridgeException("BUSY", "not-sent", "文件任务队列繁忙"));
        }
        return future;
    }

    private static void emitProgress(ProgressListener listener, String taskId, String fileName,
                                     long loadedBytes, Long totalBytes, String status,
                                     JSONObject file, String error) {
        if (listener == null) return;
        try {
            JSONObject payload = new JSONObject();
            payload.put("taskId", taskId);
            payload.put("fileName", fileName);
            payload.put("loadedBytes", loadedBytes);
            payload.put("totalBytes", totalBytes == null ? JSONObject.NULL : totalBytes.longValue());
            payload.put("status", status);
            if (file != null) payload.put("file", file);
            if (error != null && !error.isEmpty()) payload.put("error", error);
            listener.onProgress(payload);
        } catch (JSONException | RuntimeException ignored) {
            // 进度回调异常不得中断实际传输。
        }
    }

    private static byte[] readBoundedBytes(ResponseBody body, int maxBytes) throws IOException {
        try (InputStream in = body.byteStream()) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int total = 0;
            int read;
            while ((read = in.read(buffer)) >= 0) {
                total += read;
                if (total > maxBytes) {
                    throw new IOException("响应超过大小上限");
                }
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        }
    }

    private static JSONObject parseJsonObject(String text) throws BridgeException {
        try {
            JSONTokener tokener = new JSONTokener(text);
            Object value = tokener.nextValue();
            boolean clean = tokener.nextClean() == 0;
            if (!(value instanceof JSONObject) || !clean) {
                throw new BridgeException("PROTOCOL", "responded", "响应 JSON 格式无效");
            }
            return (JSONObject) value;
        } catch (JSONException invalid) {
            throw new BridgeException("PROTOCOL", "responded", "响应 JSON 解析失败");
        }
    }

    private static boolean matchesImageSignature(String mime, byte[] bytes) {
        if (bytes == null) return false;
        if ("image/jpeg".equals(mime)) {
            return bytes.length >= 3
                    && (bytes[0] & 0xFF) == 0xFF
                    && (bytes[1] & 0xFF) == 0xD8
                    && (bytes[2] & 0xFF) == 0xFF;
        }
        if ("image/png".equals(mime)) {
            return bytes.length >= 8
                    && (bytes[0] & 0xFF) == 0x89
                    && (bytes[1] & 0xFF) == 0x50
                    && (bytes[2] & 0xFF) == 0x4E
                    && (bytes[3] & 0xFF) == 0x47
                    && (bytes[4] & 0xFF) == 0x0D
                    && (bytes[5] & 0xFF) == 0x0A
                    && (bytes[6] & 0xFF) == 0x1A
                    && (bytes[7] & 0xFF) == 0x0A;
        }
        return false;
    }

    private static long parseExpectedLength(String headerValue, long bodyLength) {
        if (headerValue != null && !headerValue.trim().isEmpty()) {
            try {
                long parsed = Long.parseLong(headerValue.trim());
                if (parsed >= 0) return parsed;
            } catch (NumberFormatException ignored) {
            }
        }
        return bodyLength >= 0 ? bodyLength : -1L;
    }

    private static String parseExpectedSha256(String etag, String shaHeader) {
        String candidate = shaHeader != null && !shaHeader.trim().isEmpty() ? shaHeader : etag;
        if (candidate == null) return null;
        String trimmed = candidate.trim();
        if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
            trimmed = trimmed.substring(2).trim();
        }
        if (trimmed.length() >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
            trimmed = trimmed.substring(1, trimmed.length() - 1).trim();
        }
        if (trimmed.regionMatches(true, 0, "sha256:", 0, 7)) {
            trimmed = trimmed.substring(7).trim();
        }
        return SHA256_HEX_PATTERN.matcher(trimmed).matches() ? trimmed.toLowerCase(Locale.ROOT) : null;
    }

    private static String resolveDownloadMime(String requestedMime, String responseContentType) {
        String mime = baseMime(requestedMime);
        if (mime == null || mime.isEmpty() || "*/*".equals(mime)) {
            mime = baseMime(responseContentType);
        }
        if (mime == null || mime.isEmpty() || "*/*".equals(mime)) {
            return "application/octet-stream";
        }
        return mime;
    }

    private static String sanitizeMimeForView(String raw) {
        String base = baseMime(raw);
        if (base == null || base.isEmpty() || base.length() > 128) return null;
        if (!base.contains("/")) return null;
        for (int i = 0; i < base.length(); i++) {
            char c = base.charAt(i);
            if (c <= 0x20 || c == 0x7F) return null;
        }
        return base;
    }

    private static String baseMime(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        int semi = trimmed.indexOf(';');
        if (semi >= 0) trimmed = trimmed.substring(0, semi).trim();
        return trimmed.isEmpty() ? null : trimmed.toLowerCase(Locale.ROOT);
    }

    private static MediaType parseSafeMediaType(String mime) {
        String base = baseMime(mime);
        if (base != null && !base.isEmpty()) {
            MediaType parsed = MediaType.parse(base);
            if (parsed != null) return parsed;
        }
        return MEDIA_TYPE_OCTET_STREAM;
    }

    private static String rawAuthorityWithoutUserInfo(Uri uri) {
        String raw = uri == null ? null : uri.getAuthority();
        if (raw == null || raw.isEmpty()) return null;
        int at = raw.lastIndexOf('@');
        if (at >= 0) raw = raw.substring(at + 1);
        String trimmed = raw.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static String normalizedAuthority(Uri uri) {
        String raw = rawAuthorityWithoutUserInfo(uri);
        return raw == null ? null : raw.toLowerCase(Locale.ROOT);
    }

    private static String fallbackSegment(Uri uri) {
        if (uri == null) return "";
        String segment = uri.getLastPathSegment();
        if (segment == null) return "";
        int slash = Math.max(segment.lastIndexOf('/'), segment.lastIndexOf(':'));
        return slash >= 0 && slash + 1 < segment.length() ? segment.substring(slash + 1) : segment;
    }

    private static String safeLabelForSkipped(Uri uri) {
        String segment = fallbackSegment(uri);
        return segment.isEmpty() ? "unsupported-item" : sanitizeUploadFileName(segment, null);
    }

    private static String queryDisplayName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(
                uri, new String[]{MediaStore.MediaColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) {
                return cursor.getString(0);
            }
        } catch (RuntimeException ignored) {
        }
        return null;
    }

    private static void deleteOwnedPendingUri(ContentResolver resolver, Uri pendingUri) {
        try {
            resolver.delete(pendingUri, null, null);
        } catch (RuntimeException ignored) {
            // 仅尽力清理本次由本应用创建的 pending 条目。
        }
    }

    private static String toHex(byte[] bytes) {
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int value = bytes[i] & 0xFF;
            out[i * 2] = HEX[value >>> 4];
            out[i * 2 + 1] = HEX[value & 0x0F];
        }
        return new String(out);
    }

    private static String sanitizeMessage(String raw) {
        if (raw == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length() && sb.length() < 256; i++) {
            char c = raw.charAt(i);
            if (c >= 0x20 && c != 0x7F) sb.append(c);
        }
        return sb.toString().trim();
    }

    private static String safeErrorMessage(Throwable failure) {
        String msg = BotHostUiProtocol.safeMessage(failure);
        return sanitizeMessage(msg);
    }

    private static void rejectUnknownKeys(JSONObject params, String... allowed) throws BridgeException {
        Set<String> set = new HashSet<>(Arrays.asList(allowed));
        Iterator<String> keys = params.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            if (!set.contains(key)) {
                throw invalidArgument("包含不受支持的参数：" + key);
            }
        }
    }

    private static String requiredUuid(JSONObject params, String key) throws BridgeException {
        Object value = params.opt(key);
        if (!(value instanceof String) || !isUuid((String) value)) {
            throw invalidArgument(key + " 无效");
        }
        return (String) value;
    }

    private static String requiredString(JSONObject params, String key, int maxLen) throws BridgeException {
        Object value = params.opt(key);
        if (!(value instanceof String)) throw invalidArgument(key + " 必须是字符串");
        String text = (String) value;
        if (text.trim().isEmpty() || text.length() > maxLen) {
            throw invalidArgument(key + " 无效");
        }
        return text;
    }

    private static String optionalNullableString(JSONObject params, String key, int maxLen) throws BridgeException {
        if (!params.has(key) || params.isNull(key)) return null;
        Object value = params.opt(key);
        if (!(value instanceof String)) throw invalidArgument(key + " 必须是字符串");
        String text = (String) value;
        if (text.length() > maxLen) throw invalidArgument(key + " 过长");
        return text;
    }

    private static Integer optionalNullableInt(JSONObject params, String key, int min, int max)
            throws BridgeException {
        if (!params.has(key) || params.isNull(key)) return null;
        Object value = params.opt(key);
        if (!(value instanceof Number)) throw invalidArgument(key + " 必须是整数");
        double num = ((Number) value).doubleValue();
        if (Double.isNaN(num) || Double.isInfinite(num) || num != Math.floor(num)
                || num < min || num > max) {
            throw invalidArgument(key + " 超出有效范围");
        }
        return (int) num;
    }

    private static BridgeException invalidArgument(String message) {
        return new BridgeException("INVALID_ARGUMENT", "not-sent", message);
    }

    private static void closeQuietly(Closeable closeable) {
        if (closeable == null) return;
        try {
            closeable.close();
        } catch (Throwable ignored) {
        }
    }
}
