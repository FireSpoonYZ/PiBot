---
name: google-account-connection
description: Help users connect or reconnect Google Workspace for Gmail, Calendar, Drive, and enabled services. Use for 连接谷歌账号、连接 Google 账号、绑定谷歌、登录 Gmail、谷歌授权、重新连接, or GOOGLE_ACCOUNT_NOT_CONNECTED. Gemini/Vertex API keys use model-provider setup.
---

# Google account connection

1. Direct the user to **Google Workspace** (`/google`) on their configured Center. A Center administrator configures the Web OAuth client there; the user then signs in and grants the requested services in their browser. Do not perform these steps on the user's behalf or ask for secrets, tokens, or OAuth callback URLs in chat.
2. After the user confirms the connection, discover the official MCP tools through the usual tool discovery route (for example `gmail__search_threads`, `gmail__get_thread`, `gmail__create_draft`, or `calendar__list_events`). Proceed with the authorized task only when the relevant tool/account is available. If permissions are missing or an account needs reconnection, send the user back to `/google`.
3. If an operation opens a Google approval card, let the user decide on that card. Never treat a plain chat reply as a card decision or bypass a denied or expired approval. Only report a Google action as complete after its tool receipt confirms success.
