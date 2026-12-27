import { useCallback, useEffect, useRef, useState } from 'react';
import { createBotDirectorySyncScheduler } from '../../desktop/web/src/botDirectorySync';
import type { BotDirectoryEntry } from '../../host-core/index.js';
import type { CenterTransport } from '../../web/src/center-admin/types';
import { createCenterApi } from '../../web/src/center-admin/transport';
import { createChatDirectory } from './directory';
import type { WebChatClient } from './transport';

export function useChatDirectory(
  chat: WebChatClient | null,
  transport: CenterTransport,
  interrupted: boolean,
  onRetry: () => void,
) {
  const [bots, setBots] = useState<BotDirectoryEntry[] | null>(null);
  const [directoryError, setDirectoryError] = useState(false);
  const [selectedKey, onSelect] = useState<string | null>(null);
  const scheduler = useRef<ReturnType<typeof createBotDirectorySyncScheduler> | null>(null);
  const refresh = useCallback(() => {
    if (interrupted) onRetry();
    else scheduler.current?.trigger();
  }, [interrupted, onRetry]);

  useEffect(() => {
    if (!chat || interrupted) return;
    let active = true;
    const { api } = chat;
    const sync = createChatDirectory(createCenterApi(transport).getBotSync);
    const poller = createBotDirectorySyncScheduler({
      async load() {
        try {
          const snapshot = await api.init();
          if (!active) return 'ignored';
          if (!api.identity) api.setIdentity({ profileId: snapshot.clientId, kind: 'relay', targetDeviceId: '' });
          const next = await sync();
          if (!active) return 'ignored';
          api.setTransportConnected(true);
          setBots(next);
          setDirectoryError(false);
          return 'poll';
        } catch {
          if (active) setDirectoryError(true);
          return 'error';
        }
      },
    });
    scheduler.current = poller;
    poller.start();
    window.addEventListener('focus', poller.trigger);
    return () => {
      active = false;
      scheduler.current = null;
      window.removeEventListener('focus', poller.trigger);
      poller.dispose();
    };
  }, [chat, transport, interrupted]);

  return { bots, selectedKey, onSelect, directoryError, onRefresh: refresh };
}
