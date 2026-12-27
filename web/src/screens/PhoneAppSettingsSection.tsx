import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Section, StatusLine } from '../bot-settings/primitives';
import { Button, InlineBanner, ListRow, Switch } from '../components/ui';
import { useCenterConnection } from '../native/CenterGate';
import { useDevicePermissions } from '../native/OnboardingPanel';
import { mobileHaptic, phoneAppSettings, type PhoneAppSettings } from '../native/tauri-host';
import { useText } from '../ui';

export function PhoneAppSettingsSection({ online, refreshDirectory, openConnection, openPermissions }: {
  online: boolean | undefined;
  refreshDirectory(): Promise<void>;
  openConnection(): void;
  openPermissions(): void;
}) {
  const t = useText();
  const center = useCenterConnection();
  const [status, setStatus] = useState<PhoneAppSettings>();
  const [pending, setPending] = useState('');
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const refreshPending = useRef(false);
  useEffect(() => () => { refreshPending.current = false; }, []);

  const update = useCallback(async (change?: Parameters<typeof phoneAppSettings>[0]) => {
    if (busy.current) {
      // A permission dialog can return before the previous check has finished.
      if (!change) refreshPending.current = true;
      return;
    }
    busy.current = true;
    setPending(change?.group ?? 'refresh');
    try {
      do {
        refreshPending.current = false;
        const current = await phoneAppSettings(change);
        setStatus(current);
        setFailed(false);
        if (change) mobileHaptic('tick');
        change = undefined; // Only the read may run again.
      } while (refreshPending.current && !document.hidden);
    } catch {
      setFailed(true);
      setStatus(undefined);
    } finally {
      busy.current = false;
      setPending('');
    }
  }, []);

  const permissions = useDevicePermissions(update);
  const { refresh, run, shizuku } = permissions;
  const system = permissions.statusFailed ? undefined : permissions.status;
  const disabled = Boolean(pending || permissions.pending);
  const needCenter = !center.hasSavedCenter || !center.ready;

  const expressTrial = t('试用，机型兼容性待验证。结果不确定时到负一屏核实，勿重复操作。',
    'Experimental. Device compatibility is unverified. If unsure, check App Vault instead of retrying.');
  const groups = [
    [t('小米笔记', 'Xiaomi Notes'), [
      ['notesRead', t('搜索和阅读笔记', 'Search and read notes')],
      ['notesCreate', t('新建笔记', 'Create notes')],
    ]],
    [t('小米日历', 'Xiaomi Calendar'), [
      ['calendarRead', t('查询日程、节假日和调休', 'View events, holidays and adjusted workdays')],
      ['calendarWrite', t('新建日程和修改标题', 'Create events and edit titles')],
      ['calendarDelete', t('删除日程', 'Delete events'), t('直接从手机日历删除，不会再次询问。', 'Deletes events without asking again.')],
    ]],
    [t('小米快递', 'Xiaomi parcel tracking'), [
      ['expressRead', t('查询包裹、详情和快递公司', 'View parcels, details and carriers'), t('限小米负一屏的包裹，详情可能包含取件码。', 'Details in Xiaomi App Vault may include pickup codes.')],
      ['expressWrite', t('添加快递追踪', 'Add parcel tracking'), expressTrial],
      ['expressDelete', t('删除快递追踪', 'Delete parcel tracking'), t('直接移除追踪记录，不会取消寄件。', 'Removes tracking without asking again. It does not cancel the shipment. ') + expressTrial],
    ]],
    [t('其他应用', 'Other apps'), [
      ['photosRead', t('浏览相册和搜索照片', 'List albums and search photos'), t('只返回名称、数量和标识等信息，不传图片。', 'Shares metadata, not image contents.')],
      ['weatherRead', t('查询城市天气和预警', 'Check weather and alerts'), t('按城市查询，不使用手机定位。', 'Uses a city name, not your location.')],
    ]],
  ] as const;
  const ready = status?.state === 'ready' && system?.shizukuGranted !== false;
  const needsRepair = status && (!status.paired || !status.running);
  const connectionIssue = needCenter ? t('请先连接中心', 'Connect to your center')
    : !status?.paired ? t('请修复本机绑定', 'Repair the local binding')
    : !status.running ? t('本机节点未运行', 'Local host stopped')
    : online === false ? t('中心显示本机离线', 'Phone offline at Center')
    : undefined;
  const openIssue = needCenter ? openConnection : needsRepair ? openPermissions : online === false ? openConnection : undefined;
  const unsupported = status?.state === 'unsupported';
  const shizukuAction = !ready && system ? shizuku?.action : undefined;
  const shizukuTitle = shizukuAction === 'shizuku-download' ? t('下载 Shizuku', 'Get Shizuku')
    : shizukuAction === 'shizuku-manager' ? t('打开 Shizuku 管理器', 'Open Shizuku manager')
    : shizukuAction === 'shizuku-permission' ? t('授予 Shizuku 权限', 'Grant Shizuku access')
    : 'Shizuku';
  const limited = system?.batteryUnrestricted === false;
  const count = status?.enabled.length ?? 0;
  const canShare = !needCenter && status?.paired && !center.busy;
  const canEnable = ready && canShare;
  const locationShared = status?.enabled.includes('locationRead') ?? false;
  const permission = system?.locationPermission;
  const locationReady = (permission === 'fine' || permission === 'coarse') && system?.locationEnabled
    && status?.supported.includes('locationRead');
  const locationLabel = t('共享即时位置', 'Share current location');

  return (
    <>
      <Section
        title={<span role="status">{!status ? t('共享范围', 'Sharing') : count
          ? t(`已开启 ${count} 项`, `${count} enabled`)
          : t('尚未共享任何功能', 'Nothing shared yet')}</span>}
        bare={!status}
        action={<Button variant="ghost" loading={pending === 'refresh'} disabled={disabled}
          leadingIcon={<RefreshCw />} onClick={() => { refresh(); void refreshDirectory(); }}>{t('刷新', 'Refresh')}</Button>}
        hint={t('同一中心的所有普通 Bot（含群聊和自动任务）及单独授权的外部客户端，可调用已开启的功能，包括系统允许的锁屏调用。结果可能发给模型服务商，关闭共享不会撤回已提交的操作。',
          'All regular Bots on this center, including groups and automations, and separately authorized clients can use shared features, even when locked if the system allows it. Results may reach model providers. Turning sharing off won’t undo submitted actions.',
        )}
      >
        {failed ? (
          <InlineBanner tone="danger" title={t('无法确认共享设置，请刷新后核对。', 'Could not confirm settings. Refresh to check them.')} />
        ) : !status ? (
          <StatusLine>{t('正在检测本机应用…', 'Checking apps…')}</StatusLine>
        ) : (
          <>
            <ListRow
              title={center.saved?.url || t('本机应用', 'Apps on this phone')}
              subtitle={connectionIssue || (online ? t('本机在线', 'Phone online') : t('本机节点运行中，尚未确认在线', 'Host running. Connection not confirmed.'))}
              statusTone={connectionIssue ? 'warn' : online ? 'ok' : 'idle'}
              onClick={openIssue}
              chevron={Boolean(openIssue)}
            />
            {unsupported ? (
              <ListRow title={t('此设备暂不支持小米应用共享', 'Xiaomi app sharing unavailable')} statusTone="warn"
                subtitle={t('需要 Android 16 及以上、主用户、ADB 模式的 Shizuku，以及提供相应功能的小米应用。', 'Requires Android 16 or later, the primary user, Shizuku in ADB mode and supported Xiaomi apps.')} />
            ) : (
              <>
                <ListRow
                  title={shizukuTitle}
                  value={ready ? t('已授权', 'Granted') : undefined}
                  subtitle={ready ? undefined : shizukuAction ? shizuku?.detail
                    : t('无法检测手机应用，请检查 Shizuku 后刷新。', 'Check Shizuku and refresh to detect apps.')}
                  statusTone={ready ? 'ok' : 'warn'}
                  onClick={ready ? undefined : shizukuAction ? () => run(shizukuAction) : openPermissions}
                  disabled={disabled}
                  chevron={!ready}
                />
              </>
            )}
            <ListRow
              title={limited ? t('后台受限，打开电池设置', 'Open battery settings') : t('后台运行', 'Background access')}
              value={system?.batteryUnrestricted ? t('已豁免电池优化', 'Exempt') : undefined}
              subtitle={limited ? t('省电策略可能中断锁屏调用。可将 PiBot 设为「无限制」，这可能增加耗电。', 'Battery limits may interrupt calls while locked. Unrestricted mode may use more battery.')
                : permissions.statusFailed ? t('无法确认电池设置，请刷新。', 'Refresh to check battery settings.') : undefined}
              statusTone={!system ? 'idle' : limited ? 'warn' : 'ok'}
              onClick={limited ? () => run('battery-settings') : undefined}
              disabled={disabled}
              chevron={limited}
            />
          </>
        )}
      </Section>
      {canEnable && count === 0 && (
        <StatusLine>{t('授权不会自动共享。请打开下方需要的开关。', 'Granting access does not share any apps. Turn on the features you need below.')}</StatusLine>
      )}
      {status && (
        <Section title={t('手机定位', 'Phone location')}
          hint={t('无需 Shizuku。开启后，Bot 每次请求都可获取一次本机坐标、精度和时间，无需再次确认。关闭共享可阻止新请求，不改变系统权限。',
            'No Shizuku required. Each Bot request can get coordinates, accuracy and time without further confirmation. Turn sharing off to block new requests without changing system permissions.')}>
          <ListRow title={locationLabel}
            subtitle={locationShared && !locationReady ? t('暂不可用，仍可关闭共享。', 'Unavailable. You can still turn sharing off.') : undefined}
            trailing={<Switch label={locationLabel} checked={locationShared} aria-busy={pending === 'locationRead'}
              disabled={disabled || (!locationShared && (!canShare || !locationReady))}
              onCheckedChange={enabled => void update({ group: 'locationRead', enabled, binding: status.binding })} />} />
          {!permission ? (
            <StatusLine>{t('无法确认位置权限，请刷新。', 'Refresh to check location access.')}</StatusLine>
          ) : (
            <>
              {permission === 'none' && (
                <ListRow title={t('请求位置权限', 'Request location access')} disabled={disabled}
                  subtitle={t('授权后仍需手动开启共享。', 'Granting access does not turn on sharing.')}
                  onClick={() => run('location-permission')} chevron />
              )}
              <ListRow title={t('应用位置权限', 'App location settings')}
                value={permission === 'none' ? t('未授权', 'Not granted') : permission === 'fine' ? t('精确', 'Precise') : t('大致', 'Approximate')}
                subtitle={system?.locationBackgroundGranted
                  ? t('已允许后台定位。锁屏时仍可能受系统限制，可将 PiBot 切到前台重试。', 'Background access granted. The system may still limit requests when locked. Retry with PiBot in the foreground.')
                  : t('后台或锁屏定位需在系统设置中手动选择「始终允许」。系统仍可能限制定位。', 'For background or lock-screen requests, select “Allow all the time” in system settings. System limits may still apply.')}
                onClick={() => run('location-app-settings')} disabled={disabled} chevron />
              {system?.locationEnabled === false && (
                <ListRow title={t('打开系统定位', 'Turn on system location')} statusTone="warn"
                  onClick={() => run('location-settings')} disabled={disabled} chevron />
              )}
            </>
          )}
        </Section>
      )}
      {status && (ready || status.enabled.some(group => group !== 'locationRead')) && groups.map(([title, rows]) => (
        <Section key={title} title={title}>
          {rows.map(([group, label, detail]) => {
            const checked = status.enabled.includes(group);
            const supported = status.supported.includes(group);
            const subtitle = checked && (!ready || !supported)
              ? t('暂不可用，仍可关闭共享。', 'Unavailable. You can still turn sharing off.')
              : ready && !supported ? t('此手机暂不支持', 'Not available on this phone') : detail;
            return (
              <ListRow key={group} title={label} subtitle={subtitle}
                trailing={<Switch label={label} checked={checked} aria-busy={pending === group}
                  disabled={disabled || (!checked && (!canEnable || !supported))}
                  onCheckedChange={enabled => void update({ group, enabled, binding: status.binding })} />}
              />
            );
          })}
        </Section>
      ))}
    </>
  );
}
