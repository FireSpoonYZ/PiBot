import { useEffect, useState } from 'react';
import type { BotRecord, ComputerUseMode } from '../../../host-core/index.js';
import { ActionBar, Button, InlineNotice, Segmented } from '../components/ui';
import { toError } from '../connection/remoteError';
import type { DesktopIdentity, DesktopPanelApi } from '../connection/types';
import { useText } from '../ui';
import { Section } from './primitives';

interface Props {
  api: DesktopPanelApi;
  identity: DesktopIdentity;
  botId: string;
  hostPlatform?: string;
}

export function ComputerUseSection(props: Props) {
  const { identity, botId, hostPlatform } = props;
  if (!hostPlatform || !/^(win32|windows|linux|macos|darwin)$/i.test(hostPlatform)) return null;
  // Never carry an unsaved desktop grant or a late receipt to another Bot or connection.
  const key = JSON.stringify([identity.profileId, identity.kind, identity.generation, identity.targetDeviceId, botId]);
  return <ComputerUseEditor key={key} {...props} />;
}

function ComputerUseEditor({ api, identity, botId, hostPlatform }: Props) {
  const t = useText();
  const mac = /^(macos|darwin)$/i.test(hostPlatform ?? '');
  const title = t('电脑操控', 'Computer Use');
  const [saved, setSaved] = useState<ComputerUseMode>();
  const [draft, setDraft] = useState<ComputerUseMode>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  function accept(record: BotRecord, expected?: ComputerUseMode) {
    const mode = record.computerUseMode;
    if (record.deviceId !== identity.targetDeviceId || record.botId !== botId ||
        (mode !== 'native' && mode !== 'shower') || (expected && mode !== expected)) {
      throw new Error(t('无法确认此 Bot 的模式，请检查目标设备的 PiBot 版本。', 'Could not verify the mode. Check the PiBot version on the target device.'));
    }
    setSaved(mode);
    setDraft(mode);
  }

  useEffect(() => {
    let current = true;
    setError('');
    void api.call(identity, 'getBot', { botId }).then(record => {
      if (current) accept(record);
    }).catch(failure => {
      if (current) setError(toError(failure).message);
    });
    return () => { current = false; };
  }, [api, reload]);

  async function save() {
    if (!draft || draft === saved || saving) return;
    setSaving(true);
    setError('');
    try {
      accept(await api.call(identity, 'setBotComputerUseMode', { botId, mode: draft }), draft);
    } catch (failure) {
      const err = toError(failure);
      if (err.code === 'RUNTIME_BUSY') {
        setError(t('此 Bot 仍有任务，请在任务结束或停止后切换。', 'Wait for this Bot to finish or stop its tasks before switching.'));
      } else {
        setSaved(undefined);
        setError(err.message);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section bare title={title}>
      {saved ? (
        <>
          <Segmented<ComputerUseMode>
            label={title}
            options={[
              { value: 'shower', label: mac ? t('关闭', 'Off') : t('虚拟屏 · Shower', 'Virtual · Shower') },
              { value: 'native', label: t('原生桌面 · Native', 'Native desktop') },
            ]}
            value={draft}
            disabled={saving}
            onChange={mode => { setDraft(mode); setError(''); }}
          />
          <p className="bs-section-hint" role="status">
            {draft === 'native'
              ? t('此 Bot 可以查看并操作目标电脑的真实桌面和已打开的应用，与用户及其他 Bot 共用键鼠。系统权限需由你授予，操作失败不会切换到虚拟屏。',
                  'This Bot can see and control the target computer’s desktop and open apps. It shares the keyboard and pointer with you and other Bots. Only you can grant OS permissions. Failures won’t switch to a virtual screen.')
              : mac
                ? t('macOS 不支持 Shower。关闭后，此 Bot 不能通过 CUA 操作桌面。', 'Shower is unavailable on macOS. Off disables CUA desktop control for this Bot.')
                : t('此 Bot 在独立虚拟屏中操作，不会通过 CUA 操作真实桌面。', 'This Bot uses a separate virtual screen. CUA won’t control the real desktop.')}
          </p>
          {draft !== saved && (
            <ActionBar>
              <Button variant="ghost" disabled={saving} onClick={() => { setDraft(saved); setError(''); }}>
                {t('取消', 'Cancel')}
              </Button>
              <Button loading={saving} onClick={() => void save()}>
                {draft === 'native' ? t('允许操控原生桌面', 'Allow native control')
                  : mac ? t('关闭电脑操控', 'Turn off control') : t('切换到虚拟屏', 'Switch to Shower')}
              </Button>
            </ActionBar>
          )}
        </>
      ) : !error && <p className="bs-section-hint" role="status">{t('正在读取操控模式…', 'Loading mode…')}</p>}
      {error && (
        <InlineNotice
          tone="error"
          title={error}
          action={!saved && <Button variant="secondary" onClick={() => setReload(value => value + 1)}>{t('重新读取', 'Reload')}</Button>}
        />
      )}
    </Section>
  );
}
