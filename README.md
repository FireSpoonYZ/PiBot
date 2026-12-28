<p align="center">
  <a href="assets/logo.png"><img src="assets/icon.png" alt="PiBot" width="108" height="108"></a>
</p>

<h1 align="center">PiBot</h1>

<p align="center">
  <strong>自托管的多端 AI 助手与 Agent 协同平台（Windows · Linux · macOS · Android）</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-blue.svg" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/FireSpoonYZ/PiBot/releases/latest"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20macOS%20%7C%20Android-2ea44f.svg" alt="Platform"></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX%20DO-%E8%AE%A4%E5%8F%AF%E7%A4%BE%E5%8C%BA-000000?logo=linux&logoColor=white" alt="LINUX DO 社区"></a>
</p>

---

## 简介

**PiBot** 采用「**中心管控 + 设备本地执行**」架构。

- **中心服务器（Center）**支持通过 Docker 或 Ubuntu / Debian DEB 安装包自托管，集中管理模型服务商与 API 凭据、设备与 Bot、MCP / Skill / 插件、Bot 学习、Webhook 自动任务以及客户端版本分发。
- **多端节点（Host & Client）**运行在 Windows、Linux、macOS（Apple Silicon）与 Android 设备上。本地工具、工作目录与会话主存储都在 Bot 所在设备；共享手机应用操作由目标手机执行。客户端通过中心的 Relay 与远端 Host 协作，Bot 学习会将会话快照传给中心处理。

```mermaid
flowchart LR
  subgraph Center["中心服务器 (Docker)"]
    CW["网页私聊 / 管理后台 / API / Relay (/v1/link)"]
  end

  subgraph Win["Windows 节点"]
    WC["桌面客户端 (pibot)"]
    WH["后台服务 (pibot-host + Shower)"]
  end

  subgraph Lin["Linux 节点"]
    LC["桌面客户端 (pibot)"]
    LH["systemd 用户服务 (pibot-host + Xvnc)"]
  end

  subgraph And["Android 节点"]
    AC["Tauri 客户端 + 任务通知 + 语音"]
    AH["Node Mobile Host + Shower (Shizuku)"]
  end

  CW <-->|HTTPS / WSS| WH
  CW <-->|HTTPS / WSS| LH
  CW <-->|HTTPS / WSS| AH
  Browser["浏览器"] <-->|HTTPS| CW
  WC <--> CW
  LC <--> CW
  AC <--> CW
```

### 核心特性

- **[网页私聊](#在浏览器中继续私聊)。** 登录中心网站即可接着电脑或手机上的对话聊天。浏览器无需安装客户端或配对，任务仍在 Bot 所在设备上执行。
- **本地工具与隐私边界。** 每台设备的 Bot 绑定本地真实工作目录，内置固定版本的 `rg` / `fd` 搜索与运行时环境，设备令牌和模型凭据由系统加密存储或私有权限文件保护。
- **后台常驻执行。** 桌面端关闭窗口不中断已受理任务（Linux 基于 `systemd --user` + `linger`，Windows 基于受保护的登录自启动任务，macOS 基于用户 LaunchAgent）。Android 在独立进程运行 UI，由前台服务托管 Node Mobile 子进程。
- **Bot 看板与跨机群聊。** 桌面与移动端共用「Bot 看板」，汇总所有设备的*需要你（待确认或其他执行失败）*、*工作中*、*待查看*与*空闲*状态。因 Host 停止而中断回复的 Bot，在无待确认事项或排队任务时归入空闲，卡片仍显示中断原因。支持跨设备 Room 群聊协同与 Bot 私聊审阅。
- **手机应用共享。** 在支持的小米手机上按组开启笔记、日历、相册、天气和负一屏快递（增删追踪为试用）。Android 系统即时定位单独授权，不依赖小米应用。同一中心的普通 Bot 可直接调用，不必在手机上再建 Bot。 [设置与支持范围](mobile/README.md#手机应用共享)
- **云端连接器。** 在「中心管理 → 连接器」保存本人高德 Web 服务 Key，独立启停[地图或打车](docs/amap.md)；打车下单、取消须由本人在当前 Bot 主对话内确认（外部 MCP 经同中心精确审批链接登录核对）。[米家](docs/mijia.md)独立运行环境在本地自建镜像默认构建期预装，公开镜像与 DEB 包默认在首次启动时非阻塞自动获取（可退出）；本人扫码关联后可按家庭精确选择共享设备（支持多家庭，合计最多 256 台）。云端工具不要求手机 Host 在线，只有取手机当前位置时才需要。外部客户端另授 [MCP 权限](docs/pibot-mcp.md#云端连接器)。
- **按 Bot 选择电脑操控模式。** 默认使用 Shower 虚拟屏（Windows RDP 子会话、Linux 私有 Xvnc、Android Shizuku 虚拟屏）。Windows、Linux 和 macOS 的 Bot 也可由用户开启 Native，直接操作目标电脑的真实桌面和现有应用。macOS 没有 Shower，默认关闭电脑操控。
- **[定时任务](docs/always-on-runtime.md#定时任务)。** 指定某天执行一次，或按多个时刻、固定间隔、五段 Cron 重复执行。比如每天 08:00 至 20:00 每 4 小时巡检一次，只需一条 `0 8-20/4 * * *`。可在保存前核对执行时间，选择何时汇报、离线错过后是否补一次。
- **Bot 学习与 Webhook**。后台自动回顾会话并生成 Skill 建议。通用 JSON Webhook 支持幂等键，可用于 n8n、CI 或外部自动化脚本。
- **原生剪贴板同步（集成中）。** 基于 Center `/v1/link` 隔离中继与端到端加密（XChaCha20-Poly1305）的跨设备纯文本（≤ 64 KiB）实时同步，采用「一次入组 + 单设备开关」，不保存历史、不同步文件、不接入 Bot 或 MCP。 [剪贴板同步说明](docs/clipboard-sync.md)

---

## 在浏览器中继续私聊

用新版浏览器打开中心的 HTTPS 根地址，选择「口令登录」，或用已绑定的手机扫码确认。登录后默认显示「对话」。按 Bot 或设备名搜索，选中 Bot 即可读取同一份私聊历史。点列表左下角的「管理设置」进入原管理后台，点「返回聊天」即可继续。手机上先展开会话列表。

- **发消息。** 可以发送文字和图片。点「添加附件」上传文件，或直接把文件拖入对话；输入 `@` 可引用已有的中心文件。支持查看流式回复、停止生成、引用消息、查看工具调用和回答问卷。
- **断线时。** 目标 Host 需要保持在线。连接中断时可以继续写草稿，恢复后需手动发送。若不确定上次是否送达，先在「发送记录」中核对结果。草稿和发送记录仅留在当前页面内存中，刷新、关闭网页或退出后不保留；已送达的对话仍由 Host 保存。
- **回复通知。** 点列表底部的铃铛并允许浏览器通知。网页打开但在后台或窗口失焦时，收到新回复会尝试提醒。浏览器或系统可能限制后台通知，关闭网页后没有推送。

网页沿用中心管理会话，不是只读或访客入口。浏览器不运行 Host，也不提供群聊和语音输入。首次使用、还没有在线 Bot 时，请先按下文配对至少一台运行 Host 的设备。

## 首次部署并跑通一个 Bot

在 Linux 服务器准备 Docker Engine 和 Compose v2。给中心选一个所有设备都能访问的 HTTPS 根地址，例如 `https://center.example.com`。使用自带 Caddy 时，先将域名指向服务器，并开放 TCP 80 和 443 端口。

### 1. 启动中心

从同一版本的发行页下载 `compose.yaml`、`compose.https.yaml`、`Caddyfile` 和 `center.env.example`，放在服务器的同一个目录。 [GitHub Releases](https://github.com/FireSpoonYZ/PiBot/releases/latest)

Compose 默认拉取中心的 `latest` 镜像。部署指定发行版时，将 `compose.yaml` 中的 `image` 标签改为同一个版本号，例如 `0.0.7`。

```sh
umask 077
cp center.env.example center.env
# 编辑 center.env，将 CENTER_PUBLIC_URL 设为实际 HTTPS 根地址。
docker compose -f compose.yaml -f compose.https.yaml up -d
docker compose -f compose.yaml -f compose.https.yaml ps
```

Center Docker 镜像（公开与自建）均不内置 `agy`；未使用 Antigravity 服务商时无需挂载，中心照常启动。仅在需要启用 Antigravity 时，在宿主机安装已校验的 `/usr/local/bin/agy`（`0755`）并叠加同版发行页的 `compose.host-agy.yaml` 只读挂载，详见 [Antigravity 部署说明](docs/antigravity-center.md#隔离边界安装部署与环境变量)。

已有 HTTPS 反向代理时，使用 `docker compose up -d`（或在 Ubuntu / Debian 直接执行 `sudo apt install ./PiBot-<VERSION>-center-linux-amd64.deb`），将全部路径转发到 `127.0.0.1:8080`，并为 `/v1/link` 传递 WebSocket Upgrade、为 SSE 和网页聊天流关闭代理缓冲。 [DEB 部署与 Nginx 示例](docs/center-linux-deployment.md#使用-deb-包在-ubuntu--debian-直接部署)

### 2. 初始化中心

用下面的命令检查公开入口。首次部署返回 `{"status":"setup"}` 时，从服务器本机运行 `docker compose logs --tail=50 center` 读取一次性初始化码。在浏览器打开中心 HTTPS 地址，输入初始化码并设置至少 12 个字符的所有者密码。检查返回 `{"status":"ready"}` 后可登录。

```sh
curl -fsS --max-time 10 https://center.example.com/api/health
```

将示例域名换成实际地址。中心使用数据卷保存初始化配置、数据库和制品。 [初始化与数据保护](docs/center-linux-deployment.md#首次初始化)

### 3. 安装客户端并配对

从与中心匹配的发行版选对应安装包。 [GitHub Releases](https://github.com/FireSpoonYZ/PiBot/releases/latest)

| 平台 | 安装包 | 安装方式 |
| --- | --- | --- |
| Windows x64 | `PiBot-<version>-windows-x64-setup.exe` | 运行 NSIS 安装器，按系统提示授权。默认目录为 `C:\Program Files\pibot\` |
| Linux amd64 | `PiBot-<version>-linux-amd64.deb` | 在支持包内依赖且使用 systemd 的 Debian/Ubuntu 环境，运行 `sudo apt install ./PiBot-*-linux-amd64.deb`。目录中应只有一个匹配的包 |
| macOS 13.5+（Apple Silicon） | `PiBot-<version>-macos-arm64.dmg` | 打开 DMG，把 PiBot 拖到「应用程序」。安装包未经 Apple 公证，首次打开需在「系统设置 › 隐私与安全性」中选择「仍要打开」 |
| Android 13+（ARM64） | `PiBot-<version>-android-arm64.apk` | 在手机上安装，或在已授权设备上用 `adb install -r "./PiBot-<version>-android-arm64.apk"` 覆盖同签名应用，命令中填实际版本号 |

在网页的「管理设置 → 设备 → 配对设备」生成一次性配对码。**配对码 10 分钟内有效，关闭窗口不会作废。** 不再使用时，在设备页顶部点击「作废配对码」。使用私有 CA 时，先在设备页的「更多操作 → 私有 CA 证书」核对并保存证书，再生成配对码。

- **桌面端**：打开 PiBot，粘贴配对码即可连接。已配对的电脑重装客户端后会用本机 Host 身份连接；主动断开过中心时，点「用本机身份连接」。
- **Android**：打开 PiBot，点「扫码配对 / 登录」扫描二维码，或直接粘贴配对码。首次扫码需要相机权限。

中心版本较旧、不支持配对码时，展开「其他连接方式」用所有者密码配对。已删除的设备可用新码加回；在用设备丢失凭据时，在对应设备的更多菜单选择「重新扫码绑定」，使用专属配对码。

Windows 在配对后使用登录任务，Linux 使用 systemd 用户服务，macOS 使用用户 LaunchAgent，Android 使用前台服务。配对完成后，在中心的「设备」页检查目标设备在线。 [桌面生命周期](desktop/README.md#首次连接) · [Android 生命周期](mobile/README.md#当前聊天与连接行为2026-10-29)

**整理 Bot。** 在会话列表点「＋ → 新建分组」，点击组名折叠或展开，点组名旁的「···」改名、调整成员或删除分组。删除分组只会把成员移回「未分组」，不会删除对话。

- 本机主 Bot 固定在列表顶部，不参与分组。其他 Bot（包括远端主 Bot）各属一个组。桌面直接拖动，Android 长按后拖动：拖 Bot 换组或排序，拖组名调整分组顺序。也可以点「整理」使用移动和排序按钮，或在聊天顶部点组名直接换组。
- 「不活跃」默认折叠，只能手动移入。Bot 仍能正常对话，新回复不会将它移出；在「移动到分组」里可以移回原组。它不是归档，也不表示设备离线。
- 「设置 → Bot 活跃时自动上移」默认开启，新回复只会把 Bot 移到本组首位。关闭后保持手动顺序。分组和顺序会在本机缓存，并在同一中心的已配对桌面与 Android 客户端间自动同步（见下节）；升级时沿用已有置顶顺序作为初始顺序。群聊单独列出，不受 Bot 分组影响。

**已配对设备自动同步已读位置与 Bot 分组。** 同一中心所有已配对且凭据有效的桌面与 Android 客户端自动共享已读进度、Bot 分组（自定义组名与顺序、成员归属与手排顺序、「不活跃」及原位置）与旧版置顶顺序，无需单独开关；各端本地缓存，离线修改在重连后合并。不要将共用或他人设备配对到同一中心；浏览器网页私聊不参与同步，已读提示仅保留在浏览器。

- 客户端在前台同步上述数据；中心只保存已读/置顶摘要、位置、版本和 Bot 分组结构（`bot:<deviceId>:<botId>` 与组名），不上传聊天正文、草稿或附件。折叠状态、本机主 Bot 固定置顶、活跃自动上移和群聊列表始终保留在本机。旧版中心或旧版客户端受版本限制，仅兼容已读与置顶、不同步分组（缺少可靠消息标识时仅保留本地提示）。
- 打开聊天不等于已读。最新回复实际显示在底部后才确认；阅读历史时点「新消息」可先跳到未读部分，再回到底部，不代替审批或回答问卷。
- 设备重绑后凭新凭据继续同步，旧凭据和已撤销设备无法访问；重绑或撤销不会清空中心同步数据，各端本地缓存仍保留。

### 4. 配置模型并验证首轮

1. 打开中心的「模型」页，配置服务商和凭据，确认服务商与目标模型已启用。
2. 点击「切换默认模型」选择全局默认值。也可在「设备」页给 Bot 单独指定模型，并确认目标设备已应用配置。
3. 在网页点「返回聊天」，或打开已安装的客户端。选择一个在线 Bot，发送「请只回复 PIBOT_OK」。收到完整回复即验证了客户端、目标 Host、配置与模型的首轮链路。若某步失败，按层定位。 [故障定位](docs/center-linux-deployment.md#按层定位故障)

在目标 Bot 的「工具扩展」（手机端「工具与插件」）→「电脑操控」中选择模式并确认。切换时该 Bot 需在线且空闲。Native 会与用户和其他 Bot 共用桌面与键鼠，可能看到敏感内容或抢占焦点；只给可信的 Bot 开启。系统权限由你授予，CUA 不支持或失败时直接报错，不切换环境。 [平台前置与排查](docs/shower-cross-platform.md#built-in-cua)

**Shower 虚拟屏**支持实时查看和接管。Center、目标 Host 和客户端都升级后，Shower 使用 RustDesk 1.5.5 的消息协议和视频自适应控制器，优先播放 H.264；编解码不可用时在当前观看中切换到 JPEG，旧端保留截图兼容模式。输入在按下、拖动和松开时实时发送，不必等松手才开始拖动。静止画面不会自动失去接管，真正断开后需重新接管。

Android Host 仍只使用 Shower。在 Shizuku 管理器启动服务后，到 PiBot「设置 → 通知与后台运行 → Shizuku」授权。新建虚拟屏会尝试打开独立的应用选择页，不镜像主屏。鼠标右键长按、中键回到应用选择页、后退侧键返回。

<details>
<summary>使用本地 AI Agent 辅助部署</summary>

```text
请按 PiBot README 的「首次部署并跑通一个 Bot」部署。开始前确认 Linux 服务器位置、中心 HTTPS 地址和反代方式。
在服务器准备同版本 Compose 资产并启动中心，在本机安装对应客户端。到初始化、配对和模型凭据步骤时请让我在界面里输入。
最后根据部署文档检查 HTTP、Relay、Host 服务、配置回执和第一轮聊天，告诉我通过到哪一层。
```

</details>

<details>
<summary>附：旧版 Android 覆盖升级后的系统导航栏恢复说明</summary>

仅当从早期桌面版升级且存在 `gestures.pending_restore=true` 标记时，应用会在启动时尝试将 `Settings.Global.force_fsg_nav_bar` 恢复为 `0`。若权限不足，可在设置页使用救援入口或通过 ADB 恢复：

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
$serial = '<已授权设备序列号>'
& $adb -s $serial shell pm grant com.example.launcherprobe android.permission.WRITE_SECURE_SETTINGS
& $adb -s $serial shell settings put global force_fsg_nav_bar 0
& $adb -s $serial shell settings get global force_fsg_nav_bar
& $adb -s $serial shell am start -a android.settings.SETTINGS
```
</details>

---

## 文档导航

| 主题 | 文档链接 | 说明 |
| --- | --- | --- |
| **中心服务器部署** | [docs/center-linux-deployment.md](docs/center-linux-deployment.md) | Docker Compose、Nginx 反代配置、数据备份与版本升级 |
| **桌面客户端** | [desktop/README.md](desktop/README.md) | Windows / Linux / macOS 客户端架构、服务生命周期、数据目录与自动更新 |
| **Android 客户端** | [mobile/README.md](mobile/README.md) | Android 双进程架构、原生桥、远端设备控制、语音与构建细节 |
| **Bot 管理与自学习** | [docs/bot-management-learning.md](docs/bot-management-learning.md) | 模型分配、受管 Skill / MCP / 插件与后台学习 |
| **远程 MCP** | [docs/pibot-mcp.md](docs/pibot-mcp.md) | 用 OAuth 把 PiBot 内置操作接到 Gemini Apps 等客户端 |
| **Google Workspace 与 Bot 浏览器** | [docs/google-workspace-browser.md](docs/google-workspace-browser.md) | Center 共享授权、Google 自动规则、同页接管与敏感步骤 |
| **Webhook 自动任务** | [docs/webhooks.md](docs/webhooks.md) | Bearer 入口创建、幂等键要求、n8n / curl 触发示例与事件生命周期 |
| **Always-on Runtime** | [docs/always-on-runtime.md](docs/always-on-runtime.md) | 执行身份、可恢复定时交接、持久问卷、上下文与迁移验收 |
| **Shower 虚拟屏** | [docs/shower-cross-platform.md](docs/shower-cross-platform.md) | Windows / Linux / Android 跨平台虚拟屏原理与权限配置 |
| **跨设备剪贴板同步** | [docs/clipboard-sync.md](docs/clipboard-sync.md) | 端到端加密纯文本同步、平台限制、版本策略与三节点验收矩阵 |
| **发布与版本管理** | [docs/releasing.md](docs/releasing.md) | 版本校验、签名配置、CI 发布流水线与中心客户端分发元数据 |

---

## 目录结构与源码构建

### 目录职责

| 目录 | 职责 |
| --- | --- |
| [`center-server/`](center-server/)、[`center-web/`](center-web/)、[`center-contract/`](center-contract/) | 中心服务端、网页私聊与管理后台、共享协议契约 |
| [`host-core/`](host-core/) | 多端通用 Host 核心、客户端 Broker、工具集、受管能力与固定 Pi SDK 集成 |
| [`desktop/`](desktop/) | Windows / Linux / macOS Tauri 桌面客户端、`pibot-host` 启动器与 NSIS / DEB 安装包钩子 |
| [`mobile/`](mobile/)、[`web/src/`](web/src/) | Android Tauri 外壳与多端共享 React / TypeScript 界面 |
| [`app/src/main/`](app/src/main/)、[`shower-server/`](shower-server/) | Android 原生桥接、生命周期服务、任务通知、语音与虚拟屏服务 |
| [`clipboard-sync/`](clipboard-sync/) | 跨设备剪贴板同步 Rust 加密核心、原生 WSS 客户端与 Android JNI 库 |
| [`plugins/`](plugins/) | 内置与受管插件（如 Billion Context 等） |
| [`scripts/`](scripts/)、[`docs/`](docs/) | 构建准备脚本、发布校验工具与专题文档 |

### 从源码构建

使用与 CI 一致的 Node.js **26.13.0**。先将该版本加入 PATH，或用 `mise exec node@26.13.0 -- <命令>` 执行 Node 和 Gradle 命令。桌面、Android 构建和 `npm test` 使用仓库固定的 Rust **1.99.1** 与 `wasm32-unknown-unknown` 目标编译 Shower 的 RustDesk 控制器。 [Rust 工具链](rust-toolchain.toml)

| 目标 | 构建入口 |
| --- | --- |
| 中心镜像 | 在仓库根运行 `sh scripts/center-build.sh`，得到 `pibot-center:local`。 [部署本地镜像](docs/center-linux-deployment.md#从源码构建中心镜像) |
| 仅中心前端 | 在仓库根执行 `npm ci` 和 `npm ci --prefix center-web`，随后运行 `npm run center:build`，产物在 `center-web/dist/` |
| 桌面 NSIS / DEB / macOS | `npm ci` 和 `npm ci --prefix host-core`，随后运行 `npm run desktop:build -- --bundles nsis`、`--bundles deb` 或（Apple Silicon Mac 上）`--bundles app,dmg`。请先安装对应平台的编译依赖。 [桌面构建](desktop/README.md#构建) |
| Android APK | 准备 JDK 21、Android Platform 36、NDK、CMake 和 Rust target，安装 npm 依赖并运行 Node Mobile 准备脚本，再执行 `:app:assembleDebug`。 [Android 完整构建命令](mobile/README.md#构建与先决条件) |

桌面包位于 `desktop/build/target/release/bundle/`。Android 调试包位于 `app/build/outputs/apk/debug/app-debug.apk`。 [按改动范围选择验证](AGENTS.md#按变更范围选择验证)

---

## 特别感谢

特别感谢 [@WangShayne](https://github.com/WangShayne) 开发并贡献 macOS（Apple Silicon）客户端，以及配套的启动、更新与发布支持。相关贡献见 [PR #27](https://github.com/FireSpoonYZ/PiBot/pull/27)。

---

## 许可证与社区

本项目基于 [AGPL-3.0](LICENSE) 许可证开源。RustDesk 的 AGPL 派生源码、Operit Shower 的 LGPL 派生源码及随包分发的第三方组件许可声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 [`licenses/`](licenses/)。

欢迎访问 [LINUX DO](https://linux.do) 社区参与交流与反馈。
