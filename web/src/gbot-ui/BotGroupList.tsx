import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Folder, FolderPlus, GripVertical, Moon, MoreHorizontal, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { ActionBar, Button, ConfirmDialog, IconButton, Overlay } from '../components/ui';
import { useTopLayerClose } from '../components/ui/Overlay';
import { GrokBotAvatar } from '../GrokBotAvatar';
import { botAvatarKey } from '../botAvatarSync';
import { useFlipList } from '../layout';
import { useText } from '../ui';
import { useCoarsePointer } from '../useCoarsePointer';
import {
  botChatKey, deleteGroup, editGroup, groupNameTaken, groupOf, INACTIVE, isCustomGroup, reorderGroup, restoreBot, roomChatKey, UNGROUPED_LABEL,
  type BotGroup, type GroupBot,
} from './botGroups';
import { useBotGroupDrag } from './useBotGroupDrag';
import type { BotGroups } from './useBotGroups';
import type { ScopeConversation } from './useScopeConversations';
import './bot-groups.css';

export function BotGroupButton({ model, bot }: { model: BotGroups; bot: GroupBot }) {
  const t = useText();
  const key = botChatKey(bot);
  const group = model.groupFor(key);
  if (!group) return null;
  const name = model.nameOf(group);
  const Icon = group.id === INACTIVE ? Moon : Folder;
  const label = t(`移动分组：${name}`, `Move to group: ${name}`);
  return (
    <button type="button" className="bot-group-trigger" aria-haspopup="dialog"
      aria-label={label} title={label} onClick={() => model.openMove(key)}>
      <Icon size={17} aria-hidden="true" />
      <span className="bot-group-name">{name}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </button>
  );
}

interface ListProps<T extends GroupBot> {
  model: BotGroups;
  bots: readonly T[];
  rooms: readonly ScopeConversation[];
  renderBot(bot: T): ReactNode;
  renderRoom(room: ScopeConversation): ReactNode;
  unread: ReadonlySet<string>;
  searching: boolean;
  showBots?: boolean;
  active: boolean;
}

export function BotGroupList<T extends GroupBot>({
  model, bots, rooms, renderBot, renderRoom, unread, searching, showBots = true, active,
}: ListProps<T>) {
  const t = useText();
  const root = useRef<HTMLDivElement>(null);
  const prefix = useId();
  const { layout, nameOf, setPanel, editing } = model;
  const byKey = new Map(bots.map(bot => [botChatKey(bot), bot]));
  const roomByKey = new Map(rooms.map(room => [roomChatKey(room.scope.scope.scopeId), room]));
  const roomKeys = layout.rooms.filter(key => roomByKey.has(key));
  const grouped = Boolean(model.scope && !searching && showBots);
  const sortable = active && grouped;
  useBotGroupDrag(root, model, sortable);
  useTopLayerClose(active && editing, {
    kind: 'floating', getElement: () => root.current, onClose: () => model.setEditing(false),
  });

  const sections = showBots ? layout.groups.map(group => ({
    group, keys: group.keys.filter(key => byKey.has(key) && model.bots.has(key)),
  })) : [];
  const order = sections.flatMap(({ group, keys }) =>
    [group.id, ...(group.collapsed && grouped ? [] : keys)]);
  useFlipList([...order, ...roomKeys], root, { enabled: active && !searching });

  function grip(label: string, onClick: () => void) {
    return <IconButton data-grip="" className="bot-sort-grip" label={label} onClick={onClick}>
      <GripVertical aria-hidden="true" />
    </IconButton>;
  }

  return (
    <div className="bot-groups" ref={root} data-sortable={sortable || undefined}>
      {sections.map(({ group, keys }, index) => {
        if (!grouped && !keys.length) return null;
        const name = nameOf(group);
        const open = !grouped || !group.collapsed;
        const count = keys.filter(key => unread.has(key)).length;
        const edit = () => setPanel({ kind: 'edit', id: group.id });
        const sort = () => setPanel({ kind: 'order', id: group.id });
        const listId = prefix + group.id;
        return (
          <section key={group.id} data-sort-group={group.id} aria-label={name}>
            {grouped && (
              <div className="bot-group-head" data-sort-head="" data-flip-key={group.id}>
                {editing && grip(t(`调整分组顺序：${name}`, `Reorder group: ${name}`), sort)}
                <button type="button" className="bot-group-fold" aria-expanded={open} aria-controls={listId}
                  title={t('点击展开或折叠，拖动调整分组顺序', 'Click to expand or collapse, drag to reorder groups')}
                  aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                  onClick={() => model.toggle(group.id)}
                  onKeyDown={event => {
                    if (!sortable || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                    event.preventDefault();
                    model.order(group.id, index + (event.key === 'ArrowUp' ? -1 : 1));
                  }}
                  onContextMenu={event => {
                    if (!sortable) return;
                    event.preventDefault();
                    sort();
                  }}>
                  <ChevronRight className="bot-group-chevron" size={16} aria-hidden="true" />
                  <span className="bot-group-name">{name}</span>
                  <span className="bot-group-count">{keys.length}</span>
                  {!open && count > 0 && <span className="bot-group-unread">{t(`${count} 未读`, `${count} unread`)}</span>}
                  {group.id === INACTIVE && <Moon size={16} aria-hidden="true" />}
                </button>
                {isCustomGroup(group) && <IconButton data-no-drag="" label={t(`管理分组：${name}`, `Manage group: ${name}`)} onClick={edit}>
                  <MoreHorizontal aria-hidden="true" />
                </IconButton>}
              </div>
            )}
            <div id={listId} hidden={!open}>
              {open && grouped && group.id === INACTIVE && (
                <p className="bot-group-help">{t('手动移入，仍可对话。新回复不会将 Bot 移出本组。',
                  'Move bots here manually. You can still chat; replies won’t move them out.')}</p>
              )}
              {open && !keys.length && isCustomGroup(group) && (
                <Button variant="ghost" leadingIcon={<Plus />} onClick={edit}>{t('添加 Bot', 'Add bots')}</Button>
              )}
              {open && keys.length > 0 && <ul className="bot-group-rows">
                {keys.map((key, i) => {
                  const bot = byKey.get(key)!;
                  const move = () => model.openMove(key);
                  return (
                    <li key={key} data-sort-key={key} data-flip-key={key}
                      onKeyDown={event => {
                        if (!sortable || event.target !== event.currentTarget.querySelector('.gbot-conversation-row') ||
                            !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                        event.preventDefault();
                        event.stopPropagation();
                        const up = event.key === 'ArrowUp';
                        if (up ? i > 0 : i < keys.length - 1) model.move(key, group.id, keys[i + (up ? -1 : 2)]);
                      }}>
                      {editing && grouped ? (
                        <>
                          {grip(t(`调整位置：${bot.role}`, `Reorder: ${bot.role}`), move)}
                          <button type="button" className="bot-group-member" onClick={move}>
                            <Member bot={bot} />
                            <span className="bot-group-link">{t('移动', 'Move')}</span>
                          </button>
                        </>
                      ) : renderBot(bot)}
                    </li>
                  );
                })}
              </ul>}
            </div>
          </section>
        );
      })}
      {roomKeys.length > 0 && <>
        {!searching && showBots && <h3 className="bot-group-rooms">{t('群聊', 'Group chats')}</h3>}
        <ul className="bot-group-rows">
          {roomKeys.map(key => <li key={key} data-flip-key={key}>{renderRoom(roomByKey.get(key)!)}</li>)}
        </ul>
      </>}
    </div>
  );
}

function Member({ bot }: { bot: GroupBot }) {
  const device = bot.hostLabel || bot.deviceName;
  return <>
    <GrokBotAvatar botKey={botAvatarKey(bot)} roleName={bot.role} isPrimary={bot.isPrimary} starBadge={bot.isPrimary} size={34} />
    <span className="bot-group-member-name">
      <span>{bot.role}</span>
      {device && <small>{device}</small>}
    </span>
  </>;
}

function OrderButtons({ index, total, onChange }: { index: number; total: number; onChange(index: number): void }) {
  const t = useText();
  return <div className="bot-group-order">
    <Button variant="secondary" disabled={index <= 0} leadingIcon={<ArrowUp />} onClick={() => onChange(index - 1)}>
      {t('上移', 'Move up')}
    </Button>
    <Button variant="secondary" disabled={index >= total - 1} leadingIcon={<ArrowDown />} onClick={() => onChange(index + 1)}>
      {t('下移', 'Move down')}
    </Button>
  </div>;
}

function Editor({ model, group, add }: { model: BotGroups; group?: BotGroup; add?: string }) {
  const t = useText();
  const coarse = useCoarsePointer();
  const id = useId();
  const { bots, layout, nameOf, change, setPanel } = model;
  const [name, setName] = useState(group?.name ?? '');
  const [position, setPosition] = useState(() => group ? layout.groups.indexOf(group) : -1);
  const [changes, setChanges] = useState(() => new Map<string, boolean>(add ? [[add, true]] : []));
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const close = () => setPanel(null);
  const title = group ? t('编辑分组', 'Edit group') : t('新建分组', 'New bot group');
  const save = () => {
    const value = name.trim();
    if (!value) return setError(t('请填写分组名称。', 'Enter a group name.'));
    if (groupNameTaken(layout, value, group?.id)) {
      return setError(t('分组名称已存在，请换个名称。', 'That name is already in use.'));
    }
    const current = new Map([...changes].filter(([key]) => bots.has(key)));
    const ordered = group ? reorderGroup(layout, group.id, position) : layout;
    const next = editGroup(ordered, group?.id, value, current);
    change(next, group ? t(`已保存「${value}」`, `Saved “${value}”`) : t(`已创建「${value}」`, `Created “${value}”`));
    close();
  };
  if (confirmDelete && group) {
    const savedName = nameOf(group);
    return <ConfirmDialog open danger title={t(`删除「${savedName}」？`, `Delete “${savedName}”?`)}
      description={t('组内 Bot 会移到「未分组」，所有对话都会保留。', 'Bots move to Ungrouped. All conversations are kept.')}
      confirmLabel={t('删除分组', 'Delete group')} onCancel={() => setConfirmDelete(false)}
      onConfirm={() => {
        change(deleteGroup(layout, group.id), t(`已删除「${savedName}」`, `Deleted “${savedName}”`));
        close();
      }} />;
  }
  return <Overlay open title={title} variant={coarse ? 'sheet' : 'center'} onOpenChange={close}
    footer={<ActionBar align="between">
      {group ? <Button variant="ghost" className="bot-group-delete" leadingIcon={<Trash2 />}
        onClick={() => setConfirmDelete(true)}>{t('删除分组', 'Delete group')}</Button>
        : <Button variant="ghost" onClick={close}>{t('取消', 'Cancel')}</Button>}
      <Button type="submit" form={id}>{group ? t('保存', 'Save') : t('创建', 'Create')}</Button>
    </ActionBar>}>
    <form id={id} onSubmit={event => { event.preventDefault(); save(); }}>
      <label className="bot-group-field">
        {t('分组名称', 'Group name')}
        <input value={name} autoComplete="off" onChange={event => { setName(event.target.value); setError(''); }}
          maxLength={24} placeholder={t('如：项目协作', 'e.g. Project work')} aria-invalid={Boolean(error)} />
      </label>
      {error && <p className="bot-group-error" role="alert">{error}</p>}
      {group && <OrderButtons index={position} total={layout.groups.length} onChange={setPosition} />}
      {group && position !== layout.groups.indexOf(group) && <p className="bot-group-help" role="status">
        {t(`保存后排在第 ${position + 1} 位`, `Position after saving: ${position + 1}`)}
      </p>}
      <p className="bot-group-help">{group
        ? t('勾选可移入本组，取消勾选会移到「未分组」。', 'Select bots to move them here. Unchecked members go to Ungrouped.')
        : t('可选择要移入的 Bot，也可以先创建空组。', 'Select bots to move here, or start with an empty group.')}</p>
      {layout.groups.map(source => source.keys.map(key => {
        const bot = bots.get(key);
        if (!bot) return null;
        return <label className="bot-group-member" key={key}>
          <input type="checkbox" checked={changes.get(key) ?? (source === group)}
            onChange={event => {
              const next = new Map(changes);
              if (event.target.checked === (source === group)) next.delete(key);
              else next.set(key, event.target.checked);
              setChanges(next);
            }} />
          <Member bot={bot} />
          {source !== group && <small className="bot-member-source">{nameOf(source)}</small>}
        </label>;
      }))}
    </form>
  </Overlay>;
}

export function BotGroupDialogs({ model }: { model: BotGroups }) {
  const t = useText();
  const coarse = useCoarsePointer();
  const { layout, panel, setPanel, nameOf, change, bots } = model;
  const trigger = useRef<HTMLElement | null>(null);
  const open = Boolean(panel);
  useLayoutEffect(() => {
    const element = document.activeElement;
    if (open) {
      trigger.current = element instanceof HTMLElement && element !== document.body ? element : null;
    } else {
      if (trigger.current?.isConnected && element === document.body) trigger.current.focus({ preventScroll: true });
      trigger.current = null;
    }
  }, [open]);
  const close = () => setPanel(null);
  if (!panel || !model.scope) return null;
  const group = 'id' in panel ? layout.groups.find(g => g.id === panel.id) : undefined;
  if (panel.kind === 'edit') return <Editor model={model} group={group} add={panel.add} />;
  const variant = coarse ? 'sheet' : 'center';
  if (panel.kind === 'order' && group) return <Overlay open title={nameOf(group)} variant={variant} onOpenChange={close}>
    <OrderButtons index={layout.groups.indexOf(group)} total={layout.groups.length}
      onChange={to => { model.order(group.id, to); close(); }} />
  </Overlay>;
  if (panel.kind !== 'move') return null;
  const key = panel.key;
  const bot = bots.get(key);
  const source = groupOf(layout, key);
  if (!source || !bot) return null;
  const keys = source.keys.filter(k => bots.has(k));
  const index = keys.indexOf(key);
  const origin = layout.groups.find(g => g.id === layout.previous[key]?.id);
  const home = origin ? nameOf(origin) : t(...UNGROUPED_LABEL);
  return <Overlay open title={t(`移动「${bot.role}」`, `Move “${bot.role}”`)} variant={variant} onOpenChange={close}>
    {source.id === INACTIVE && <Button variant="ghost" leadingIcon={<RotateCcw />} onClick={() => {
      change(restoreBot(layout, key), t(`已移回「${home}」`, `Moved back to “${home}”`));
      close();
    }}>{t(`移回「${home}」`, `Return to “${home}”`)}</Button>}
    {layout.groups.map(g => <button key={g.id} type="button" className="bot-group-option" disabled={g === source}
      aria-current={g === source ? 'true' : undefined} onClick={() => { model.move(key, g.id); close(); }}>
      {g.id === INACTIVE ? <Moon size={18} /> : <Folder size={18} />}
      <span className="bot-group-name">{nameOf(g)}</span>
      {g === source && <Check size={18} />}
    </button>)}
    <Button variant="ghost" leadingIcon={<FolderPlus />} onClick={() => setPanel({ kind: 'edit', add: key })}>
      {t('新建分组', 'New bot group')}
    </Button>
    {keys.length > 1 && <OrderButtons index={index} total={keys.length}
      onChange={to => { model.move(key, source.id, keys[to < index ? to : to + 1]); close(); }} />}
  </Overlay>;
}
