# PiBot 架构精简：基线、实施与验收

基线为 `0d97a7e5`（v0.0.50），首个可独立回退的产品改动为 `c7ef8d31`。目标是在保留功能、旧数据、授权边界和平台下限的前提下净减至少 50%。截至 `f9dd4d1c`，**维护源码累计净减 5,506 非空行（1.40%）**。以下分批记录实测结果；模块涉及的行数不计作节省。

## 规模和计量

| 11 个产品目录，非空源码行 | 基线文件数 | 基线行数 |
|---|---:|---:|
| 界面：`web`、`desktop/web`、`mobile/web`、`center-web` | 342 | 186,062 |
| `host-core` | 215 | 100,518 |
| `center-server`、`center-contract` | 125 | 46,129 |
| `plugins` | 119 | 25,161 |
| Android、Shower、剪贴板、桌面与移动非 Web 部分 | 134 | 61,435 |
| **合计（宽口径）** | **935** | **419,305** |

**维护口径**从宽口径再扣四个互不重叠的部分：Hindsight 移植子目录 14,371 行（含生成的 SDK 和本地适配，整体保守排除）、Grok 自动提取的图形数据 1,845 行、构建工具 4,743 行、Rust 源文件内测试专用代码 5,773 行。基线维护量为 **392,573 行**；首刀后 390,712，第二批后 387,689，第三批后 **387,067**。达到 50% 须净减 196,287 行，尚差 **190,781 行**。这是固定的工程计量范围，不是逐行原创归属鉴定。宽口径同期为 **419,305 → 417,444 → 414,415 → 413,793**；第二批起扣除的构建工具为 4,737 行，另三个扣项不变。

计量含注释、CSS 和类型声明；删注释、压行、删测试、搬到配置/生成器不算收益。新替代实现、兼容层和自维护补丁须计回。对于替换成库的方案，还要报告包体积、许可和平台兼容性。

## 初始基线的架构与重复程度

- **设备执行，Center 管控。** 聊天 UI 经客户端 broker 或本机桥到 Host；Bot 工作区、会话和执行队列在设备。Center 管资源、授权和中继。Bot 与外部 MCP 的业务操作已有同一套[契约目录](../center-contract/operations/index.js)和[执行分派](../center-server/operations/index.js#L20)，但设备/Bot 身份和独立 OAuth 授权必须分别校验。不能把不同入口当作同一份可删代码。
- **两端不是两套完整前端。** 用锁定的 esbuild 从桌面、手机和独立 Center 的实际 `main.tsx` 分别追踪仓内运行时导入（第三方包外置，含 CSS，不含纯类型导入）。`web/src` 中 **211/264 个文件、104,808 行**同时落入桌面与手机的依赖图，其中 71 个文件也进入独立 Center。三端挂载的是同一个 `CenterAdminPanel`。相反，共享目录对 `desktop/web` 有 **10 条导入边、8 个目标**（如聊天 composer、历史、能力 hook），`desktop/web` 对 `web/src` 有 136 条；这些是跨目录依赖，不等于 146 处重复实现。
- **重复文本不是主要预算。** 固定基线、按路径排序，去空行和每行首尾空白，以 12 行滑窗标识在更早的其他文件出现过的文本，按后出现文件取覆盖并集：仅 **4,806 行（1.15%）**。完整同 blob 的额外副本只有四份 Shower Binder 契约/载体。此方法不识别语义相似，也不证明重复块都能删。作为数量级对照，界面组的全部 186,062 行尚小于宽口径 50% 门槛。

## 首批（`c7ef8d31`）：退役 Host 的旧记忆实现

`host-core/runtime.js` 的[八个公开记忆方法](../host-core/runtime.js#L4047)已经调用 `plugins.actionByName`；[活动插件](../plugins/hindsight/entry.js#L7)加载的是自己目录下的实现。旧的 `host-core/{runtime-hindsight,hindsight-service,hindsight-sources,hindsight-tools}.js` 不在包导出或三个运行入口的静态依赖图中，但[桌面分发](../host-core/build-desktop.js#L1094)会遍历顶层文件，因此它们仍会被打包。

仅删这四个文件：Git **+0 / −1,999 行**，其中 **1,861 非空行**。首批保留了当时仍在实际入口图中的 `host-core/hindsight-client.js`、兼容转出、插件、旧库迁移和所有测试。没有修改授权、对外方法、数据格式或依赖。

| 本机实测，Node 26.13.0 | 删除前后结果 |
|---|---|
| 根测试入口的全部 137 个测试文件，限制并发为 4 | 两次均 1,098 项：1,092 通过、6 跳过、0 失败；逐项名称和结果一致 |
| 真实 Android Host 构建 `host-core/build-android.js` | 10 个载荷文件聚合 SHA-256 均为 `e8295f6be396f12290fb306f04396fb0b8a80eaaba5c8b046537448392575110` |
| 桌面 broker 与 Host 源码分发清单 | broker SHA-256 均为 `fba9b502781eef3735680210e7966c3705c6491641084d757f6fdf7b8ad336fa`；Host 清单 **221 → 217**，其余每个路径和内容均相同。按真实清单暂存，使用本 worktree 的锁定依赖，CLI 能创建临时身份、重开同一身份、读取设置 |
| 独立分发的 Hindsight 插件 | 按发布脚本的目录及锁文件规则打包、解包；95 个归档文件的路径和内容均相同。通过 Host 加载器打开解包入口，从解包副本运行的 6 项目录工具测试全部通过 |
| 界面与版本基线 | 移动 Web 构建、桌面 TS 类型检查、Center Web 构建通过；版本一致性检查通过。此试点没改界面 |

这些结果覆盖本次改变的 JavaScript 分发链，不等于四个平台整包安装或真机验收，也不保证仓外代码直接引用未导出的私有文件路径。

## 第二批：从入口删重复流程

从 `df79e4e3` 到 `9a6858af`，12 个实现提交，维护源码净减 **3,023 非空行**：共享 Web 1,504、桌面 Web 604、Host 617、Center 操作契约 298。测试净增 287 个物理行，单列，不抵扣生产源码减量。没有改变数据库、协议版本或最低支持系统。

| 收敛的责任 | 保留的差异与实测证据 |
|---|---|
| 三处 composer 共用[入队和交付](../desktop/web/src/chatComposerDelivery.ts)，桌面任务提示共用一套渲染及操作 | 冻结消息和原 handler 的连接代际分开传递；只有入队明确未发才能恢复编辑，入队后丢回执不自动重发。桌面掉线可从记录继续，手机远端保留未确认，本机直提不走此函数。对旧、新三个实际发送 handler 注入相同队列与 UI 回调，**106 组调用顺序、目标、状态和副作用记录相同**。 |
| 手机 5 条业务路径的 9 份分页协议映射合为[一个读取入口](../web/src/hub/shared.tsx#L600)；[DM 时间线](../web/src/dmScopeTimeline.ts#L632)复用一次归并和归属扫描 | 本机解包、远端身份、过期读取、旧 Host 分页回退仍分明。32 组双成员合成历史差分输出一致，DM 归并与扫描次数各由 128 降至 64；未引入缓存。 |
| Android Host 和桌面 broker 共用[单向 JSONL 读取器](../host-core/bounded-json-lines.js)，任务和 Bot 目录共用[失效通知订阅](../desktop/web/src/desktopChangeFeed.ts) | 不重扫先前的流片段；两端保持各自的限额、CRLF 计数、错误和关闭语义。**3,284 组小输入/分块的值及错误序列与原版一致**。每个订阅独立去重、取消，迟到的原生 listener 也会释放。 |
| Host 保留[旧记忆配置解析](../host-core/hindsight-config.js)，去掉无人调用的网络客户端和一项生产依赖 | 38 组归一化/解析结果与基线相同；插件仍使用自己的 SDK，旧数据和插件归档源码不变。Windows 安装包不含旧 Host SDK，包含新的配置模块。 |
| 132 个 Center 操作以[读、写、破坏性写](../center-contract/operations/schema.js)三种显式声明替代成对布尔；统一 Google 和任务 DTO 的重复声明 | 操作顺序、受众、注解、schema 和 16 个 scope 序列化后的 SHA-256 均由同一摘要固定：`3ee3f3298788eef1dea22ccc656c0978f594bf16c239b724551fc60aa1744fff`。类型整理前后三端对照编译的 JS 一致；没有给 UI 增加 Host 才支持的写操作。 |
| 移除无入口的设置页、移动旧预览包装、失效样式；[嵌入端二维码](../web/src/center-admin/qrMatrix.ts)复用独立站既有的 `uqr@0.1.3` | 6 个 CSS 文件中去掉 186 条由已退役 DOM 生成的规则，其余规则体、层级、顺序未改。二维码 23 个样本有 20 个能编码，独立 ZXing 对新旧两版均解回原文/L 级；另 3 个均超限。站点 M→L 策略与嵌入端 1,273 UTF-8 字节上限不变；三端 Web 产物都有 MIT 许可。 |

**整体验收（`9a6858af`）：** Node 26.13.0 下共 1,120 项，1,114 通过、6 跳过、0 失败。原有 1,098 项逐项按名称核对，结果不变，新增 22 项均通过。移动 Web、Center 管理站、桌面 Web、桌面 TS 和 Center Antigravity TS、版本一致性检查通过。三个 Web 产物内 JS+CSS 的未压缩字节数分别净减：桌面 **10,508**、移动 **12,001**、Center **6,128**；不是整包下载大小。

**原生产物：** Windows x64 NSIS 构建及归档完整性检查通过；包内 broker 和两个新 Host 模块逐文件与构建目录相符。用随包 Node/Host 在临时目录验身份重开、设置读取，broker 完成 init → ui_get → close。Android ARM64 Debug APK 构建通过，169 项 JVM 单测全过，App/Shower lint、APK 签名与 16 KiB 对齐通过。APK 内 Host JS 与构建输出逐字节相同，并在桌面 Node 上验过离线设置 IPC；这不能替代 Android 真机运行。本批未做设备安装、Linux/macOS 原生验收或发布。

## 第三批：历史只在输入变化时重新合并

`34d0d354 → f9dd4d1c`，7 个可独立回退的实现提交。维护源码 **387,689 → 387,067**，净减 **622 非空行**。以下各项均为净值，包含新增的共享实现；测试净增 251 个物理行，单列。

| 提交 · 净减 | 改了什么 | 如何验证 |
|---|---|---|
| `7f7d8242`、`f9dd4d1c` · 36 行 | [手机](../web/src/Host.tsx#L6116)和[桌面](../desktop/web/src/ChatTranscript.tsx#L459)共用[按条目 ID 合并持久历史与实时窗口](../web/src/chatTurnModel.ts#L1537)的实现。每次合并严格校验一次完整的问卷等待集合；手机仍在合并后应用 reset，桌面先应用 reset，暂停时保留仅在 live 中的条目，但不让旧问卷覆盖已持久化的状态。DM 保留独立的匿名键、来源与只读规则。 | 从新旧实际组件提取投影，手机、桌面各回放 1,344 组输入，**2,688 组结果按值相同**。用浏览器中的 React 执行手机实际帧处理与 memo：400 条持久历史、100 次仅更新生成文本的增量帧，历史合并从 **100 次降为 0 次**，正文仍逐帧更新。替换历史、等待集合、Bot 或清空水位仍触发重算；旧连接的迟到帧不触发。 |
| `c2eb9cd5` · 106 行 | [Host SSE 写端](../host-core/control-live.js#L54)统一处理主聊、工作上下文和 scope 目录的反压、心跳、首帧及关闭；各协议仍分别生成快照和结束帧。 | 105 组轨迹对照写入字节、监听释放与异常收尾，包括首帧前结束、阻塞后补最新快照、发头前后失败。另从实际 NSIS 提取写端模块，用随包 Node 重跑同一对照。 |
| `9f95fe3c` · 246 行 | 输入框加号与通用弹出菜单[共用键盘和焦点处理](../web/src/components/ui/usePopoverMenu.ts)；操作面板仅复用游标规则，保留自己的模态关闭、视觉和 DOM。 | Chromium 156 中对照 **106 步**焦点、操作回调和可访问属性；测到禁用项跳过、“不支持图片”仍可点开解释、选择后不抢焦。另以浏览器真实按键验证 ↑、↓、End、Escape 的焦点序列。 |
| `2d738600` · 28 行 | [文件引用解析](../web/src/center-files/resolveBatches.ts)共用去重和每批最多 32 个 ID 的串行聚合；三端仍保留各自的 ID 准入、错误映射和可用性检查。 | 171 组真实适配器调用轨迹与旧版相同，包括批次中途失败、空列表和 Android 单批原样返回。 |
| `cfbce0e2` · 6 行 | [Bot 目录](../desktop/web/src/botDirectorySync.ts#L63)以设备和 Bot 两级索引查找可保留的旧条目，不再为每条记录遍历新目录。 | 1,000 组 push/旧 Host 输入的结果、顺序及对象复用关系不变。1,000 条旧记录对 1,000 条新记录的样本，读取 `botId` 从 **1,001,000 次降至 2,000 次**；不是耗时倍数。 |
| `279588b6` · 200 行 | 相同的模型、QR、配对、运行时、外部密码库 DTO 由 Center 契约提供；桌面可缺的 provider、可空的 revision 及 Host/UI 不同的 action 联合不互换。 | 比对 11 个模块的 888 个既有导出名，154 项类型兼容性检查通过，包括判别联合和 `Record` 可赋值性。该提交涉及的 8 个运行时 TS/TSX 文件，其编译 JS 逐字节相同。 |

**整体验收（`f9dd4d1c`）：** Node 26.13.0、`PIBOT_TEST_BROWSER_LIVE=0`，**1,125 通过、6 跳过、0 失败**；上一批全部 1,120 个测试名称与结果保留，新增 11 个通过。移动、桌面及独立 Center 的 Web 构建、4 份 TypeScript 配置和发行版本检查通过。相较第二批，未压缩 JS+CSS 字节数：桌面 **−1,591**、手机 **+444**、Center **+58**；源码减量不代表各端包都变小。

Windows x64 NSIS 通过归档完整性检查；Android ARM64 Debug APK 离线构建、169 项 JVM 单测、App/Shower lint、APK 签名与 16 KiB 对齐通过。已核对 APK 中的 Host 载荷字节和 Web 入口资源名。本批没有做安装、真机操作或 Linux/macOS 原生验收。

**下一处值得测量：** 这次省掉的是“原始条目重新合并和排序”。生成文本变化时，两端仍可能用 `parseHistoryEntries` 从原始条目重建聊天轮次。下一步应先量化这一段耗时，再决定是否分离已落盘轮次与正在生成的轮次；断线、清空历史、撤销问卷和切 Bot 都必须使旧结果失效。

## 复算说明

在仓库根目录用 Git Bash 运行；将 `ref` 换为试点提交可复算宽口径。

```sh
ref=0d97a7e5
git grep -I -c -e '[^[:space:]]' "$ref" -- app center-contract center-server center-web clipboard-sync desktop host-core mobile plugins shower-server web |
awk -F: '{ p=$2
  if (p !~ /\.(js|mjs|cjs|jsx|ts|tsx|java|kt|rs|py|cs|aidl|html|css|cpp|c|h)$/) next
  if (p ~ /\/(test|tests|__tests__|androidTest|testFixtures|fixtures|vendor|gen|generated|dist|build|node_modules|third[_-]party|scripts)\//) next
  if (p ~ /\.(test|spec|min)\./ || p ~ /(Test|Tests|_test)\.(java|kt|cs|rs|py)$/) next
  n++; lines+=$NF } END {print n, lines}'
```

维护口径的四个扣项：① `plugins/hindsight/{banks,client,config,imports,lifecycle,operations,queue,tui,utils}/` 下的 JS（含 SDK，不二次扣除）；② `web/src/grokBotData.ts`；③ `host-core/{build-*,prepare-*,desktop-tauri,patch-pi-durable}.js`、`host-core/native/windows/InteropGenerator.cs`、移动和桌面 Tauri 的 `build.rs`、`center-web/vite.config.ts`；④ 按 Rust token 的源位置取测试专用项/块的非空行并集，含 `#[cfg(test)]`、`#[cfg(all(test, …))]` 与独立 `#[test]`，不排除可在任一正式平台编译的 `cfg(any(平台, test))`。以上四组不受首刀影响。JSON 契约、Gradle/XML、锁文件、测试和发行脚本虽不进入宽口径，始终纳入兼容验收。
