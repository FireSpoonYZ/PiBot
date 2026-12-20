import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useText } from '../ui';
import { CaConfirmDialog, CaNotice, CaSwitch, formatTime, useUiLocale } from './primitives';
import { CenterApiError, type CenterApi } from './transport';
import type { MijiaStatus, TaxiDecision } from './types';

// Keep QR codes and pending rides out of the tab cache. Serialize reads and writes per resource.
function useConnector<T>(read: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = useRef(false);
  const run = useCallback(async (request: () => Promise<T> = read) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      setData(await request());
    } catch (e) {
      setData(undefined);
      setError(e instanceof CenterApiError ? e.code || 'FAILED' : 'FAILED');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, [read]);
  useEffect(() => { void run(); }, [run]);
  return { data, busy, error, run };
}

function SectionHead({ title, busy, refresh }: { title: string; busy: boolean; refresh(): void }) {
  const t = useText();
  return (
    <div className="ca-section-head">
      <h2 className="ca-section-title">{title}</h2>
      <button type="button" className="ca-btn ca-btn-ghost ca-btn-sm" disabled={busy}
        aria-label={t(`刷新${title}`, `Refresh ${title}`)} onClick={refresh}>
        <RefreshCw aria-hidden="true" />{t('刷新', 'Refresh')}
      </button>
    </div>
  );
}

function ConnectorError({ code }: { code: string }) {
  const t = useText();
  if (!code) return null;
  return (
    <CaNotice tone="danger">
      {code === 'CONFLICT' || code === 'REVISION_CONFLICT'
        ? t('设置已变更，请刷新后核对。', 'Settings have changed. Refresh to review them.')
        : code === 'FORBIDDEN' || code === 'UNAUTHORIZED'
          ? t('请用有中心管理权限的账号或设备重新连接。', 'Reconnect with an account or device with Center admin access.')
          : t('无法确认连接器状态，请检查中心连接并刷新。', 'Could not confirm connector status. Check your Center connection and refresh.')}
    </CaNotice>
  );
}

function TaxiRequests({ api, disabled }: { api: CenterApi; disabled: boolean }) {
  const t = useText();
  const locale = useUiLocale();
  const { data, busy, error, run } = useConnector(api.getPendingTaxi);
  const pending = data?.pending;
  const [expired, setExpired] = useState(false);
  const [deciding, setDeciding] = useState(false);
  useEffect(() => {
    setExpired(false);
    if (!pending) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, pending.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [pending]);

  const messages: Record<NonNullable<TaxiDecision['status']>, string> = {
    submitted: t('已提交，请在高德 App 或通过 Bot 查询订单状态。', 'Submitted. Check the order in Amap or ask a Bot for its status.'),
    rejected: t('已拒绝此请求。', 'Request declined.'),
    confirmCancel: t('高德要求再次确认取消，请核对费用。', 'Amap requires another confirmation. Review the cancellation fee.'),
    unknown: t('结果不确定。请在高德 App 核实，勿重复提交。', 'Outcome unknown. Check Amap and do not resubmit.'),
    failed: t('请求失败，请在高德 App 核实订单状态。', 'Request failed. Check the order in Amap.'),
  };
  const decide = (approve: boolean) => {
    if (!pending || pending.expiresAt <= Date.now()) return;
    setDeciding(true);
    void run(() => api.decideTaxi(pending.id, approve));
  };
  const locked = busy || disabled;
  return (
    <section className="ca-section">
      <SectionHead title={t('打车确认', 'Ride requests')} busy={locked} refresh={() => { setDeciding(false); void run(); }} />
      {error && (deciding ? <CaNotice tone="danger">{messages.unknown}</CaNotice> : <ConnectorError code={error} />)}
      {data?.status && <p role="status">{messages[data.status]}</p>}
      {data && !pending && !data.status && <p className="ca-field-help">{t('暂无待确认请求。让 Bot 提交方案后，在这里刷新。', 'No requests. Refresh here after a Bot proposes a ride or cancellation.')}</p>}
      {pending && (
        <div className="ca-form-stack">
          <strong>{pending.action === 'create' ? t('待下单', 'Proposed ride') : t('待取消订单', 'Proposed cancellation')}</strong>
          <div className="ca-taxi-summary">{pending.summary}</div>
          {expired || pending.expiresAt <= Date.now() ? (
            <CaNotice tone="warn">{t('请求已过期，请重新获取方案。', 'Request expired. Ask for a new proposal.')}</CaNotice>
          ) : (
            <>
              <p className="ca-field-help">{t(`有效期至 ${formatTime(pending.expiresAt, locale)}。确认后直接提交，可能产生费用。`, `Expires ${formatTime(pending.expiresAt, locale)}. Confirming submits the request and may incur charges.`)}</p>
              <div className="ca-inline-row" key={pending.id}>
                <button type="button" className="ca-btn ca-btn-primary" disabled={locked} onClick={() => decide(true)}>
                  {pending.action === 'create' ? t('确认下单', 'Book ride') : pending.action === 'confirmCancel'
                    ? t('接受费用并取消订单', 'Accept fee and cancel ride') : t('确认取消订单', 'Confirm ride cancellation')}
                </button>
                <button type="button" className="ca-btn" disabled={locked} onClick={() => decide(false)}>{t('拒绝请求', 'Decline request')}</button>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function AmapSection({ api }: { api: CenterApi }) {
  const t = useText();
  const { data, busy, error, run } = useConnector(api.getAmap);
  const [remove, setRemove] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  return (
    <>
      <section className="ca-section">
        <SectionHead title={t('高德', 'Amap')} busy={busy} refresh={() => void run()} />
        <ConnectorError code={error} />
        {data && (
          <>
            <form method="post" className="ca-field" aria-label={t('高德个人 Key', 'Personal Amap key')}
              onSubmit={event => {
                event.preventDefault();
                if (busy || !input.current) return;
                const key = input.current.value;
                input.current.value = '';
                void run(() => api.saveAmap(data, key));
              }}>
              <label className="ca-field-label" htmlFor={id}>{t('个人 Web 服务 Key', 'Personal Web Service key')}</label>
              <p id={`${id}-hint`} role="status" className="ca-field-help">{data.configured
                ? t('已保存，不可回读。更换 Key 会使待确认方案失效。', 'Saved and cannot be retrieved. Replacing the key invalidates pending requests.')
                : t('请使用本人的 32 位高德 Web 服务 Key。保存后分别开启地图或打车。', 'Enter your 32-character Amap Web Service key, then enable maps or rides separately.')}</p>
              <div className="ca-oauth-input-row">
                <input key={data.revision} ref={input} id={id} type="password" className="ca-input" autoComplete="off" required
                  pattern="[A-Za-z0-9]{32}" title={t('32 位英文字母或数字', '32 letters or digits')}
                  disabled={busy} aria-describedby={`${id}-hint`} spellCheck={false} autoCapitalize="none" />
                <button type="submit" className="ca-btn" disabled={busy}>{data.configured ? t('更换 Key', 'Replace key') : t('保存 Key', 'Save key')}</button>
                {data.configured && <button type="button" className="ca-btn ca-btn-danger" disabled={busy} onClick={() => setRemove(true)}>{t('移除 Key', 'Remove key')}</button>}
              </div>
            </form>
            {([
              ['mapEnabled', t('高德地图', 'Amap maps'), t('查询地点和规划路线，无需手机在线。', 'Search places and plan routes without a connected phone.')],
              ['taxiEnabled', t('高德打车', 'Amap rides'), t('同步开关打车 Skill 和工具。请先在高德 App 授权车内录音录像和免密支付。下单或取消需在此确认。', 'Toggles the ride Skill and tools together. Enable in-car recording and password-free payments in Amap first. Confirm bookings and cancellations here.')],
            ] as const).map(([field, label, detail]) => (
              <div className="ca-row" key={field}>
                <div className="ca-row-main"><span className="ca-row-title">{label}</span><span className="ca-row-sub">{detail}</span></div>
                <CaSwitch label={label} checked={data[field]} disabled={busy || !data.configured}
                  onChange={enabled => void run(() => api.saveAmap({ ...data, [field]: enabled }))} />
              </div>
            ))}
            <CaConfirmDialog open={remove} danger busy={busy} title={t('移除高德 Key？', 'Remove Amap key?')}
              description={t('地图和打车将停用，待确认方案失效。已提交的订单不会取消。', 'Disables maps and rides and invalidates pending requests. Existing orders will not be cancelled.')}
              onCancel={() => setRemove(false)} onConfirm={() => { setRemove(false); void run(() => api.removeAmap(data.revision)); }} />
          </>
        )}
      </section>
      {data?.taxiEnabled && <TaxiRequests key={data.revision} api={api} disabled={busy} />}
    </>
  );
}

function MijiaDevices({ data, busy, save }: {
  data: MijiaStatus;
  busy: boolean;
  save(homeId: string, deviceIds: string[]): void;
}) {
  const t = useText();
  const id = useId();
  const [home, setHome] = useState(data.homeId);
  const [selected, setSelected] = useState(data.deviceIds);
  const devices = data.devices.filter(device => home && device.homeId === home);
  const validHome = data.homes.some(item => item.id === home);
  const visible = devices.filter(device => selected.includes(device.id));
  const changed = home !== data.homeId || visible.length !== data.deviceIds.length
    || visible.some(device => !data.deviceIds.includes(device.id));
  return (
    <form method="post" className="ca-form-stack" aria-label={t('米家共享范围', 'Xiaomi Home access')}
      onSubmit={event => {
        event.preventDefault();
        save(validHome ? home : '', visible.map(device => device.id));
      }}>
      <div className="ca-field">
        <label className="ca-field-label" htmlFor={id}>{t('家庭', 'Home')}</label>
        <select id={id} className="ca-select" disabled={busy} value={validHome ? home : ''}
          onChange={event => { setHome(event.target.value); setSelected([]); }}>
          <option value="">{t('未选择家庭', 'No home selected')}</option>
          {data.homes.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
        </select>
        <p className="ca-field-help">{t('一次只共享一个家庭。保存后，Bot 可查询和控制勾选的设备，无需逐次确认。留空保存可停止共享，保留关联。',
          'Share one home at a time. After saving, Bots can check and control selected devices without further confirmation. Save an empty selection to stop sharing without unlinking.')}</p>
      </div>
      {!data.homes.length || (validHome && !devices.length) ? (
        <CaNotice tone="info">{t('没有可选设备。请在米家 App 核对账号和家庭后刷新。', 'No devices available. Check the account and home in Xiaomi Home, then refresh.')}</CaNotice>
      ) : validHome && (
        <fieldset className="ca-fieldset" disabled={busy}>
          <legend className="ca-fieldset-title">{t(`已选 ${visible.length} 台设备`, `${visible.length} devices selected`)}</legend>
          <div className="ca-list">
            {devices.map(device => (
              <label className="ca-check-label" key={device.id}>
                <input type="checkbox" checked={selected.includes(device.id)}
                  disabled={visible.length >= 256 && !selected.includes(device.id)}
                  onChange={event => setSelected(event.target.checked ? [...selected, device.id] : selected.filter(item => item !== device.id))} />
                <span className="ca-row-main">
                  <span className="ca-row-title">{device.name || device.id}</span>
                  <span className="ca-row-sub">{[device.room, device.model, device.online == null ? '' : device.online ? t('在线', 'Online') : t('离线', 'Offline')].filter(Boolean).join(' · ')}</span>
                </span>
              </label>
            ))}
          </div>
          {visible.length >= 256 && <p className="ca-field-help">{t('最多选择 256 台。', 'Select up to 256 devices.')}</p>}
        </fieldset>
      )}
      <div className="ca-inline-row">
        <button type="submit" className="ca-btn ca-btn-primary" disabled={busy || !changed}>{t('保存共享范围', 'Save access')}</button>
        {visible.length > 0 && <button type="button" className="ca-btn" disabled={busy} onClick={() => setSelected([])}>{t('取消全选', 'Clear selection')}</button>}
      </div>
    </form>
  );
}

function MijiaSection({ api }: { api: CenterApi }) {
  const t = useText();
  const { data, busy, error, run } = useConnector(api.getMijia);
  const [unlink, setUnlink] = useState(false);
  const pending = data?.state === 'pending';
  useEffect(() => {
    if (!pending || busy) return;
    const timer = setTimeout(() => void run(), 3000);
    return () => clearTimeout(timer);
  }, [pending, busy, run]);

  const states: Record<MijiaStatus['state'], string> = {
    unavailable: data?.linked ? t('暂时无法访问米家，请检查网络和 miot-mcp 服务。仍可撤销关联。',
      'Xiaomi Home is unreachable. Check your network and miot-mcp service. You can still unlink.')
      : t('米家服务不可用。请管理员阅读 docs/mijia.md，核对非商用限制后按需安装 miot-mcp。',
      'Xiaomi Home is unavailable. Ask your admin to review the non-commercial terms in docs/mijia.md and install miot-mcp if appropriate.'),
    disconnected: t('尚未关联。扫码后还需选择设备并保存，才会开放控制。', 'Not linked. After scanning, select devices and save to enable control.'),
    pending: t('请用米家 App 扫码并确认。二维码仅供本人使用，请勿转发。', 'Scan and confirm in the Xiaomi Home app. Keep this QR code private.'),
    expired: t('授权已失效，请重新扫码关联并选择设备。', 'Authorization expired. Scan again and choose devices.'),
    connected: t(`已关联 · 已共享 ${data?.deviceIds?.length ?? 0} 台设备`, `Linked · ${data?.deviceIds?.length ?? 0} devices shared`),
  };
  return (
    <section className="ca-section">
      <SectionHead title={t('米家', 'Xiaomi Home')} busy={busy} refresh={() => void run()} />
      <ConnectorError code={error} />
      {data && (
        <div className="ca-form-stack">
          <p role="status" className="ca-field-help">{states[data.state]}</p>
          {pending && data.qr?.startsWith('data:image/png;base64,') && (
            <div className="ca-qr-box">
              <img className="ca-qr-frame" src={data.qr} alt={t('米家关联二维码', 'Xiaomi Home linking QR code')} />
            </div>
          )}
          {data.state === 'connected' && <MijiaDevices key={data.revision} data={data} busy={busy}
            save={(home, ids) => void run(() => api.selectMijia(data.revision, home, ids))} />}
          <div className="ca-inline-row">
            {(data.state === 'disconnected' || data.state === 'expired') && (
              <button type="button" className="ca-btn ca-btn-primary" disabled={busy} onClick={() => void run(() => api.loginMijia(data.revision))}>
                {data.state === 'expired' ? t('重新关联', 'Link again') : t('扫码关联', 'Link with QR code')}
              </button>
            )}
            {pending ? (
              <button type="button" className="ca-btn" disabled={busy} onClick={() => void run(() => api.disconnectMijia(data.revision))}>{t('取消扫码', 'Cancel linking')}</button>
            ) : (data.state === 'connected' || data.state === 'expired' || data.linked) && (
              <button type="button" className="ca-btn ca-btn-danger" disabled={busy} onClick={() => setUnlink(true)}>{t('撤销关联', 'Unlink')}</button>
            )}
          </div>
          <CaConfirmDialog open={unlink} danger busy={busy} title={t('撤销米家关联？', 'Unlink Xiaomi Home?')}
            description={t('中心将清除本次关联和设备共享范围。已发出的控制指令不会撤回。', 'Center will remove this link and stop sharing devices. Commands already sent cannot be recalled.')}
            onCancel={() => setUnlink(false)} onConfirm={() => { setUnlink(false); void run(() => api.disconnectMijia(data.revision)); }} />
        </div>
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
