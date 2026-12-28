# Antigravity ACP Provider (`center-server/antigravity`)

`antigravity-acp`（模型 API `pibot-antigravity-acp`）采用**原生整轮架构**：Center 以静态 custom agent `pibot-center` 运行单个共享多路复用 `agy acp --agent pibot-center --process-per-session` 服务（`SessionRouter` + 共享回环 MCP 桥接 + 共享 `PreInvocation` 工具图片 hook + `AntigravityDialect` + 双槽 `active`/`steering` 飞行状态机）；Host（Pi Durable）严格充当**远程工具执行器 + 显示器（`ExternalTurnSink`）**。

## 共享 ACP 服务与 Pi Durable 接入

- **共享多路复用 `agy acp` 与 `SessionRouter`**：Center 使用静态 agent `pibot-center`（[`profile.ts`](./profile.ts)）拉起共享 `agy acp --agent pibot-center --process-per-session` 进程（注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 禁用自更新），按原生 `sessionId` 经 `SessionRouter` 路由 `session/update` 与 `session/request_permission`（在 `session/new` / `session/resume` 在途期间缓冲早期通知），避免多进程竞争共享 `--gemini-dir` 存储与每会话生成 `agent.md`。
- **声明式方言（`AntigravityDialect`）**：[`dialect.ts`](./dialect.ts) 抑制 `agy 1.5+` 空输出重试提示（`⚠ Model produced invalid output.`），并把 `agy` 以普通文本加 `end_turn` 返回的独立故障通告准确分类（排除含空行的多段正文引用）：账号停用（`AGY_ACCOUNT_DISABLED`）、额度耗尽（`AGY_QUOTA_EXHAUSTED`）、Google RPC/executor/网络错误，以及会话丢失/投毒（映射为 `AGY_HISTORY_CHANGED` 引导 `/clear`）。
- **双槽（`active` + `steering`）飞行状态机**：同一会话在途最多并发 **1 个 `active` prompt + 1 个重叠 `steering` prompt**，第 3 条起排队进入 `pendingSteers[]` 依次晋升；全部结算后合并 `usage` 并仅发出一次 `turn_done`。
- **Pi Durable = 远程工具执行器 + 显示器（`ExternalTurnSink`）**：[`host-core/patch-pi-durable.js`](../../host-core/patch-pi-durable.js) 仅对 `generation.js` 施加最小补丁（`tool.js`、`submissions.js`、`live.js` 零改动）；[`host-core/antigravity-runner.js`](../../host-core/antigravity-runner.js) 经窄接口 `ExternalTurnSink` 封装流式投影、原生工具展示、真实 `ToolTask` 执行、Custody-first steer 与统一轮次收尾：
  - `prepare` 照常渲染 section（供增量计算），对 AGY 跳过压缩；
  - `request` 在 `beforeRequest` 后委托 `runExternalTurn`，不进入 `streamResponse` / overflow 压缩 / Pi 工具循环，并关闭 restart 与 `classify` 自动重试；
  - 工具触发 `control.terminate` 时经统一收尾走 `finishExternalTerminate`，不调用创建后续 generation 的 `finishToolRound`。
- 每个来自 Center 的 `tool_request`，Host 经 `ExternalTurnSink` 在单事务中提交含真实 `toolCall` 的 `AssistantEntry` 并创建 `ToolTask`（owner 为当前 generation，`abandonOnRestart: true`），执行完成后读取真实 `ToolResultEntry` 并回传 Center。权限、Code Mode、`beforeTool`/`afterTool`、嵌套槽位和取消级联全部复用原有 `ToolTask`。

## Center 路由契约

契约定义见 [`center-contract/antigravity.js`](../../center-contract/antigravity.js) 与 [`center-contract/antigravity.d.ts`](../../center-contract/antigravity.d.ts)，路由实现位于 [`center-server/antigravity-routes.js`](../antigravity-routes.js)：

- `POST /api/host/antigravity/run`：流式返回 `application/x-ndjson`（`thought_delta`、`text_delta`、`usage`、`native_tool_start`、`native_tool_end`、`tool_request`、`turn_done`、`error`）。
- `POST /api/host/antigravity/tool-result`：按 `{ sessionId, runId, callId, content, isError? }` 交付 Host 工具结果（含标准 `text` 与 `image` 块）。
- `POST /api/host/antigravity/steer`：轮中按双槽（`active` + `steering`）飞行状态机追加原生 `session/prompt`（`{ sessionId, runId, sections?, routeNote?, inputs }`）；轮次已收尾时返回 `409`，由 Host 保留在 `InboxDoc` 供下一轮执行。
- `POST /api/host/antigravity/cancel`：按 `{ sessionId, runId? }` 发送 `session/cancel`。
- OAuth 登录与模型目录（`/api/providers/antigravity-acp/*`、`discover`/`validate`）独立保留。

## 会话身份、单游标与 Custody-First Steer

- **身份链**：Host `ProviderDoc.sessionId` ↔ Center [`sessions.json`](./sessions.ts) 中 `(deviceId, sessionId) -> { conversationId, agentName, toolImageHook }` ↔ `agy` 原生会话库（统一使用静态 agent `pibot-center`）。
- **新建与恢复**：仅空会话首轮或 `/clear`（轮换 `ProviderDoc.sessionId`）调用 `session/new`（支持 `systemPrompt.append` 能力时经 `_meta` 注入 `initialSystemPrompt`，否则首轮附带 `<context key="instructions">`），并在首条 prompt 前持久化映射。热轮直接复用共享服务中的已绑定会话发送 `session/prompt`；冷启动通过 `session/resume` 恢复并重设 `model` 与 `thought_level`。原生会话丢失/投毒或旧会话缺少新游标时，返回 `AGY_HISTORY_CHANGED` 要求一次性 `/clear`。
- **空闲会话回收**：共享 `agy acp --process-per-session` 父进程最多保留 4 个真正空闲会话，且空闲满 10 分钟即使无新请求也会由 `unref` 定时器主动发送 `session/close` 回收并释放 `AcpSharedServer` 退出监听等引用；不触碰活跃/排队/并发会话，撞上关闭的新请求排队等待关闭收尾后保留 `sessions.json` 经 `session/resume` 冷恢复。
- **单游标（`AntigravityCursorDoc`）与 Custody-first Steer**：`/run` 在写出请求前推进唯一游标 `dispatchedThrough`，仅发送游标之后的新输入、本轮图片与可选 `<turn-routing>`；`/steer` 直接从 `InboxDoc` 读取候选条目并先发往 Center，**仅在 Center 确认接受（`200`）后**才单事务写入 transcript、移出 `InboxDoc` 并推进游标。遇到 `409` 时条目原样留在 `InboxDoc`，由轮次结束边界自然带入下一轮，无需历史 `omit` 改写。
- **动态 section 增量与上下文卫生**：复用 `SystemEntry` changed-key，变更以 `<context key="...">`（移除为 `<context key="..." removed="true" />`）前缀发送一次；SOUL 变更同样走 section 增量，[`plugins/tasks/context-projection.js`](../../plugins/tasks/context-projection.js) 过滤 `bot.online` 抖动，且显式过滤临时记忆消息（`hindsightRecall` / `<hindsight-memory>` / `<hindsight-mental-models>`）。

## 工具、图片与权限

- **Code Mode only**：顶层声明 `codemode` 与已启用 model-only 工具；普通工具在 `codemode` 内发现和调用。
- **共享回环 MCP 桥接与 run 校验**：共享 `agy` 进程经按会话隔离的回环 MCP 桥接（`pibot-bridge`）回连 Center；`tools/call` 请求进入时先捕获目标会话当前 active run 引用，派发前校验引用一致。无 active run 时的拒绝只返回普通 MCP 错误，不影响其他会话或共享连接。
- **150s 慢工具升级**：工具挂起满 `150_000ms` 时向模型返回带 `callId` 的 `STILL RUNNING` 确认，模型可调用只读 `bridge_poll_result({ callId })` 继续等待同一调用（绝不重跑工具、不合成 user prompt）。
- **工具图片**：用户图片走原生 ACP `image` 块；工具结果图片（含 `bridge_poll_result` 升级路径）由共享回环 `PreInvocation` hook（`tool-image-hooks.json` → `injectSteps[].systemMessage.media`，按 `conversationId`/`sessionId` 映射表隔离各并发会话）单通道注入，MCP 仅返回文本回执，避免 `agy` 将大于约 19 KB 的 MCP 图片块卸载为 `[Resource offloaded to file:///...]` 而在隔离环境下不可读。新建会话会在 [`sessions.json`](./sessions.ts) 中记录 `toolImageHook: true`；既有无该 hook 的旧会话在首次遇到工具图片时返回 `AGY_HISTORY_CHANGED` 要求 `/clear`。
- **ACP 权限与原生工具**：ACP `session/request_permission` 一律自动放行（`fs/*` 与 `terminal/*` 仍拒绝）；不拒绝 `agy` 残留的原生工具（`manage_task`、`list_resources`、`read_resource`），非 bridge 调用仅按 ACP `tool_call` 通知以 `native_tool_start` / `native_tool_end` 展示。

## 模型切换、Steer、停止、问卷与 Hindsight 记忆隔离

- **模型切换**：全局与单 Bot 模型切换始终放行（不再因设备离线或存在历史对话禁止切模）。同会话支持 AGY 模型间直接切换（`set_config_option`）；非空会话跨服务商切换（非 AGY ↔ AGY）后，Host 拒绝继续原对话并返回 `AGY_HISTORY_CHANGED` 要求 `/clear`（或切回原服务商模型继续；仅豁免未执行且只含导入 Bot DM 的会话，保留原消息，已绑定 AGY 不豁免）。
- **Steer**：Host 侧遵循 Custody-first（`InboxDoc` 条目仅在 Center 接受 `/steer` 后落库，`409` 原样留待下一轮）；Center 侧按双槽（`active` + `steering` + `pendingSteers[]`）顺序推进并在全部结算后合并 `usage` 发出一次 `turn_done`。
- **Stop**：Host 中止本地工具 → Center 报错结束该会话挂起的 MCP 调用 → 向目标 `sessionId` 发送 `session/cancel` 等待终态，不杀共享服务、不删会话、不影响其他并发会话（仅共享进程本身卡死/退出时重建，既有会话均经冷 `session/resume` 恢复）。
- **问卷（`ask_user_question`）**：主聊并发与非主聊场景统一通过 `control: { terminate: true }` 结束本轮，答案作为下一轮输入。
- **Hindsight 记忆隔离**：[`plugins/hindsight/runtime-hindsight.js`](../../plugins/hindsight/runtime-hindsight.js) 将 `beforeRequest` 拆分为 `trackRequestForRetain` 与 `injectEphemeralRecall`，[`plugins/hindsight/entry.js`](../../plugins/hindsight/entry.js) 对 AGY Bot 强制 `autoRecall: false`（双重防线确保零 `recall`/`listMentalModels` 请求且返回 `undefined`），防止临时 `<hindsight-memory>` / `<hindsight-mental-models>` 块永久累积进有状态 `agy acp` 轨迹并造成陈旧记忆遮蔽；`trackRequestForRetain`（`autoRetain`）、既有 bank（`/clear` 不换 bank）与显式记忆工具（`recall`/`reflect`/`retain`/`correct` 等）均保持完整可用。
- **其余明确禁用**：Billion Context、Pi 压缩（`/compact` 提示 `/clear`）、历史编辑/回退/fork、非空会话跨 provider 继续原对话（上述未执行且只含导入 Bot DM 的会话除外）。

## 隔离、部署与源码索引

- 隔离目录默认为 `<CENTER_DATA_ROOT>/antigravity/gemini`（可通过 `PIBOT_AGY_HOME` 覆盖，严禁指向 `~/.gemini`）与 `<CENTER_DATA_ROOT>/antigravity/workspace`；非容器环境可执行文件由 `PIBOT_AGY_BIN` 指定（默认 `agy`，Linux 默认路径支持空闲更新），Center Docker 镜像不内置 `agy`，默认启动锁定 `PIBOT_AGY_BIN=/usr/local/bin/agy`、`PIBOT_AGY_AUTO_UPDATE=false`（不使用 `/data/antigravity/cli` 缓存），未以只读方式挂载宿主机 `/usr/local/bin/agy` 时 Center 照常启动并在显式使用 Antigravity 时返回 `AGY_CLI_UNAVAILABLE`；子进程启动前剥离 `ANTIGRAVITY_*` 并注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`。部署与网页 OAuth 登录说明见 [`docs/antigravity-center.md`](../../docs/antigravity-center.md)。
- 产品启动使用 [`openHostService`](../../host-core/host-service.js)（先启本机 Runtime / control HTTP，再经 `openDeviceLink` 接入控制通道）。
- 核心模块：
  - 契约与路由：[`center-contract/antigravity.js`](../../center-contract/antigravity.js)、[`center-server/antigravity-routes.js`](../antigravity-routes.js)
  - Center 桥接与 ACP：[`index.js`](./index.js)、[`dialect.ts`](./dialect.ts)、[`mcp-bridge.ts`](./mcp-bridge.ts)、[`tool-waiters.ts`](./tool-waiters.ts)、[`sessions.ts`](./sessions.ts)、[`profile.ts`](./profile.ts)、[`vendor/acp/connection.ts`](./vendor/acp/connection.ts)、[`vendor/acp/tool-image-hook.ts`](./vendor/acp/tool-image-hook.ts)、[`vendor/README.md`](./vendor/README.md)
  - Host 运行与策略：[`antigravity-runner.js`](../../host-core/antigravity-runner.js)、[`antigravity-provider.js`](../../host-core/antigravity-provider.js)、[`patch-pi-durable.js`](../../host-core/patch-pi-durable.js)、[`runtime.js`](../../host-core/runtime.js)
  - 插件适配：[`plugins/tasks/context-projection.js`](../../plugins/tasks/context-projection.js)、[`plugins/ask-user-question/entry.js`](../../plugins/ask-user-question/entry.js)、[`plugins/hindsight/entry.js`](../../plugins/hindsight/entry.js)、[`plugins/hindsight/runtime-hindsight.js`](../../plugins/hindsight/runtime-hindsight.js)
