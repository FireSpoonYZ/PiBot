# PiBot 架构精简：基线与首刀

基线为 `0d97a7e5`（v0.0.50），首个可独立回退的产品改动为 `c7ef8d31`。目标是在保留功能、旧数据、授权边界和平台下限的前提下净减至少 50%。**目前实减 1,861 非空行；没有证据支持通过简单去重达到 50%。**

## 规模和计量

| 11 个产品目录，非空源码行 | 基线文件数 | 基线行数 |
|---|---:|---:|
| 界面：`web`、`desktop/web`、`mobile/web`、`center-web` | 342 | 186,062 |
| `host-core` | 215 | 100,518 |
| `center-server`、`center-contract` | 125 | 46,129 |
| `plugins` | 119 | 25,161 |
| Android、Shower、剪贴板、桌面与移动非 Web 部分 | 134 | 61,435 |
| **合计（宽口径）** | **935** | **419,305** |

**维护口径**从宽口径再扣四个互不重叠的部分：Hindsight 移植子目录 14,371 行（含生成的 SDK 和本地适配，整体保守排除）、Grok 自动提取的图形数据 1,845 行、构建工具 4,743 行、Rust 源文件内测试专用代码 5,773 行。得到 **392,573 → 390,712**，首刀净减 **0.47%**；达到 50% 须净减 196,287 行，尚差 **194,426 行**。这是固定的工程计量范围，不是逐行原创归属鉴定。宽口径同时保留：**419,305 → 417,444**，其 50% 门槛为 209,653 行。

计量含注释、CSS 和类型声明；删注释、压行、删测试、搬到配置/生成器不算收益。新替代实现、兼容层和自维护补丁须计回。对于替换成库的方案，还要报告包体积、许可和平台兼容性。

## 实际架构与可退役的责任

- **设备执行，Center 管控。** 聊天 UI 经客户端 broker 或本机桥到 Host；Bot 工作区、会话和执行队列在设备。Center 管资源、授权和中继。Bot 与外部 MCP 的业务操作已有同一套[契约目录](../center-contract/operations/index.js)和[执行分派](../center-server/operations/index.js#L20)，但设备/Bot 身份和独立 OAuth 授权必须分别校验。不能把不同入口当作同一份可删代码。
- **两端不是两套完整前端。** 用锁定的 esbuild 从桌面、手机和独立 Center 的实际 `main.tsx` 分别追踪仓内运行时导入（第三方包外置，含 CSS，不含纯类型导入）。`web/src` 中 **211/264 个文件、104,808 行**同时落入桌面与手机的依赖图，其中 71 个文件也进入独立 Center。三端挂载的是同一个 `CenterAdminPanel`。相反，共享目录对 `desktop/web` 有 **10 条导入边、8 个目标**（如聊天 composer、历史、能力 hook），`desktop/web` 对 `web/src` 有 136 条；这些是跨目录依赖，不等于 146 处重复实现。
- **重复文本不是主要预算。** 固定基线、按路径排序，去空行和每行首尾空白，以 12 行滑窗标识在更早的其他文件出现过的文本，按后出现文件取覆盖并集：仅 **4,806 行（1.15%）**。完整同 blob 的额外副本只有四份 Shower Binder 契约/载体。此方法不识别语义相似，也不证明重复块都能删。作为数量级对照，界面组的全部 186,062 行尚小于宽口径 50% 门槛。

## 已兑现：退役 Host 的旧记忆实现

`host-core/runtime.js` 的[八个公开记忆方法](../host-core/runtime.js#L4047)已经调用 `plugins.actionByName`；[活动插件](../plugins/hindsight/entry.js#L7)加载的是自己目录下的实现。旧的 `host-core/{runtime-hindsight,hindsight-service,hindsight-sources,hindsight-tools}.js` 不在包导出或三个运行入口的静态依赖图中，但[桌面分发](../host-core/build-desktop.js#L1094)会遍历顶层文件，因此它们仍会被打包。

仅删这四个文件：Git **+0 / −1,999 行**，其中 **1,861 非空行**。保留仍在实际入口图中的 `host-core/hindsight-client.js`、兼容转出、插件、旧库迁移和所有测试。没有修改授权、对外方法、数据格式或依赖。

| 本机实测，Node 26.13.0 | 删除前后结果 |
|---|---|
| 根测试入口的全部 137 个测试文件，限制并发为 4 | 两次均 1,098 项：1,092 通过、6 跳过、0 失败；逐项名称和结果一致 |
| 真实 Android Host 构建 `host-core/build-android.js` | 10 个载荷文件聚合 SHA-256 均为 `e8295f6be396f12290fb306f04396fb0b8a80eaaba5c8b046537448392575110` |
| 桌面 broker 与 Host 源码分发清单 | broker SHA-256 均为 `fba9b502781eef3735680210e7966c3705c6491641084d757f6fdf7b8ad336fa`；Host 清单 **221 → 217**，其余每个路径和内容均相同。按真实清单暂存，使用本 worktree 的锁定依赖，CLI 能创建临时身份、重开同一身份、读取设置 |
| 独立分发的 Hindsight 插件 | 按发布脚本的目录及锁文件规则打包、解包；95 个归档文件的路径和内容均相同。通过 Host 加载器打开解包入口，从解包副本运行的 6 项目录工具测试全部通过 |
| 界面与版本基线 | 移动 Web 构建、桌面 TS 类型检查、Center Web 构建通过；版本一致性检查通过。此试点没改界面 |

这些结果覆盖本次改变的 JavaScript 分发链，不等于四个平台整包安装或真机验收，也不保证仓外代码直接引用未导出的私有文件路径。

## 下一批：优先去掉重复决策，而不是拆大文件

1. **主聊天远端发送。** [桌面](../desktop/web/src/BotChats.tsx#L4051)与[手机远端](../web/src/screens/RemotePendingComposer.tsx#L1173)已用同一 composer 和 broker，但仍分别编排入队、发送、查回执。先以同一冻结请求回放：入队前失败、入队后掉线、丢回执、切 Bot、恢复编辑。成功标准是少一份发送决策，原请求 ID、发送次数、可见终态均不变。桌面掉线可从记录手动继续，手机远端保留未确认态；[手机本机直提交流程](../web/src/Host.tsx#L4261)不能被顺手改成第三个 outbox。`BotChats.tsx` 和 `Host.tsx` 合计 18,124 非空行，只是涉及面，不是可删量。
2. **区分算法副本与平台政策。** [嵌入式二维码](../web/src/center-admin/qrSvg.tsx#L220)手写编码器；[独立站](../center-web/components/QrCode.tsx#L5)已用 `uqr`。可验证同一编码库能否承接两端，但须保持字节容量、纠错策略、超长时复制回退和无模块级敏感值缓存。另一个反例：只给 `{codemode:false}` 时，[桌面](../desktop/web/src/BotSettings.tsx#L284)解释为继承，[手机](../web/src/bot-settings/useBotModelConfig.ts#L21)解释为标准模式；这不是可以直接互换的函数。
3. **跨域预算。** 以“选 Bot → 读历史 → 发消息 → 收回执”为第一条完整路径，再对 Host 的历史投影、实时订阅与 Center 的资源表单分别核算能停用的状态和调用方。新增适配全部扣回，不把一个试点的比例外推全仓。保留 Android 与桌面的权限差异和本地历史的存储位置；授权检查不能当作重复模板删除。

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
