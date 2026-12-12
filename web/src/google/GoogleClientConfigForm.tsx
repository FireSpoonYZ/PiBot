// Private Web OAuth Client configuration form shared by Center Admin and Desktop/Mobile views.
// Security boundaries:
// - Client secrets live only in uncontrolled DOM inputs or transient File reads, never React state or chat.
// - Depends only on center-admin contracts so standalone center-web builds without desktop/.
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { MAX_CLIENT_JSON_BYTES, validateWebClientJson } from '../center-admin/googleHelpers';
import type { CenterApi } from '../center-admin/transport';
import type { GoogleConfigureRequest, GoogleStatusResponse } from '../center-admin/types';
import { Button, InlineBanner } from '../components/ui';
import { useText } from '../ui';

export interface GoogleClientConfigFormProps {
  configure: CenterApi['configureGoogle'];
  redirectUri: string;
  replacing?: boolean;
  onSaved: (status: GoogleStatusResponse) => void;
}

export function GoogleClientConfigForm({ configure, redirectUri, replacing, onSaved }: GoogleClientConfigFormProps) {
  const t = useText();
  const helpId = useId();
  const [mode, setMode] = useState<'file' | 'manual'>('file');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const inFlight = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    form.reset();
    inFlight.current = true;
    setSaving(true);
    setError('');
    try {
      let input: GoogleConfigureRequest;
      if (mode === 'file') {
        const file = data.get('clientFile');
        if (!(file instanceof File) || file.size > MAX_CLIENT_JSON_BYTES) {
          setError(t('请选择不超过 64 KB 的 Web OAuth 客户端 JSON。', 'Choose a Web OAuth client JSON of at most 64 KB.'));
          return;
        }
        const clientFile = await file.text();
        if (!mounted.current) return;
        const check = validateWebClientJson(clientFile, redirectUri, t);
        if (!check.ok || check.warning) {
          setError(check.error || check.warning || t('客户端 JSON 无效。', 'Invalid client JSON.'));
          return;
        }
        input = { clientFile };
      } else {
        const clientId = String(data.get('clientId') ?? '').trim();
        const clientSecret = String(data.get('clientSecret') ?? '').trim();
        if (!clientId || !clientSecret) {
          setError(t('请填写 Client ID 和 Client Secret。', 'Enter both the client ID and client secret.'));
          return;
        }
        input = { clientId, clientSecret };
      }
      const status = await configure(input);
      if (mounted.current) onSaved(status);
    } catch {
      // Server errors are not echoed here because this form handles private credentials.
      if (mounted.current) setError(t('未能保存凭据。请核对 Web 客户端、回调地址和 Center 管理权限。', 'Could not save credentials. Check the Web client, redirect URI, and Center admin access.'));
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <form key={mode} className="ca-form-stack" aria-describedby={helpId} aria-busy={saving} onSubmit={event => void save(event)}>
      <label className="ca-field">
        <span className="ca-field-label">{t('导入方式', 'Import method')}</span>
        <select className="ca-select" value={mode} disabled={saving} onChange={event => {
          setMode(event.target.value === 'manual' ? 'manual' : 'file');
          setError('');
        }}>
          <option value="file">{t('上传 Web OAuth JSON', 'Upload Web OAuth JSON')}</option>
          <option value="manual">{t('手动输入 Client ID 和 Secret', 'Enter client ID and secret')}</option>
        </select>
      </label>
      {mode === 'file' ? (
        <label className="ca-field">
          <span className="ca-field-label">{t('Web OAuth JSON（不超过 64 KB）', 'Web OAuth JSON (up to 64 KB)')}</span>
          <input className="ca-input" type="file" name="clientFile" accept=".json,application/json" disabled={saving} required />
        </label>
      ) : (
        <div className="ca-grid-2">
          <label className="ca-field">
            <span className="ca-field-label">Client ID</span>
            <input className="ca-input ca-mono" name="clientId" autoComplete="off" spellCheck={false} disabled={saving} required />
          </label>
          <label className="ca-field">
            <span className="ca-field-label">Client Secret</span>
            <input className="ca-input" name="clientSecret" type="password" autoComplete="new-password" disabled={saving} required />
          </label>
        </div>
      )}
      <p className="ca-field-help" id={helpId}>{t('凭据仅提交到 Center 加密保存，不进入聊天。', 'Credentials are sent only to Center for encrypted storage, never to chat.')}</p>
      {error ? <InlineBanner tone="danger" compact title={error} /> : null}
      <div>
        <Button type="submit" variant={replacing ? 'secondary' : 'primary'} loading={saving}>
          {saving ? t('保存中…', 'Saving…') : replacing ? t('替换并加密保存凭据', 'Replace and encrypt credentials') : t('加密保存凭据', 'Save credentials securely')}
        </Button>
      </div>
    </form>
  );
}
