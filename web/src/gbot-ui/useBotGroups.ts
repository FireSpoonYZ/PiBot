import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNotice } from '../notice';
import { useBotAutoRise, useText } from '../ui';
import {
  botChatKey, canGroup, emptyLayout, forgetConversation, groupOf, INACTIVE, moveBot,
  INACTIVE_LABEL, parseLayout, reconcileLayout, reorderGroup, roomChatKey, UNGROUPED, UNGROUPED_LABEL,
  type BotGroup, type BotLayout, type GroupBot,
} from './botGroups';
import { applySyncedGroups, type SyncedBotGroups } from './botGroupSync';
import type { LegacyPins } from './chatPins';
import type { ScopeConversation } from './useScopeConversations';
import { normalizePartitionKey } from './scopeCache';

type Panel =
  | { kind: 'edit'; id?: string; add?: string }
  | { kind: 'move'; key: string }
  | { kind: 'order'; id: string };

type State = { scope: string; layout: BotLayout; failed: boolean; editSeq: number };
const memory = new Map<string, BotLayout>();
const storageKey = (scope: string) => 'pibot-bot-groups:v1:' + scope;

function loadLayout(scope: string): State {
  const fallback = memory.get(scope);
  if (fallback) return { scope, layout: fallback, failed: true, editSeq: 0 };
  try {
    const raw = scope && localStorage.getItem(storageKey(scope));
    return { scope, layout: raw ? parseLayout(raw) : emptyLayout(), failed: false, editSeq: 0 };
  } catch {
    return { scope, layout: emptyLayout(), failed: true, editSeq: 0 };
  }
}

export function useBotGroups(
  namespace: string | null,
  directory: readonly GroupBot[],
  localDeviceId: string,
  rooms: readonly ScopeConversation[],
  { pinnedKeys, removePin, error: pinError }: LegacyPins,
  active: boolean,
) {
  const t = useText();
  const { notify, dismiss } = useNotice();
  const [autoRise] = useBotAutoRise();
  const scope = namespace ? normalizePartitionKey(namespace) : '';
  const [saved, setSaved] = useState(() => loadLayout(scope));
  const [panel, setPanel] = useState<Panel | null>(null);
  const [editing, setEditing] = useState(false);
  if (saved.scope !== scope) {
    setSaved(loadLayout(scope));
    setPanel(null);
    setEditing(false);
  }
  const bots = useMemo(() => new Map(directory.filter(bot => canGroup(bot, localDeviceId))
    .map(bot => [botChatKey(bot), bot])), [directory, localDeviceId]);

  const layout = useMemo(() => {
    const times = [...bots].map(([key, bot]) => ({
      key, activity: Date.parse(bot.lastActivityAt || '') || 0, created: Date.parse(bot.createdAt) || 0,
    }));
    for (const room of rooms) {
      times.push({
        key: roomChatKey(room.scope.scope.scopeId), activity: Date.parse(room.lastActivityAt || '') || 0, created: 0,
      });
    }
    return reconcileLayout(saved.layout, times, autoRise, pinnedKeys);
  }, [bots, rooms, autoRise, pinnedKeys, saved.layout]);

  const current = useRef({ scope, layout, editSeq: saved.editSeq, failed: saved.failed });
  if (saved.scope === scope) {
    current.current = { scope, layout, editSeq: saved.editSeq, failed: saved.failed };
  }
  const save = useCallback((next: BotLayout, edited = false) => {
    if (!scope || current.current.scope !== scope) return;
    const editSeq = current.current.editSeq + (edited ? 1 : 0);
    let failed = false;
    try {
      localStorage.setItem(storageKey(scope), JSON.stringify(next));
      memory.delete(scope);
    } catch {
      memory.set(scope, next);
      failed = true;
    }
    current.current = { scope, layout: next, editSeq, failed };
    setSaved({ scope, layout: next, failed, editSeq });
  }, [scope]);

  useEffect(() => {
    if (!scope || scope !== saved.scope || layout === saved.layout || current.current.layout !== layout) return;
    dismiss('bot-group-change');
    // Do not overwrite an unreadable layout on startup. Retry storage on the next explicit edit.
    if (saved.failed) setSaved({ ...saved, layout });
    else save(layout);
  }, [scope, layout, saved, save, dismiss]);
  useEffect(() => {
    if (!active) {
      setEditing(false);
      setPanel(null);
    }
    return () => dismiss('bot-group-change');
  }, [active, dismiss, scope]);

  const change = useCallback((next: BotLayout, title?: string) => {
    if (!scope || current.current.layout !== layout || next === layout) return;
    dismiss('bot-group-change');
    save(next, true);
    if (title) notify({
      id: 'bot-group-change', tone: 'success', title, durationMs: 4800,
      action: {
        label: t('撤销', 'Undo'),
        onClick: () => {
          dismiss('bot-group-change');
          if (current.current.layout === next) save(layout, true);
        },
      },
    });
  }, [scope, layout, save, notify, dismiss, t]);

  const forgetChat = useCallback((key: string) => {
    if (current.current.scope !== scope) return;
    removePin(key);
    const before = current.current.layout;
    const next = forgetConversation(before, key);
    if (next !== before) {
      dismiss('bot-group-change');
      save(next, key.startsWith('bot:'));
    }
  }, [save, dismiss, scope, removePin]);

  const applySynced = useCallback((synced: SyncedBotGroups) => {
    if (!scope || current.current.scope !== scope) return;
    const next = applySyncedGroups(current.current.layout, synced);
    if (next === current.current.layout) return;
    dismiss('bot-group-change');
    save(next);
  }, [scope, save, dismiss]);

  const readSync = useCallback(() => current.current, []);

  const nameOf = (group: BotGroup) => group.id === INACTIVE ? t(...INACTIVE_LABEL)
    : group.id === UNGROUPED ? t(...UNGROUPED_LABEL) : group.name;
  const openMove = useCallback((key: string) => setPanel({ kind: 'move', key }), []);
  function move(key: string, id: string, before?: string) {
    const bot = bots.get(key);
    const group = layout.groups.find(g => g.id === id);
    if (!bot || !group) return;
    const name = nameOf(group);
    change(moveBot(layout, key, id, before), group.keys.includes(key)
      ? t(`已调整「${bot.role}」的位置`, `Reordered “${bot.role}”`)
      : t(`「${bot.role}」已移到「${name}」`, `Moved “${bot.role}” to “${name}”`));
  }
  function order(id: string, to: number) {
    const group = layout.groups.find(g => g.id === id);
    if (group) change(reorderGroup(layout, id, to),
      t(`「${nameOf(group)}」已移到第 ${to + 1} 位`, `Moved “${nameOf(group)}” to position ${to + 1}`));
  }
  const toggle = (id: string) => {
    if (!scope || current.current.layout !== layout) return;
    save({
      ...layout,
      groups: layout.groups.map(g => g.id === id ? { ...g, collapsed: !g.collapsed } : g),
    });
  };

  return {
    scope, layout, bots, panel: active ? panel : null, setPanel, editing, setEditing,
    nameOf, change, move, order, openMove, toggle, forgetChat,
    editSeq: saved.editSeq, storageFailed: saved.failed, readSync, applySynced,
    groupFor: (key: string) => scope && bots.has(key) ? groupOf(layout, key) : undefined,
    error: saved.failed ? t('分组未能读写本机存储，调整可能仅在本次使用中有效。',
      'Group storage is unavailable. Changes may last only for this session.') : pinError,
  };
}

export type BotGroups = ReturnType<typeof useBotGroups>;
