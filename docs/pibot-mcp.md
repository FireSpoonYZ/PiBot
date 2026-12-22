# PiBot 内置操作与远程 MCP

Bot 可通过 `tool_search` 按需加载内置管理工具。Center 可以把同一套操作通过 HTTPS `/mcp` 提供给 Gemini Apps 等 MCP 客户端。远程 OAuth MCP **默认关闭**（`CENTER_MCP_ENABLED=false`），仅在显式设置 `CENTER_MCP_ENABLED=true`（仅接受字面量 `true`）并提供有效客户端配置后才会开放。即使已有客户端配置文件，未显式开启时也不会读取该文件，`/mcp`、`/oauth/mcp/*` 与 `/.well-known/oauth-*` 均返回 404（不会回落到管理页 HTML）；开启但缺少有效客户端配置，或 `CENTER_MCP_ENABLED` 为非法值时，Center 会拒绝启动以避免暴露空入口。Center 内置 Bot 工具与既有上游 MCP/OAuth 不受此开关影响。**不使用配对 token、`pboauth_` 或管理员 Cookie 连接 MCP。**

## 登记客户端

1. 让 MCP 客户端能访问 Center 的公网 HTTPS 地址，使用其信任的证书；反向代理同时转发 `/mcp`、`/.well-known/oauth-*` 与 `/oauth/mcp/*`。不要在这些路径记录认证头、表单或回执正文。
2. 在服务器上创建只有所有者与 Center 服务可读的 JSON 文件（下例为占位值，密钥应独立随机生成）。同时设置 `CENTER_MCP_ENABLED=true` 与 `CENTER_MCP_CLIENTS_FILE`（服务看到的绝对路径）后重启。容器部署可在 `center` 的 `volumes` 增加 `./center-mcp-clients.json:/run/secrets/pibot-mcp-clients.json:ro`，配置为容器内路径。不要把该文件提交到 Git。
3. 将 `https://你的中心/mcp` 添加到 MCP 客户端。对于 [Gemini Apps 的自定义应用](https://support.google.com/gemini/answer/17209137)，使用网页版添加，并按 [手动客户端注册方式](https://developers.google.com/connected-apps/mcp/dev-mode/usage) 填入客户端 ID 和密钥。以客户端显示的实际回调地址为准，必须逐字匹配配置；不支持动态注册。跳转到 Center 后由所有者登录并确认同意。
4. 如需撤销单次授权，可由客户端向 OAuth 撤销端点撤销；管理员移除客户端配置并重启可撤销该客户端（若要完全关闭远程 MCP，将 `CENTER_MCP_ENABLED` 设为 `false` 或移除该项后重启即可）。当前 access token 和 refresh token 状态在内存中，**Center 重启后客户端需重新授权**。

```json
[
  {
    "clientId": "gemini-personal",
    "clientSecret": "REPLACE_WITH_AN_INDEPENDENT_RANDOM_SECRET",
    "redirectUris": ["https://client.example.com/oauth/callback"],
    "scopes": ["pibot:messages:read", "pibot:messages:write"],
    "botTargets": [{ "deviceId": "your-device-id", "botId": "your-bot-id" }]
  }
]
```

权限按业务分组（`bots`、`capabilities`、`collaboration`、`automation`、`center`、`messages`、`files`、`file-policy`、`phone`、`express`、`location`、`amap`、`taxi`、`mijia`），按需分别授予 `read` / `write`，只读组没有 `write`；写权限不隐含读权限。**除 `messages` 限定到 `botTargets` 外，管理类 scope 可能影响整个 Center**（例如更改全局配置、提交自动化、向真实群发信）。只需聊天时，只授予 `messages` 权限。管理类写权限可以修改日程、群聊和自动化指令；这些普通 Bot 任务仍可使用该 Bot 已有的工具，不受外部问答的隔离规则保护。只向受信任的客户端开放对应的管理权限。用户确认、配对、信任证书、密钥和连接授权不在操作目录。安装或更新未经审核的可执行能力、全局启用能力包仍由所有者操作；已全局启用的能力可按 Bot 开关。

## 云端连接器

先由本人在「中心管理 → 连接器」配置。普通 Bot 通过 `tool_search` 使用启用的工具；外部 MCP 还必须取得独立 OAuth 授权，不沿用设备凭据。授权覆盖当前中心共享的资源，不限于 `botTargets`。停用后 Center 拒绝新调用；客户端刷新工具列表后可见变化。不要把 Key、登录二维码或授权信息粘贴到对话中。

| OAuth scope | 能力与前提 |
| --- | --- |
| `pibot:amap:read`、`pibot:amap:write` | [高德地图](amap.md)查询、生成个人地图。使用手机位置时另授 `pibot:location:read`，保留坐标系和精度。 |
| `pibot:taxi:read`、`pibot:taxi:write` | [高德打车](amap.md)查询及交易请求。地图和打车共用一个 Web 服务 Key、独立启停，关闭一方不影响另一方状态。启用打车会同时加载 Bot 指引和工具；正式下单、取消须由中心所有者本人确认（PiBot 前台主对话内直接显示确认卡，外部 MCP 需中心已配置公开地址后返回本中心 `/ride/<proposalId>` 精确审批链接由本人登录核对；若取消产生费用须再次确认），不同会话与外部授权彼此隔离，不能由工具代签。 |
| `pibot:mijia:read`、`pibot:mijia:write` | [米家](mijia.md)家庭、设备和状态查询，或设备控制。独立运行环境获取与本人扫码授权相互独立；支持跨家庭精确选择明确共享的设备（合计最多 256 台），空选择不共享，只读或不可安全控制的设备不可写入。 |

## 共享手机应用

- 先由手机用户在[本机设置](../mobile/README.md#手机应用共享)按组开启。Bot 通过 `tool_search` 查找 `phone_` 工具，沿用调用端设备认证、中心管理授权及活跃 Bot 校验。目标 Android Host 可没有 Bot，不进行第二次推理。Center 只通过已有 `/v1/link` 中继调用声明 `X-PiBot-Phone-Apps: 2` 的手机；反向代理需保留此请求头。协议不匹配时不会投递，需同时更新 Center 和手机。
- 外部客户端须单独申请 `pibot:phone:read`（发现设备及查询）或 `pibot:phone:write`（创建笔记、新建/改名/删除日程）。范围覆盖本中心所有已开启对应功能的手机，并不由 `botTargets` 限制。写不含读；`messages`、`center` 或其他旧 scope 不授予手机工具。通过 `dispatch_send_bot_message` 触发的隔离问答仍不能调用工具。
- 负一屏包裹列表和快递公司查询仍属 `pibot:phone:read`；按件详情（含上游明确返回的取件码）另需 `pibot:express:read`，试用的增删追踪需 `pibot:express:write`。删除追踪不会取消寄件。`phone_location_current` 另需 `pibot:location:read` 和手机独立位置授权，返回 WGS84，不保证锁屏、后台一定可用。旧手机权限不含这些新增范围。
- 先用 `phone_apps_list` 查看每台手机的 `deviceId`、在线状态和实际可用工具。只有一台登记的 Android 设备时可省略目标；多台时必须指定 `deviceId`，包括其他手机暂时离线的情况。指定设备不可用时不改投。日程查询及创建使用带时区的时间，例如 `2026-12-20T14:00:00+08:00`。改名和删除使用同一手机 `phone_calendar_query` 返回的 `eventId`。
- 写操作须提供唯一、稳定的 `requestId`。Center 自动附带本次调用的截止时间，不是工具参数。手机在系统冻结后收到的过期写入不会补做；请保持手机和 Center 的系统时间同步。已交给应用的操作无法保证撤回。手机最多保存 256 条本地防重记录，按绑定和调用者区分，记录请求摘要和最小回执，不保存请求正文。同一请求与参数复用回执，参数不同返回 `REQUEST_CONFLICT`。超时、断线或 `PHONE_WRITE_UNCONFIRMED` 不能判定写入失败，先查看原应用，**不要换 ID、换设备或盲目重发**。清除数据、重新绑定或淘汰旧记录后不保证防重。

## 定时任务（`automation_schedule_*`）

- 读操作（`automation_schedule_list`、`automation_schedule_get`）需要 `pibot:automation:read`，写操作（`automation_schedule_create`、`automation_schedule_update`、`automation_schedule_set_enabled`、`automation_schedule_delete`）需要 `pibot:automation:write`；写不含读，外部 OAuth 调用须显式指定 `deviceId` 与 `botId`。不暴露交互式系统权限申请（`requestExactAlarm`）。专职 Google Bot 不授予 `schedule_task`，不放宽权限。
- Center MCP `automation_schedule_*` 与 Bot 内置工具 `schedule_task` 复用同一契约 schema、参数校验、严格 `revision` CAS 与 Host 回执：
  - `once`：`time`（`HH:mm`）加可选 `date`（`YYYY-MM-DD`，按目标 Host 时区计算，已过时刻拒绝；`update` 支持 `date: null` 清除指定日期），单次任务到点触发或跳过即删除。
  - `daily` / `weekly` / `monthly` / `statutoryWorkday` / `statutoryHoliday`：接受 `time` 或 `times`（1..24 个唯一 `HH:mm`），二者互斥。
  - `cron`：接受标准五段 `cron`（1..256 字符，支持数字、`* , - /` 和英文月、星期的三字母缩写，例如 `0 8-20/4 * * *` 表示每天 08:00、12:00、16:00、20:00），不传 `time`/`times`；可选 `calendarFilter`（`all`、`statutoryWorkday` 或 `statutoryHoliday`，仅 `cron` 可用）。**注意：`cron` 按固定日历字段匹配，不代表“每隔任意时长”**；固定时长请使用 `interval`，切勿用 shell（`bash`/`sleep`/`crontab`/轮询）替代排程。
  - `interval`：接受 `intervalMinutes`（整数 `1..525600`），不传 `time`/`times`，从创建或间隔变更起按固定时长触发。
- 通用可选参数与回执：`delivery` 支持 `always`（默认）、`onChange`（无事仅回精确 `(pass)`）、`silent`（成功后台不展示，失败或待确认不隐藏）；`missedPolicy` 支持 `skip`（默认，离线错过不补）或 `once`（开启状态下离线错过并在恢复在线后补一次，未开启的任务不补）；`alarmMode`（`alarmClock` 默认 / `exact`）与 `vibrate` 保持独立，Android 完成震动仅在 `delivery: "always"` 时生效。`update` 在传入新字段时即校验格式，最终合并验证由目标 Host 完成。`create` / `update` / `set_enabled` / `get` 成功回执保留 `task.nextRunAt` 并提供 `task.nextRuns` 数组（前 5 次预览，单次为 1 项，禁用为空数组）；内部字段 `cronFields` 与 `intervalAnchorAt` 既不接受输入也不对外公开。

## 发消息和取回复

1. 先用 `dispatch_list_targets` 查看本客户端获准的 Bot。调用 `dispatch_send_bot_message` 时指定已授权的 `deviceId`、`botId`、`message` 和稳定的 `requestId`。回执表示已受理；Host 离线时等待上线，不会由 Center 代跑模型。
2. 用相同的目标和 `requestId` 调用 `dispatch_get_bot_message`。只有执行成功才返回该请求的答复；同一客户端重试同一请求不会生成第二次执行。外部请求使用独立会话，只复用目标 Bot 的模型选择和角色资料，不读取它的私聊、SOUL 或记忆，也不运行它的工具。
3. Bot 本身在对话中仍用 `send_to` 发送 DM 或群消息，保留发送 Bot 的身份和原始回复关系；MCP 不冒充该 Bot。

开发时在 [操作契约](../center-contract/operations/index.js) 注册名称和 schema，在 [Center 操作服务](../center-server/operations/index.js) 提供实现。不要把 owner 路由或 Host RPC 整体暴露为通用工具。详见 [AGENTS.md](../AGENTS.md#内置能力与授权)。
