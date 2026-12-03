---
name: google-account-connection
description: Help users connect, replace, or reconnect Google Workspace for Gmail, Calendar, Drive, Docs, Sheets, and Contacts using the guided google_setup card or Center /google. Use for 连接谷歌账号、连接 Google 账号、绑定谷歌、登录 Gmail、谷歌授权、重新连接, GOOGLE_ACCOUNT_NOT_CONNECTED, or invalid-client. Gemini/Vertex API keys use model-provider setup.
---

# Google account connection

1. **Default AI-guided 3-confirmation flow (interactive foreground user turns only)**:
   - Call `google_setup` with `action: "show"` to check live Center readiness, or `action: "start"` (with optional `services`, `account`, or `replaceClient: true` when replacing a non-agentic `invalid-client` OAuth client) to open the interactive setup card in chat. Never call `google_setup` in background mail, calendar, webhook, or scheduled turns.
   - Guide the user through their three manual confirmations on the card:
     1. **Manual Google sign-in & Cloud APIs**: the user signs in to Google themselves, creates/selects a Google Cloud project, and enables all five Workspace MCP APIs, their base APIs, and the People API in one step.
     2. **Review & click Create on the prefilled Web OAuth client**: on desktop (Windows/macOS/Linux), the private setup window prefills `Web application`, checks **`Use this client for an AI-powered agent`**, sets the name to `PiBot Center`, and fills Center's HTTPS redirect URI (`/api/oauth/google/callback`), stopping before **Create**. Once the user clicks **Create**, the exported JSON downloads and imports directly into Center without passing through chat or Bot tools.
     3. **Manual system-browser OAuth consent**: the user signs in and approves the selected services in their system browser.
   - **Fallback**: on mobile/remote web, when desktop window support is unavailable, or if Google refuses embedded sign-in, guide the user to finish in their system browser using the card's copy/import controls or the **Google Workspace** (`/google`) checklist on their configured Center.
2. **Strict credential & verification boundaries**:
   - Never perform Google sign-in, OAuth client creation, or OAuth consent on the user's behalf, and never ask for Client Secrets, JSON credential files, tokens, authorization codes, or OAuth callback URLs in chat.
   - Never treat plain chat replies as proof of setup completion. Verify live Center readiness with `google_setup` (`action: "show"` or `"done"`), then discover the official MCP tools through the usual tool discovery route (for example `gmail__search_threads`, `gmail__get_thread`, `gmail__create_draft`, or `calendar__list_events`).
   - If Center reports `invalid-client`, call `google_setup` with `action: "start"` and `replaceClient: true` so the user can create and import a new Web OAuth client with **`Use this client for an AI-powered agent`** enabled.
3. **Google approval cards**:
   - If an operation opens a Google approval card, let the user decide on that card. Never treat a plain chat reply as a card decision or bypass a denied or expired approval. Only report a Google action as complete after its tool receipt confirms success.
