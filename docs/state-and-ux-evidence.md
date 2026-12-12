# 精简调研的证据和复验方法

对应[精简提案](state-and-ux-reduction.md)，源码锚点固定在 `072cf5e6`。以下区分已运行的受控实验和静态线索，未使用真实用户数据、在线模型或生产 Center。试验变体仅在仓库外或内存中运行。

## 一、四组对照实验

### A. 创建与配置是两次写入

**界面段。** 在 Chromium 挂载真实 [DevicesTab](../web/src/center-admin/DevicesTab.tsx#L678) 和通知层，模拟一台在线设备、两个模型、空目录。新建 `Alpha`，选择非默认模型。创建返回 Bot ID，模型读取返回版本 0，写模型时拒绝。第一次失败后，弹窗显示模型错误，提交按钮仍为可点击的「创建 Bot」。不改任何字段，再点一次。

| 点击 | 组件对模拟 API 的调用顺序 | 创建参数 |
|---|---|---|
| 第一次 | 创建 → 读第一个 Bot 的模型 → 写模型失败 | `{role: 'Alpha', makePrimary: false}` |
| 第二次 | 创建 → 读第二个 Bot 的模型 → 写模型失败 | 相同，无 `requestId` |

**持久化段。** 将同形参数交给 [注册的 POST 处理器](../center-server/routes.js#L534)，其 `bridge.call` 接临时目录下真实 [openHost.createBot](../host-core/host.js#L49)。Center 目录、包协调为替身，两轮各用新 Host 库。未指定请求 ID 时路由每次生成 UUID，两个不同返回 ID，`listBots()` 为 2；两次均传 `req-alpha` 时返回同一 ID，库中为 1。两个分段实验验证了重复创建路径，不是线上发生率或 HTTP 登录链路验收。

**实施边界。** [管理传输](../web/src/center-admin/transport.ts#L493)原样接收创建体；[Bot/MCP 处理器](../center-server/operations/bots.js#L872)已有请求 ID 并共用路由。[桌面](../desktop/web/src/BotChats.tsx#L953)先配置模型再应用模板，[手机](../web/src/Host.tsx#L4618)还涉及头像、本机人设，顺序也不同。共享的是结果判定，不是无条件重放后续步骤。不能更改请求体却复用旧 ID，不能按名称合并用户有意创建的同名 Bot。对创建已确认后的模型修订冲突，应使用[初始配置保护](../web/src/botPresets.ts#L41)或显式转入设置核对。

### B. 首次创建页的信息量

Windows 上的 Orca 无头 Chromium 156.0.8078.129，中文、比例 1，挂载 [CreateBotScreen](../web/src/screens/CreateScreens.tsx#L137)，使用现有 `styles.css`、`mobile.css`、`hub/lanes.css` 和手机外壳容器。按[强制主 Bot 的初始值](../web/src/Host.tsx#L3634)预填「主 Bot」，未选模板；用[仓内 24 个模板](../center-contract/bot-presets.js#L58)模拟已连 Center、技能未启用。每次从页首读取名称框 `getBoundingClientRect()`，四舍五入到 CSS 像素。

| 变体 | 360×640 名称框顶部 / 底部 | 390×844 顶部 / 底部 | 名称前有布局的 button 数 |
|---|---:|---:|---:|
| 原组件，有模板 | 707 / 762 | 707 / 762 | 58 |
| 将整个模板区移到名称后，折叠 | 318 / 372 | 318 / 372 | 2 |
| 另折叠标题、目录、模型，缩短说明、去掉重复头像行 | 264 / 319 | 未测 | 2 |
| 原组件，无模板 | 318 / 372 | 未测 | 2 |

58 是 DOM 顺序里的完成、头像、七个分类、空白、24 个选择和 24 个预览按钮，**并非同时看见 58 项或需要点击 58 次**。列表内有滚动裁剪。试验直接重排渲染后的 DOM；展开后原模板区仍有 56 个按钮。只验证信息顺序和占位，没有测用户完成时间、Android 键盘、实际安全区或新交互的提交行为。

### C. 发件箱：「没找到」和「没查完」不同

用 [openPendingStore](../host-core/pending-store.js#L413) 写入 1,001 条同一目标和 Bot 的主聊请求，均为 `pending`，每条 ID、正文不同。按库的 [UUID 二进制升序](../host-core/pending-store.js#L560)取第一、第 1,000、最后一条，不是按时间选。将生产 [readComposerReceipt](../web/src/connection/composerReceipt.ts#L131) 的读接口接到该 SQLite 库，任何意外 Host 调用即令实验失败。

| 目标位置 | 提供行 ID | `pending_list` 次数 | 结果 |
|---|---|---:|---|
| 1 | 否 | 1 | `queued`，本地待发 |
| 1,000 | 否 | 20 | `queued` |
| 1,001 | 否 | 20 | `unconfirmed`，没有误发或下探 Host |
| 1,001 | 是 | 0 | 经 `pending_get` 读回 `queued` |

在同库对[入队已用的查询](../host-core/pending-store.js#L439)执行 `EXPLAIN QUERY PLAN`，命中 `idx_pending_primary_key (target_device_id, bot_id, request_id)`，直接查询返回同一行。群聊另有 `idx_pending_room_key`，本次未测。问题只在行 ID 缺失或失效、记录又在截断范围之外时出现。查不完保持未确认是正确的保护，不能靠把 20 改成无限或直接解锁解决。

**改造时要连通的点：** 库内只读查询 → [pending 客户端](../host-core/pending-client.js#L422) → [broker 参数校验](../host-core/desktop-client.js#L2520)及[类型](../host-core/desktop-client.d.ts#L360) → [目标身份校验](../web/src/connection/brokerClient.ts#L292) → 原请求核对。优先比较扩展现有只读操作与新增操作的成本，禁止用户自传数据库归属。已知 ID 与业务键命中不一致时保留冲突，不接受新行。旧 broker 不支持时保留有界查询；只在确认无冲突且查全后才允许原 Host 回执兜底。带指定请求号的[桌面准入查询](../desktop/web/src/BotChats.tsx#L4102)可共用；未指定请求号时不是同一个问题。

### D. 后台任务的来源与重复重算

[Host 队列](../host-core/runtime-turns.js#L348)发布存活数和队首，[投影](../host-core/runtime-live.js#L198)把 Host 与原生 inbox 两个计数相加。用 `createRuntimeLive`、空的主会话映射、一个主聊观察者，依次发布 `queued → queued → checking → synchronizing → 清空`，每步排空事件循环；再发布 `stopping → stopped`。用户和后台来源各跑一组。

1. **重复计算。** 对[准入更新](../host-core/runtime-live.js#L942)和[活动更新](../host-core/runtime-live.js#L996)计数。只去掉前一条调用，五次通知对 `projectPrimaryWatchState` 的调用 **10 → 5**；每组包含初始和停止帧的七帧深比较相同。完整删除对应函数、注册和遍历的内存变体净少 **20 非空行**。不是全仓减量预测。
2. **行为错误。** 在 `hostQueued=1`、无前序任务、inbox 为空、`source=background` 时，[来源选择](../host-core/runtime-live.js#L311)因总数大于零误取空 inbox。`turnAdmission` 有来源和请求 ID，首帧 `activity` 却为 `preparing / null / null`。传入生产 [nextBotStopTarget](../web/src/botActivity.ts#L110) 得 `requiresConfirmation=false`；进入 `checking` 才为 `true`。对照只把该 queued 分支的判断改成「总数大于 Host 数」，首帧恢复 `background / req-1`，需确认。正式实现宜直接使用 inbox 自身事实，覆盖首次快照与后续增量，不依赖展示总数推断来源。

这验证了投影与确认策略的组合，未在真实设备点击停止。另需覆盖同时存在两个队列、群聊/DM、运行中、压缩、失败、清空、重绑与 A→B→A，防止把当前请求的确认应用到下一轮。

## 二、静态定位索引

| 关心的变化 | 当前证据与约束 |
|---|---|
| 减少聊天页传参 | [HostPage → ChatScreen](../web/src/Host.tsx#L7336) 182 个属性，其中 77 个 `on…`；[ChatScreen → 远端输入框](../web/src/screens/ChatScreen.tsx#L2584) 52 / 25；桌面 [PrimaryChatPane](../desktop/web/src/BotChats.tsx#L8704) 50 / 20、[Composer](../desktop/web/src/BotChats.tsx#L5724) 66 / 26。属性数包括 JSX `key` 等，非公开接口字段数 |
| 优先排除没被使用的连接 | 手机 [ChatScreen 参数](../web/src/screens/ChatScreen.tsx#L434)未解构由 `HostPage` 传来的 `activeBotModelSummary`、`onClearStopError`、`onDismissTaskChatAction`、`onDismissOfflineNotice`、`onDismissComposerImageError`。资料页仍读模型摘要。另有 [3 个语音偏好状态](../web/src/Host.tsx#L905)只声明和重置，不能据此删除实际语音录入 |
| 菜单与导航 | 手机 [导航栈](../web/src/hub/useScreenStack.ts#L50)和[出栈恢复](../web/src/Host.tsx#L6040)并存；聊天隐藏仍保留滚动位置，但[编辑器不在隐藏页挂载](../web/src/screens/ChatScreen.tsx#L2557)。只把互斥菜单归为一个局部选择；不要把导航栈、可共存的搜索、确认、系统权限合成一个大枚举 |
| 重复入口 | 手机[更多菜单](../web/src/screens/ChatScreen.tsx#L1698)、[名称](../web/src/screens/ChatScreen.tsx#L2045)、[空态](../web/src/screens/ChatScreen.tsx#L2168)均可进资料；[管理页](../web/src/screens/BotProfileScreens.tsx#L553)已有归档、删除；[添加菜单](../web/src/components/ComposerPopovers.tsx#L355)也有清空。桌面[主导航](../desktop/web/src/App.tsx#L1416)和手机[抽屉](../web/src/Host.tsx#L7098)可共用目的地，不强制同布局 |
| 发送与恢复 | [热请求和草稿](../desktop/web/src/chatComposer.ts#L306)、[首次派发](../desktop/web/src/chatComposerDelivery.ts#L20)、[手机冷恢复](../web/src/hub/chatPending.ts#L23)、[原归属回执](../web/src/Host.tsx#L2513)、[本机直提](../web/src/Host.tsx#L4269)各有职责。手机[七个穿透接口](../web/src/Host.tsx#L7556)中，持久写入在入队之前，不能把它改成事后通知 |
| 显示队列 | [远端编辑器](../web/src/screens/RemotePendingComposer.tsx#L1053)把渲染项经 Effect 上送，[父页](../web/src/screens/ChatScreen.tsx#L618)存后再合并；[ConditionDock](../web/src/components/ui/ConditionDock.tsx#L79)已排序并选择当前项。将同一快照交给现有 Dock，而非再做一套浮条或用消息总线替换回调 |
| 轮询不是一种工作 | 手机[队列预览](../web/src/screens/RemotePendingComposer.tsx#L450)在前台挂载时每 2 秒读取；[桌面](../desktop/web/src/BotChats.tsx#L3823)仅活跃且有待发项时持续轮询。可先复用 `subscribePending`、回前台校准和合并在途请求；它只能通知同一客户端实例，还要验证其他写入方。[原回执核对](../web/src/useReceiptRecovery.ts#L4)、[批量撤回](../web/src/queuedRecall.ts#L90)、[Android 后台扫描](../app/src/main/java/com/example/launcherprobe/BotClientService.java#L410)不能顺便删除 |
| 切会话与追读 | [桌面按会话键追读](../desktop/web/src/primaryChatSync.ts#L235)，[手机忙闲边沿](../web/src/Host.tsx#L5758)还受屏幕、代次和在途读控制。不能据此断言切 Bot 必然多读。用 A 忙→B 闲、A 迟帧、reset、旧 Host 分页和问卷变更对照[共享页读取](../desktop/web/src/history.ts#L32)和[历史合并](../web/src/chatTurnModel.ts#L1537) |
| 连接 | [手机 Gate](../web/src/native/CenterGate.tsx#L662)拆分 `ready` 和 `displayReady`；[桌面 Gate](../desktop/web/src/CenterGate.tsx#L292)还确认连接代次。[移动桥](../web/src/native/tauri-host.ts#L402)已合并相同在途普通读，不合并主动 probe。不能把「还看得到页面」当作写权限 |
| 设置和首次部署 | [独立站](../center-web/App.tsx#L114)、[桌面](../desktop/web/src/App.tsx#L1734)、[手机](../web/src/screens/SettingsScreen.tsx#L161)共用管理面板；嵌入端能跳转配置，独立站需要内置编辑器。[说明](../README.md#L107)称关窗作废，当前[界面](../web/src/center-admin/DevicesTab.tsx#L2035)明确关窗不作废，应保留有效期、显式作废及失败提示。默认模型入口在[模型页](../web/src/center-admin/ProvidersTab.tsx#L2065)，不是设备页 |
| Host 与 Center | [运行时装配](../host-core/runtime.js#L1540)向 [createRuntime](../host-core/runtime.js#L1656)注入 48 个字段，`createTurnAdmission` 24 个；反向回填见[早期工具](../host-core/runtime.js#L1027)、[等待](../host-core/runtime.js#L2204)、[任务](../host-core/runtime.js#L4285)。操作目录 132 项中 59 项只读，125 项含 Bot audience，132 项含 OAuth audience，不代表调用者已获权。[Webhook 局部更新](../center-server/operations/automation.js#L967)和[管理路由](../center-server/webhooks.js#L147)已共用实际业务写入 |

## 三、复算与测试范围

使用 `mise exec node@26.13.0`。沿用[上一轮复算说明](architecture-reduction-survey.md#复算说明)的 11 目录、扩展名和排除规则，含注释、CSS 和声明，不含测试目录。`072cf5e6` 宽口径 960 文件，**412,903 行**：前端 183,145、Host 97,552、Center 服务与契约 45,836、插件 25,161、其余平台 61,209。维护量沿用第八批 `a7e32657` 的四个扣项；逐项查 `git diff --numstat a7e32657..072cf5e6`，入计的仅 `center-web/api.ts` +3 和 `web/src/center-admin/transport.ts` −1，所以 386,150 + 2 = **386,152**。没有重新解析未变动的 Rust 测试块。

**结构统计。** 以下均为宽口径的子集，三个检查范围互不重叠，范围内有通用组件和不可删的平台适配。

| 路径范围 | 文件 | 非空行 | useState | useRef | useEffect | useLayoutEffect |
|---|---:|---:|---:|---:|---:|---:|
| `web/src/{Host.tsx,hub/,screens/}` 和 `desktop/web/src/` 下 BotChats、Scopes、ChatTranscript、chatComposer、primaryChatSync、history、scope- 前缀 | 41 | 40,939 | 324 | 330 | 201 | 24 |
| `web/src/center-admin/` | 23 | 21,816 | 341 | 101 | 65 | 1 |
| `web/src/{bot-settings/,google/}` 和 `desktop/web/src/` 下 BotSettings、BotCapabilities 前缀 | 29 | 13,072 | 138 | 49 | 36 | 3 |
| 全部四个前端目录（含上面三组） | 363 | 183,145 | 1,349 | 975 | 587 | 50 |

- TypeScript 5.9.3 语法树：对四个前端目录内 `.ts`、`.tsx`（排除 `.d.ts`）遍历 `CallExpression`，取被调表达式最后一个点号后的名字计数；JSX 按单个调用位置的 `attributes.properties` 计数。它不是运行次数，不含类组件的 `setState`。`Host.tsx` 四列从 `131/113/61/3` 变成 `130/122/61/10`；`BotChats.tsx` 从 `108/93/55/1` 变成 `106/97/51/5`。用 `git log --no-merges --format=%h 0d97a7e5..072cf5e6 -- <路径>` 分别得 31、24 个提交，并集 38。区间包含上一轮定向改造，不能当作长期故障率。
- 用 esbuild 分别以 `desktop/web/src/main.tsx`、`mobile/web/src/main.tsx`、`center-web/main.tsx` 为入口，`bundle`、自动 JSX、包外置，统计 `metafile.inputs` 中四个前端目录的运行时文件（含样式，非最终打包字节）。桌面独有 37,797、手机独有 29,818、独立站独有 1,445、仅桌面和手机 77,682、三端共同 35,345、未入图 1,058。未入图包括声明和启动文件，**不能当成死代码**。从 `web/src` 导入桌面的 8 个目标是 `history`（两处）、`chatComposer`、`chatComposerDelivery`、`Scopes`、`botDirectoryFeed`、`botDirectorySync`、`taskChangeFeed`、`targetApi`。
- 跨文件文本重复按路径排序，去空行和每行首尾空白，逐个比较 12 行窗口。仅累计后一个文件里与更早文件相同的窗口覆盖并集，2,272 / 412,903。短重复、不同命名和同文件重复不在分子内。

**运行范围。** 在新工作区读源码，复用主工作区同锁文件的已装依赖，仓库外 Node 加载钩子做依赖解析及内存对照。原版、只移除重复投影、移除重复投影并修正队首判定三组，以下 16 个文件每组均 **164 通过，0 失败，0 跳过**，测试名称一致。现有用例三组全绿本身不能捕获上文新增的边界，实施时要把 A、C、D 的反例留作回归测试。

```bash
# 标准环境按仓库说明安装依赖后，Git Bash 可复跑基线的同一组测试
mise exec node@26.13.0 -- node --test --test-concurrency=3 web/test/{always-on-projections,botActivity,createOutcome,chat-composer-delivery,chat-pending-isolation,composer-receipt,pending-records,primary-chat-sync,queued-recall,primary-chat-send,center-fetch-transport-csrf,pibot-operations-bots,bot-feedback,bot-presets,center-operations-automation,host-navigation-scroll}.test.mjs
```

实施后按[项目验证表](../AGENTS.md#按变更范围选择验证)跑完整测试和对应构建。另测安卓真机的返回、键盘、语音、通知和后台恢复，以及 Windows WebView2、Linux WebKitGTK、macOS 13.5 WKWebView 的键盘、焦点、窄屏和断线恢复。记录引擎版本。本轮没有用浏览器夹具代替这些验证。
