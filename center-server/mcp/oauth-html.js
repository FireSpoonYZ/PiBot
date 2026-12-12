export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function setNoStoreHeaders(reply) {
  reply
    .header('Cache-Control', 'no-store')
    .header('Pragma', 'no-cache')
    .header('Referrer-Policy', 'no-referrer')
    .header('X-Content-Type-Options', 'nosniff');
}

export function setHtmlSecurityHeaders(reply, { formAction = "'none'" } = {}) {
  setNoStoreHeaders(reply);
  reply
    .header('X-Frame-Options', 'DENY')
    .header(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action ${formAction}`,
    )
    .type('text/html; charset=utf-8');
}

function pageShell(title, bodyHtml) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · PiBot Center</title>
<style>
  :root {
    color-scheme: light;
    --ground: #FBFCFE; --surface-1: #F3F6FA;
    --ink-primary: #192233; --ink-secondary: #45536A;
    --signal-primary: #245AD6; --signal-primary-ink: #FFFFFF;
    --state-attention-ink: #733E0C; --state-attention-soft: rgba(146, 77, 11, .1);
    --state-danger: #B3293D;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --ground: #12151B; --surface-1: #1C212B;
      --ink-primary: #EDF2FB; --ink-secondary: #C4CDDE;
      --signal-primary: #93B6FF; --signal-primary-ink: #0D1D40;
      --state-attention-ink: #FFDBA8; --state-attention-soft: rgba(240, 188, 114, .1);
      --state-danger: #FF929A;
    }
  }
  body {
    margin: 0; padding: 32px 16px; background: var(--ground); color: var(--ink-primary);
    font: 1rem/1.6 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif;
    overflow-wrap: anywhere;
  }
  main { max-width: 38rem; margin: 0 auto; }
  h1, h2 { font-weight: 600; line-height: 1.4; }
  h1 { margin: 8px 0 24px; font-size: 1.5rem; }
  h2 { margin: 24px 0 8px; font-size: 1.125rem; }
  h1 span { display: block; margin-top: 4px; font-size: 1rem; font-weight: 500; }
  h2 span, .muted, dt { color: var(--ink-secondary); font-size: .875rem; font-weight: 400; }
  p { margin: 8px 0; }
  .error { color: var(--state-danger); }
  .notice { margin: 24px 0; background: var(--state-attention-soft); color: var(--state-attention-ink); padding: 12px 16px; border-radius: 12px; }
  .notice p { margin: 4px 0 0; font-size: .9375rem; }
  dl { margin: 0; }
  dt { margin-top: 12px; }
  dd { margin: 4px 0 0; }
  ul { margin: 0; padding-left: 20px; }
  li { margin: 4px 0; }
  dd, li { font: .9375rem/1.6 ui-monospace, Consolas, monospace; }
  .actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 24px; }
  button, a {
    box-sizing: border-box; min-height: 44px; min-width: 0; max-width: 100%; padding: 10px 16px;
    border: 1px solid transparent; border-radius: 10px; background: var(--surface-1); color: var(--ink-primary);
    font: inherit; font-size: .9375rem; font-weight: 600; cursor: pointer; text-align: center; text-decoration: none;
    white-space: normal; overflow-wrap: anywhere;
  }
  .actions span { display: inline-block; max-width: 100%; }
  .primary { background: var(--signal-primary); color: var(--signal-primary-ink); }
  button:focus-visible, a:focus-visible { outline: 2px solid var(--signal-primary); outline-offset: 2px; }
  @media (hover: hover) { button:hover, a:hover { text-decoration: underline; } }
  @media (max-width: 32rem) { .actions { flex-direction: column; } }
</style>
</head>
<body>
<main>
<div class="muted" lang="en">PiBot Center · MCP OAuth</div>
${bodyHtml}
</main>
</body>
</html>`;
}

export function renderConsentPage({
  authorizePath,
  clientId,
  redirectUri,
  resource,
  scopes,
  botTargets,
  consentId,
  csrfToken,
}) {
  const scopeItems = scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join('');
  const botTargetSection = botTargets.length > 0
    ? `<ul>${botTargets.map((target) => `<li>设备 Device: <bdi>${escapeHtml(target.deviceId)}</bdi> / Bot: <bdi>${escapeHtml(target.botId)}</bdi></li>`).join('')}</ul>`
    : '<p class="muted">此客户端未配置分派目标。<span lang="en">No dispatch Bots configured for this client.</span></p>';

  const body = `
<h1>授权 MCP 访问<span lang="en">Authorize MCP OAuth Access</span></h1>
<dl>
  <dt>请求访问的客户端 · <span lang="en">Client ID</span></dt>
  <dd>${escapeHtml(clientId)}</dd>
  <dt>受保护的资源 · <span lang="en">Protected Resource</span></dt>
  <dd>${escapeHtml(resource)}</dd>
  <dt>回调地址 · <span lang="en">Redirect URI</span></dt>
  <dd>${escapeHtml(redirectUri)}</dd>
</dl>
<div class="notice">
  <strong>授权范围覆盖整个中心。</strong>请先核对客户端、回调地址和下列权限。
  <p lang="en"><strong>Center-wide scope:</strong> Approval grants the permissions below across this Center. Check the client and redirect URI before approving.</p>
</div>
<h2>申请的权限 <span lang="en">Requested scopes</span></h2>
<ul>${scopeItems}</ul>
<h2>已配置的分派目标 <span lang="en">Configured dispatch Bots</span></h2>
${botTargetSection}
<p class="muted">短期访问令牌仅保存在服务器内存中。中心重启后需要重新授权。</p>
<p class="muted" lang="en">Access tokens are short-lived and stored in server memory. Restarting Center requires re-authorization.</p>
<form method="POST" action="${escapeHtml(authorizePath)}">
  <input type="hidden" name="consent_id" value="${escapeHtml(consentId)}">
  <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
  <div class="actions">
    <button type="submit" name="decision" value="approve" class="primary">批准访问 <span lang="en">Approve Access</span></button>
    <button type="submit" name="decision" value="deny">拒绝 <span lang="en">Deny</span></button>
  </div>
</form>`;

  return pageShell('Authorize MCP OAuth Access', body);
}

export function renderLoginRequiredPage({ clientId, continueHref }) {
  const body = `
<h1>请以中心所有者身份登录<span lang="en">Owner Sign-In Required</span></h1>
<dl>
  <dt>请求访问的客户端 · <span lang="en">Client ID</span></dt>
  <dd>${escapeHtml(clientId)}</dd>
</dl>
<p>在新标签页登录后，回到本页审核授权。Bearer 令牌和设备凭据不能替代所有者登录。</p>
<p class="muted" lang="en">Sign in as the Center owner in the new tab, then return here to review access. Bearer tokens and device credentials are not accepted.</p>
<div class="actions">
  <a class="primary" href="/" target="_blank" rel="noopener noreferrer">打开中心登录页 <span lang="en">Open Center Sign-In</span></a>
  <a href="${escapeHtml(continueHref)}">继续审核 <span lang="en">Continue to Consent</span></a>
</div>`;

  return pageShell('Owner Sign-In Required', body);
}

export function renderErrorPage({ title, message }) {
  const body = `
<h1 class="error">授权未完成<span lang="en">${escapeHtml(title)}</span></h1>
<p lang="en">${escapeHtml(message)}</p>
<p class="muted">请根据以上提示处理后，返回客户端重新发起授权。</p>
<p class="muted" lang="en">Resolve the issue above, then restart authorization from the client.</p>`;

  return pageShell(title, body);
}
