import { useEffect, useMemo, useState } from 'react';
import type { PendingRecord, QueuedTurnItem } from '../../host-core/index.js';
import type { BotActivity } from './botActivity';
import type { DesktopIdentity, DesktopPanelApi } from './connection/types';
import { mergeQueuedStripItems } from './composerFlowControl';
import { listPendingForRecall } from './queuedRecall';

interface QueuePreview {
  api?: DesktopPanelApi | null;
  identity?: DesktopIdentity | null;
  botId: string;
  active: boolean;
  hostItems?: readonly QueuedTurnItem[] | null;
  activity: BotActivity;
  admission?: { requestId: string; phase: string } | null;
}

export function useQueuedStripItems({ api, identity, botId, active, hostItems, activity, admission }: QueuePreview) {
  // A directory refresh can replace the identity object without changing its owner.
  const owner = useMemo(() => active && api && identity ? { api, identity, botId } : null,
    [active, api, botId, identity?.profileId, identity?.kind, identity?.targetDeviceId, identity?.generation]);
  const [page, setPage] = useState<{ owner: typeof owner; records: PendingRecord[] }>();

  useEffect(() => {
    if (!owner) return;
    const target = owner;
    let disposed = false;
    let reading = false;
    let dirty = false;
    let timer: number | undefined;

    function refresh() {
      window.clearTimeout(timer);
      if (disposed || document.hidden) return;
      if (reading) {
        dirty = true;
        return;
      }
      reading = true;
      dirty = false;
      // Other processes do not publish to this broker. Keep a slower idle check.
      let delay = 2000;
      void listPendingForRecall(target).then(({ records }) => {
        if (disposed || dirty || document.hidden) return;
        if (!records.length) delay = 15000;
        setPage(prev => !records.length && prev?.owner === target && !prev.records.length
          ? prev : { owner: target, records });
      }).catch(() => {
        // Keep the last preview until a successful local read.
      }).finally(() => {
        reading = false;
        if (!disposed && !document.hidden) timer = window.setTimeout(refresh, dirty ? 0 : delay);
      });
    }

    const unsubscribe = target.api.subscribePending(refresh);
    document.addEventListener('visibilitychange', refresh);
    refresh();
    return () => {
      disposed = true;
      unsubscribe();
      document.removeEventListener('visibilitychange', refresh);
      window.clearTimeout(timer);
    };
  }, [owner]);

  const records = page?.owner === owner ? page.records : null;
  const admitted = admission?.phase !== 'queued' ? admission?.requestId : null;
  const preparing = activity.phase === 'preparing' ? activity.requestId : null;
  return useMemo(() => {
    const items = mergeQueuedStripItems(hostItems, records, botId, identity?.targetDeviceId);
    return items.filter(item => item.requestId !== admitted && item.requestId !== preparing);
  }, [hostItems, records, botId, identity?.targetDeviceId, admitted, preparing]);
}
