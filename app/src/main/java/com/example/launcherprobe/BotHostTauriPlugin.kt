package com.example.launcherprobe

import android.Manifest
import android.app.Activity
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.HapticFeedbackConstants
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import androidx.core.net.toUri
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.zxing.client.android.Intents
import com.journeyapps.barcodescanner.ScanIntentResult
import com.journeyapps.barcodescanner.ScanOptions
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.ArrayDeque
import java.util.LinkedHashSet
import java.util.UUID
import java.util.concurrent.CompletionException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

private const val MICROPHONE = "microphone"
private const val STREAM_CLOSED_CODE = "EVENT_STREAM_CLOSED"
private const val STREAM_CLOSED_MESSAGE = "事件流已关闭，请重新连接"
// 私有终帧事件名（仅 Kotlin→Rust proxy→JS 内部消费）；公开 listener 仍是 hostFrame/voiceEvent。
private const val STREAM_ERROR_EVENT = "streamError"
private const val MAX_FRAMES = 32
private const val MAX_BYTES = 80L * 1024 * 1024

@InvokeArg
internal class ListenArgs {
    lateinit var onEvent: Channel
}

@InvokeArg
internal class AckArgs {
    lateinit var deliveryId: String
}

/**
 * M18 Tauri 界面的 Host 桥插件（运行在 :tauri_ui 进程）。
 * 只转发既有 Host 数据操作；UI 本地动作限于 start/stop/openSystemSettings/reconnect/hide/haptic，
 * 界面启动时由客户端前台生命周期管理 Host；不重放 mutation，事件按单 ACK 窗口有界投递。
 *
 * 四个 JS 命令与内部 eventsFailed 一律 resolve NativeReply：{ok:true,result} 或
 * {ok:false,error:{code,message,outcome}}，让 Rust 侧还原精确的 native 结果/outcome
 * （SDK 的 ErrorResponse 会丢弃 reject data）。
 */
@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = MICROPHONE)])
class BotHostTauriPlugin(initialActivity: Activity) : Plugin(initialActivity) {

    private class Frame(val deliveryId: String, val payload: JSObject, val bytes: Long)

    private class StreamFailure(val code: String, val outcome: String, val message: String)

    private val appContext = initialActivity.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val streamOwner: String = UUID.randomUUID().toString()
    /** volatile：配对 worker 线程在登记提交点之前以此判定 UI 会话存活。 */
    @Volatile private var destroyed = false
    /** 配置变更重建 TauriMainActivity 时在同进程内切换至最新存活 Activity。 */
    @Volatile private var currentActivity: Activity = initialActivity
    private var mainWebView: WebView? = null
    private var client: BotHostUiBridgeClient? = null
    private var events: Channel? = null
    private var streamId: String = ""
    private var generation = 0
    private var sequence = 0
    private var listening = false
    private val queue = ArrayDeque<Frame>()
    private var inFlight: Frame? = null
    private var pendingBytes = 0L
    private var streamFailure: StreamFailure? = null
    private var failedDeliveryId: String? = null
    private var reconnectEpoch = 0
    private var failureEpoch = 0
    private var pendingVoiceInvoke: Invoke? = null
    private var pendingVoiceParams: JSONObject? = null
    private var pendingVoiceGeneration = 0
    private var pendingVoiceGranted = false
    /** C7 配对的串行 worker：HTTP/设置子进程/桥调用都阻塞型，单线程保证不并发注册。 */
    private val pairWorker = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "bot-center-pair").apply { isDaemon = true }
    }
    /** pair/repair 同时只允许一个在途（防并发注册）；超时的僵尸任务继续持有直到自然结束。 */
    private val pairInFlight = AtomicBoolean()
    /** 扫码界面同时只开一个。 */
    private val scanInFlight = AtomicBoolean()
    /** 中心文件系统选文件（ACTION_OPEN_DOCUMENT）同时只开一个会话。 */
    private val centerFilePickInFlight = AtomicBoolean()
    /** Bot 屏幕原生覆盖层（懒创建）；只观看/接管已有屏幕，与 Host 事件流无关。 */
    private var screenOverlay: BotScreenOverlay? = null
    private var browserNativeOverlay: BotBrowserNativeOverlay? = null
    /** 系统选图/拍照：同进程序列化在 BotImagePicker 内（单会话）。 */
    private var imagePicker: BotImagePicker? = null

    init {
        val latest = latestActivityRef?.get()
        if (latest != null && !latest.isFinishing && !latest.isDestroyed) {
            currentActivity = latest
        }
        val latestWebView = latestWebViewRef?.get()
        if (latestWebView != null && latestWebViewOwnerRef?.get() === currentActivity) {
            mainWebView = latestWebView
        }
        activeInstance = this
    }

    override fun load(webView: WebView) {
        if (!destroyed) mainWebView = webView
    }

    // ---------- 命令：request / listen / ack / unlisten / eventsFailed ----------

    @Command
    fun request(invoke: Invoke) {
        val args = invoke.getArgs()
        val method = args.getString("method", null)
        if (method.isNullOrEmpty()) {
            replyInvalid(invoke, "INVALID_ARGS", "method is required")
            return
        }
        val rawParams = args.opt("params")
        val params: JSONObject?
        if (rawParams == null || rawParams === JSONObject.NULL) {
            params = JSONObject()
        } else {
            params = rawParams as? JSONObject
        }
        if (params == null) {
            replyInvalid(invoke, "INVALID_ARGS", "params 无效")
            return
        }
        onMain(invoke) { dispatch(invoke, method, params) }
    }

    @Command
    fun listen(invoke: Invoke) {
        val channel = try {
            invoke.parseArgs(ListenArgs::class.java).onEvent
        } catch (t: Throwable) {
            replyInvalid(invoke, "INVALID_ARGS", "onEvent 无效")
            return
        }
        onMain(invoke) {
            val failure = streamFailure
            if (failure != null) {
                // listen 不偷偷重连：失败后只接受显式 reconnect。
                replyStreamClosed(invoke, failure)
                return@onMain
            }
            if (!uiReady()) {
                replyInvalid(invoke, "NOT_READY", "界面未就绪")
                return@onMain
            }
            // 替换订阅：先关掉本 UI 自己的观察/捕获，再开新流（不动 Host/Agent）。
            if (events != null || listening) client?.pause()
            resetStream()
            streamId = streamOwner + ":" + generation
            events = channel
            listening = true
            replyOk(invoke, objectOf("listening" to true, "streamId" to streamId))
        }
    }

    @Command
    fun ack(invoke: Invoke) {
        val deliveryId = try {
            invoke.parseArgs(AckArgs::class.java).deliveryId
        } catch (t: Throwable) {
            replyInvalid(invoke, "INVALID_ARGS", "deliveryId 无效")
            return
        }
        onMain(invoke) {
            val failure = streamFailure
            if (failure != null && deliveryId == failedDeliveryId) {
                // 让前端获知失败；同一 id 的后续重复 ACK 只得到 acknowledged=false。
                failedDeliveryId = null
                replyStreamClosed(invoke, failure)
                return@onMain
            }
            val frame = inFlight
            val acknowledged = frame != null && frame.deliveryId == deliveryId
            if (acknowledged) {
                inFlight = null
                pendingBytes -= frame.bytes
                val channel = events
                if (channel != null) drain(channel)
            }
            replyOk(invoke, objectOf("acknowledged" to acknowledged))
        }
    }

    @Command
    fun unlisten(invoke: Invoke) {
        onMain(invoke) {
            // 幂等清理本 UI 订阅与捕获；不清 latch，也不 stopHost（latched 时也必须 resolve）。
            resetStream()
            client?.pause()
            replyOk(invoke, JSObject())
        }
    }

    /** Rust 代理 Channel 在前端投递失败时回调；只让匹配的当前在途帧失败，过期 id 无害。 */
    @Command
    fun eventsFailed(invoke: Invoke) {
        val deliveryId = try {
            invoke.parseArgs(AckArgs::class.java).deliveryId
        } catch (t: Throwable) {
            replyInvalid(invoke, "INVALID_ARGS", "deliveryId 无效")
            return
        }
        onMain(invoke) {
            val frame = inFlight
            val failed = frame != null && frame.deliveryId == deliveryId
            if (failed) failStream()
            replyOk(invoke, objectOf("failed" to failed))
        }
    }

    // ---------- 分派 ----------

    private fun dispatch(invoke: Invoke, method: String, params: JSONObject) {
        when (method) {
            "start" -> startHost(invoke)
            "stop" -> stopHost(invoke)
            "hide" -> hide(invoke)
            "haptic" -> haptic(invoke, params)
            "openSystemSettings" -> openSystemSettings(invoke)
            "openCenter" -> openCenter(invoke, params)
            "openExternalAuth" -> openExternalAuth(invoke, params)
            "reconnect" -> reconnect(invoke)
            "clientLaunchTarget" -> {
                val target = (currentActivity as? TauriMainActivity)?.takeClientLaunchTarget()
                val reply = JSObject()
                reply.put("ok", true)
                reply.put("result", target ?: JSONObject.NULL)
                send(invoke, reply)
            }
            "pickImages" -> pickImages(invoke, params)
            "screenOpen" -> screenOpen(invoke, params)
            "browserNativeOpen", "browserNativeLayout", "browserNativeStatus", "browserNativeClose" -> {
                try {
                    if (method == "browserNativeOpen") {
                        if (!uiReady()) {
                            replyInvalid(invoke, "NOT_READY", "界面未就绪")
                        } else {
                            val overlay = browserNativeOverlay ?: BotBrowserNativeOverlay(currentActivity) { mainWebView }
                                .also { browserNativeOverlay = it }
                            replyOk(invoke, overlay.open(params))
                        }
                    } else {
                        val overlay = browserNativeOverlay
                        if (overlay != null && overlay.isSession(params.optInt("sessionId", -1))) {
                            if (method == "browserNativeLayout") overlay.layout(params)
                            if (method == "browserNativeClose") overlay.close()
                            replyOk(invoke, overlay.status())
                        } else replyOk(invoke, objectOf("phase" to "idle"))
                    }
                } catch (t: Throwable) { replyFailure(invoke, t) }
            }
            "screenLayout" -> screenLayout(invoke, params)
            "screenStatus" -> {
                val overlay = screenOverlay
                replyOk(invoke, if (overlay != null && overlay.isSession(screenSession(params))) overlay.status() else idleScreen())
            }
            "screenTakeover" -> screenTakeover(invoke, params)
            "screenClose" -> {
                val overlay = screenOverlay
                // 只关闭同一会话：过期页面的迟到 close 不影响新打开的画面。
                if (overlay != null && overlay.isSession(screenSession(params))) overlay.close()
                replyOk(invoke, idleScreen())
            }
            "pairCenter" -> pairCenter(invoke, params)
            "pairCenterWithCode" -> pairCenterWithCode(invoke, params)
            "scanPairingCode" -> scanPairingCode(invoke, params.optString("purpose") == "clipboardGroup")
            "repairCenterBinding" -> repairCenterBinding(invoke)
            "onboardingStatus" -> onboardingStatus(invoke)
            "onboardingAction" -> onboardingAction(invoke, params)
            "clipboardSync" -> clipboardSync(invoke, params)
            "centerFilesPickAndUpload" -> centerFilesPickAndUpload(invoke, params)
            "centerFilesOpenDownloaded" -> centerFilesOpenDownloaded(invoke, params)
            "centerFilesGetViewImportEnabled" -> centerFilesGetViewImportEnabled(invoke, params)
            "centerFilesSetViewImportEnabled" -> centerFilesSetViewImportEnabled(invoke, params)
            "centerFilesCancel" -> centerFilesCancel(invoke, params)
            else -> dispatchService(invoke, method, params)
        }
    }

    private fun dispatchService(invoke: Invoke, method: String, params: JSONObject) {
        if (method !in SERVICE_METHODS) {
            replyInvalid(invoke, "INVALID_ARGS", "不支持的方法：" + method)
            return
        }
        val failure = streamFailure
        if (failure != null) {
            replyStreamClosed(invoke, failure)
            return
        }
        if (!uiReady()) {
            replyInvalid(invoke, "NOT_READY", "界面未就绪")
            return
        }
        val activity = currentActivity
        if (method == "clientRequest" && params.optString("op") == "center_connect" && foregroundUi()
            && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 3110)
        }
        if (method == "phoneAppSettings" && params.length() > 0 && !focusedForegroundUi()) {
            replyInvalid(invoke, "NOT_FOREGROUND", "请在手机前台更改应用共享")
            return
        }
        if ("startVoice" == method) {
            startVoice(invoke, params)
            return
        }
        if (method == "clientChatVisibility" && params.optBoolean("visible") && !foregroundUi()) {
            params.put("visible", false)
        }
        if ("cancelVoice" == method) invalidatePendingVoice()
        if (method == "updateInstall") {
            if (!foregroundUi()) {
                replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台安装更新")
                return
            }
            forwardUpdateInstall(invoke, params)
            return
        }
        forward(invoke, method, params)
    }

    /**
     * updateInstall 显式入口：仅当返回状态为 waiting-permission 时打开本应用
     * "安装未知应用"系统设置页。只在用户显式点击触发；status 轮询不弹此页，
     * 用户授权后回到前台由用户再次点击继续安装。
     */
    private fun forwardUpdateInstall(invoke: Invoke, params: JSONObject) {
        val future = try {
            bridge().request("updateInstall", params)
        } catch (t: Throwable) {
            replyFailure(invoke, t)
            return
        }
        future.whenComplete { result, error ->
            main.post {
                if (error != null) {
                    replyFailure(invoke, error)
                    return@post
                }
                if (result != null && "waiting-permission" == result.optString("phase") && foregroundUi()) {
                    try {
                        val activity = currentActivity
                        MainDisplay.startActivity(activity, Intent(
                            android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                            "package:${activity.packageName}".toUri()))
                    } catch (t: Throwable) {
                        replyFailure(invoke, t)
                        return@post
                    }
                }
                replyOk(invoke, result)
            }
        }
    }

    /**
     * 剪贴板同步本地入口：sendNow 仅在真实前台且聚焦的 Activity 中原生读取并过滤系统剪贴板，
     * 经私有同 UID 桥 clipboardSyncSend 送达默认进程（绝不向 WebView 回传剪贴板明文）；
     * 其余固定动作经 clipboardSync 转发给默认进程控制器。
     */
    private fun clipboardSync(invoke: Invoke, params: JSONObject) {
        val failure = streamFailure
        if (failure != null) {
            replyStreamClosed(invoke, failure)
            return
        }
        if (!uiReady()) {
            replyInvalid(invoke, "NOT_READY", "界面未就绪")
            return
        }
        val action = validateClipboardSyncParams(params)
        if (action == null) {
            replyInvalid(invoke, "INVALID_ARGUMENT", "剪贴板同步参数无效")
            return
        }
        if (action == "sendNow") {
            if (!focusedForegroundUi()) {
                replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台聚焦窗口发送剪贴板")
                return
            }
            val clipboard = currentActivity.getSystemService(ClipboardManager::class.java)
            val read = ClipboardSyncController.readSendableClip(clipboard)
            if (!read.ok) {
                replyInvalid(
                    invoke,
                    read.errorCode ?: "CLIPBOARD_UNAVAILABLE",
                    read.errorMessage ?: "无法读取系统剪贴板"
                )
                return
            }
            forward(invoke, "clipboardSyncSend", JSONObject().put("text", read.text))
            return
        }
        if (action == "authorizeBackground" || action == "revokeBackground") {
            if (!foregroundUi()) {
                replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台修改后台剪贴板授权")
                return
            }
            forward(invoke, "clipboardSync", params)
            return
        }
        forward(invoke, "clipboardSync", params)
    }

    // ---------- UI 本地动作 ----------

    private fun startHost(invoke: Invoke) {
        if (!foregroundUi()) {
            replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台启动 PiBot Host")
            return
        }
        try {
            BotHostService.startFromActivity(currentActivity)
            replyOk(invoke, objectOf("requested" to true))
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    private fun stopHost(invoke: Invoke) {
        try {
            BotHostService.stopFromUser(appContext)
            replyOk(invoke, objectOf("requested" to true))
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    private fun hide(invoke: Invoke) {
        try {
            // 只把任务移到后台：不关闭 Host、不销毁 WebView 状态。
            currentActivity.moveTaskToBack(true)
            replyOk(invoke, JSObject())
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    /** UI 本地触感反馈（已在 request -> onMain 切至主线程执行）：遵从系统触感开关。 */
    private fun haptic(invoke: Invoke, params: JSONObject) {
        val constant = resolveHapticParams(params)
        if (constant == null) {
            replyInvalid(invoke, "INVALID_ARGUMENT", "触感参数无效")
            return
        }
        try {
            val activity = currentActivity
            val performed = if (!activity.isFinishing && !activity.isDestroyed) {
                // 不传 FLAG_IGNORE_GLOBAL_SETTING：遵从系统触感反馈开关。
                activity.window?.decorView?.performHapticFeedback(constant) == true
            } else {
                false
            }
            replyOk(invoke, objectOf("performed" to performed))
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    private fun openCenter(invoke: Invoke, params: JSONObject) {
        val uri = params.optString("url").toUri()
        if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.userInfo != null) {
            replyInvalid(invoke, "INVALID_ARGS", "中心地址必须是 HTTPS")
            return
        }
        try {
            MainDisplay.startActivity(currentActivity, Intent(Intent.ACTION_VIEW, uri))
            replyOk(invoke, JSObject())
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    /**
     * 外部系统浏览器授权最小打开器：仅允许受信 Google 授权/控制台页与已配置的 Center HTTPS origin，
     * 绝不打开任意第三方链接，绝不进入应用内 WebView，且仅允许在前台触发。
     */
    private fun openExternalAuth(invoke: Invoke, params: JSONObject) {
        if (!foregroundUi()) {
            replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台打开外部授权浏览器")
            return
        }
        val rawUrl = params.optString("url", "")
        val savedClientCenterUrl = try {
            CenterClientCredentials(appContext).read()?.optString("url", "")
        } catch (_: Throwable) {
            null
        }
        val directValidated = try {
            TrustedExternalOpener.validateUrl(rawUrl, savedClientCenterUrl)
        } catch (_: IllegalArgumentException) {
            null
        }
        if (directValidated != null) {
            try {
                TrustedExternalOpener.launch(currentActivity, directValidated)
                replyOk(invoke, JSObject())
            } catch (t: Throwable) {
                replyFailure(invoke, t)
            }
            return
        }
        if (!uiReady()) {
            replyInvalid(invoke, "INVALID_ARGS", "仅允许打开受信 Center origin 或 Google 授权/控制台页面")
            return
        }
        val future = try {
            bridge().request("centerSettings", JSONObject())
        } catch (_: Throwable) {
            replyInvalid(invoke, "INVALID_ARGS", "仅允许打开受信 Center origin 或 Google 授权/控制台页面")
            return
        }
        future.whenComplete { result, _ ->
            main.post {
                if (destroyed || !foregroundUi()) {
                    replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台打开外部授权浏览器")
                    return@post
                }
                val hostCenterUrl = result?.optString("centerUrl", "")
                val validated = try {
                    TrustedExternalOpener.validateUrl(rawUrl, hostCenterUrl)
                } catch (invalid: IllegalArgumentException) {
                    replyInvalid(invoke, "INVALID_ARGS", invalid.message ?: "外部授权地址不受信任")
                    return@post
                }
                try {
                    TrustedExternalOpener.launch(currentActivity, validated)
                    replyOk(invoke, JSObject())
                } catch (t: Throwable) {
                    replyFailure(invoke, t)
                }
            }
        }
    }

    private fun openSystemSettings(invoke: Invoke) {
        try {
            MainDisplay.startActivity(currentActivity, Intent(android.provider.Settings.ACTION_SETTINGS))
            replyOk(invoke, JSObject())
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    /**
     * C7 配对（UI 本地入口）：整链阻塞在 pairWorker 串行执行——参数校验/已有绑定检查、
     * snapshot 或 settingsGet 取本机 Host 身份、所有者会话四步 + POST /api/devices、
     * 断连清旧态 → 凭据/saveCenterSettings 持久化 → center_connect 派发。
     * 结果 {centerUrl,deviceId,displayName,hostConfigured,connectionRequested,warnings?}，绝不回传令牌/口令。
     */
    private fun pairCenter(invoke: Invoke, params: JSONObject) {
        runPairTask(invoke) { bridge ->
            CenterPairing.pair(appContext, bridge, params) { !destroyed }
        }
    }

    /**
     * 配对码配对（UI 本地入口）：配对码整串由原生解码，地址/一次性密钥/私有 CA 不经 web；
     * 兑换后的持久化与连接和 pairCenter 相同。结果同 pairCenter，绝不回传令牌/密钥。
     */
    private fun pairCenterWithCode(invoke: Invoke, params: JSONObject) {
        runPairTask(invoke) { bridge ->
            CenterPairing.pairWithCode(appContext, bridge, params) { !destroyed }
        }
    }

    /** C7 绑定修复：用已存 client 凭据重发 saveCenterSettings+center_connect，不注册新设备。 */
    private fun repairCenterBinding(invoke: Invoke) {
        runPairTask(invoke) { bridge ->
            CenterPairing.repair(appContext, bridge)
        }
    }

    /**
     * pair/repair 共享派发：BUSY 拒绝并发（不排队无限等待）；worker 中结果经主线程回执；
     * 仅本通道有 360s 回执兜底——超时只回 TIMEOUT，worker 继续跑完持久化（不丢已登记凭据），
     * pairInFlight 也只在 worker 自然结束时释放。
     */
    private fun runPairTask(invoke: Invoke, work: (BotHostUiBridgeClient) -> JSONObject) {
        // 与通知 action 一致：开始即要求显式前台；提交后的持久化/连接仍允许完成。
        if (!foregroundUi()) {
            replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台执行配对")
            return
        }
        if (!pairInFlight.compareAndSet(false, true)) {
            replyInvalid(invoke, "BUSY", "配对任务进行中")
            return
        }
        val bridge = try {
            bridge()
        } catch (t: Throwable) {
            pairInFlight.set(false)
            replyFailure(invoke, t)
            return
        }
        val replied = AtomicBoolean()
        val timeout = Runnable {
            if (replied.compareAndSet(false, true)) {
                replyError(invoke, "TIMEOUT", "配对超时，请检查中心后重试", "unconfirmed")
            }
        }
        main.postDelayed(timeout, PAIR_REPLY_TIMEOUT_MS)
        pairWorker.execute {
            var result: JSONObject? = null
            var failure: Throwable? = null
            try {
                result = work(bridge)
            } catch (t: Throwable) {
                failure = t
            }
            val replyResult = result
            val replyError = failure
            main.post {
                main.removeCallbacks(timeout)
                if (replied.compareAndSet(false, true)) {
                    pairInFlight.set(false)
                    if (destroyed) replyInvalid(invoke, "CANCELLED", "界面已结束")
                    else if (replyError != null) replyFailure(invoke, replyError)
                    else replyOk(invoke, replyResult)
                } else {
                    pairInFlight.set(false)
                }
            }
        }
    }

    /** 引导状态（UI 本地只读）：通知/电池/Shizuku/定位，不启动任何服务。 */
    private fun onboardingStatus(invoke: Invoke) {
        try {
            replyOk(invoke, BotOnboarding.status(appContext))
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    /** C7 引导动作（仅显式前台）：返回 {requested}，是否发出系统请求/页面。 */
    private fun onboardingAction(invoke: Invoke, params: JSONObject) {
        val action = params.opt("action") as? String
        if (action.isNullOrEmpty()) {
            replyInvalid(invoke, "INVALID_ARGS", "action 无效")
            return
        }
        if (!foregroundUi() || (action.startsWith("location-") && !focusedForegroundUi())) {
            replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台执行引导动作")
            return
        }
        try {
            replyOk(invoke, BotOnboarding.performAction(currentActivity, action))
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    private fun reconnect(invoke: Invoke) {
        // 每次显式 reconnect 独占一代：只有最新一代的成功完成、且期间没有更新的 latch，才清失败。
        val epoch = ++reconnectEpoch
        val failureAtIssue = failureEpoch
        // 重连作废旧 stream 代：权限已授予但尚未开始的 pending 也不得在重连后偷偷开始。
        invalidatePendingVoice()
        val future = try {
            bridge().reconnect()
        } catch (t: Throwable) {
            replyFailure(invoke, t)
            return
        }
        future.whenComplete { result, error ->
            main.post {
                if (error != null) {
                    replyFailure(invoke, error)
                    return@post
                }
                // 并发/被更新的 reconnect 完成、或已完成 destroy，都不得清掉更新的失败。
                if (!destroyed && epoch == reconnectEpoch && failureEpoch == failureAtIssue) {
                    streamFailure = null
                    failedDeliveryId = null
                    discardFrames()
                    probeClientConnection()
                }
                replyOk(invoke, result)
            }
        }
    }

    // ---------- 语音：前台与麦克风权限校验（回调按 generation 归属） ----------

    private fun startVoice(invoke: Invoke, params: JSONObject) {
        if (!foregroundUi()) {
            replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台开始语音输入")
            return
        }
        if (!microphoneGranted()) {
            // 替换 pending 前先拒绝旧的权限请求，避免旧 Invoke 悬挂。
            invalidatePendingVoice()
            pendingVoiceInvoke = invoke
            pendingVoiceParams = params
            pendingVoiceGeneration = generation
            pendingVoiceGranted = false
            try {
                requestPermissionForAlias(MICROPHONE, invoke, "micPermission")
            } catch (t: Throwable) {
                clearPendingVoice()
                replyInvalid(invoke, "PERMISSION_FAILED", "无法请求麦克风权限")
            }
            return
        }
        forward(invoke, "startVoice", params)
    }

    @PermissionCallback
    private fun micPermission(invoke: Invoke) {
        // 权限弹窗只 pause 不 stop，且 activity result 先于 onResume：这里只记录“已授予”，
        // 真实前台判定留给 completePendingVoice（必要时由 onResume 补一轮），不再因暂停而取消。
        main.post {
            if (pendingVoiceInvoke !== invoke) return@post
            if (destroyed) {
                invalidatePendingVoice()
                return@post
            }
            if (!microphoneGranted()) {
                val call = pendingVoiceInvoke
                clearPendingVoice()
                if (call != null) replyInvalid(call, "PERMISSION_DENIED", "需要麦克风权限才能语音输入")
                return@post
            }
            pendingVoiceGranted = true
            completePendingVoice()
        }
    }

    /** 已授予的 pending 只在真实前台且未换代时才开始；否则保留 readiness，等下一轮 onResume。 */
    private fun completePendingVoice() {
        if (!pendingVoiceGranted) return
        val invoke = pendingVoiceInvoke ?: return
        val params = pendingVoiceParams
        if (destroyed || params == null || pendingVoiceGeneration != generation) {
            invalidatePendingVoice()
            return
        }
        if (!foregroundUi()) return
        clearPendingVoice()
        forward(invoke, "startVoice", params)
    }

    private fun microphoneGranted(): Boolean =
        appContext.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    /** 取消/停止/重连/销毁/换代：显式 not-sent CANCELLED 拒绝尚未开始的权限等待。 */
    private fun invalidatePendingVoice() {
        val invoke = pendingVoiceInvoke
        clearPendingVoice()
        if (invoke != null) replyInvalid(invoke, "CANCELLED", "语音输入请求已取消")
    }

    private fun clearPendingVoice() {
        pendingVoiceInvoke = null
        pendingVoiceParams = null
        pendingVoiceGeneration = 0
        pendingVoiceGranted = false
    }

    // ---------- 桥客户端与事件投递 ----------

    private fun bridge(): BotHostUiBridgeClient {
        client?.let { return it }
        // destroyed 之后绝不再建桥/重绑：迟到的回调只能拿到已拒绝的 NativeReply。
        check(!destroyed) { "界面已结束" }
        val created = BotHostUiBridgeClient(appContext,
            object : BotHostUiBridgeClient.Listener {
                override fun onEvent(event: String, data: JSONObject) {
                    // 客户端已在读取线程侧有界准入并保证主线程回调：这里直接入队，不再逐帧 post。
                    if (Looper.myLooper() == Looper.getMainLooper()) deliver(event, data)
                    else main.post { deliver(event, data) }
                }

                override fun onClosed(error: BotHostProcess.BridgeException) {
                    if (Looper.myLooper() == Looper.getMainLooper()) onBridgeClosed(error)
                    else main.post { onBridgeClosed(error) }
                }
            })
        client = created
        return created
    }

    private fun onBridgeClosed(error: BotHostProcess.BridgeException) {
        if (destroyed || streamFailure != null) return
        // session 关闭：统一用私有 EVENT_STREAM_CLOSED latch 告知前端（不再透传 CLOSED/BUSY 等
        // session outcome，前端只在该 code 上收敛）；发生前已发出的 RPC 仍由各自回执保留精确 outcome。
        // 旧请求保留各自 outcome；重建只建立新会话，不重放请求。
        latchStream()
        scheduleBridgeRecovery(++reconnectEpoch)
    }

    private fun scheduleBridgeRecovery(epoch: Int) {
        main.postDelayed({
            if (destroyed || epoch != reconnectEpoch || streamFailure == null) return@postDelayed
            bridge().reconnect().whenComplete { _, error ->
                main.post {
                    if (destroyed || epoch != reconnectEpoch) return@post
                    if (error == null) {
                        streamFailure = null
                        failedDeliveryId = null
                        probeClientConnection()
                    } else scheduleBridgeRecovery(epoch)
                }
            }
        }, 1000)
    }

    private fun deliver(event: String, data: JSONObject) {
        if (destroyed || !listening || streamFailure != null) return
        val channel = events ?: return
        if (streamId.isEmpty()) return
        val isFilesChanged = event == BotHostUiProtocol.EVENT_CENTER_FILES_CHANGED
        if (isFilesChanged && queue.any { it.payload.optString("event") == BotHostUiProtocol.EVENT_CENTER_FILES_CHANGED }) {
            return
        }
        val isCenterChange = event == BotHostUiProtocol.EVENT_CENTER_CHANGE
        if (isCenterChange) {
            val changeName = data.optString("name")
            if (changeName.isNotEmpty() && queue.any {
                it.payload.optString("event") == BotHostUiProtocol.EVENT_CENTER_CHANGE
                    && it.payload.optJSONObject("data")?.optString("name") == changeName
            }) {
                return
            }
        }
        // A key frame supersedes only unsent pictures for this viewer, never input errors.
        val picture = BotHostUiProtocol.isShowerPicture(event, data)
        if (picture && data.optJSONObject("frame")?.optJSONObject("frame")?.optBoolean("key") == true) {
            val observationId = data.optString("observationId")
            queue.removeIf { queued ->
                val old = queued.payload.optJSONObject("data")
                val replace = queued.payload.optString("event") == event &&
                    old?.optString("observationId") == observationId &&
                    old.optJSONObject("frame")?.optString("type") == "shower-frame"
                if (replace) pendingBytes -= queued.bytes
                replace
            }
        }
        val droppable = picture || isFilesChanged
            || isCenterChange
            || (event == BotHostUiProtocol.EVENT_CENTER_FILES_UPLOAD_PROGRESS
                && data.optString("status") == "uploading")
        val deliveryId = streamId + ":" + sequence
        sequence++
        val payload = JSObject()
        payload.put("deliveryId", deliveryId)
        payload.put("event", event)
        payload.put("data", data)
        val bytes = payload.toString().toByteArray(Charsets.UTF_8).size.toLong()
        val live = queue.size + if (inFlight == null) 0 else 1
        if (picture && live >= MAX_FRAMES - 2) return
        if (bytes > MAX_BYTES || live >= MAX_FRAMES || pendingBytes + bytes > MAX_BYTES) {
            if (droppable) return
            failStream()
            return
        }
        queue.add(Frame(deliveryId, payload, bytes))
        pendingBytes += bytes
        drain(channel)
    }

    /** 单一 ACK 窗口：同时只有一个在途帧；页面暂停时失效旧流。 */
    private fun drain(channel: Channel) {
        while (inFlight == null && queue.isNotEmpty()) {
            val frame = queue.poll() ?: return
            inFlight = frame
            try {
                channel.send(frame.payload)
            } catch (t: Throwable) {
                inFlight = null
                pendingBytes -= frame.bytes
                failStream()
                return
            }
        }
    }

    /** 事件流自身失败（溢出/Channel 投递失败/eventsFailed）：只停本 UI 观察/捕获，不动 Host。 */
    private fun failStream() {
        if (streamFailure != null) return
        latchStream()
        client?.pause()
        scheduleBridgeRecovery(++reconnectEpoch)
    }

    /**
     * UI 事件 latch：对外固定私有 code EVENT_STREAM_CLOSED + not-sent（前端只在此 code 上收敛）；
     * 在途 request/reconnect 的精确分项 outcome 由各自完成回执原样返回，这里不重写。
     *
     * 旧 channel 上发私有 streamError 终帧，通知前端作废旧代。
     */
    private fun latchStream() {
        // terminal 必须用旧 streamId 前缀 + 下一个 sequence，前端按代际准入后可忽略旧代终帧。
        val channel = events
        val terminal = if (channel != null && streamId.isNotEmpty()) terminalFrame() else null
        streamFailure = StreamFailure(STREAM_CLOSED_CODE, "not-sent", STREAM_CLOSED_MESSAGE)
        failureEpoch = reconnectEpoch
        failedDeliveryId = inFlight?.deliveryId ?: terminal?.deliveryId
        resetStream()
        if (terminal == null || channel == null) return
        try {
            // 终帧投递失败就结束：不重试、不重连、不循环；下次调用仍可在 NativeReply 上收敛。
            channel.send(terminal.payload)
        } catch (t: Throwable) {
            // 无日志：失败只体现在前端未收到终帧。
        }
    }

    /** 终帧：{deliveryId,event:'streamError',data:{code,message,outcome:'unconfirmed'}}，无 payload/凭据。 */
    private fun terminalFrame(): Frame {
        val deliveryId = streamId + ":" + sequence
        sequence++
        val payload = JSObject()
        payload.put("deliveryId", deliveryId)
        payload.put("event", STREAM_ERROR_EVENT)
        payload.put(
            "data",
            objectOf(
                "code" to STREAM_CLOSED_CODE,
                "message" to STREAM_CLOSED_MESSAGE,
                "outcome" to "unconfirmed"
            )
        )
        val bytes = payload.toString().toByteArray(Charsets.UTF_8).size.toLong()
        return Frame(deliveryId, payload, bytes)
    }

    private fun resetStream() {
        listening = false
        events = null
        streamId = ""
        discardFrames()
        sequence = 0
        generation++
        // 换代统一入口：立即作废尚未派发的权限等待，不等下一次权限回调才发现换代。
        // 已转发的 startVoice/RPC 回执与 outcome 不受影响。
        invalidatePendingVoice()
    }

    private fun discardFrames() {
        queue.clear()
        inFlight = null
        pendingBytes = 0
    }

    private fun forward(invoke: Invoke, method: String, params: JSONObject) {
        val future = try {
            bridge().request(method, params)
        } catch (t: Throwable) {
            replyFailure(invoke, t)
            return
        }
        future.whenComplete { result, error ->
            main.post {
                // 只回执客户端已给出的精确结果/错误；不触碰桥，也不会重绑。
                if (error != null) replyFailure(invoke, error) else replyOk(invoke, result)
            }
        }
    }

    // ---------- 系统选图/拍照（UI 本地动作，不经 Host 桥） ----------

    private fun pickImages(invoke: Invoke, params: JSONObject) {
        val source = params.optString("source")
        if (source != "photos" && source != "camera") {
            replyInvalid(invoke, "INVALID_ARGS", "source 必须是 photos 或 camera")
            return
        }
        if (!foregroundUi()) {
            replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台选择图片")
            return
        }
        val picker = imagePicker ?: BotImagePicker(currentActivity).also { imagePicker = it }
        val intent = try {
            picker.begin(source) { outcome ->
                // begin/deliver 在主线程同步回调、process 完成后 post 回主线程；两者都先记归属再回执，
                // 与 destroyed=true 后的同步收尾天然互斥（launch 后旧 invoke 已在 SDK 等待表中作废）。
                resolveImagePick(invoke, outcome)
            }
        } catch (e: BotImagePicker.PickerException) {
            replyInvalid(invoke, e.code, e.message ?: "无法打开图片选择")
            return
        }
        try {
            // SDK 官方管线：registerForActivityResult 由 PluginManager 持有，结果回到下方 @ActivityCallback。
            startActivityForResult(invoke, intent, "onPickImagesResult")
        } catch (t: Throwable) {
            picker.abort()
            replyInvalid(invoke, "NOT_AVAILABLE", "无法打开图片选择")
        }
    }

    /** 系统选择/相机 result 回调：分发到当前会话；已取消/销毁的旧会话分发无害。 */
    @ActivityCallback
    private fun onPickImagesResult(invoke: Invoke, result: ActivityResult) {
        onMain(invoke) { imagePicker?.deliver(result) }
    }

    private fun resolveImagePick(invoke: Invoke, outcome: BotImagePicker.Outcome) {
        when (outcome) {
            is BotImagePicker.Outcome.Images -> replyOk(invoke, objectOf("images" to outcome.images))
            is BotImagePicker.Outcome.Cancelled ->
                replyOk(invoke, objectOf("images" to org.json.JSONArray(), "cancelled" to true))
            is BotImagePicker.Outcome.Failed -> replyInvalid(invoke, outcome.code, outcome.message)
        }
    }

    // ---------- 中心文件：原生选文件、打开已下载文件与本机 VIEW alias 开关 ----------

    /**
     * 应用内选择文件上传：由系统 ACTION_OPEN_DOCUMENT（任意 MIME 类型，支持多选）获取临时只读 URI，
     * 校验后经同 UID 私有桥内部操作 centerFilesUploadUris 交默认进程流式直传 Center，
     * 原始文件字节与 Center 令牌绝不经 WebView 或 Binder 传输。
     */
    private fun centerFilesPickAndUpload(invoke: Invoke, params: JSONObject) {
        if (params.length() != 0) {
            replyInvalid(invoke, "INVALID_ARGUMENT", "centerFilesPickAndUpload 不接受参数")
            return
        }
        if (!foregroundUi()) {
            replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台选择上传文件")
            return
        }
        if (!uiReady()) {
            replyInvalid(invoke, "NOT_READY", "界面未就绪")
            return
        }
        if (!centerFilePickInFlight.compareAndSet(false, true)) {
            replyInvalid(invoke, "RPC_BUSY", "已有文件选择正在进行")
            return
        }
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val resolved = try {
            appContext.packageManager
                .queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0))
        } catch (_: Throwable) {
            emptyList()
        }
        if (resolved.isEmpty()) {
            centerFilePickInFlight.set(false)
            replyInvalid(invoke, "NOT_AVAILABLE", "没有可用的系统文件选择器")
            return
        }
        try {
            startActivityForResult(invoke, intent, "onPickCenterFilesResult")
        } catch (_: Throwable) {
            centerFilePickInFlight.set(false)
            replyInvalid(invoke, "NOT_AVAILABLE", "无法打开系统文件选择器")
        }
    }

    @ActivityCallback
    private fun onPickCenterFilesResult(invoke: Invoke, result: ActivityResult) {
        centerFilePickInFlight.set(false)
        onMain(invoke) {
            if (result.resultCode != Activity.RESULT_OK || result.data == null) {
                replyOk(invoke, objectOf("files" to JSONArray(), "skipped" to JSONArray(), "cancelled" to true))
                return@onMain
            }
            val data = result.data
            val picked = LinkedHashSet<Uri>()
            data?.clipData?.let { clip ->
                val limit = minOf(clip.itemCount, CenterFileClient.MAX_BATCH_FILES + 1)
                for (index in 0 until limit) {
                    clip.getItemAt(index)?.uri?.let(picked::add)
                }
            }
            data?.data?.let(picked::add)
            if (picked.isEmpty()) {
                replyOk(invoke, objectOf("files" to JSONArray(), "skipped" to JSONArray(), "cancelled" to true))
                return@onMain
            }
            if (picked.size > CenterFileClient.MAX_BATCH_FILES) {
                replyInvalid(invoke, "TOO_MANY", "一次最多选择 16 个文件")
                return@onMain
            }
            val validUris = JSONArray()
            val skipped = JSONArray()
            for (uri in picked) {
                if (CenterFileClient.isAllowedExternalContentUri(currentActivity, uri)) {
                    validUris.put(uri.toString())
                } else {
                    val label = uri.lastPathSegment?.takeIf { it.isNotBlank() } ?: "unsupported-item"
                    skipped.put(label)
                }
            }
            if (validUris.length() == 0) {
                replyInvalid(invoke, "INVALID_ARGUMENT", "所选文件不可读取或不受支持")
                return@onMain
            }
            forward(invoke, "centerFilesUploadUris", JSONObject().put("uris", validUris).put("skipped", skipped))
        }
    }

    private fun centerFilesOpenDownloaded(invoke: Invoke, params: JSONObject) {
        val allowedKeys = setOf("contentUri", "mime")
        val keys = params.keys()
        while (keys.hasNext()) {
            if (keys.next() !in allowedKeys) {
                replyInvalid(invoke, "INVALID_ARGUMENT", "打开参数无效")
                return
            }
        }
        val rawUri = params.opt("contentUri") as? String
        if (rawUri.isNullOrBlank() || rawUri.length > 1024) {
            replyInvalid(invoke, "INVALID_ARGUMENT", "contentUri 无效")
            return
        }
        val rawMime = params.opt("mime")
        val mime: String? = when {
            rawMime == null || rawMime === JSONObject.NULL -> null
            rawMime is String && rawMime.length <= 256 -> rawMime
            else -> {
                replyInvalid(invoke, "INVALID_ARGUMENT", "mime 无效")
                return
            }
        }
        if (!foregroundUi()) {
            replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台打开已下载文件")
            return
        }
        try {
            CenterFileClient.openDownloaded(currentActivity, rawUri.toUri(), mime)
            replyOk(invoke, objectOf("opened" to true))
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    private fun centerFilesGetViewImportEnabled(invoke: Invoke, params: JSONObject) {
        if (params.length() != 0) {
            replyInvalid(invoke, "INVALID_ARGUMENT", "centerFilesGetViewImportEnabled 不接受参数")
            return
        }
        try {
            val enabled = CenterFileClient.isViewImportAliasEnabled(appContext)
            replyOk(invoke, objectOf("enabled" to enabled))
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    private fun centerFilesSetViewImportEnabled(invoke: Invoke, params: JSONObject) {
        val enabledValue = params.opt("enabled")
        if (params.length() != 1 || enabledValue !is Boolean) {
            replyInvalid(invoke, "INVALID_ARGUMENT", "enabled 必须是布尔值")
            return
        }
        try {
            val enabled = CenterFileClient.setViewImportAliasEnabled(appContext, enabledValue)
            replyOk(invoke, objectOf("enabled" to enabled))
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    private fun centerFilesCancel(invoke: Invoke, params: JSONObject) {
        val taskId = params.opt("taskId") as? String
        if (params.length() != 1 || taskId.isNullOrBlank() || taskId.length > 128) {
            replyInvalid(invoke, "INVALID_ARGUMENT", "taskId 无效")
            return
        }
        if (!uiReady()) {
            replyInvalid(invoke, "NOT_READY", "界面未就绪")
            return
        }
        forward(invoke, "centerFilesCancel", params)
    }

    // ---------- 二维码扫描（UI 本地动作，不经 Host 桥） ----------

    /**
     * 复用 ZXing 扫描中心配对或剪贴板同步组二维码。相机权限由扫描界面按需请求，
     * 拒绝时回传 CAMERA_DENIED。扫码结果仅回传原文，由调用方处理。
     */
    private fun scanPairingCode(invoke: Invoke, clipboardGroup: Boolean) {
        if (!foregroundUi()) {
            replyInvalid(invoke, "NOT_FOREGROUND", "仅可在前台扫码")
            return
        }
        if (!scanInFlight.compareAndSet(false, true)) {
            replyInvalid(invoke, "BUSY", "扫码进行中")
            return
        }
        try {
            val activity = currentActivity
            val prompt = if (clipboardGroup) {
                activity.getString(R.string.clipboard_sync_scan_prompt)
            } else {
                "扫描「设备 → 配对设备」或网页登录二维码"
            }
            val intent = ScanOptions()
                .setCaptureActivity(PairingScanActivity::class.java)
                .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setPrompt(prompt)
                .setBeepEnabled(false)
                .setOrientationLocked(false)
                .setBarcodeImageEnabled(false)
                .createScanIntent(activity)
            startActivityForResult(invoke, intent, "onScanPairingCodeResult")
        } catch (t: Throwable) {
            scanInFlight.set(false)
            replyInvalid(invoke, "NOT_AVAILABLE", "无法打开扫码界面")
        }
    }

    /** 扫码界面 result：取到内容回 {text}；相机权限被拒回 CAMERA_DENIED；其余（返回键/取消）回 {cancelled}。 */
    @ActivityCallback
    private fun onScanPairingCodeResult(invoke: Invoke, result: ActivityResult) {
        scanInFlight.set(false)
        onMain(invoke) {
            val contents = ScanIntentResult.parseActivityResult(result.resultCode, result.data).contents
            when {
                !contents.isNullOrEmpty() -> replyOk(invoke, objectOf("text" to contents))
                result.data?.getBooleanExtra(Intents.Scan.MISSING_CAMERA_PERMISSION, false) == true ->
                    replyInvalid(invoke, "CAMERA_DENIED", "没有相机权限。请在系统设置里允许相机，或直接粘贴配对码")
                else -> replyOk(invoke, objectOf("cancelled" to true))
            }
        }
    }

    // ---------- Bot 屏幕（UI 本地动作，不经 Host 桥） ----------

    private fun screenOpen(invoke: Invoke, params: JSONObject) {
        val botId = params.opt("botId") as? String
        if (botId.isNullOrEmpty() || botId.length > 256) {
            replyInvalid(invoke, "INVALID_ARGS", "botId 无效")
            return
        }
        if (!uiReady()) {
            replyInvalid(invoke, "NOT_READY", "界面未就绪")
            return
        }
        try {
            val overlay = screenOverlay ?: BotScreenOverlay(currentActivity) { mainWebView }.also { screenOverlay = it }
            overlay.open(botId)
            replyOk(invoke, overlay.status())
        } catch (t: Throwable) {
            replyFailure(invoke, t)
        }
    }

    private fun screenLayout(invoke: Invoke, params: JSONObject) {
        val overlay = screenOverlay
        if (overlay == null || !overlay.isSession(screenSession(params))) {
            replyOk(invoke, idleScreen())
            return
        }
        val x = params.optDouble("x", Double.NaN)
        val y = params.optDouble("y", Double.NaN)
        val width = params.optDouble("width", Double.NaN)
        val height = params.optDouble("height", Double.NaN)
        val dpr = params.optDouble("dpr", Double.NaN)
        val radius = params.optDouble("radius", 0.0)
        val visible = params.optBoolean("visible", false)
        val values = listOf(x, y, width, height, dpr, radius)
        if (values.any { it.isNaN() || it.isInfinite() } || dpr <= 0 || dpr > 8
            || width < 0 || height < 0 || width > 20000 || height > 20000) {
            replyInvalid(invoke, "INVALID_ARGS", "布局参数无效")
            return
        }
        overlay.layout(x, y, width, height, dpr, radius, visible)
        replyOk(invoke, overlay.status())
    }

    private fun screenTakeover(invoke: Invoke, params: JSONObject) {
        val overlay = screenOverlay
        if (overlay == null || !uiReady() || !overlay.isSession(screenSession(params))) {
            replyInvalid(invoke, "NOT_READY", "画面未连接")
            return
        }
        overlay.takeover { result, error ->
            main.post {
                if (error != null) replyFailure(invoke, error) else replyOk(invoke, result)
            }
        }
    }

    private fun screenSession(params: JSONObject): Int {
        val value = params.opt("session")
        return if (value is Number) value.toInt() else -1
    }

    private fun idleScreen(): JSObject = objectOf(
        "phase" to "idle", "live" to false, "userControl" to false,
        "width" to 1, "height" to 1, "platform" to "android-shower"
    )

    // ---------- 生命周期：只清理本 UI 资源 ----------

    private fun onActivityAttached(activity: Activity) {
        if (Looper.myLooper() == Looper.getMainLooper()) reattachActivity(activity)
        else main.post { reattachActivity(activity) }
    }

    private fun onWebViewAttached(activity: Activity, webView: WebView) {
        if (Looper.myLooper() == Looper.getMainLooper()) reattachWebView(activity, webView)
        else main.post { reattachWebView(activity, webView) }
    }

    private fun reattachActivity(activity: Activity) {
        if (destroyed) return
        if (currentActivity !== activity) {
            // 新 Activity 先于旧 Activity.onDestroy() 创建时，提前释放旧 Activity 绑定的视图/流资源。
            detachActivityForReconfiguration()
            currentActivity = activity
        }
    }

    private fun reattachWebView(activity: Activity, webView: WebView) {
        if (destroyed) return
        reattachActivity(activity)
        mainWebView = webView
    }

    /**
     * 配置变更触发 Activity 同进程重建时，只清理旧 Activity/WebView 绑定的瞬态资源并暂停旧观察，
     * 保留插件存活、配对 worker 与健康私有桥连接，避免重建后整个 :tauri_ui 永久卡死在 destroyed=true。
     */
    private fun detachActivityForReconfiguration() {
        invalidatePendingVoice()
        resetStream()
        centerFilePickInFlight.set(false)
        scanInFlight.set(false)
        imagePicker?.destroy()
        imagePicker = null
        screenOverlay?.destroy()
        browserNativeOverlay?.destroy()
        browserNativeOverlay = null
        screenOverlay = null
        mainWebView = null
        val existing = client
        if (existing != null && existing.isFailed()) {
            // 桥本身处于 FAILED 时保留恢复逻辑，让新 Activity 在后台自动重连。
            if (streamFailure == null) {
                streamFailure = StreamFailure(STREAM_CLOSED_CODE, "not-sent", STREAM_CLOSED_MESSAGE)
                failureEpoch = reconnectEpoch
            }
            scheduleBridgeRecovery(++reconnectEpoch)
        } else {
            existing?.pause()
            streamFailure = null
            failedDeliveryId = null
            reconnectEpoch++
        }
    }

    override fun onPause(activity: AppCompatActivity) {
        if (destroyed || activity !== currentActivity) return
        main.post {
            // 取消本进程的观察/语音捕获；Host/Agent 与在途请求语义不变。
            if (!destroyed && currentActivity === activity) {
                if (inFlight != null) {
                    failStream()
                } else client?.pause()
            }
        }
        // 离开前台即解绑 Bot 屏幕画面并结束接管；回到前台后按观看状态重连（需重新接管）。
        screenOverlay?.pause()
        browserNativeOverlay?.close()
    }

    private fun probeClientConnection() {
        if (foregroundUi()) client?.request("clientConnectionProbe", JSONObject())
    }

    override fun onResume(activity: AppCompatActivity) {
        if (destroyed) return
        reattachActivity(activity)
        screenOverlay?.resume()
        // TauriMainActivity 在 super.onResume() 返回后才置 resumed=true。
        main.post {
            if (!destroyed && currentActivity === activity) {
                probeClientConnection()
                if (pendingVoiceInvoke != null) completePendingVoice()
            }
        }
    }

    override fun onStop(activity: AppCompatActivity) {
        // 真实 stop（Home/离开）才作废 pending；权限弹窗本身只 pause 不 stop，故不在此列。
        // 只拒绝尚未开始的权限等待，已开始的捕获由 onPause + service lane 处理。
        if (destroyed || activity !== currentActivity) return
        if (pendingVoiceInvoke != null) invalidatePendingVoice()
    }

    override fun onDestroy(activity: AppCompatActivity) {
        // 已被新重建的 Activity 接管时，迟到的旧 Activity.onDestroy 不得干扰新会话。
        if (activity !== currentActivity) return
        if (activity.isChangingConfigurations) {
            detachActivityForReconfiguration()
            return
        }
        // 同步 fence：SDK 随后即可能结束进程，清理不能只丢到主线程队列。
        destroyed = true
        if (activeInstance === this) activeInstance = null
        if (latestActivityRef?.get() === activity) latestActivityRef = null
        if (latestWebViewOwnerRef?.get() === activity) {
            latestWebViewOwnerRef = null
            latestWebViewRef = null
        }
        invalidatePendingVoice()
        listening = false
        events = null
        streamId = ""
        discardFrames()
        streamFailure = null
        failedDeliveryId = null
        // destroyed 置位后同步收尾：CANCELLED NativeReply 在主线程立即发出，不遗留悬挂 Promise。
        centerFilePickInFlight.set(false)
        scanInFlight.set(false)
        imagePicker?.destroy()
        imagePicker = null
        screenOverlay?.destroy()
        browserNativeOverlay?.destroy()
        browserNativeOverlay = null
        screenOverlay = null
        pairWorker.shutdownNow()
        mainWebView = null
        val existing = client
        client = null
        existing?.close()
    }

    // ---------- 工具 ----------

    /** 延迟命令的统一入口：destroyed 后只回 NativeReply，不再触碰桥/流。 */
    private fun onMain(invoke: Invoke, body: () -> Unit) {
        main.post {
            if (destroyed) {
                replyInvalid(invoke, "CANCELLED", "界面已结束")
                return@post
            }
            body()
        }
    }

    private fun uiReady(): Boolean {
        val activity = currentActivity
        return !destroyed && mainWebView != null && activity is TauriMainActivity
            && !activity.isFinishing && !activity.isDestroyed
    }

    private fun foregroundUi(): Boolean {
        val activity = currentActivity
        return !destroyed && activity is TauriMainActivity && activity.isUiResumed()
            && !activity.isFinishing && !activity.isDestroyed
    }

    private fun focusedForegroundUi(): Boolean {
        val activity = currentActivity
        return foregroundUi() && activity.hasWindowFocus()
    }

    private fun objectOf(vararg pairs: Pair<String, Any?>): JSObject {
        val result = JSObject()
        for ((key, value) in pairs) result.put(key, value)
        return result
    }

    private fun replyOk(invoke: Invoke, result: JSONObject?) {
        val reply = JSObject()
        reply.put("ok", true)
        reply.put("result", result ?: JSObject())
        send(invoke, reply)
    }

    private fun replyStreamClosed(invoke: Invoke, failure: StreamFailure) {
        replyError(invoke, failure.code, failure.message, failure.outcome)
    }

    /** 已知的本地校验/分派前失败：尚未发送，outcome 固定 not-sent。 */
    private fun replyInvalid(invoke: Invoke, code: String, message: String) {
        replyError(invoke, code, message, "not-sent")
    }

    private fun replyError(invoke: Invoke, code: String, message: String, outcome: String) {
        val error = JSObject()
        error.put("code", code)
        error.put("message", message)
        error.put("outcome", outcome)
        val reply = JSObject()
        reply.put("ok", false)
        reply.put("error", error)
        send(invoke, reply)
    }

    private fun replyFailure(invoke: Invoke, failure: Throwable) {
        val cause = unwrap(failure)
        val bridge = cause as? BotHostProcess.BridgeException
        val code = bridge?.code
        val outcome = bridge?.outcome
        replyError(
            invoke,
            if (code.isNullOrEmpty()) "INTERNAL" else code,
            messageOf(cause),
            // 未知/JNI 回执失败保守 unconfirmed；BridgeException 的真实 outcome 原样透传。
            if (outcome.isNullOrEmpty()) "unconfirmed" else outcome
        )
    }

    private fun send(invoke: Invoke, reply: JSObject) {
        try {
            invoke.resolve(reply)
        } catch (t: Throwable) {
            // 最后兜底：NativeReply 自身无法回执时只能 reject，交由 Rust 保守归一。
            invoke.reject("操作失败")
        }
    }

    private fun messageOf(failure: Throwable): String {
        val message = failure.message
        if (message.isNullOrBlank()) return "操作失败"
        if (failure is BotHostProcess.BridgeException) {
            return if (message.length > 512) message.substring(0, 512) else message
        }
        if (failure is IllegalArgumentException || failure is IllegalStateException) return message
        return "操作失败"
    }

    private fun unwrap(failure: Throwable): Throwable {
        var current = failure
        while (current is CompletionException || current is ExecutionException) {
            val cause = current.cause ?: break
            if (cause === current) break
            current = cause
        }
        return current
    }

    companion object {
        @Volatile private var activeInstance: BotHostTauriPlugin? = null
        @Volatile private var latestActivityRef: WeakReference<Activity>? = null
        @Volatile private var latestWebViewOwnerRef: WeakReference<Activity>? = null
        @Volatile private var latestWebViewRef: WeakReference<WebView>? = null

        @JvmStatic
        fun attachActivity(activity: Activity) {
            latestActivityRef = WeakReference(activity)
            activeInstance?.onActivityAttached(activity)
        }

        @JvmStatic
        fun attachWebView(activity: Activity, webView: WebView) {
            latestActivityRef = WeakReference(activity)
            latestWebViewOwnerRef = WeakReference(activity)
            latestWebViewRef = WeakReference(webView)
            activeInstance?.onWebViewAttached(activity, webView)
        }

        @JvmStatic
        fun resetActiveStateForTest() {
            activeInstance = null
            latestActivityRef = null
            latestWebViewOwnerRef = null
            latestWebViewRef = null
        }

        /** pair/repair 的 invoke 回执兜底（worker 持久化不受其影响）。 */
        private const val PAIR_REPLY_TIMEOUT_MS = 360_000L

        /** 固定白名单：只有既有 Host 数据操作可转发；eventsFailed 是内部流控 helper，不在其中。 */
        private val SERVICE_METHODS = setOf(
            "snapshot", "status", "centerSettings", "saveCenterSettings", "settingsGet", "settingsSet", "saveCredentials", "call",
            "observe", "cancelObservation", "voiceSettings", "saveVoiceSettings",
            "startVoice", "finishVoice", "cancelVoice", "uiSettings", "pause", "phoneAppSettings",
            // M20 客户端（远端 Host）固定入口；内层 broker 操作另有 16 项白名单。
            "clientRequest", "clientObserve", "clientUnobserve", "clientChatVisibility", "clientChatRead",
            // 客户端自更新：固定方法名直达默认进程 ClientUpdater。
            "updateStatus", "updateCheck", "updateDownload", "updateInstall", "updateCancel",
            // 中心文件：固定方法直达默认进程 CenterFileClient（绝不含 centerFilesUploadUris）。
            "centerFilesList", "centerFilesResolve", "centerFilesPolicy", "centerFilesPreview",
            "centerFilesDownload", "centerFilesRename", "centerFilesDelete"
        )

        /**
         * 校验 clipboardSync 本地动作参数：拒绝多余键与非白名单动作，且不接受 WebView 传入剪贴板明文。
         */
        @JvmStatic
        fun validateClipboardSyncParams(params: JSONObject?): String? {
            if (params == null) return null
            val action = params.opt("action") as? String ?: return null
            return when (action) {
                "status", "newGroup", "showCode", "sendNow",
                "authorizeBackground", "revokeBackground" ->
                    if (params.length() == 1) action else null
                "setEnabled" ->
                    if (params.length() == 2 && params.opt("enabled") is Boolean) action else null
                "joinGroup" -> {
                    val code = params.opt("code") as? String
                    if (params.length() == 2 && !code.isNullOrBlank()) action else null
                }
                else -> null
            }
        }

        /**
         * 将前端触感类型校验并映射到 Android HapticFeedbackConstants；非法或未知值返回 null。
         * 仅接收 longPress / confirm / reject / tick；API 30 以下 confirm→VIRTUAL_KEY、reject→LONG_PRESS。
         */
        @JvmStatic
        @JvmOverloads
        fun resolveHapticConstant(kind: String?, sdkInt: Int = Build.VERSION.SDK_INT): Int? = when (kind) {
            "longPress" -> HapticFeedbackConstants.LONG_PRESS
            "confirm" -> if (sdkInt >= Build.VERSION_CODES.R) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY
            "reject" -> if (sdkInt >= Build.VERSION_CODES.R) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS
            "tick" -> HapticFeedbackConstants.CLOCK_TICK
            else -> null
        }

        /**
         * 校验 haptic 动作参数：仅接受单一字符串键 `kind` 并映射为对应常量；缺参、多参、非字符串或未知 kind 返回 null。
         */
        @JvmStatic
        @JvmOverloads
        fun resolveHapticParams(params: JSONObject?, sdkInt: Int = Build.VERSION.SDK_INT): Int? {
            if (params == null || params.length() != 1) return null
            val kind = params.opt("kind") as? String ?: return null
            return resolveHapticConstant(kind, sdkInt)
        }
    }
}
