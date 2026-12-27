# pibot 桌面客户端（Windows / Linux x64 · macOS Apple Silicon）

Windows x64、Linux amd64 和 macOS Apple Silicon（13.5+）的发行包分别为 NSIS、DEB 和 DMG；macOS 应用内更新使用签名的 `PiBot.app.tar.gz`。产品版本以仓库根 `package.json` 为准。首次部署和历史验收分别见对应文档。 [快速入门](../README.md#首次部署并跑通一个-bot) · [历史验收](../docs/open-source-release-progress.md)

## 首次连接

安装后打开客户端，粘贴中心管理页「设备 → 配对设备」签发的配对码。配对码内含中心地址、一次性密钥和（私有 CA 部署时）CA 证书，识别出完整的码即自动配对，无需再填写地址、所有者密码或证书。输入框里粘贴了别的内容（网址、密码、被截断的码）时给出具体提示，不会发起任何请求。

客户端以本机 Host 持久身份登记：先保存待确认令牌再兑换配对码，待确认令牌（`pairing-pending.json`）绑定到这一个码（只记一次性密钥的 SHA-256），同一设备、同一令牌在 10 分钟内可重试同一个码（响应丢失时不必重新生成）；换新码一定换新令牌，所以响应丢失、所有者随后删除该设备再发新码时不会卡在 409。码里的中心地址只认纯 origin（HTTPS，或回环地址的 http；不带路径、query、fragment 或用户信息），不合规的码按“损坏”处理，粘贴时就不会自动提交。配对码由 Rust 解码，一次性密钥和证书不进入前端状态；证书只用于该中心，不关闭 TLS 或主机名验证。

**已配对的电脑。** 本机 Host 已配对而客户端没有已存连接时（重装客户端、清除客户端数据），启动后自动把 Host 自己的身份交给客户端并连接，不需要输入任何内容；令牌始终留在 Rust 侧，前端只拿到地址、设备 ID 和（公开的）CA。只自动尝试一次，失败后显示错误和「用本机身份连接」按钮，不循环重试。点过「断开中心」后，下次启动不再自动连接，只显示该按钮；任何一次成功连接都会清除这个标记。

**重新配对。** 通用配对码用于新增设备：在管理页删除过这台电脑后，粘贴新的配对码即可以原设备 ID 加回（按新设备处理，删除时清掉的 Bot 不恢复）。这台电脑的设备仍在中心使用中时，中心返回 `DEVICE_ALREADY_REGISTERED`：本机 Host 仍保存着凭据时，用「用本机身份连接」即可；否则请所有者在「设备」页打开该设备的更多菜单，选择「重新扫码绑定」，粘贴它生成的专属配对码（换新令牌，Bot 与会话保留，无需再确认）。本机已配到另一个中心时，客户端先提示，点击「替换现有配对」才覆盖现有配置；被拒绝的配对码不会被消耗。把配对码误粘进「使用已有设备 ID 和令牌」的令牌框时，客户端会改按配对码处理，不会拿它直连。

所有者密码配对和「使用已有设备 ID 和令牌」折叠在「其他连接方式」里。中心版本不支持配对码时（`CENTER_UNSUPPORTED`），提示升级中心或改用所有者密码；开发构建没有内置 Host 时仍只显示手动连接。中心能连上但证书不受信任时（`CENTER_CERT_UNTRUSTED`，常见于私有 CA 尚未在管理页保存、配对码里没有 CA），提示所有者保存 CA 后重新生成配对码，不再笼统地报“无法连接中心”。

首次配置分步显示登记、自启动、本机 Host 和客户端连接状态。注册成功后的启动失败保留身份及凭据，可针对失败步骤重试。普通重连不重新启用用户已关闭的自启动；已配置为其他中心/身份时，需显式重新配对，不因浏览另一个中心改写 Host。

设置页分别显示中心认证、服务登记、进程运行、本机就绪及 Host 中心在线状态，并提供启动、停止、重启、自启动与移除服务。打开 PiBot 时，客户端会在后台启动已配对、已登记且处于停止状态的本机 Host。系统登录或开机自启由设置页的独立开关控制。

Windows 和 Linux 在系统托盘可用时显示 PiBot 托盘。关闭主窗口会收起窗口，可从托盘菜单选择「Open PiBot」恢复。点「Quit Client」退出桌面客户端后，正在运行的本机 Host 会继续处理任务，其他已授权设备仍可通过 Center 操作本机 Bot。

未发送的聊天内容只留在当前输入框；切换对话或退出客户端后不恢复。已经提交的消息仍可在「发送记录」核对，不会因为关闭输入框而取消或重发。

## 悬浮桌宠

在「设置 → 外观与对话 → 悬浮桌宠」点击「显示桌宠」，或使用 Windows / Linux 托盘菜单的「Show / Hide desktop pet」。
桌宠显示本机 main bot 的现有头像，使用同一个 Bot、主会话和消息队列；主界面切到远程设备时，桌宠仍绑定本机。
本机尚未配置或离线时，展开桌宠可查看状态并打开主窗口连接。

### 对话与窗口

- 点击头像展开或收起对话；拖动头像移动位置，Esc 可收起对话。
- 输入文字后按 Enter 发送，Shift+Enter 换行；窗口显示最近的文字消息与流式回复。
- 头像与状态标签跟随 Bot 的实际工作状态，忙碌时播放动画。
- 对话中的「停止 Bot 当前任务」执行 Bot 级停止，包含其主聊、房间和 DM 在途工作。
- 头像旁的关闭按钮隐藏桌宠，可从设置或托盘重新打开；未发送的输入不持久化保存。

系统托盘可用时，关闭主窗口到托盘后，桌宠继续工作。
「Quit Client」会关闭桌宠和桌面客户端，已经运行的 Host 继续执行任务。
发送状态尚未确认或发送中主窗口重新加载时，先打开主界面的「发送记录」核实；桌宠不会自动重发消息。

### Kubuntu / KDE Plasma：桌宠置顶与任务栏

X11（含 XWayland）下，PiBot 已向窗口管理器请求让桌宠置顶并跳过任务栏/分页器，并在窗口显示后补设提示以兼容不同窗口管理器的映射时序。原生 Wayland 下，GTK 3 的普通窗口不会向 KWin 传递这些提示，需要通过 KWin 窗口规则生效。

**自动配置与设置入口**：在使用 `rules=` 保存规则的 KDE Plasma（如 5.27 和 6.7，覆盖原生 Wayland 与 KDE X11）中，PiBot 首次启动时会在 `$XDG_CONFIG_HOME/kwinrulesrc`（默认 `~/.config/kwinrulesrc`）添加桌宠规则。首次配置或规则版本更新时，如果已有相同桌宠的规则，PiBot 只补齐未设置的属性，不覆盖显式设置或重新启用已禁用的规则。写入后会通过 D-Bus 通知 KWin 重载。规则精确匹配应用 `pibot` 和桌宠标题 `PiBot`，默认保持置顶并从任务栏、分页器与窗口切换器隐藏，不影响标题为 `Pi Bot` 的主窗口。无需切换到 XWayland。

如果你在 KDE「系统设置 → 窗口管理 → 窗口规则」或 PiBot「设置 → 外观与对话 → 悬浮桌宠 → KDE 窗口规则」中移除了该规则，后续启动和更新会尊重选择、不再强行写回；随时可在上述设置项中一键「应用规则 / 重新应用」或「移除规则」。若 `~/.config/kwinrulesrc` 为外部管理的符号链接（如 Nix / dotfiles），PiBot 会跳过自动改写，安装包中仍保留 `/usr/share/pibot/desktop-pet.kwinrule`（源码 [`desktop-pet.kwinrule`](linux/desktop-pet.kwinrule)）供手动导入或声明式引用。

### niri：浮窗几何、面板避边与点击穿透

Windows 和原生 niri 下，头像固定在透明浮窗中央；菜单、聊天框和气泡在窗口内根据可见空间翻向，透明区域不拦截点击。拖动期间 niri 暂不报告窗口坐标时保留上一次面板朝向，松手后再定位面板。[桌宠专用规则](linux/desktop-pet.niri.kdl)仅匹配标题为 `PiBot` 的桌宠。`open-floating true`、`tiled-state false` 保持浮动，`clip-to-geometry false` 允许绘制头像外的面板；主窗口 `Pi Bot` 不受影响。

- **niri 25.11 及以上，且安装包包含该规则**：在 `~/.config/niri/config.kdl` 顶层的通用窗口规则之后添加 `include "/usr/share/pibot/desktop-pet.niri.kdl"`。
- **niri 25.05～25.08，或使用旧安装包**：把上面链接中完整的 `window-rule` 块复制到配置末尾。PiBot 不会自动改写你的 niri 配置。

保存后运行 `niri validate`，再隐藏并重新显示桌宠，让新建窗口应用规则。已手工复制旧规则且全局启用了 `clip-to-geometry` 的用户，需补上桌宠专属的 `clip-to-geometry false`。若规则没有匹配，可用 `niri msg pick-window` 点选桌宠，核对实际的 `app_id` 和 `title`。

桌宠默认在头像下方打开输入框；贴近底边时翻到上方，贴近左右边缘时向屏幕内侧对齐。回复气泡和输入框分别避让，拖动或内容变大后会重新定位。原生 niri 会话通过 `NIRI_SOCKET` 获取桌宠所在显示器及浮窗位置，只读这些坐标，不发补偿移窗命令。若 niri 没有提供浮窗几何信息，桌宠仍可使用，但不能保证避开屏幕边缘。

### 语音

先展开桌宠，点击「语音设置」，为语音识别填写 OpenAI 兼容的接口基础地址、模型和服务所需的 API 密钥。
基础地址形如 `https://example.com/v1`，客户端会追加 `/audio/transcriptions`；本机服务可使用 `http://localhost:端口/v1` 或其他回环地址。
远程服务使用 HTTPS；不需要认证的本机服务可留空密钥。

保存后按住麦克风按钮说话，松开后转写并发送给同一个 main bot；Esc 可取消，结束或关闭桌宠会释放麦克风。
朗读可选系统已安装的声音，或配置兼容 `/audio/speech` 的远程接口、模型和声音。
自动朗读默认关闭；开启后，只在本次桌宠发送的回复完成时朗读，不会重播打开窗口前的历史。每条回复也可手动朗读。
「停止朗读」只停止声音；「停止 Bot 当前任务」才停止 Bot 的工作。

语音设置和密钥由 Rust 保存在客户端 `appConfigDir/pet-voice.json`，读取设置只返回是否已保存密钥。
编辑时密钥留空会保留原值，需要移除时勾选「清除已保存的密钥」。

桌宠窗口按需创建，隐藏时释放；空闲使用静态头像，工作及语音动画上限为 30 FPS。
主窗口统一持有现有 API 和 broker，桌宠通过事件交换输入与展示快照。
Wayland 下窗口位置由合成器控制，支持情况取决于桌面环境；客户端保留原生拖动，不强制切换到 XWayland。

## 各平台的当前差异

「Bot 设置 → 工具扩展 → 电脑操控」按目标设备上的 Bot 保存。Windows 和 Linux 默认使用 Shower。选择 Native 并确认后，该 Bot 通过 CUA 操作当前桌面。用户和多个 Bot 能同时操作同一个窗口，可能互相干扰。失败不重试、不切换环境；「虚拟桌面」预览始终只显示 Shower。详见 [CUA 模式和授权](../docs/shower-cross-platform.md#built-in-cua)。

**Linux** 使用 DEB 中的 `/usr/bin/pibot-host` 和 systemd 用户单元，首次配置固定实际 Host home 与 XDG 配置目录，启用 linger。配置文件和服务在用户身份下使用；受限 root helper 只登记调用用户的 UID、Host home 与 XDG 路径，供包升级找到正确目标。

覆盖安装前，DEB 的 preinst 保存用户服务启用和运行状态，再停止服务。安装后为已登记且已配置的 Host 启用并启动用户服务。失败时保留修复依据。安装回退使用原状态快照。卸载移除产品服务，保留用户业务数据与 linger。非默认 `XDG_CONFIG_HOME` 按实际目录登记。 [升级行为](../docs/releasing.md#桌面覆盖升级身份)

**Windows** 当前仍复用受保护的登录任务与原用户 Host home，设置页明确显示“登录后自动运行”。`perMachine` 安装目录、固定 native helper、原所有者和虚拟屏凭据校验保留。SCM、专用虚拟服务账户、跨账户 UAC 与用户会话代理仍在[未完成清单](../docs/open-source-release-progress.md)，当前不能在无人登录时启动 Host。

Windows 图形能力只在所属用户交互会话中使用。Host 启动仍会准备 Windows Shower 子会话授权，设置页保留虚拟屏凭据配置。Native 操作本身不创建或连接 RDP 子会话。

**macOS** 使用 `PiBot.app/Contents/MacOS/pibot-host` 和用户 LaunchAgent `~/Library/LaunchAgents/io.github.firespoonyz.pibot.host.plist`（`gui/<uid>` 域）。与 Windows 相同，Host 只在用户登录后运行，设置页显示“登录后自动运行”。supervisor 异常退出后由 launchd 按 10 秒节流重启。停止服务时 supervisor 以 0 退出，同时卸载本次会话中的登录项任务，避免启动失败的 Host 被反复拉起；下次启动服务或重新登录时再加载。只有 launchd 确认任务已不在（`launchctl print` 返回“无此服务”），停止才算成功并在结果中带 `launchdLoaded: false`；卸载被拒绝、任务仍在或状态无法查询时，停止返回 `STOP_FAILED`。自启动开关只决定下次登录是否加载登录项，不停止正在运行的 Host。启动服务时，已登记且有效的登录项经 launchd（`bootstrap`/`kickstart`）运行；没有有效登录项，或 launchd 拒绝启动（例如在「系统设置 › 通用 › 登录项」中关闭了 PiBot 的后台运行）时，直接启动启动器并在结果中附带提示。

登录项记录 App 的实际路径。移动或替换 `PiBot.app` 后，设置页提示需要重新启用，点击后按新位置重写并重新加载登录项，原本运行的 Host 从新位置继续运行。从 Gatekeeper 的临时随机位置（App Translocation）运行时拒绝登记，需先把 App 拖到「应用程序」再打开。

macOS 无 Shower 虚拟屏，默认关闭电脑操控。Native 由用户在各 Bot 的「工具扩展 → 电脑操控」单独确认，通过 CUA 操作登录用户的桌面，辅助功能和屏幕录制权限须由用户自行授予。安装包只做 ad-hoc 签名、未经 Apple 公证，首次打开需在「系统设置 › 隐私与安全性」中选择“仍要打开”。每次更新的 ad-hoc 签名不同，Host 访问「文稿」「桌面」等受保护目录的系统授权在更新后可能需要重新允许；Host 自身数据位于 Application Support，不受影响。

卸载时先在设置页「服务诊断与维护」中移除服务，再把 `PiBot.app` 移到废纸篓。Host 与客户端数据保留在下文的数据目录中，需要时手动删除。

### Shower 实时预览

将 Center、客户端和目标 Host 一并升级后，在 Bot 的虚拟屏面板看到首帧即可接管。H.264 视频通过现有 PiBot 链路传输，不需要安装 RustDesk 或连接它的服务器。编码速率随网络和解码负载调整；切换到 JPEG 或刷新画面不取消接管。若显示「截图兼容模式」，请检查三端版本。Windows 仍只访问已授权的 RDP 子会话，Linux 只访问私有 Xvnc。详见[跨平台说明](../docs/shower-cross-platform.md#interactive-remote-preview)。

## 数据与协议

Tauri 窗口只运行界面。独立 Node broker 处理客户端连接与观察，独立 Host 处理模型、文件和工具；二者分别保存数据。

- 客户端：Tauri `appLocalDataDir/client`；debug 构建可通过 `E_LAUNCHER_DESKTOP_DATA_ROOT` 指定隔离目录。
- 客户端：Tauri `appLocalDataDir/client`（macOS 为 `~/Library/Application Support/io.github.firespoonyz.pibot/client`）；debug 构建可通过 `E_LAUNCHER_DESKTOP_DATA_ROOT` 指定隔离目录。
- Windows Host：默认 `%LOCALAPPDATA%/e-launcher/host-service`。
- Linux Host：默认 `$XDG_CONFIG_HOME/e-launcher/host-service`，未设置时使用 `~/.config/e-launcher/host-service`。
- macOS Host：默认 `~/Library/Application Support/e-launcher/host-service`。
- Host home 可由 `E_LAUNCHER_HOST_HOME` 指定；`config.json` 中已有的实际 `dataRoot` 保留，不因服务升级搬动数据库。
- `secrets.env` 保存设备令牌与独立控制令牌，均不放进命令行、localStorage 或日志。配对前的 `pairing-pending.json` 同样使用私有权限。

中心连接与高级 local/relay 档案分开。中心凭据由原生持久保存并恢复连接；高级档案只保存非秘密信息，令牌在当前会话输入。公开 Host 控制协议保持固定方法表，没有任意 HTTP、文件或提权代理。LIVE 观察、待发送账本与模型任务各自管理，关闭观察不停止 Host。

新消息先持久化排队，再按 Bot 的权威插件集合完成每轮准备、确认和提交。未知发送结果保留原 requestId 供只读对账；不会因断线重连自动重发用户消息。Bot 级停止覆盖主聊及房间/DM 的在途工作，保留历史和取消回执。

## 客户端更新

连接中心后自动检查，持续在线时每 24 小时最多自动检查一次，也可手动检查。Windows 有可用更新时，在左侧导航的「设置」上方显示下载图标，点击直达「客户端更新」。只有用户发起才下载。Rust updater 使用原生保存的中心认证，检查同源地址、大小、SHA-256、发布公钥签名及签名中的应用版本。

下载和验签不停止 Host。安装准备经本机认证控制端点暂停新任务准入，并检查真实活动；可等待，也可显式停止后继续。取消准备恢复准入。安装后的服务恢复由 DEB/NSIS 生命周期负责；Windows 完整安装恢复仍未完成验收。

**Linux**：DEB 安装成功后会通知已运行的 KDE Plasma 会话清除图标缓存，并在该用户的桌面环境下重建应用索引，让任务栏和 `Alt+Space` 搜索使用新图标，不需要注销或重启桌面。从 PiBot 内发起的更新，在安装成功并解除 Host 更新准备后会自动退出旧客户端并打开新版；用 `apt` / `dpkg` 安装不会替用户启动或重启图形客户端。从尚未支持自动重启的旧版升级，仍需手动重开一次。

macOS 没有安装器生命周期：安装准备通过后，客户端先用当前启动器停止 Host，再原位替换 `PiBot.app`；随后在自启动开启时刷新登录项，并用新启动器重新启动原本运行的 Host，最后提示重启客户端。只有启动器确认 Host 已停止且登录项任务已卸载（`status: stopped`、`launchdLoaded: false`）才替换 App；停止失败或缺少确认时不替换，报告“update not installed”，并尝试恢复原本运行的 Host。替换后的恢复失败作为提示附在更新结果中，可在设置页重试。DMG 只用于首次安装，中心分发的是 `PiBot.app.tar.gz`（格式 `app`）。

原生命令为 `desktop_update_status/check/download/install/cancel`；界面不提供任意下载 URL 或发布公钥替换入口。桌面端只由 Tauri updater 插件消费最终合并配置 `plugins.updater.pubkey`（CI 通过构建输入 `E_LAUNCHER_UPDATER_PUBLIC_KEY` 生成 `--config` 覆盖注入），私钥不进入安装包或中心；未配置正确公钥的构建无法通过插件验签。发布步骤见[发布说明](../docs/releasing.md)。

## 剪贴板同步（Windows / Linux）

新安装默认关闭。在「设置 → 剪贴板同步」配置同步组并打开本机开关。客户端会保存开关状态，下次启动并连接同一 Center 后恢复已开启的同步。macOS 暂不支持。

- **交互与前提**：采用「一次入组（`pibot-clipboard-v1:...`）+ 每设备独立开关」。需先升级 Center 至支持 `/v1/link` `X-PiBot-Clipboard-V1: 1` 隔离中继的版本；仅实时在线投递，无离线补发或历史记录。
- **范围与安全边界**：仅同步 `≤ 64 KiB` 的非空 UTF-8 纯文本，端到端 `XChaCha20-Poly1305` 加密；带敏感标记的纯文本也可发送，包括验证码和密码，请只把可信设备加入同组；硬拦截含 `pibot1.` 或 `pibot-clipboard-v1:` 的文本；不同步文件/图片/富文本，不做自动粘贴注入，也不向 Bot、Host 工具或 MCP 暴露。
- **托盘与进程语义**：剪贴板同步由桌面客户端运行。同步开启后，PiBot 托盘可显示连接状态并暂停、恢复本机同步。退出客户端会结束同步，`pibot-host` 会继续运行。Linux 下能否继续粘贴 PiBot 持有的文本取决于是否有独立剪贴板管理器。
- **平台实现**：
  - **Windows**：独立工作线程 `HWND_MESSAGE` + `AddClipboardFormatListener`（无焦点抢占），仅读 `CF_UNICODETEXT`，跳过 `CF_HDROP` 与自有标记；写入仍附带 `PiBot.ClipboardSync.OwnWrite.v1` 防回环标记和供 Windows 使用的监视、历史、云剪贴板排除标记。
  - **Linux**：仅监听常规 `CLIPBOARD`（绝不监听 `PRIMARY`）。Wayland 探测 `ext-data-control` / `wlr-data-control`，**不支持该协议的合成器直接返回 `Unsupported`，不回退 XWayland**；X11 使用 `XFixes` + 未映射 `InputOnly` 窗口，支持单次与 `INCR` 读写；写入附带 `application/x-pibot-clipboard-sync` 标记。

完整设计、Linux 合成器测试矩阵与三节点验收清单见 [docs/clipboard-sync.md](../docs/clipboard-sync.md)。

## 服务诊断

从已配对的用户会话运行状态命令。`ready` 只表示本机认证控制接口已响应，中心 Relay 和配置应用状态分别在客户端设置及中心的「设备」页检查。 [完整诊断步骤](../docs/center-linux-deployment.md#按层定位故障)

```sh
pibot-host status
systemctl --user status e-launcher-host.service
journalctl --user -u e-launcher-host.service -n 50 --no-pager
```

```powershell
& "$env:ProgramFiles\pibot\pibot-host.exe" status
```

```sh
"/Applications/PiBot.app/Contents/MacOS/pibot-host" status
launchctl print "gui/$(id -u)/io.github.firespoonyz.pibot.host"
tail -n 50 "$HOME/Library/Application Support/e-launcher/host-service/logs/host.log"
```

## 构建

使用 CI 的 **Node.js 26.13.0** 与 `rust-toolchain.toml` 固定的 **Rust 1.99.1**。先将该 Node 版本加入 PATH，再从仓库根安装依赖。Shower 的 RustDesk 视频控制器由 `rustc` 编译成 WASM；若工具链管理器未自动安装目标，先运行 `rustup target add --toolchain 1.99.1 wasm32-unknown-unknown`。

```sh
npm ci
npm ci --prefix host-core
```

### Linux amd64

CI 使用 Ubuntu 24.04，桌面构建需要 WebKitGTK 4.1、GTK3、AppIndicator、librsvg、OpenSSL 开发包和本机编译工具。

```sh
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
  librsvg2-dev patchelf build-essential curl wget file libssl-dev pkg-config
npm run desktop:build -- --bundles deb
```

DEB 通过 `apt` 安装时解析运行依赖，其中包括 WebKitGTK、TigerVNC、轻量 XFCE 桌面、xauth、dbus、xdotool 与 ffmpeg。产物位于 `desktop/build/target/release/bundle/deb/`。

### Windows x64

CI 使用 Windows Server 2022 runner。源码构建使用 MSVC x64 Rust 工具链、Visual Studio C++ Build Tools 与 Windows SDK。Shower 组件使用 .NET Framework 4.8 提供的 `Framework64\csc.exe`，Media Foundation 编码器 `ShowerAvc.dll` 由 `vswhere` 定位的 MSVC x64 工具链编译，随 `shower-windows.exe`、`MSTSCLib.dll` 一起分发。GUI 使用 WebView2。

```powershell
npm run desktop:build -- --bundles nsis
```

产物位于 `desktop/build/target/release/bundle/nsis/`。资源准备会打包固定 Node、Host、npm、原生工具、rg/fd、内置技能与许可。普通开发包可用默认构建流程，正式更新签名见发布说明。 [桌面 CI](../.github/workflows/desktop.yml) · [发布说明](../docs/releasing.md)

### macOS Apple Silicon

macOS 客户端为实验性发布项：CI 由独立的 [`desktop-macos.yml`](../.github/workflows/desktop-macos.yml) 在 `macos-15`（Apple Silicon）runner 上构建，失败不阻断 Windows/Linux 构建，也不阻断其他平台的发布。本机构建需要 Xcode 或 Command Line Tools；资源准备会下载固定的 Node `darwin-arm64` 与 rg/fd，并编译 `pibot-host`。macOS 打包固定版本的 Cua 通用二进制，不打包 Shower 组件。

```sh
npm run desktop:build -- --bundles app,dmg
```

产物位于 `desktop/build/target/release/bundle/macos/PiBot.app` 和 `bundle/dmg/`；正式构建（`createUpdaterArtifacts`）另生成 `bundle/macos/PiBot.app.tar.gz` 与 `.sig`。`src-tauri/tauri.macos.conf.json` 只在 macOS 上设定 bundle identifier `io.github.firespoonyz.pibot`、产品名 `PiBot`、最低系统版本 13.5（与 Node 26 官方二进制一致）、ad-hoc 签名并关闭 hardened runtime。日后改用 Developer ID 和公证时，需要启用 hardened runtime，为 `pibot-node` 配置 JIT 所需 entitlements，并对 `host-runtime` 内的可执行文件签名。

更新链路可在本机复查（CI 用作业内临时密钥执行同样的检查）：

```sh
# 签名、发布元数据，以及进程内中心的上传、发布、查询与下载
node scripts/verify-updater-artifact.mjs --file desktop/build/target/release/bundle/macos/PiBot.app.tar.gz \
  --public-key @<updater 公钥文件> --version <版本> --platform macos --arch aarch64 --format app
# 真实 launchd 上的停止 Host → 替换 PiBot.app → 恢复；使用测试专用标签与临时 Host home，需要已登录的图形会话
scripts/macos-update-cycle-test.sh [PiBot.app 路径]
```

## 历史验收范围

2026-11-06 的隔离验收中，Windows 实际运行了 debug GUI、原生配对、Host、模型搜索工具、更新检查、认证下载、验签、下载取消，以及安装维护门的等待/停止/恢复。Linux 在本机运行 Host 和真实模型，在独立 systemd 容器运行安装版 GUI，并执行 DEB 安装、升级、自启动状态保留、无 GUI 用户 manager 重启、失败阻断与修复流程。

Windows SCM/跨账户安装恢复、完整 Windows 安装器升级循环、物理机整机重启与长期运行仍未验收。详细结果、数据保留及收尾清理状态见[进度记录](../docs/open-source-release-progress.md)。

2026-11-10 在 Apple Silicon Mac（macOS 26.6.2）本机隔离验证：以固定工具链构建 `PiBot.app`、DMG、更新包与临时密钥签名，`codesign --verify --deep --strict` 通过；经 `open` 启动构建目录中的 App，出现 1200×820 主窗口，界面请求拉起 Node broker 并创建客户端数据库（缺少录屏权限，未截取界面画面）。另用测试专用标签与临时 Host home 实测 LaunchAgent 的登记、launchd 启动、崩溃后重启、正常停止不重启、`kickstart`、关闭自启动、移动 App 后检测失效与一键修复、移除登记。当时没有可用中心，未验证真实配对、Host 就绪与中心在线、应用内更新安装、整机注销/重启后的登录自启动。
