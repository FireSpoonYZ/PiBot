import { useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { googleEnableApisUrl, googleOAuthClientsUrl } from '../../../center-contract/google-workspace.js';
import {
  canonicalChoices,
  GOOGLE_CLOUD_AUTH_OVERVIEW_URL,
  GOOGLE_CLOUD_CREATE_PROJECT_URL,
  GOOGLE_SERVICE_CHOICES,
  googleChoiceLabel,
  googleInvalidClientGuidance,
} from '../center-admin/googleHelpers';
import { CaNotice, CopyButton } from '../center-admin/primitives';
import { openExternalUrl } from '../center-admin/openExternalUrl';
import type { CenterApi } from '../center-admin/transport';
import type { GoogleClientStatus, GoogleServiceChoice, GoogleStatusResponse } from '../center-admin/types';
import { Button } from '../components/ui';
import { useText } from '../ui';
import { GoogleClientConfigForm } from './GoogleClientConfigForm';

export interface GoogleSetupWizardProps {
  configure: CenterApi['configureGoogle'];
  client: GoogleClientStatus;
  clientInvalid: boolean;
  authorizing: boolean;
  onConfigured: (status: GoogleStatusResponse) => void;
  onConnect: (choices: GoogleServiceChoice[]) => void;
  onOpenExternalUrl?: (url: string) => void | Promise<unknown>;
}

export function GoogleSetupWizard({
  configure,
  client,
  clientInvalid,
  authorizing,
  onConfigured,
  onConnect,
  onOpenExternalUrl,
}: GoogleSetupWizardProps) {
  const t = useText();
  const [choices, setChoices] = useState<GoogleServiceChoice[]>(['gmail', 'calendar']);
  const redirectUri = client.redirectUri?.startsWith('https://') ? client.redirectUri : undefined;
  const enableApisUrl = googleEnableApisUrl(GOOGLE_SERVICE_CHOICES, client.projectId);
  const createClientUrl = googleOAuthClientsUrl(client.projectId);
  const hasInvalidClient = Boolean(
    clientInvalid ||
      client.status === 'invalid' ||
      client.invalid ||
      client.clientKey === 'gone',
  );

  const clientReady = client.configured && !hasInvalidClient;

  const cloudLink = (url: string, label: string) => (
    <a
      className="ca-oauth-inline-link"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={event => {
        event.preventDefault();
        void openExternalUrl(url, onOpenExternalUrl);
      }}
    >
      {label}
    </a>
  );

  return (
    <section className="ca-section" aria-labelledby="ca-google-setup-heading">
      <div className="ca-section-head">
        <h3 className="ca-section-title" id="ca-google-setup-heading">
          {t('配置 Google Workspace', 'Set up Google Workspace')}
        </h3>
      </div>
      {hasInvalidClient ? (
        <div className="ca-section-body">
          <CaNotice
            tone="danger"
            action={
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<ExternalLink />}
                onClick={() => void openExternalUrl(createClientUrl, onOpenExternalUrl)}
              >
                {t('新建 Web 客户端', 'Create Web client')}
              </Button>
            }
          >
            <div>{googleInvalidClientGuidance(t)}</div>
            {client.error && !/ai[- ]powered agent|is_agentic|rejected this oauth client/i.test(client.error) ? (
              <div className="ca-field-help">{client.error}</div>
            ) : null}
          </CaNotice>
        </div>
      ) : null}
      <ol className="ca-section-body ca-form-stack ca-google-steps">
        <li>
          <strong>{t('选择要授权的服务', 'Choose which services to authorize')}</strong>
          <div className="ca-chips" role="group" aria-label={t('Google 服务', 'Google services')}>
            {GOOGLE_SERVICE_CHOICES.map(choice => (
              <label key={choice} className={`ca-chip${choices.includes(choice) ? ' is-active' : ''}`}>
                <input
                  type="checkbox"
                  checked={choices.includes(choice)}
                  onChange={event => {
                    const checked = event.target.checked;
                    setChoices(current => checked ? canonicalChoices([...current, choice]) : current.filter(item => item !== choice));
                  }}
                />
                {googleChoiceLabel(choice, t)}
              </label>
            ))}
          </div>
        </li>
        <li>
          <strong>{t('由 Center 所有者启用 Google Cloud API', 'Center owner: enable Google Cloud APIs')}</strong>
          <p className="ca-field-help">
            {t('在同一项目中启用 5 项 Workspace MCP API、对应的基础 API 和 People API。启用 API 不会授予账号权限。', 'Enable the five Workspace MCP APIs, their underlying APIs, and the People API in one project. This does not grant account access.')}
          </p>
          <div className="ca-inline-row">
            {cloudLink(enableApisUrl, t('打开 API 启用页', 'Enable APIs in Cloud Console'))}
            {cloudLink(GOOGLE_CLOUD_CREATE_PROJECT_URL, t('新建项目', 'Create project'))}
          </div>
        </li>
        <li>
          <strong>{t('创建 Web application OAuth 客户端', 'Create a Web application OAuth client')}</strong>
          <p className="ca-field-help">
            {t('将下方地址原样加入 Authorized redirect URIs。', 'Enter the exact URL below under Authorized redirect URIs.')}
          </p>
          {redirectUri ? (
            <div className="ca-google-redirect-line">
              <code className="ca-mono ca-google-uri">{redirectUri}</code>
              <CopyButton value={redirectUri} label={t('复制回调地址', 'Copy redirect URI')} />
            </div>
          ) : (
            <CaNotice tone="warn">
              {t('未读取到 Center 的 HTTPS 回调地址。请配置 Center 的公开 HTTPS 地址并刷新后再继续。', 'No HTTPS redirect URI was returned. Configure the public HTTPS URL of this Center and refresh before continuing.')}
            </CaNotice>
          )}
          <CaNotice tone="warn">
            <strong>{t('务必勾选', 'Make sure to check')} “Use this client for an AI-powered agent”</strong>
            {' '}
            {t('创建后不可补勾；若旧客户端未勾选，请新建客户端。', 'This cannot be changed later. If your client lacks this setting, create a new one.')}
          </CaNotice>
          <details open={!clientReady}>
            <summary className="ca-advanced-summary">{t('首次配置 Google Auth Platform', 'First-time Google Auth Platform setup')}</summary>
            <p className="ca-field-help">{t('新项目需先配置应用信息和受众，再创建客户端。', 'Set the app information and audience before creating a client in a new project.')}</p>
            {cloudLink(GOOGLE_CLOUD_AUTH_OVERVIEW_URL, t('打开 Auth Platform', 'Open Auth Platform'))}
          </details>
          {cloudLink(createClientUrl, t('创建 OAuth 客户端', 'Create OAuth client'))}
        </li>
        <li>
          <strong>{clientReady ? t('替换客户端凭据（可选）', 'Replace client credentials (optional)') : t('导入客户端凭据', 'Import client credentials')}</strong>
          {hasInvalidClient ? (
            <p className="ca-field-help">
              {t('当前客户端不可用于 Workspace MCP 或已失效。请上传新建客户端的 JSON 进行替换。', 'The current client is invalid or cannot use Workspace MCP. Upload the new client JSON to replace it.')}
            </p>
          ) : client.configured ? (
            <p className="ca-field-help">
              {t('更换客户端可能需要现有账号重新授权。不更换时可直接继续下一步。', 'Replacing the client may require existing accounts to reconnect. If you are keeping it, skip to the next step.')}
            </p>
          ) : null}
          {redirectUri ? <GoogleClientConfigForm configure={configure} redirectUri={redirectUri} replacing={clientReady} onSaved={onConfigured} /> : null}
        </li>
        <li>
          <strong>{t('授权并检查账号', 'Authorize and check the account')}</strong>
          <div className="ca-field">
            {choices.length ? (
              <span>{t('本次申请授权：', 'Requested services: ')}{choices.map(choice => googleChoiceLabel(choice, t)).join(t('、', ', '))}</span>
            ) : (
              <p className="ca-error-text" role="alert">{t('请在第一步至少选择一项服务。', 'Choose at least one service in step 1.')}</p>
            )}
            <p className="ca-field-help">
              {t('在系统浏览器完成 Google 登录和授权，然后回到「账号与授权」页点击「检查」。', 'Finish sign-in and consent in your system browser, then select Check on the Accounts tab.')}
            </p>
            <p className="ca-field-help">
              {t('本 Center 现在和以后创建的所有 Bot 都能以你的身份使用已授权的服务。可向这些 Bot 发起任务的人也可能通过它们访问数据。', 'All current and future Bots in this Center can use approved services as you. Anyone allowed to message those Bots may access that data through them.')}
            </p>
            <div>
              <Button
                variant={clientReady ? 'primary' : 'secondary'}
                loading={authorizing}
                leadingIcon={<ExternalLink />}
                disabled={!clientReady || authorizing || choices.length === 0}
                onClick={() => onConnect(choices)}
              >
                {authorizing ? t('等待授权…', 'Awaiting consent…') : t('连接 Google 账号', 'Connect Google account')}
              </Button>
            </div>
          </div>
        </li>
      </ol>
    </section>
  );
}
