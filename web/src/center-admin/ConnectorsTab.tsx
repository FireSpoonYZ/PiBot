import { useEffect, useId, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useText } from '../ui';
import { CaConfirmDialog, CaNotice } from './primitives';
import { SectionHead } from './connectorShared';
import { MijiaSection } from './MijiaSection';
import { CenterApiError, type CenterApi } from './transport';
import type { AmapStatus } from './types';

type AmapField = 'mapEnabled' | 'taxiEnabled';
type AmapOp = 'read' | 'key' | 'remove' | AmapField;
type AmapFeedback = {
  tone: 'info' | 'warn' | 'danger';
  text: string;
  kind?: 'retry' | 'verify' | 'uncertain' | 'guide';
  field?: AmapField;
};
type Translate = (zh: string, en: string) => string;

const AMAP_KEY_RE = /^[A-Za-z0-9]{32}$/;
const SLOW_WAIT_MS = 4000;
const RETURN_COOLDOWN_MS = 800;

const fieldLabel = (field: AmapField, t: Translate) =>
  field === 'mapEnabled' ? t('高德地图', 'Amap maps') : t('高德打车', 'Amap rides');

function errorFeedback(
  err: unknown,
  mode: 'read' | 'verify' | 'conflict' | 'write',
  hasData: boolean,
  t: Translate,
): AmapFeedback {
  const code = err instanceof CenterApiError ? err.code || '' : '';
  const status = err instanceof CenterApiError ? err.status || 0 : 0;
  const timeout = code === 'TIMEOUT' || status === 408 || status === 504;
  const kind = mode === 'verify' ? 'uncertain' : 'retry';

  if (code === 'CSRF_INVALID') {
    return { tone: 'danger', kind, text: t('会话令牌已失效，请刷新页面或重新连接中心后再试。', 'Session token expired. Refresh the page or reconnect to Center, then try again.') };
  }
  if (
    code === 'UNAUTHORIZED' || code === 'UNAUTHENTICATED' ||
    code === 'FORBIDDEN' || code === 'CONTROL_UNAUTHORIZED' ||
    status === 401 || status === 403
  ) {
    return { tone: 'danger', kind, text: t('需要中心管理员权限，请用有管理权限的账号或设备重新连接。', 'Center admin access required. Reconnect with an authorized account or device.') };
  }
  if (mode === 'verify') {
    return {
      tone: 'danger',
      kind: 'uncertain',
      text: timeout
        ? t('刷新核对超时，仍无法确认之前的更改是否生效，请检查连接后再次刷新。', 'Verification refresh timed out; previous change status is still unclear. Check your connection and try again.')
        : t('刷新核对失败，仍无法确认之前的更改是否生效，请检查连接后再次刷新。', 'Verification refresh failed; previous change status is still unclear. Check your connection and try again.'),
    };
  }
  if (mode === 'conflict') {
    return { tone: 'danger', kind: 'verify', text: t('高德设置已变更，且自动刷新失败。当前仍显示上次已确认状态，请手动刷新核对。', 'Amap settings changed and automatic refresh failed. Showing the last confirmed state — refresh manually to verify.') };
  }
  if (mode === 'write') {
    if (code === 'INVALID_ARGUMENT' || status === 400) {
      return { tone: 'danger', kind: 'verify', text: t('请求参数无效或高德设置已变化，请核对输入并刷新状态。', 'Invalid input or Amap settings changed. Check your input and refresh status.') };
    }
    return {
      tone: 'danger',
      kind: 'uncertain',
      text: timeout
        ? t('保存请求超时，无法确认中心是否已生效。系统不会自动重发，请先点击「刷新核对状态」。', 'Save timed out and it is unclear whether Center applied it. It will not be retried — click "Refresh to verify" first.')
        : t('未收到中心确认回执，无法确定本次更改是否生效。系统不会自动重发，请先点击「刷新核对状态」。', 'Did not receive confirmation from Center; this change may or may not have taken effect. It will not be retried — click "Refresh to verify" first.'),
    };
  }
  const keepNote = hasData ? t('，当前仍显示上次已确认状态', '. Showing the last confirmed state') : '';
  return {
    tone: 'danger',
    kind: 'retry',
    text: timeout
      ? t(`读取高德设置超时${keepNote}，请检查中心连接后重试。`, `Timed out loading Amap settings${keepNote}. Check your Center connection and retry.`)
      : t(`无法读取高德设置${keepNote}，请检查中心连接后重试。`, `Could not load Amap settings${keepNote}. Check your Center connection and retry.`),
  };
}

function AmapSection({ api }: { api: CenterApi }) {
  const t = useText();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const [data, setData] = useState<AmapStatus>();
  const [op, setOp] = useState<AmapOp | null>(null);
  const [slow, setSlow] = useState(false);
  const [feedback, setFeedback] = useState<AmapFeedback | null>(null);
  const [live, setLive] = useState('');
  const [keyDraft, setKeyDraft] = useState('');
  const [keyError, setKeyError] = useState('');
  const [removeOpen, setRemoveOpen] = useState(false);

  // Monotonic seq drops stale responses on unmount, api switch, or write superseding read.
  const seqRef = useRef(0);
  const opRef = useRef<AmapOp | null>(null);
  const lastSettledRef = useRef(0);
  const uncertainRef = useRef(false);
  const checkFieldRef = useRef<AmapField | null>(null);
  const keyDraftRef = useRef(keyDraft);
  keyDraftRef.current = keyDraft;

  const load = async (opts?: { background?: boolean; manual?: boolean; afterConflict?: boolean; checkField?: AmapField }) => {
    if (opRef.current !== null) return;
    const seq = ++seqRef.current;
    opRef.current = 'read';
    checkFieldRef.current = opts?.checkField ?? null;
    setOp('read');
    setSlow(false);
    if (!opts?.background && !opts?.afterConflict && !uncertainRef.current) setFeedback(null);

    try {
      const next = await api.getAmap();
      if (seq !== seqRef.current) return;
      lastSettledRef.current = Date.now();
      const checked = checkFieldRef.current;
      checkFieldRef.current = null;
      const wasUncertain = uncertainRef.current;
      uncertainRef.current = false;
      setData(next);
      if (!next.configured) setRemoveOpen(false);

      if (opts?.afterConflict) {
        setFeedback({ tone: 'warn', text: t('高德设置已在其他设备或标签页变更，已刷新为最新状态，请核对后再操作。', 'Amap settings changed in another tab or device. Refreshed to the latest state — review before trying again.') });
      } else if (wasUncertain) {
        setFeedback({ tone: 'info', text: t('已重新核对中心状态，当前显示的是最新已确认的高德设置。', 'Verified with Center. Showing the latest confirmed Amap settings.') });
      } else if (checked) {
        if (next.configured) {
          const msg = t('已同步中心状态：检测到已保存高德 Key，请核对当前开关后再操作。', 'Synced with Center: a saved Amap key was found. Review the current switches before making changes.');
          setFeedback({ tone: 'info', text: msg });
          setLive(msg);
        } else {
          const draft = keyDraftRef.current.trim();
          const label = fieldLabel(checked, t);
          setFeedback({ tone: 'warn', kind: 'guide', field: checked, text: '' });
          if (AMAP_KEY_RE.test(draft)) {
            setKeyError('');
            setLive(t('输入框中的 Key 尚未保存，可点击「保存 Key 并开启」或下方「保存 Key」。', 'The key in the input is not saved yet. Click "Save key & enable" or "Save key" below.'));
          } else {
            if (draft.length > 0) {
              setKeyError(t('Key 格式无效，需为 32 位英文字母或数字。保存有效 Key 后才能开启开关。', 'Key must be 32 letters or digits. Save a valid key before enabling this switch.'));
            }
            setLive(t(`开启「${label}」前，请先输入并保存 32 位高德个人 Web 服务 Key。`, `Enter and save your 32-character Amap Web Service key before enabling "${label}".`));
            inputRef.current?.focus();
          }
        }
      } else {
        setFeedback(prev => (prev?.kind === 'guide' && !next.configured ? prev : null));
        if (opts?.manual) setLive(t('已同步高德设置。', 'Amap settings synced.'));
      }
    } catch (err) {
      if (seq !== seqRef.current) return;
      lastSettledRef.current = Date.now();
      const hadCheck = checkFieldRef.current !== null;
      checkFieldRef.current = null;
      if (uncertainRef.current && opts?.background && !hadCheck) return;
      const mode = uncertainRef.current ? 'verify' : opts?.afterConflict ? 'conflict' : 'read';
      setFeedback(errorFeedback(err, mode, data !== undefined, t));
    } finally {
      if (seq === seqRef.current) {
        opRef.current = null;
        setOp(null);
      }
    }
  };

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    seqRef.current += 1;
    opRef.current = null;
    lastSettledRef.current = 0;
    uncertainRef.current = false;
    checkFieldRef.current = null;
    setData(undefined);
    setOp(null);
    setSlow(false);
    setFeedback(null);
    setLive('');
    setKeyDraft('');
    setKeyError('');
    setRemoveOpen(false);
    void loadRef.current();
    return () => {
      seqRef.current += 1;
      opRef.current = null;
      checkFieldRef.current = null;
    };
  }, [api]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const onReturn = () => {
      if (document.visibilityState !== 'visible' || opRef.current !== null) return;
      if (Date.now() - lastSettledRef.current < RETURN_COOLDOWN_MS) return;
      void loadRef.current({ background: true });
    };
    window.addEventListener('focus', onReturn);
    window.addEventListener('online', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      window.removeEventListener('online', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, []);

  useEffect(() => {
    if (op === null) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), SLOW_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [op]);

  const checkWriteAllowed = (): boolean => {
    if (opRef.current !== null && opRef.current !== 'read') {
      setLive(t('上一项更改正在保存，请等待完成后再操作。', 'Previous change is still saving. Wait for it to finish.'));
      return false;
    }
    if (uncertainRef.current) {
      setLive(t('请先点击「刷新核对状态」确认上次更改结果。', 'Click "Refresh to verify" first to confirm the previous change.'));
      return false;
    }
    return true;
  };

  const runWrite = async (nextOp: Exclude<AmapOp, 'read'>, request: () => Promise<AmapStatus>, doneText: string) => {
    if (!checkWriteAllowed()) return;
    // Explicit write supersedes any in-flight read so a background GET never drops or overwrites it.
    const seq = ++seqRef.current;
    opRef.current = nextOp;
    checkFieldRef.current = null;
    setOp(nextOp);
    setSlow(false);
    setFeedback(null);
    setKeyError('');
    setLive('');

    let conflict = false;
    try {
      const next = await request();
      if (seq !== seqRef.current) return;
      lastSettledRef.current = Date.now();
      uncertainRef.current = false;
      setData(next);
      if (nextOp === 'key' || nextOp === 'remove') setKeyDraft('');
      if (!next.configured) setRemoveOpen(false);
      setLive(doneText);
    } catch (err) {
      if (seq !== seqRef.current) return;
      lastSettledRef.current = Date.now();
      const code = err instanceof CenterApiError ? err.code || '' : '';
      const status = err instanceof CenterApiError ? err.status || 0 : 0;
      if (code === 'REVISION_CONFLICT' || code === 'CONFLICT' || status === 409) {
        conflict = true;
      } else {
        const fb = errorFeedback(err, 'write', data !== undefined, t);
        if (fb.kind === 'uncertain') uncertainRef.current = true;
        setFeedback(fb);
      }
    } finally {
      if (seq === seqRef.current) {
        opRef.current = null;
        setOp(null);
      }
    }
    if (conflict && seq === seqRef.current) void loadRef.current({ afterConflict: true });
  };

  const trimmedKey = keyDraft.trim();
  const keyValid = AMAP_KEY_RE.test(trimmedKey);
  const reading = op === 'read';
  const writeBusy = op !== null && !reading;
  const uncertain = feedback?.kind === 'uncertain';
  const guideField = !data?.configured && feedback?.kind === 'guide' ? feedback.field ?? null : null;

  const submitKey = (enableField?: AmapField) => {
    if (!data || !checkWriteAllowed()) return;
    if (!keyValid) {
      setKeyError(
        trimmedKey.length === 0
          ? t('请输入本人的 32 位高德 Web 服务 Key。', 'Enter your 32-character Amap Web Service key.')
          : t('Key 格式无效，需为 32 位英文字母或数字（已忽略首尾空格）。', 'Key must be 32 letters or digits (leading and trailing spaces ignored).'),
      );
      inputRef.current?.focus();
      return;
    }
    const payload: AmapStatus = enableField ? { ...data, [enableField]: true } : data;
    const doneText = enableField
      ? t(`已保存高德 Key 并开启${fieldLabel(enableField, t)}。`, `Amap key saved and ${fieldLabel(enableField, t)} enabled.`)
      : data.configured
        ? t('已更换高德 Key。', 'Amap key replaced.')
        : t('已保存高德 Key，现在可分别开启地图或打车。', 'Amap key saved. You can now enable maps or rides.');
    void runWrite('key', () => api.saveAmap(payload, trimmedKey), doneText);
  };

  const handleSwitchClick = (field: AmapField) => {
    if (!data || !checkWriteAllowed()) return;
    if (!data.configured) {
      // Re-check Center first so a key saved on another device unlocks here without blindly overwriting it.
      if (opRef.current === 'read') checkFieldRef.current = field;
      else void load({ checkField: field });
      return;
    }
    const nextEnabled = !data[field];
    const label = fieldLabel(field, t);
    void runWrite(
      field,
      () => api.saveAmap({ ...data, [field]: nextEnabled }),
      nextEnabled ? t(`已开启${label}。`, `${label} enabled.`) : t(`已关闭${label}。`, `${label} disabled.`),
    );
  };

  const features = [
    ['mapEnabled', t('高德地图', 'Amap maps'), t('查询地点和规划路线，无需手机在线。', 'Search places and plan routes without a connected phone.')],
    ['taxiEnabled', t('高德打车', 'Amap rides'), t('同步开关打车 Skill 和工具。请先在高德 App 授权车内录音录像和免密支付。下单或取消需在当前对话中本人确认。', 'Toggles the ride Skill and tools together. Enable in-car recording and password-free payments in Amap first. Confirm bookings and cancellations in your chat conversation.')],
  ] as const;

  const bannerText = guideField
    ? (keyValid
      ? t(`输入框中的 Key 尚未保存，无法直接开启「${fieldLabel(guideField, t)}」。可点击右侧按钮一步保存并开启，或点击下方「保存 Key」。`, `The key in the input is not saved yet, so "${fieldLabel(guideField, t)}" cannot be enabled yet. Save and enable it in one step, or click "Save key" below.`)
      : t(`开启「${fieldLabel(guideField, t)}」前，请先在下方输入并保存 32 位高德个人 Web 服务 Key。`, `Enter and save your 32-character Amap Web Service key below before enabling "${fieldLabel(guideField, t)}".`))
    : feedback?.kind === 'guide' ? '' : feedback?.text || '';

  const bannerAction = guideField
    ? (keyValid ? (
      <button type="button" className="ca-btn ca-btn-primary ca-btn-sm" disabled={writeBusy} onClick={() => submitKey(guideField)}>
        {t('保存 Key 并开启', 'Save key & enable')}
      </button>
    ) : undefined)
    : feedback?.kind === 'uncertain' || feedback?.kind === 'verify' || feedback?.kind === 'retry' ? (
      <button type="button" className="ca-btn ca-btn-sm" disabled={op !== null} onClick={() => void load({ manual: true })}>
        {feedback.kind === 'retry' ? t('重试', 'Retry') : t('刷新核对状态', 'Refresh to verify')}
      </button>
    ) : undefined;

  return (
    <section className="ca-section">
      <SectionHead
        title={t('高德', 'Amap')}
        busy={op !== null}
        refreshing={reading}
        refresh={() => void load({ manual: true })}
        status={data ? (
          <span className={`ca-pill ${data.configured ? 'ca-pill-ok' : 'ca-pill-warn'}`}>
            {data.configured ? t('已保存 Key', 'Key saved') : t('未保存 Key', 'No key saved')}
          </span>
        ) : undefined}
      />

      {bannerText && feedback && (
        <CaNotice tone={feedback.tone} action={bannerAction}>{bannerText}</CaNotice>
      )}

      {slow && (
        <p role="status" className="ca-field-help ca-mb-2">
          {writeBusy
            ? t('正在等待中心确认高德更改，超时后将自动停止且不会重发。', 'Waiting for Center to confirm Amap changes. It will stop automatically on timeout without retrying.')
            : t('读取高德设置耗时较长，请等待完成或超时后重试。', 'Loading Amap settings is taking longer than expected. Wait for it to finish or retry after timeout.')}
        </p>
      )}

      {!data && reading && (
        <p role="status" className="ca-field-help">{t('正在读取高德设置…', 'Loading Amap settings…')}</p>
      )}

      {data && (
        <>
          <form
            method="post"
            noValidate
            className="ca-field"
            aria-label={t('高德个人 Key', 'Personal Amap key')}
            onSubmit={event => {
              event.preventDefault();
              submitKey();
            }}
          >
            <label className="ca-field-label" htmlFor={id}>{t('个人 Web 服务 Key', 'Personal Web Service key')}</label>
            <p id={`${id}-hint`} className="ca-field-help">{data.configured
              ? t('已保存，不可回读。更换 Key 会使待确认打车方案失效。', 'Saved and cannot be retrieved. Replacing the key invalidates pending ride requests.')
              : t('请先输入并保存本人的 32 位高德 Web 服务 Key，保存后即可分别开启地图或打车。', 'Enter and save your 32-character Amap Web Service key first, then enable maps or rides separately.')}</p>
            <div className="ca-oauth-input-row">
              <input
                ref={inputRef}
                id={id}
                name="amapKey"
                type="password"
                className="ca-input"
                autoComplete="off"
                value={keyDraft}
                onChange={event => {
                  setKeyDraft(event.target.value);
                  if (keyError) setKeyError('');
                }}
                placeholder={data.configured
                  ? t('输入新 32 位 Key 以更换…', 'Enter new 32-character key to replace…')
                  : t('输入 32 位高德 Web 服务 Key…', 'Enter 32-character Amap Web Service key…')}
                title={t('32 位英文字母或数字', '32 letters or digits')}
                disabled={writeBusy}
                aria-invalid={keyError ? true : undefined}
                aria-describedby={keyError ? `${id}-error ${id}-hint` : `${id}-hint`}
                spellCheck={false}
                autoCapitalize="none"
              />
              <button type="submit" className={data.configured ? 'ca-btn' : 'ca-btn ca-btn-primary'} disabled={writeBusy || uncertain}>
                {op === 'key' ? t('保存中…', 'Saving…') : data.configured ? t('更换 Key', 'Replace key') : t('保存 Key', 'Save key')}
              </button>
              {data.configured && (
                <button type="button" className="ca-btn ca-btn-danger" disabled={writeBusy || uncertain} onClick={() => setRemoveOpen(true)}>
                  {op === 'remove' ? t('移除中…', 'Removing…') : t('移除 Key', 'Remove key')}
                </button>
              )}
            </div>
            {keyError && <p id={`${id}-error`} role="alert" className="ca-error-text">{keyError}</p>}
            {!data.configured && trimmedKey.length > 0 && !keyError && !guideField && !uncertain && (
              <p className="ca-field-help">{t('Key 尚未保存，请点击「保存 Key」后生效。', 'Key is not saved yet. Click "Save key" to apply.')}</p>
            )}
          </form>

          {features.map(([field, label, detail]) => {
            const savingThis = op === field;
            const locked = !data.configured;
            const detailId = `${id}-${field}-detail`;
            return (
              <div className="ca-row" key={field}>
                <div className="ca-row-main">
                  <span className="ca-row-title">{label}</span>
                  <span id={detailId} className="ca-row-sub">{detail}</span>
                </div>
                <div className="ca-row-actions">
                  {savingThis ? (
                    <span className="ca-switch-status" role="status">
                      <Loader2 size={14} className="ca-spin" aria-hidden="true" />
                      <span>{data[field] ? t('关闭中…', 'Disabling…') : t('开启中…', 'Enabling…')}</span>
                    </span>
                  ) : locked ? (
                    <span className="ca-pill">{reading ? t('核对中…', 'Checking…') : t('需先保存 Key', 'Save key first')}</span>
                  ) : null}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={data[field]}
                    aria-disabled={locked || writeBusy || uncertain ? true : undefined}
                    aria-busy={savingThis ? true : undefined}
                    aria-label={label}
                    aria-describedby={detailId}
                    className={`ca-switch${data[field] ? ' is-on' : ''}${locked && !writeBusy && !uncertain ? ' is-locked' : ''}`}
                    onClick={() => handleSwitchClick(field)}
                  >
                    <span className="ca-switch-thumb" aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}

          <p role="status" aria-live="polite" className="ca-field-help ca-amap-status">{live}</p>

          <CaConfirmDialog
            open={removeOpen && data.configured}
            danger
            busy={writeBusy}
            title={t('移除高德 Key？', 'Remove Amap key?')}
            description={t('地图和打车将停用，待确认打车方案失效。已提交的订单不会取消。', 'Disables maps and rides and invalidates pending ride requests. Existing orders will not be cancelled.')}
            onCancel={() => setRemoveOpen(false)}
            onConfirm={() => {
              setRemoveOpen(false);
              if (!data.configured) return;
              void runWrite(
                'remove',
                () => api.removeAmap(data.revision),
                t('已移除高德 Key，地图和打车已停用。', 'Amap key removed. Maps and rides are disabled.'),
              );
            }}
          />
        </>
      )}
    </section>
  );
}

export function ConnectorsTab({ api }: { api: CenterApi }) {
  const t = useText();
  return (
    <>
      <div className="ca-toolbar">
        <h1 className="ca-page-title">{t('连接器', 'Connectors')}</h1>
        <p className="ca-field-help">{t('开启的能力可供本中心所有普通 Bot 和单独授权的外部客户端使用。结果可能发给模型服务商。',
          'All regular Bots on this Center and separately authorized external clients can use enabled features. Results may reach model providers.')}</p>
      </div>
      <AmapSection api={api} />
      <MijiaSection api={api} />
    </>
  );
}
