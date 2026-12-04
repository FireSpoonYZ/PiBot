# Google Workspace 与 Bot 浏览器

Google Workspace 现在由 Center 连接 **Google 官方 MCP**。在 Center 授权一次后，已有和以后新建的 Bot 都可以使用已就绪的服务，无需逐 Bot 安装或登录。Google 刷新令牌留在 Center，不发送给 Host。Bot 浏览器是独立能力：它的标签页、登录状态和浏览器资料由各 Bot 所在的 Host 管理，不会授予 Google MCP 权限。

## 聊天内 AI 引导配置（默认 3 次人工确认）

在与任意 Bot（包含专职「邮件与日程管家」）的前台聊天中说明需要连接或重连 Google 账号时，Bot 会调用 `google_setup`（`show` / `start`）弹出交互式配置卡片（后台邮件、日程、Webhook 与定时轮次禁止调用此工具）。整个过程只需用户完成 **3 次人工确认**：

1. **手动登录 Google 并准备项目与 API**：在桌面端（Windows / macOS / Linux）私密引导窗口或系统浏览器中由本人登录 Google，创建或选择 Google Cloud 项目，并一次性启用 `gmailmcp.googleapis.com`、`calendarmcp.googleapis.com`、`drivemcp.googleapis.com`、`docsmcp.googleapis.com`、`sheetsmcp.googleapis.com`、对应基础 API 与 `people.googleapis.com`（启用 API 不会授权访问个人数据）。首次使用该项目的 Google Auth Platform 时，按指引完成应用信息与受众设置。
2. **核对预填项并手动点击「创建」客户端**：在桌面端私密引导窗口打开创建页后，引导脚本会自动选择 **Web application**、勾选 **Use this client for an AI-powered agent**、填写名称 `PiBot Center` 与 Center 的 HTTPS 回调地址（`/api/oauth/google/callback`），**绝不自动点击「创建」**。由用户核对并手动点击 **创建（Create）** 后，弹出「已创建 OAuth 客户端」对话框时会自动点击一次下载 JSON 并直接导入 Center，凭据不会进入聊天、Bot 工具或日志。在移动端、远程网页端，或 Google 拒绝嵌入式登录时，卡片会平滑切换为系统浏览器链接、一键复制回调地址与内置私密表单，保证最低支持端也能完成全部操作。
3. **在系统浏览器完成账号授权**：在卡片内启动系统浏览器 OAuth 登录并确认所需服务。授权完成后，Host 通过 Center 实时状态核验所有已选服务均已就绪后才会将引导标记为完成，绝不采信纯文本回复。若原有 OAuth 客户端未勾选 **Use this client for an AI-powered agent**，Center 探活会返回 `invalid-client`，并提示通过新建客户端替换导入后重新授权。

## 备用方式：在 Center `/google` 配置一次

也可以随时用所有者账号直接打开 **中心管理 → Google → OAuth 客户端**（`/google`），按清单手动完成一次配置。不需要选择 Bot；Center 不会代办建项、创建客户端或下载密钥。

1. 选择要授权的服务：**Gmail、Calendar、Drive·Docs·Sheets、联系人**。账号识别始终需要授权；只有选中联系人时才申请 People 权限。
2. 在同一个 Google Cloud 项目中打开 **API 启用页**，启用 `gmailmcp.googleapis.com`、`calendarmcp.googleapis.com`、`drivemcp.googleapis.com`、`docsmcp.googleapis.com`、`sheetsmcp.googleapis.com`、对应的基础 API 及 `people.googleapis.com`。启用 API 不会授权访问个人数据。
3. 在 Google Auth Platform 配置应用信息和受众，创建 **Web application** OAuth 客户端。在 Authorized redirect URIs 原样登记 Center 页面显示的 HTTPS 回调地址（路径为 `/api/oauth/google/callback`），并勾选 **Use this client for an AI-powered agent**。
4. 在 Center 私密表单上传 Web OAuth JSON，或填写 Client ID 和 Client Secret。不要将凭据文件、Client Secret、验证码、OAuth 回调 URL 或令牌交给 Bot，也不要粘贴到聊天。
5. 在**系统浏览器**登录 Google 并核对授权，回到 Center 的 **账号与授权** 页点击 **检查**。账号「已连接」不代表每个服务均已就绪：该页分别显示缺少权限、API 未启用、客户端未启用 AI-powered agent（`invalid-client`）及 Workspace 管理员限制。

只有一个符合请求的账号时可直接使用；有多个且请求未指定时，从本次请求允许的候选中选择账号，不会修改 Bot 的默认配置。Google 对某项操作要求审批时，聊天卡会显示**实际账号、产品、工具和官方选项**。请核对后直接在当前卡片中选择，或取消操作；历史审批卡只读。

**授权过期与显式断开**：Google 返回 `invalid_grant`（如测试模式 7 天过期、改密或会话策略变更）时，Center 会将该账号标为「需重连」，暂停其规则与管家轮询并取消尚未发出的待投递事件，但**保留规则与主动管家配置**（不调用远端撤权）；同一 Google 账号重新授权并满足对应服务权限后自动恢复，且仅推进该重连账号自身的监听起点，不影响同管家下其他正常账号。重连已有账号时须使用同一 Google 账号主体（切换为其他账号会被拒绝落库，且不会误撤其他已连账号授权）。仅主动点击**断开账号**才会从 Center 删除此账号、规则、事件和轮询状态并尝试在 Google 撤权；其他账号不受影响，本机已有聊天记录不会自动清除。

## 邮件与日历规则

Gmail 每 30 分钟按批检查，Calendar 每 15 分钟检查。触发规则只决定哪些事件会交给指定 Bot，不是逐 Bot 授权。Gmail 新规则不支持发件人条件；带此条件的旧规则已暂停。在规则列表选择 **清除旧发件人条件并编辑**，保存后再按需启用。Calendar 提前分钟数可设为 **0**（会议开始时）。

主动邮箱与日程管家可绑定独立 Bot 或已有 Bot；后台可读取并在原邮件线程创建回复草稿，不会自动发送。

- **邮件与日历覆盖边界**：Gmail 每轮固定读取最新最多 100 个活跃会话（两页）并缓存已完整展开的长会话指纹；单轮超限或展开异常时会如实标记 `PARTIAL_COVERAGE`，并在后续轮次自然消化积压。主动管家单批最多摘要 20 个会话，超出时在批次指令中提示溢出数量供按需搜索，不自动拆批续投。Calendar 提醒**仅针对带具体开始时间的日程（`start.dateTime`），不对全天日程（如节假日、生日、休假）发提醒**；延迟提醒在触发前会做一次 `get_event` 复核以抑制已取消、本人已拒绝或已改期的日程（遇限流或网络异常时不循环重试，改标 `unverified: true` 提示 Bot 先核实再提醒）。
- **幂等与数据留存边界**：Center 事件表按 `(rule_id, event_key)` / `event_key` 去重、Host 按 `requestId` 去重以防止重试重复触发对话，但不等同于跨外部系统的端到端 Exactly-Once。Center 事件表仅保存 `messageId`、`threadId`、`eventId` 等引用标识（不含邮件正文、主题或日程详情），并在 7 天后执行 SQL `DELETE`；Host 对 Google 调用与可信规则轮次标记隐私边界，阻止其自动进入 Bot 学习、Hindsight 或跨 Bot 技能共享。在自托管架构下，Center 的 SQL 删除与隐私标记不代表本次对话不经过所选第三方模型，也不等同于 SQLite WAL 未覆写页、外部数据库备份、Host 本地历史聊天或模型服务商侧副本已被物理擦除。

## 操作同一张网页

- 在目标 Bot 的聊天菜单中打开 **Bot 浏览器**。手机查看桌面 Bot 时，网页仍在桌面 Host 运行，不需要在手机重新打开地址。
- 普通页面可以点击、滚动、输入；Bot 可以继续操作同一张网页。用 **切换到本机操作** 切换输入设备，原设备转为只读。
- 登录、MFA、条款和敏感凭据步骤由本人完成。受保护的页面不能由 Bot 读取或操作。结束接管时点击 **交还给 Bot**；断连后可选择 **继续接管**。如需在系统浏览器继续，须重新填写页面表单。
- Bot 的条件等待须满足指定的元素、可见文本、完整 URL 和加载状态等条件，超时返回失败。支持 `load` 和 `domcontentloaded`，不支持 `networkidle`。桌面网页弹出的标签与手动创建的标签共用每 Bot 上限。

按[中心部署指南](center-linux-deployment.md)保留并备份原数据卷和配套加密密钥。只重建容器不需要所有 Bot 重新登录；丢失卷或密钥后不能仅凭镜像恢复授权。
