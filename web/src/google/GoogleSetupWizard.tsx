import { useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { googleEnableApisUrl, googleOAuthClientsUrl } from '../../../center-contract/google-workspace.js';
import {
  canonicalChoices,
  GOOGLE_CLOUD_AUTH_OVERVIEW_URL,
  GOOGLE_CLOUD_CREATE_PROJECT_URL,
  GOOGLE_SERVICE_CHOICES,
  googleChoiceLabel,
} from '../center-admin/googleHelpers';
import { CaNotice, CopyButton } from '../center-admin/primitives';
import { openExternalUrl } from '../center-admin/openExternalUrl';
import type { CenterApi } from '../center-admin/transport';
import type { GoogleClientStatus, GoogleServiceChoice, GoogleStatusResponse } from '../center-admin/types';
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
          {t('所有者一次性配置清单', 'One-time setup for the Center owner')}
        </h3>
      </div>
      <ol className="ca-section-body ca-form-stack ca-google-steps">
        <li>
          <strong>{t('选择要授权的服务', 'Choose which services to authorize')}</strong>
          <div className="ca-chips" role="group" aria-label={t('Google 服务', 'Google services')}>
            {GOOGLE_SERVICE_CHOICES.map(choice => (
              <label key={choice} className="ca-chip">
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
          <strong>{t('启用 Google Cloud API', 'Enable Google Cloud APIs')}</strong>
          <p className="ca-field-help">
            {t('在同一个 Google Cloud 项目中启用 5 项 Workspace MCP API、对应的基础 API 和 People API。启用 API 不会授予账号权限。', 'In one Google Cloud project, enable the five Workspace MCP APIs, their underlying APIs, and the People API. This does not grant access to your account.')}
          </p>
          {cloudLink(enableApisUrl, t('一键打开 API 启用页', 'Open the API enable flow'))}
          {' · '}
          {cloudLink(GOOGLE_CLOUD_CREATE_PROJECT_URL, t('新建项目', 'Create project'))}
        </li>
        <li>
          <strong>{t('创建 Web application OAuth 客户端', 'Create a Web application OAuth client')}</strong>
          <p className="ca-field-help">
            {t('首次使用该项目时，先配置 Google Auth Platform 的应用信息和受众。然后创建 Web application 客户端，将下方地址原样加入 Authorized redirect URIs。', 'For a new project, configure app information and the audience in Google Auth Platform first. Then create a Web application client and enter the exact URL below under Authorized redirect URIs.')}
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
          <p>
            <strong>{t('务必勾选', 'Make sure to check')} “Use this client for an AI-powered agent”</strong>
            {' '}
            <span className="ca-field-help">
              {t('（创建后不可补勾；若旧客户端未勾选，请新建客户端）', '(cannot be changed after creation; create a new client if your existing one does not have it)')}
            </span>
          </p>
          {cloudLink(GOOGLE_CLOUD_AUTH_OVERVIEW_URL, t('打开 Auth Platform', 'Open Auth Platform'))}
          {' · '}
          {cloudLink(createClientUrl, t('创建 OAuth 客户端', 'Create OAuth client'))}
        </li>
        <li>
          <strong>{t('导入客户端凭据', 'Import client credentials')}</strong>
          {client.configured ? (
            <p className="ca-field-help">
              {t('更换客户端可能需要现有账号重新授权。不更换时可直接继续下一步。', 'Replacing the client may require existing accounts to reconnect. If you are keeping it, skip to the next step.')}
            </p>
          ) : null}
          {redirectUri ? <GoogleClientConfigForm configure={configure} redirectUri={redirectUri} onSaved={onConfigured} /> : null}
        </li>
        <li>
          <strong>{t('授权并检查账号', 'Authorize and check the account')}</strong>
          <p className="ca-field-help">
            {t('在系统浏览器完成 Google 登录和授权，然后回到「账号与授权」页点击「检查」。授权的服务会共享给本 Center 的所有 Bot。', 'Finish sign-in and consent in your system browser, then select Check on the Accounts tab. All Bots on this Center share the services you authorize.')}
          </p>
          <button
            type="button"
            className="ca-btn ca-btn-primary ca-btn-sm"
            disabled={!client.configured || clientInvalid || authorizing || choices.length === 0}
            onClick={() => onConnect(choices)}
          >
            <ExternalLink size={13} aria-hidden="true" />
            {t('连接 Google 账号', 'Connect Google account')}
          </button>
        </li>
      </ol>
    </section>
  );
}
