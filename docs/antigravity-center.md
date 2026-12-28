# Center Antigravity (`agy`) ACP 接入说明

Center 可选接入 Google Antigravity CLI（`agy acp`）作为服务端统一模型 Provider（Provider ID 为 `antigravity-acp`，模型 API 为 `pibot-antigravity-acp`）。该能力默认未启用，不影响普通 Center 部署或其他模型服务商；未启用时无需安装或挂载 `agy`，Center 照常启动，仅在实际使用 Antigravity 服务商时要求宿主机已提供可用的 `agy`。

## 原生整轮架构

Antigravity 会话由 `agy acp` 原生持有对话上下文与轮内多步推理循环；Center 通过单个共享多路复用 `agy acp` 服务（`SessionRouter` + 共享回环 MCP 桥接与 `PreInvocation` 工具图片 hook）统一托管隔离会话，Host（Pi Durable）严格充当**远程工具执行器 + 显示器（`ExternalTurnSink`）**。

```mermaid
sequenceDiagram
  participant H as Host (GenerationTask → ExternalTurnSink)
  participant C as Center (Shared ACP + SessionRouter + MCP bridge)
  participant A as agy acp --process-per-session
  H->>C: POST /api/host/antigravity/run (新输入 + 变更 section)
  C->>A: 热会话直接 session/prompt / 冷恢复先 session/resume
  A-->>C: session/update (经 SessionRouter 按 sessionId 路由 + AntigravityDialect 过滤)
  C-->>H: NDJSON (thought_delta / text_delta / native_tool_*)
  A->>C: MCP tools/call (挂起等待)
  C-->>H: NDJSON tool_request {callId} (流不断开)
  H->>H: ExternalTurnSink 写入 AssistantEntry + 真实 ToolTask (权限/Code Mode/钩子)
  H->>C: POST /api/host/antigravity/tool-result {callId, content}
  C->>A: 返回 MCP 文本回执，工具图片经共享 PreInvocation hook 按 conversationId 注入，agy 自主继续
  A-->>C: end_turn (active + steering 双槽在途 prompt 全部结算)
  C-->>H: NDJSON turn_done {conversationId, usage}
  H->>H: finishTurn (answer / finishExternalTerminate) → afterRun / autoRetain
```

- **共享多路复用 `agy acp` 服务与 `SessionRouter`**：Center 使用静态 custom agent `pibot-center`（[`profile.ts`](../center-server/antigravity/profile.ts)）拉起单个共享 `agy acp --agent pibot-center --process-per-session` 进程（注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 禁止后台自更新），通过 `SessionRouter` 按原生 `sessionId` 路由 `session/update` 与 `session/request_permission`（并在 `session/new` / `session/resume` 尚未返回时缓冲早期通知），同时复用共享回环 MCP 桥接与按 `conversationId` 隔离的共享 `PreInvocation` 工具图片 hook；不再为每个会话写入独立 `agent.md` 或并发拉起几十个争夺共享存储的 `agy` 父进程。
- **聊天会话 worker 回收、单次探测与容器 `init` 边界**：
  - **聊天会话**：继续保留共享父进程与 `--process-per-session`（每会话独立 worker 隔离）；Center 最多缓存 **4 个空闲会话**，当会话真正空闲达到 **10 分钟**（即使后续不再有请求）或空闲数超过 **4 个**时，主动发送 `session/close` 回收对应会话及 worker（不影响活跃、排队或并发会话），并保留 `sessions.json` 映射供后续冷恢复。
  - **单次认证 / 目录探测**：`/auth-status` 与模型目录 `discover` / `validate` 等短期单会话探测**不带 `--process-per-session`**（不按会话拉起独立 worker），仍保留隔离 `--gemini-dir`、静态 agent 与权限边界，并在正常结束、失败或中止时优雅关闭并有界回收短命进程。
  - **容器 `init: true`**：[`compose.yaml`](../compose.yaml) 默认启用 `init: true`（PID 1 运行 `docker-init`/`tini`），**只用于转发信号与回收已被过继给 PID 1 的孤儿/僵尸进程**，不会主动终止仍在存活的聊天 worker 或探测进程；存活子进程的回收仍由上述 Center 会话与探测生命周期负责。
- **单次 `session/prompt` 跑完整轮与双槽（`active` + `steering`）飞行状态机**：每轮对话只向 `agy acp` 发起一次原生 `session/prompt`，模型在轮内通过回环 MCP 自主调用 Host 工具直至 `end_turn`；轮中 steer 遵循最多 **1 个 `active` + 1 个重叠 `steering`** 在线并发、第 3 条起排队进入 `pendingSteers[]` 的统一状态机，待全部在途 prompt 结算后合并 `usage` 并仅发出一次 `turn_done`。
- **声明式上游方言（`AntigravityDialect`）**：[`dialect.ts`](../center-server/antigravity/dialect.ts) 统一屏蔽 `agy 1.5+` 空输出重试提示（`⚠ Model produced invalid output.`），并将 `agy` 以普通文本加 `end_turn` 返回的独立故障通告准确分类（同时排除含空行的多段正文，防止误判助手对警告文案的引用）：
  - 账号停用 → `AGY_ACCOUNT_DISABLED`；
  - 额度/容量耗尽 → `AGY_QUOTA_EXHAUSTED`；
  - Google RPC / executor / 网络故障通告 → 转为轮次错误而非误报 `turn_done`；
  - 会话丢失或投毒（如 `Session not found`、`Failed to rebuild agent:`、`Corrupted thought signature`、`unknown model key MODEL_PLACEHOLDER_` 等）→ 映射为 `AGY_HISTORY_CHANGED` 引导 `/clear`。
- **Pi Durable = 远程工具执行器 + 显示器（`ExternalTurnSink`）**：[`host-core/patch-pi-durable.js`](../host-core/patch-pi-durable.js) 仅对 `@earendil-works/pi-durable` 的 `generation.js` 施加最小补丁（`tool.js`、`submissions.js`、`live.js` 零改动）；[`host-core/antigravity-runner.js`](../host-core/antigravity-runner.js) 经窄接口 `ExternalTurnSink` 封装 `LiveDoc` 流式投影、原生工具展示、真实 `ToolTask` 执行、Custody-first steer 投递与统一轮次收尾：
  - `prepare` 阶段照常渲染 section（用于计算增量），并对 AGY 跳过压缩；
  - `request` 阶段在 `beforeRequest` 之后委托给 `runExternalTurn`，不进入 `streamResponse`、overflow 压缩或 Pi 侧工具轮次循环；
  - 关闭外部轮次的重启自动重试（`interrupted`）与 `classify` 自动重试，防止网络中断导致重复发送原生 prompt；
  - 问卷等触发 `control.terminate` 的场景通过统一收尾路径（`finishExternalTerminate`）结束本轮，不调用会创建后续 generation 的 `finishToolRound`。
- **真实 `ToolTask` 执行**：Host 收到每个 `tool_request` 后，经 `ExternalTurnSink` 在单事务中写入含真实 `toolCall` 的 `AssistantEntry` 并创建归属当前 generation（带 `abandonOnRestart: true`）的 `ToolTask`，完整保留设备端权限审批、Code Mode、`beforeTool`/`afterTool` 钩子、嵌套槽位与取消级联。

## Center 路由契约

契约常量与类型定义位于 [`center-contract/antigravity.js`](../center-contract/antigravity.js) 与 [`center-contract/antigravity.d.ts`](../center-contract/antigravity.d.ts)。

| 路由 | 用途 |
| --- | --- |
| `POST /api/host/antigravity/run` | 发起原生整轮推理，以 `application/x-ndjson` 流式返回 `thought_delta`、`text_delta`、`usage`、`native_tool_start`、`native_tool_end`、`tool_request`、`turn_done`、`error` 事件。 |
| `POST /api/host/antigravity/tool-result` | Host 在真实 `ToolTask` 完成后，按 `{ sessionId, runId, callId, content, isError? }` 回填工具结果（`content` 原样携带 `text` 与 `image` 块）。 |
| `POST /api/host/antigravity/steer` | 在本轮执行期间投递准入的 steer 输入，由 Center 按双槽（`active` + `steering`）飞行状态机向同一原生会话追加 `session/prompt`（轮次已进入收尾时返回 `409`，由 Host 保留在 `InboxDoc` 供下一轮执行）。 |
| `POST /api/host/antigravity/cancel` | 按 `{ sessionId, runId? }` 取消当前运行中的原生轮次。 |

OAuth 授权与模型目录路由保持独立且不变：`/api/providers/antigravity-acp/auth-status`、`/login`、`/login/:flowId/answer`、`/login/:flowId/cancel` 以及模型目录 `discover` / `validate`。其中单次认证状态与模型目录探测不传 `--process-per-session`（不按会话拉起独立 worker），完成后立即优雅退出并有界清理。

## 会话身份、游标与增量上下文

### 会话身份与热/冷恢复

- **身份映射链**：Host `ProviderDoc.sessionId` ↔ Center [`sessions.json`](../center-server/antigravity/sessions.ts) 中按 `(deviceId, sessionId)` 持久化的 `{ conversationId, agentName, toolImageHook }` ↔ `agy` 原生会话库（统一使用静态 agent `pibot-center`）。
- **新建会话**：仅在空会话首轮或 `/clear`（轮换 `ProviderDoc.sessionId`）后调用 `session/new`，且 Center 在发出第一条 prompt 之前先落盘映射。若 `initialize` 宣告支持 `_meta.antigravity.systemPrompt.append`，通过 `session/new` 的 `_meta` 传入初始 SOUL（`initialSystemPrompt`）；否则在首轮 prompt 前附带 `<context key="instructions">`，不再生成按会话拆分的 `agent.md`。
- **热轮复用**：共享服务存活且原生会话仍处于活动绑定时，直接向对应 `sessionId` 发送 `session/prompt`，不调用 `session/load` 或 `session/resume`。
- **空闲回收与冷启动恢复**：聊天会话保留独立 worker；真正空闲满 **10 分钟**或空闲缓存超过 **4 个**时，Center 主动发送 `session/close` 回收对应会话（不影响活跃或排队会话）。空闲回收、Center 重启或共享进程异常退出后，下次对话通过 `session/resume` 恢复同一 `conversationId`（零历史帧重放），并经 `set_config_option` 重新设置当前 `model` 与 `thought_level`。
- **原生会话失效、投毒与旧会话升级**：若 `session/resume` 或 `AntigravityDialect` 确认原生会话丢失/损坏/投毒（如 `Session not found`、`Failed to rebuild agent:`、`Corrupted thought signature` 等），Center 明确返回 `AGY_HISTORY_CHANGED` 要求 `/clear`，不静默重放历史。升级后缺少新游标（`AntigravityCursorDoc`）的既有非空 AGY 会话同样一次性返回 `AGY_HISTORY_CHANGED` 要求 `/clear`。
- **运行中崩溃**：标记为 interrupted，不自动重发；下一条真实用户输入继续沿用同一原生会话。
- **上游故障通告分类**：整轮输出仅为 `AntigravityDialect` 识别的独立通告时，即使 ACP 正常结束，Center 也转为明确错误而非 `turn_done`——账号停用返回 `AGY_ACCOUNT_DISABLED`（Host 给原私信发送方回明确失败原因，不再催促模型回复），额度耗尽返回 `AGY_QUOTA_EXHAUSTED`，RPC/executor/网络通告返回对应错误；含空行的多段正文对通告的引用仍是普通回复。

### Host 单游标、Custody-First Steer 与动态 section 增量

- **单游标与 Custody-first 投递**：Host 在 Pi Durable 中仅维护一个游标文档 `AntigravityCursorDoc`（`host.antigravity-cursor`，记录 `{ sessionId, dispatchedThrough }`）：
  - `/run` 路径在写出请求前推进游标，每轮只发送游标之后新增的用户输入条目（批量 DM、定时触发、问卷答案等按顺序及可选 `source` 发送）、本轮用户图片（ACP `image` 块，每张只发一次）以及可选路由短注（`<turn-routing>`），不再重传旧 assistant、旧 toolResult、旧图片，也不计算历史或配置哈希；
  - `/steer` 路径采用 **Custody-first**：直接从 `InboxDoc` 读取候选 steer 条目并先发送 `/steer`，**不提前修改 `InboxDoc` 或写入 transcript**；仅在 Center 确认接受（`200`）后，单事务将已接受条目落入 transcript、从 `InboxDoc` 移除并推进 `dispatchedThrough`。若 Center 返回 `409`（轮次已收尾），条目标记原地留在 `InboxDoc` 中，轮次结束时由标准边界自然拾取为下一轮输入，彻底无需历史 `omit` 改写或事务回滚代理。
- **动态 section 增量与上下文卫生**：复用 Pi Durable 已持久化的 `SystemEntry` changed-key。初始 SOUL 随首轮 `systemPrompt.append`（或 `<context key="instructions">`）下发，其余初始 section 以 `<context key="...">` 附带；后续轮次只收集游标区间内变化或移除的 section（含后续 SOUL 变更），同 key 取最后值发送一次，不会因修改人设、技能、工作目录或任务列表触发 `/clear`。同时显式过滤临时记忆消息（`hindsightRecall: true` / `<hindsight-memory>` / `<hindsight-mental-models>`），确保其永不作为用户输入或 section 进入有状态轨迹。
- **过滤在线状态抖动**：[`plugins/tasks/context-projection.js`](../plugins/tasks/context-projection.js) 过滤远端 `bot.online` 抖动，避免对端离线/重连造成每轮无意义的 `tasks` section 变化。

## 工具、图片与权限边界

- **仅 Code Mode**：顶层工具保持 `codemode` 与已启用的 model-only 工具（例如 `ask_user_question`）；普通设备工具在 `codemode` 内按需发现并执行，MCP 工具声明基本稳定。
- **共享回环 MCP 桥接与 run 引用校验**：共享 `agy` 进程通过按会话隔离的回环 MCP 桥接（`pibot-bridge`）回连 Center。HTTP 请求进入时先同步捕获目标会话当前 active run 引用，读完请求体派发前校验仍为同一 run 引用；无 active run 时拒绝 `tools/call` 并返回普通 MCP 错误，不会毒化其他会话或共享连接。
- **150s 慢工具升级（`bridge_poll_result`）**：`agy` 的 MCP 客户端在约 180 秒后会放弃单次请求且不自动重试。当 Host 工具执行超过 `150_000ms`（150 秒）时，Center 返回含 `callId` 的 `STILL RUNNING` 提示，引导模型调用只读的 `bridge_poll_result({ callId })` 等待同一在途调用结果（可再次等待 150 秒窗口）。`bridge_poll_result` 只读结果，不重跑工具，不合成用户消息。
- **图片传递**：
  - 用户图片随当轮 prompt 以原生 ACP `image` 块发送；
  - 工具结果图片由 `/tool-result` 收到后，通过共享回环 `PreInvocation` hook（[`tool-image-hooks.json`](../center-server/antigravity/profile.ts) → `injectSteps[].systemMessage.media`，HMAC 鉴权与显式投递 ACK，按 `conversationId`/`sessionId` 映射表隔离各并发会话）单通道注入给模型，MCP 侧仅返回文本回执（含 `bridge_poll_result` 慢工具升级路径）。这样可绕过 `agy` 对超过约 19 KB 的 MCP 图片块执行磁盘卸载（`[Resource offloaded to file:///...]`）导致隔离环境下模型无 `read_file` 看不到截图的问题；既有在无该 hook 版本创建的会话在首次返回工具图片时会明确报错 `AGY_HISTORY_CHANGED` 提示 `/clear` 一次性重建。
- **ACP 权限与原生工具**：
  - `agy` 运行在 Center 隔离环境中，ACP `session/request_permission` 请求一律自动放行（ACP 客户端自身的 `fs/*` 与 `terminal/*` 请求仍保持拒绝）。
  - 不拦截 `agy` 残留的原生工具（如 `manage_task`、`list_resources`、`read_resource`）；非 bridge 的原生工具调用仅根据 ACP `tool_call` 通知以 `native_tool_start` / `native_tool_end` 在界面展示，不创建 Pi `ToolTask`。

## 模型切换、Steer、停止与问卷

- **模型切换**：模型切换本身（含全局默认模型与单 Bot 模型、在线或离线设备、空会话或非空会话）均直接允许并持久保存。同一 Antigravity 会话内可直接切换到其他 `antigravity-acp/*` 模型（热连接通过 `set_config_option` 实时切换，冷恢复时自动重设 `model` 与 `thought_level`）。若非空会话发生跨服务商切换（非 AGY ↔ AGY），Host 不允许继续原对话，尝试继续对话会明确报错 `AGY_HISTORY_CHANGED`，需先 `/clear` 开启新会话（或切回原服务商模型继续）；仅豁免尚未执行且只含导入 Bot DM 记录的会话（保留原消息，已绑定 AGY 不豁免）。
- **Steer 与 followUp**：Host 侧采用 **Custody-first**（先调用 `/steer`，确认接受后再将 `InboxDoc` 条目落库并推进游标；遇 `409` 则留在 `InboxDoc` 供下一轮自然执行，无需历史 `omit` 改写）。Center 侧采用**双槽（`active` + `steering`）飞行状态机**：同一会话在途最多保持 1 个 `active` prompt 与 1 个重叠 `steering` prompt，其余排队于 `pendingSteers[]` 依次晋升；仅当**全部在途与排队 prompt** 结算后才合并各次 `usage` 并发出一次 `turn_done`。`followUp` 继续排队等待本轮结束。
- **停止（Stop）**：Host 中止本机在途工具 → Center 以错误结束该会话挂起的 MCP 调用 → 向共享 `agy` 服务的目标 `sessionId` 发送 `session/cancel` 等待终态。单会话取消不终止共享服务、不删原生会话、不影响其他并发会话；仅在共享进程本身卡死或退出时才重建进程（已持久化的会话均在下一轮经冷 `session/resume` 恢复）。
- **问卷（`ask_user_question`）**：AGY 会话下的所有问卷场景（含主聊并发与非主聊 DM/群/任务分发）统一通过 `control: { terminate: true }` 结束本轮（主聊仍创建真实 `DurableWait` pending 卡片，非主聊仅展示卡片不阻塞），MCP 向模型返回“问卷已展示，请结束本轮”，Host 经 `ExternalTurnSink` 统一收尾（`finishExternalTerminate`），用户提交的答案作为下一轮输入送入模型。

## Hindsight 记忆隔离与 AGY 会话明确禁用项

- **Hindsight 记忆隔离（禁用 `autoRecall`，保留 `autoRetain` 与显式工具）**：
  - **架构拆分**：[`plugins/hindsight/runtime-hindsight.js`](../plugins/hindsight/runtime-hindsight.js) 将 `beforeRequest` 拆分为两个正交阶段——`trackRequestForRetain`（持久化未完成输入提交并唤醒后台 `autoRetain` outbox pump）与 `injectEphemeralRecall`（仅限无状态轮次查询 `client.recall` / `client.listMentalModels` 并返回临时注入消息）。[`plugins/hindsight/entry.js`](../plugins/hindsight/entry.js) 对 `isAntigravityBot(botId) === true` 强制设置 `autoRecall: false`，在入口与运行时执行双重防线，确保 `beforeRequest` 零 recall/mental-models 网络请求且恒返回 `undefined`。
  - **隔离原因**：无状态 Provider 每轮重建请求，临时 `<hindsight-memory>` / `<hindsight-mental-models>` 块在轮次结束后自动丢弃；而 `agy acp` 在服务端持久维护有状态轨迹，任何注入本轮 prompt 的临时记忆块都会被永久写入会话历史，导致多轮后上下文持续膨胀（permanent context accumulation）并让旧记忆快照长期遮蔽新事实（stale memory shadowing）。
  - **保留能力**：`trackRequestForRetain` 驱动的后台 `autoRetain`、既有记忆 bank（`/clear` 不更换 bank）以及模型按需主动调用的显式记忆工具（`recall` / `reflect` / `retain` / `correct` 等）均保持完整可用。
- **Billion Context**：在 AGY 会话中不激活，不参与上下文准备、摘要或工具声明。
- **Pi 压缩（Compaction）**：关闭 threshold / overflow 自动压缩与手动 `/compact`（输入 `/compact` 提示改用 `/clear`）；原生上下文压缩由 `agy` 自行管理。
- **历史改写与分叉**：禁止编辑或回退已发送消息，禁止 fork 非空 AGY 会话。
- **跨服务商续聊**：允许随时在 AGY 与其他模型服务商之间切换模型；但在非空会话中跨服务商切换后，Host 拒绝继续原对话并报错 `AGY_HISTORY_CHANGED`（需先 `/clear` 或切回原服务商；仅豁免未执行且只含导入 Bot DM 的会话，保留原消息，已绑定 AGY 不豁免）。

## 隔离边界、安装部署与环境变量

### 隔离边界

- **中心单账号、设备侧执行工具**：`agy` 仅在 Center 进程中运行，Host 业务工具仍在已配对设备本机执行。
- **独立 Profile 与凭据隔离**：Center 专用 `--gemini-dir` 默认为 `<CENTER_DATA_ROOT>/antigravity/gemini`，专用工作目录为 `<CENTER_DATA_ROOT>/antigravity/workspace`。严禁指向、挂载或共享宿主机日常 `~/.gemini` 或个人 keyring，不得复制或抽取个人 Google token；Docker 只读挂载宿主机 `agy` 二进制时，仅共享可执行文件本身，账号凭据与会话仍在容器 `/data/antigravity` 内独立登录与持久化。
- **持久化目录**：专用 home 与 `agy` 会话必须位于已有持久数据目录（Docker 为 `/data`，Linux DEB/systemd 为 `/var/lib/pibot-center`）。
- **子进程环境隔离与容器 `init`**：Center 拉起 `agy` 子进程前会剥离 `ANTIGRAVITY_*` 环境变量，并显式注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 关闭 CLI 自动更新。[`compose.yaml`](../compose.yaml) 默认启用 `init: true` 仅负责回收孤儿/僵尸进程。在 Windows 上，`--gemini-dir` 无法隔离系统凭据库（keyring），生产部署建议使用 Linux 容器或独立服务账号。

### 安装与部署方式

官方安装脚本 `https://antigravity.google/cli/install.sh` 仅支持 `--dir`，不支持固定版本参数。不要让容器在每次启动时自动下载或运行未固定版本的在线安装脚本。不会自动修改现有生产部署；请按运行形态手动配置与验证：

#### 方式 1：Center Docker（公开 GHCR 镜像与本地自建镜像统一要求）

公开 GHCR 镜像与本地源码自建镜像（[`Dockerfile`](../Dockerfile)）**均不再内置 `agy`**，也不提供 `INSTALL_AGY` 构建开关，并在容器默认启动时固定 `PIBOT_AGY_BIN=/usr/local/bin/agy` 与 `PIBOT_AGY_AUTO_UPDATE=false`（不会回退 `PATH`、读取 `/data/antigravity/cli` 旧缓存或自动更新，也不会修改宿主机或卷内已有数据）。

- **未挂载或挂载不合规时不阻断启动**：普通 Center 与米家照常启动且不输出启动错误；被动认证状态为未登录，启动/周期目录同步安静跳过且保留既有模型缓存；不会执行非独立只读挂载或不可执行的文件。
- **使用 Antigravity 时明确提示**：未挂载可用只读 `/usr/local/bin/agy` 时，显式登录、验证/发现模型以及已授权的对话运行会返回固定错误码 `AGY_CLI_UNAVAILABLE`（`Center 未挂载可用的 agy。请将宿主机的 agy 只读挂载到 /usr/local/bin/agy 并重建 Center 容器。`）；注销登录、删除服务商与其他模型服务商均不受影响。

需要启用 Antigravity 时，按以下步骤挂载宿主机二进制：

1. **在宿主机准备 Linux 原生二进制**：按宿主机与容器一致的架构查询官方 manifest 核对版本与 SHA-512：
   - `amd64`：`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json`
   - `arm64`：`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json`

   下载 manifest 中的 `cli_linux_*.tar.gz`，用 `sha512sum` 校验一致后解压出 `antigravity` 二进制，以 `0755` 权限安装到宿主机 `/usr/local/bin/agy`（须为普通可执行文件，容器内非 root `node` 用户 UID 1000 须可读可执行；切勿使用非 Linux 二进制或依赖宿主机私有路径的包装脚本；若此前曾用短语法挂载意外在宿主机生成了空目录 `/usr/local/bin/agy`，请先移除该空目录）：

```sh
sudo install -m 0755 /tmp/antigravity /usr/local/bin/agy
test -f /usr/local/bin/agy && test -x /usr/local/bin/agy
AGY_CLI_DISABLE_AUTO_UPDATE=true /usr/local/bin/agy --version
```

2. **叠加 [`compose.host-agy.yaml`](../compose.host-agy.yaml) 启动**：

```sh
docker compose -f compose.yaml -f compose.host-agy.yaml up -d
# 如同时使用自带 Caddy HTTPS：
docker compose -f compose.yaml -f compose.https.yaml -f compose.host-agy.yaml up -d
```

   [`compose.host-agy.yaml`](../compose.host-agy.yaml)（同版本发行页一并提供）使用 Compose v2 长语法 bind mount（`read_only: true`、`bind.create_host_path: false`）将宿主机 `/usr/local/bin/agy` 只读挂载到容器 `/usr/local/bin/agy`：
   - **防缺失建目录与只读校验**：若宿主机 `/usr/local/bin/agy` 不存在，Compose 创建容器即由 Docker 报错退出，不会静默创建空目录；若直接执行 `docker run`，须使用独立只读挂载 `--mount type=bind,source=/usr/local/bin/agy,target=/usr/local/bin/agy,readonly`，否则容器会正常启动但将 Antigravity 标记为不可用；
   - **固定路径、不使用 `/data/antigravity/cli` 缓存**：容器内固定使用 `/usr/local/bin/agy` 并禁用 Center 自动更新，启动与运行期均不会读取、切换或自动删除卷内遗留的 `/data/antigravity/cli` 缓存；
   - **独立凭据边界**：仍只持久化在卷内 `/data/antigravity/gemini`，严禁挂载或共享宿主机 `~/.gemini`；若宿主机文件放在其他绝对路径，只修改 `compose.host-agy.yaml` 的 `volumes[0].source`，保持 `target` 为 `/usr/local/bin/agy`。

##### 既有 Docker 用户迁移、升级与重建容器

- **未使用 Antigravity 的既有用户**：直接沿用 `compose.yaml` 升级即可，无需下载或叠加 `compose.host-agy.yaml`。
- **已启用 Antigravity（原依赖内置 `agy`）的既有用户**：升级镜像前在宿主机按步骤 1 安装已校验的 `/usr/local/bin/agy`，下载同版 `compose.host-agy.yaml` 并叠加 `-f compose.yaml -f compose.host-agy.yaml up -d`（含 Caddy 时补充 `-f compose.https.yaml`；可在部署目录 `.env` 设 `COMPOSE_FILE` 固定组合，注意 `.env` 与 `center.env` 分开）。原 `center-data` 卷、已有会话、隔离 profile 及 `init: true` 均完整保留（**切勿执行 `docker compose down -v`**）。
- **宿主机替换/升级 `/usr/local/bin/agy`**：建议使用 `sudo install -m 0755 <新二进制> /usr/local/bin/agy`（或同目录临时文件原子 `mv`）避免正在运行的二进制被原地改写失败。由于新文件对应新 inode，已运行容器的单文件 bind mount 仍指向旧 inode，且仅运行 `docker compose ... up -d`（配置未变）不会重建容器，**替换宿主机二进制后必须显式重建 `center` 容器**：

```sh
docker compose -f compose.yaml -f compose.host-agy.yaml up -d --force-recreate center
# 如同时使用自带 Caddy HTTPS：
docker compose -f compose.yaml -f compose.https.yaml -f compose.host-agy.yaml up -d --force-recreate center
```

##### 部署与升级验证

以下命令以叠加 `compose.host-agy.yaml` 启用 Antigravity 为例（带 Caddy 时补充 `-f compose.https.yaml`）：

```sh
# 1. 验证 init: true 生效（期望输出 true，且 PID 1 为 docker-init 或 tini 而非 node）
cid="$(docker compose -f compose.yaml -f compose.host-agy.yaml ps -q center)"
docker inspect -f '{{.HostConfig.Init}}' "$cid"
docker compose -f compose.yaml -f compose.host-agy.yaml exec -T center cat /proc/1/comm

# 2. 验证宿主机只读挂载、固定环境变量与二进制一致性
docker inspect -f '{{range .Mounts}}{{if eq .Destination "/usr/local/bin/agy"}}{{.Type}} {{.Source}} -> {{.Destination}} rw={{.RW}}{{end}}{{end}}' "$cid"
docker compose -f compose.yaml -f compose.host-agy.yaml exec -T center printenv PIBOT_AGY_BIN PIBOT_AGY_AUTO_UPDATE
sha256sum /usr/local/bin/agy
docker compose -f compose.yaml -f compose.host-agy.yaml exec -T -u node center sha256sum /usr/local/bin/agy
docker compose -f compose.yaml -f compose.host-agy.yaml exec -T -u node center sh -c 'AGY_CLI_DISABLE_AUTO_UPDATE=true /usr/local/bin/agy --version'
```

预期结果：`HostConfig.Init` 为 `true`；`/proc/1/comm` 为 `docker-init`（或 `tini`）；挂载为 `bind /usr/local/bin/agy -> /usr/local/bin/agy rw=false`；`PIBOT_AGY_BIN` 为 `/usr/local/bin/agy`、`PIBOT_AGY_AUTO_UPDATE` 为 `false`；宿主机与容器内 `sha256sum` 一致且 `node` 用户能正常打印预期版本号；同时确认 `docker inspect` 的挂载列表中不含宿主机 `~/.gemini`。

#### 方式 2：Linux DEB / systemd (`pibot-center.service`) 与源码原生运行

[`center-server/linux/pibot-center.service`](../center-server/linux/pibot-center.service) 的 `PATH` 已包含 `/usr/local/bin`，且通过 `EnvironmentFile=-/etc/pibot-center/center.env` 读取配置、`HOME` 与 `CENTER_DATA_ROOT` 均指向 `/var/lib/pibot-center`。非容器部署不强制启动前检查 `agy`：未启用 Antigravity Provider 时无需安装；启用时将已校验的官方 `agy` 放至 `/usr/local/bin/agy` 即可，无需修改 unit 文件。

在非容器 Linux 环境下，未设置 `PIBOT_AGY_BIN` 时，Center 仍会在空闲 5 分钟后（此后每 6 小时）检查官方新版，校验 SHA-512 并试启动 ACP 成功后空闲切换到 `<CENTER_DATA_ROOT>/antigravity/cli` 下的新版；如需固定由宿主机管理、不再自动更新到 `/var/lib/pibot-center/antigravity/cli`，请在 `/etc/pibot-center/center.env` 显式设置 `PIBOT_AGY_BIN=/usr/local/bin/agy`（或仅设 `PIBOT_AGY_AUTO_UPDATE=false`）并重启 `pibot-center`。

### 环境变量与数据路径

除现有 `CENTER_*` 变量外，提供以下环境变量（配置说明见 [`center.env.example`](../center.env.example)）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PIBOT_AGY_BIN` | Docker 固定 `/usr/local/bin/agy`；非容器默认 `agy` | **Center Docker**：镜像默认启动固定为 `/usr/local/bin/agy`（不回退 `PATH` 或 `/data/antigravity/cli` 缓存），仅在宿主机只读挂载有效文件时生效。**DEB / 源码运行**：可选指定可执行文件名或绝对路径；显式设置后固定该路径并停用自动更新 |
| `PIBOT_AGY_AUTO_UPDATE` | Docker 固定 `false`；非容器 Linux 默认开启 | **Center Docker**：默认启动固定为 `false`，禁用自动更新与 `/data/antigravity/cli` 切换。**DEB / 源码运行**：设为 `false`（或 `0`/`no`/`off`）仅禁用 Center 空闲自动更新，不改变默认二进制路径 |
| `PIBOT_AGY_HOME` | `<CENTER_DATA_ROOT>/antigravity/gemini` | 可选覆盖专用 `--gemini-dir`；严禁设为个人日常 `~/.gemini` |

目录结构（以默认 `CENTER_DATA_ROOT` 为例）：

- Docker 持久目录：`/data/antigravity/gemini`、`/data/antigravity/workspace`
- Linux DEB 持久目录：`/var/lib/pibot-center/antigravity/gemini`、`/var/lib/pibot-center/antigravity/workspace`

> **Center 服务进程网络代理**：`agy` 由 Center 服务进程直接拉起，不会继承其他交互终端的临时代理变量。若网络环境需要代理访问 Google 授权或模型服务，请将代理环境变量（例如 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`）直接写入 Center 的实际服务运行环境（Docker 的 `center.env` / 容器环境，或 Linux systemd 的 `/etc/pibot-center/center.env`）；只有服务进程与有效出口网络代理一致时，Center 的 `validate` 与模型刷新才能正常联通。

## 中心网页登录、既有缓存复用与启用 Provider

1. **自动识别既有登录缓存**：同一系统用户若本机已登录过 `agy`，即便使用全新 `PIBOT_AGY_HOME`，Center 启动及 `GET /api/providers/antigravity-acp/auth-status` 也会自动复用官方 CLI 登录缓存，无需强制 SSH 或重新执行终端登录。不同系统用户或独立容器则需具备各自服务用户可访问的登录缓存。
2. **中心网页授权主流程（手动登录 / 重新授权）**：
   - 在 Center 管理页「服务商与模型」中选择 **Antigravity (Center agy)**；若未检测到可用缓存或需要更换账号/重新授权，直接点击网页登录入口（调用 `POST /api/providers/antigravity-acp/login`）。
   - 在浏览器打开页面提供的 Google 官方授权链接完成同意，将跳转后的**完整回调 URL 或授权码**粘贴到网页表单提交（`POST /api/providers/antigravity-acp/login/:flowId/answer`），即可由 Center 传入 `agy --login` 完成授权；过程中也可随时点击取消（`POST /api/providers/antigravity-acp/login/:flowId/cancel`）。
   - 官方 `agy` CLI 自行掌管凭据与系统共享 keyring，Center Node 仅中转官方授权链接与用户输入、不触碰或复制 token，也不提供从网页清除系统共享 CLI keyring 的入口。
3. **自动更新目录与启用切换**：登录完成（或复用既有缓存）后，模型目录会自动同步并可直接在「服务商与模型」验证/启用；随后在「设备与 Bot」页为全局默认或指定 Bot 选择 `antigravity-acp/<modelId>` 及对应思考强度（`thinkingLevel`）。Gemini 4 Neon 和 Hydrogen 在 AGY 提供 `xhigh` 时使用原生的 Extra 档。
4. **终端命令登录（仅无浏览器环境或排查时备用）**：

   若需以服务用户直接在终端初始化或排查缓存，请以实际运行 Center 的服务用户执行（切勿用 `root` 写入持久目录导致服务用户无权读取）：

   - **Docker（服务用户 `node`）**：

```sh
docker compose exec -it -u node center agy acp --gemini-dir /data/antigravity/gemini --login
```

   - **Linux DEB / systemd（服务用户 `pibot-center`）**：

```sh
sudo -u pibot-center HOME=/var/lib/pibot-center \
  agy acp --gemini-dir /var/lib/pibot-center/antigravity/gemini --login
```

   若配置了自定义 `PIBOT_AGY_HOME`，将 `--gemini-dir` 替换为对应路径，并确保目录归属服务用户（权限 `0700`）。

## 验证与版本说明

- **自动化回归测试**：`npm test` 覆盖 Host（`ExternalTurnSink`、Custody-first steer 与 `runExternalTurn`）、Center（共享 `SessionRouter`、`AntigravityDialect`、双槽 steer 飞行状态机、共享 `PreInvocation` 工具图片通道与 150s `bridge_poll_result`）以及 Hindsight 记忆隔离（[`web/test/antigravity-hindsight-isolation.test.mjs`](../web/test/antigravity-hindsight-isolation.test.mjs)），包括原生整轮工具调用、同会话 AGY 模型切换、跨服务商拦截、停止取消、问卷 `control.terminate` 以及旧会话升级 `/clear`。
- **Center Web-Auth 授权链路验证**：[`scripts/verify-antigravity-auth.mjs`](../scripts/verify-antigravity-auth.mjs) 使用真实 `openCenterServer` 与真实 `agy`，验证已有缓存识别（`/auth-status`）、获取官方 Google `auth_url`、无效授权码边界拒绝、取消登录以及既有缓存与目录保持可用：

```sh
node scripts/verify-antigravity-auth.mjs
```

  脚本拒绝指向日常 `~/.gemini`，且永不删除外部 `PIBOT_AGY_HOME`。
- **固定版本与运行特性**：此前在 **`agy 1.5.12`** 上实测确认 `session/resume` 零历史帧重放（恢复后需重设 `model`/`thought_level`）、`PreInvocation` 工具图片通道对大于 100 KB 的截图在当轮与冷恢复后均可稳定读取、轮中 steer 由最后结算的 prompt 统一收尾、`session/cancel` 快速到达终态且不破坏会话，以及 MCP 客户端在 180 秒放弃且不自动重试（对应 150 秒升级到只读 `bridge_poll_result`）。
