import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, BellOff } from 'lucide-react';
import type { BotDirectoryEntry } from '../../host-core/index.js';
import { useNotice } from '../../web/src/notice';
import { useText } from '../../web/src/ui';
import { chatKey, newReplies } from './directory';
import workerUrl from './notifications-worker.js?url&no-inline';

const preference = 'center-chat-notifications';

function optedIn() {
  try {
    return typeof Notification !== 'undefined' && Notification.permission === 'granted' && localStorage.getItem(preference) === 'on';
  } catch {
    return false;
  }
}

// Mobile browsers may expose Notification but require a service worker to display it.
// The worker has no fetch handler, push subscription or access to the chat client.
async function mobileRegistration() {
  const registration = await navigator.serviceWorker.register(workerUrl);
  const worker = registration.installing ?? registration.waiting;
  if (!registration.active && worker) {
    await new Promise<void>((resolve, reject) => {
      const changed = () => {
        if (worker.state !== 'activated' && worker.state !== 'redundant') return;
        worker.removeEventListener('statechange', changed);
        if (worker.state === 'activated') resolve();
        else reject(new Error('Notification worker unavailable'));
      };
      worker.addEventListener('statechange', changed);
      changed();
    });
  }
  return registration;
}

export function useReplyNotifications(bots: BotDirectoryEntry[] | null, onSelect: (key: string) => void) {
  const t = useText();
  const notice = useNotice();
  const navigate = useNavigate();
  const [enabled, setEnabled] = useState(optedIn);
  const [busy, setBusy] = useState(false);
  const previous = useRef<BotDirectoryEntry[] | null>(null);
  const shown = useRef(new Map<string, { id: string; notification?: Notification }>());
  const open = useEffectEvent((key: string) => {
    if (!bots?.some(bot => chatKey(bot) === key)) return;
    window.focus();
    onSelect(key);
    navigate('/');
  });

  useEffect(() => {
    if (!enabled) return;
    const active = shown.current;
    const handleClick = (event: MessageEvent) => {
      if (event.data?.type !== 'pibot-reply') return;
      for (const [key, { id }] of active) {
        if (event.data.id !== id) continue;
        active.delete(key);
        open(key);
        break;
      }
    };
    navigator.serviceWorker?.addEventListener('message', handleClick);
    return () => {
      navigator.serviceWorker?.removeEventListener('message', handleClick);
      for (const { notification } of active.values()) notification?.close();
      active.clear();
    };
  }, [enabled]);

  useEffect(() => {
    const before = previous.current;
    previous.current = bots;
    if (!enabled || !before || !bots || before === bots || Notification.permission !== 'granted' ||
        (!document.hidden && document.hasFocus())) return;
    const active = shown.current;
    for (const bot of newReplies(before, bots)) {
      const key = chatKey(bot);
      const body = t(`「${bot.role}」有新回复`, `New reply from ${bot.role}`);
      const id = crypto.randomUUID();
      const current = () => active.get(key)?.id === id;
      active.get(key)?.notification?.close();
      active.set(key, { id });
      try {
        const notification = new Notification('PiBot', { body, icon: '/icon.png', tag: key });
        active.set(key, { id, notification });
        notification.onclick = () => {
          if (current()) open(key);
          notification.close();
        };
        notification.onclose = () => { if (current()) active.delete(key); };
      } catch {
        void mobileRegistration().then(registration => {
          if (current()) registration.active?.postMessage({ type: 'pibot-reply', id, body });
        }).catch(() => { if (current()) active.delete(key); });
      }
    }
  }, [bots, enabled, t]);

  if (typeof Notification === 'undefined' || !window.isSecureContext) return null;
  const label = enabled ? t('关闭回复通知', 'Turn off reply notifications') : t('开启回复通知', 'Turn on reply notifications');
  async function toggle() {
    setBusy(true);
    try {
      if (!enabled && Notification.permission !== 'granted') {
        const permission = Notification.permission === 'denied' ? 'denied' : await Notification.requestPermission();
        if (permission !== 'granted') {
          if (permission === 'denied') notice.notify({
            id: 'reply-notifications', tone: 'info',
            title: t('浏览器已阻止通知', 'Notifications are blocked'),
            detail: t('请在浏览器的网站设置中允许通知，然后重试。', 'Allow notifications in site settings and try again.'),
          });
          return;
        }
      }
      notice.dismiss('reply-notifications');
      setEnabled(!enabled);
      try { localStorage.setItem(preference, enabled ? 'off' : 'on'); } catch { /* Tab only. */ }
    } catch {
      notice.notify({ id: 'reply-notifications', tone: 'warning', title: t('此浏览器无法开启通知', 'Notifications unavailable in this browser') });
    } finally {
      setBusy(false);
    }
  }

  return (
    <button className="cw-icon-btn" type="button" aria-label={label} title={label}
      aria-pressed={enabled} disabled={busy} onClick={toggle}>
      {enabled ? <Bell size={19} aria-hidden="true" /> : <BellOff size={19} aria-hidden="true" />}
    </button>
  );
}
