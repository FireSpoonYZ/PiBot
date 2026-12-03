# 项目开发说明

## 目录职责

| 目录 | 内容 |
| --- | --- |
| `app/src/main/` | Android 原生入口、前台服务、通知、语音与 Shower 桥接 |
| `web/src/`、`mobile/` | 共享 React/TypeScript 界面与 Android Tauri 外壳 |
| `desktop/` | Windows/Linux/macOS Tauri 客户端、Host 启动器、NSIS/DEB 钩子 |
| `host-core/` | 多端 Host、客户端 broker、工具、固定 Pi SDK 集成 |
| `center-server/`、`center-web/`、`center-contract/` | 中心服务、管理页与契约 |
| `shower-server/` | Binder-only 虚拟屏服务，Gradle 构建后以 `shower-server.jar` 打入 APK assets |
| `web/test/`、`app/src/test/` | Node 行为测试与 Android JUnit/Robolectric 测试 |
| `scripts/` | 构建准备、网络诊断与发行校验 |

## 助手与迁移边界

- `MainActivity` 是普通应用入口，由它启动独立 `:tauri_ui` 进程内的 `TauriMainActivity`。保持助手范围，避免恢复 HOME、桌面网格/搜索、图标包、小组件宿主、导航手势与应用切换页。
- 保留 applicationId、签名、聊天/附件/Pi/偏好数据路径及旧草稿。保留助手用到的 AppCatalog/AppSearch、Shower 和系统语音组件名。
- 旧导航值只在 `gestures.pending_restore=true` 时恢复为 0，读回且 commit 清标成功才完成。权限不足时保留标记，并可用 ADB、系统设置或显式 Shizuku 救援入口。禁止自动写 1、更改无障碍列表或申请 HOME。 [Android 旧数据恢复](README.md#首次部署并跑通一个-bot)

## 内置能力与授权

本节约束 PiBot 面向用户提供的 Bot 和 Center MCP 能力。在自有测试环境中，经环境所有者明确授权，维护者或其委托的部署工具可在指定节点使用已有凭据，通过正常登录和授权检查完成发布。不得回显、记录或提交凭据，也不得据此扩大产品内 Bot 或 MCP 的权限。

- 新增或修改用户可执行的 PiBot 业务操作时，同时提供可由 Bot 代办的内置工具，并将同一业务能力接入授权后的 Center MCP；只改变本地界面展示的交互不算业务操作。契约和输入 schema 放在 `center-contract/operations/`，服务端复用现有执行逻辑、校验与回执，不让 Bot 模拟点击或调用任意管理 API。
- 身份验证、切换 Center、信任证书、设备配对或授信、密钥和授权的发放与撤销必须由用户完成。Bot 与 MCP 不代为批准这些操作，也不得通过通用工具间接绕过认证或人工授权。外部 MCP 只接受独立 OAuth 授权，不复用设备凭据或 `center:admin`。对已授权外部数据源（如已连接的 Google 账号）新建、修改、重定向或启停触发/监听规则，以及调整既有 Webhook 的目标 Bot，属于普通业务操作，可由 Bot 与已获相应授权的 MCP 直接执行，无需额外要求用户逐条显式批准。
- 按用户意图为工具分组；把只读查询与写操作分开，管理能力默认通过 `tool_search` 渐进加载。验收时检查 Bot 与已获相应授权的 MCP 是否调用同一业务实现，并覆盖未授权拒绝。

## 跨端 WebView 基线与兼容原则

| 运行目标 | 基线与运行时约束 |
| --- | --- |
| Android | ARM64、Android 13+（`minSdk 33` / `targetSdk 36`），运行在系统 `android.webkit.WebView`（API 级别不等于固定 Chromium 版本，取决于设备实际 WebView provider） |
| 桌面端 | Windows：Evergreen WebView2；macOS：Apple Silicon，最低系统 `13.5`（系统 WKWebView，基础交互不可假定 Safari 17+）；Linux：Debian/Ubuntu amd64，`libwebkit2gtk-4.1-0`（Rust 绑定 `v2_40`） |
| 独立 Center 站点 | 当前主流 Chrome/Edge、Firefox、Safari 稳定版；共享组件不得仅按独立站点口径引入硬依赖 |
| Node | 工具链/桌面 sidecar/Center 固定 `26.13.0`，Host/Center 包 `engines.node >=24.22.2`，APK 内嵌 Node Mobile 为 `24.18.0-0`（不可把 CI Node 26 成功当成 APK 支持） |

- 维持已公布 OS 下限，不静默提高系统要求；共享核心交互以已核实最旧实现为准，缺最低端实测样本时先用 Baseline Widely Available + MDN 具体子功能兼容数据筛查，不凭特性组徽标盲删 fallback。
- 非关键视觉/动效允许静默退化；核心操作不并存两套完整 UI，不引入 UA 分流器、重型 polyfill 或在线遥测；发行验收记录需补齐实际 OS 与 WebView provider/引擎版本。
- 参考 [GoogleChrome/modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance) 时按需检索具体指南（不挂 CI 强制扫全仓），变更平台相关 UI/CSS/DOM 时的必答评审问题：**“最低支持端没有这个能力，用户还能否完成同一操作？”**

## 构建环境与命令

使用 CI 的 **Node.js 26.13.0**，可用 `mise exec node@26.13.0 -- <命令>`。Rust **1.99.1** 由 `rust-toolchain.toml` 固定。桌面构建先装根目录与 `host-core` npm 依赖，中心镜像由 `scripts/center-build.sh` 构建。 [源码构建](README.md#从源码构建) · [桌面依赖](desktop/README.md#构建)

Android 使用 **JDK 21**、**Platform 36**、**Build-Tools 36.0.0**、**NDK 28.2.13676358**、**CMake 3.22.1** 和对应 Rust target。`JAVA_HOME` 指向 JDK 21，`ANDROID_HOME` 指向 SDK（Windows 的默认路径为 `$env:LOCALAPPDATA\Android\Sdk`）。使用 Gradle wrapper **8.14.3**。

全新工作区先接受 SDK 许可、按锁文件安装 npm 依赖并运行 `scripts/prepare-node-mobile.ps1`，再用 Gradle 构建。Android 的宿主构建工具 Node.js 与 APK 内 Node Mobile 分别固定版本。 [Android 完整命令](mobile/README.md#构建与先决条件)

后台 Gradle 命令统一加 `--no-daemon --console=plain`。通过 PowerShell 包装构建时，用 `exit $LASTEXITCODE` 传递最后一条外部命令的退出码。

## 按变更范围选择验证

| 改动范围 | 最小验证 |
| --- | --- |
| 共享前端 / Host / Center 行为 | 安装根、`host-core`、`center-server` 依赖后运行 `npm test`，前端变更再运行 `npm run build` |
| 中心管理页 | `npm ci --prefix center-web` 后运行 `npm run center:build` |
| 桌面专有前端 | `npx tsc -p desktop/web/tsconfig.json --noEmit` |
| Android Java 业务逻辑 | `./gradlew :app:testDebugUnitTest --no-daemon --console=plain` |
| Android 打包与静态检查 | `./gradlew :app:assembleDebug :app:lintDebug --no-daemon --console=plain` |
| Shower 服务端 | `./gradlew :shower-server:lintDebug --no-daemon --console=plain` |
| 发布版本一致性 | `node scripts/release-check.mjs` |

Windows 使用 `.\gradlew.bat`。调试 APK 输出至 `app/build/outputs/apk/debug/app-debug.apk`。模拟器选 `-PlauncherAbis=x86_64`。APK 的设备验收需用同签名安装包和独立测试设备或模拟器。

## 设备验证与自动测试的界限

- JUnit、Robolectric 与 Gradle 构建覆盖各自的代码或产物，设备交互需在对应设备单独验收。
- Android 系统导航恢复、通知点击、Shower 画面与触摸、后台任务和语音最终验收需要真机。ADB `input keyevent` 可验证按键分发，手指交互由真机实测。
- 历史设备验收按原记录的版本、环境与功能范围理解。当前验证入口以上表为准。 [Android 历史验收](mobile/README.md#验证边界父助手限定范围)

## 临时文件与密钥

- 设计稿、真机截图、录像、日志和一次性脚本放在**仓库外**的临时目录，不在项目中建立 `design/` 或 `evidence/`。
- 构建与测试的生成文件放在已忽略的 `build/` 目录；可重复运行的验证脚本保留在 `scripts/`。
- **不要提交 `local.properties`**。需要代理时写在用户级 `~/.gradle/gradle.properties`。
- **不要提交或重新生成 `debug.keystore`**；缺失时从其他开发机复制。

## 子代理约定

- worker 只做静态开发，不执行测试、构建、类型检查、语法检查或其他运行验证，最终验收由父助手负责。

- scout 只负责现有代码探索。开发方案由父助手确定，代码实现交给 worker；父助手负责集成和运行验收。
- 输出由框架保存到仓库外的任务产物目录，不能让 scout 写 `context.md`、`progress.md` 或修改代码；其工具仅限静态读取与联系父助手。
- 接收结果时检查真实模型、精确源码行号及事实/探索建议分离；不合格时要求原子代理修正，不直接交给开发 worker。scout 的 recommendations/steps 仅限继续阅读和核实代码，不包含开发方案。静态盘点不记为运行验收。
