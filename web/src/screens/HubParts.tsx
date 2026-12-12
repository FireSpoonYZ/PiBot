import { useId, type ReactNode } from 'react';
import { Pencil } from 'lucide-react';
import { useConversationRowInteractions } from '../gbot-ui';
import { useText } from '../ui';
import { BOT_PRESET_CATEGORIES, type BotPresetCategory } from '../hub/shared';
import { botPresetCategoryLabel } from '../bot-settings/presetLabels';

export function BotIdentityFields({
  avatar, onChooseAvatar, name, onChangeName, purpose, onChangePurpose,
}: {
  avatar: ReactNode;
  onChooseAvatar(): void;
  name: string;
  onChangeName(value: string): void;
  purpose: string;
  onChangePurpose(value: string): void;
}) {
  const t = useText();
  const nameId = useId();
  const purposeId = useId();
  return (
    <section className="bot-identity-fields">
      <button type="button" className="grok-profile-avatar-btn" onClick={onChooseAvatar} aria-label={t('选择头像', 'Choose avatar')}>
        {avatar}
        <span className="grok-avatar-pencil-badge"><Pencil size={16} aria-hidden="true" /></span>
      </button>
      <div className="grok-field-section">
        <label className="grok-section-label" htmlFor={nameId}>{t('名称', 'Name')}</label>
        <input id={nameId} className="grok-card-input" aria-required="true" value={name}
          onChange={event => onChangeName(event.target.value)} placeholder={t('输入 Bot 名称', 'Bot name')} />
      </div>
      <div className="grok-field-section bot-purpose">
        <label className="grok-section-label" htmlFor={purposeId}>{t('用途（选填）', 'Purpose (optional)')}</label>
        <input id={purposeId} className="grok-card-input" value={purpose}
          onChange={event => onChangePurpose(event.target.value)} placeholder={t('例如：整理会议记录', 'e.g. Summarize meeting notes')} />
      </div>
    </section>
  );
}

export function PresetCategorySelect({ value, onChange }: {
  value: BotPresetCategory | 'all';
  onChange(category: BotPresetCategory | 'all'): void;
}) {
  const t = useText();
  return (
    <label className="bot-preset-category">
      {t('模板分类', 'Category')}
      <select value={value} onChange={event => onChange(event.target.value as BotPresetCategory | 'all')}>
        {(['all', ...BOT_PRESET_CATEGORIES] as const).map(category => (
          <option key={category} value={category}>{botPresetCategoryLabel(category, t)}</option>
        ))}
      </select>
    </label>
  );
}

/** 归档 Bot 行：div + 上游 hook 交互；内部操作按钮不触发长按菜单，也不进入聊天。 */
export function HubArchivedRow({
  onOpen,
  onOpenMenu,
  className = '',
  children,
}: {
  onOpen: () => void;
  onOpenMenu: (position: { x: number; y: number }) => void;
  className?: string;
  children: ReactNode;
}) {
  const interactions = useConversationRowInteractions({ onOpen, onOpenMenu });
  // 共享 hook 已忽略嵌套控件起点；move/up/leave 无条件转发，否则按下行文本、
  // 抬起在内按钮时会残留计时器。仅在焦点位于行自身时处理键盘交互，避免拦截内按钮的 Enter/Space。
  return (
    <div
      className={`hub-bot-row is-archived${className ? ` ${className}` : ''}`}
      role="listitem"
      tabIndex={0}
      {...interactions}
      onKeyDown={e => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
          return;
        }
        interactions.onKeyDown(e);
      }}
    >
      {children}
    </div>
  );
}
