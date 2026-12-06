// Unified Bot session 消息来源徽标（web 共享，desktop/mobile 复用）。
// 契约：kind/botId/deviceId/channel 为稳定身份（仅内部 key/定位），名字仅显示；
// 所有可见文本/aria 只用面向用户的名字与自然回退，永不渲染 UUID/短 ID。
// 普通主聊及内部 Host 触发器隐藏徽标，自动任务来源例外；协作轮由调用方过滤。
// 消息正文里 Bot 自己写出的 ID 是历史内容，不篡改。
import { Bell, Calendar, ClipboardList, Clock, Mail, Zap } from 'lucide-react';
import type { MessageAttribution as MessageAttributionData } from './chatTurnModel';
import {
  extractScheduleTitleFromName,
  getAutomatedSourceKind,
  isWebhookAttribution,
  type AutomatedSourceKind,
} from './scheduleTurnHelpers.ts';
import { useText } from './ui';
import './MessageAttribution.css';

export {
  extractScheduleTitleFromName,
  getAutomatedSourceKind,
  isWebhookAttribution,
};
export type { AutomatedSourceKind };

export interface MessageAttributionProps {
  attribution: MessageAttributionData;
  className?: string;
}

const WEBHOOK_PREFIX_RE = /^webhook\s*[·:：-]\s*/i;
const GOOGLE_PREFIX_RE = /^google(?:\s+workspace)?\s*[·:：-]\s*/i;
const RULE_PREFIX_RE = /^(?:规则|rule)\s*[·:：-]\s*/i; // i18n-ok
const TASK_PREFIX_RE = /^(?:任务派发|任务|task(?:\s+dispatch)?)\s*[·:：-]\s*/i; // i18n-ok
const GENERIC_TASK_NAMES = new Set(['任务', '任务派发', 'task', 'task dispatch']); // i18n-ok
const CALENDAR_HINT_RE = /calendar|日历|日程/i; // i18n-ok
const MAIL_HINT_RE = /gmail|mail|邮件|邮箱/i; // i18n-ok

function channelLabel(channel: MessageAttributionData['channel'], t: (zh: string, en: string) => string): string {
  if (channel === 'primary') return t('私聊', 'DM');
  if (channel === 'dm') return t('Bot 私聊', 'bot DM');
  if (channel === 'room') return t('群聊', 'room');
  return channel;
}

function kindLabel(kind: MessageAttributionData['kind'], t: (zh: string, en: string) => string): string {
  if (kind === 'user') return t('用户', 'user');
  if (kind === 'bot') return t('Bot', 'bot');
  if (kind === 'host') return t('Host', 'host');
  return kind;
}

/** 来源可读名：有目录名用名字；bot 无名回退自然标签，绝不回退 botId。 */
function senderLabel(a: MessageAttributionData, t: (zh: string, en: string) => string): string {
  if (a.name && a.name.trim()) return a.name.trim();
  return a.kind === 'bot' ? t('未命名 Bot', 'Unnamed Bot') : kindLabel(a.kind, t);
}

interface AutomatedDisplay {
  primary: string;
  detail: string;
  icon: 'schedule' | 'webhook' | 'mail' | 'calendar' | 'rule' | 'task';
}

function resolveAutomatedDisplay(
  sourceKind: AutomatedSourceKind,
  rawName: string | undefined,
  t: (zh: string, en: string) => string,
): AutomatedDisplay {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';

  if (sourceKind === 'schedule') {
    const title = extractScheduleTitleFromName(trimmed);
    return {
      primary: t('定时任务', 'Schedule'),
      detail: title,
      icon: 'schedule',
    };
  }

  if (sourceKind === 'webhook') {
    const stripped = trimmed.replace(WEBHOOK_PREFIX_RE, '').trim();
    const detail = stripped && stripped.toLowerCase() !== 'webhook' ? stripped : '';
    return {
      primary: 'Webhook',
      detail,
      icon: 'webhook',
    };
  }

  if (sourceKind === 'google-workspace-rule') {
    const icon = CALENDAR_HINT_RE.test(trimmed)
      ? 'calendar'
      : MAIL_HINT_RE.test(trimmed)
        ? 'mail'
        : 'rule';
    if (!trimmed) {
      return { primary: t('Google 规则', 'Google rule'), detail: '', icon };
    }
    if (GOOGLE_PREFIX_RE.test(trimmed)) {
      const detail = trimmed.replace(GOOGLE_PREFIX_RE, '').trim();
      return {
        primary: 'Google',
        detail,
        icon,
      };
    }
    if (RULE_PREFIX_RE.test(trimmed)) {
      const detail = trimmed.replace(RULE_PREFIX_RE, '').trim();
      return {
        primary: t('规则', 'Rule'),
        detail,
        icon,
      };
    }
    if (/^google\b/i.test(trimmed)) {
      return { primary: trimmed, detail: '', icon };
    }
    return {
      primary: t('规则', 'Rule'),
      detail: trimmed,
      icon,
    };
  }

  // task_dispatch
  const stripped = trimmed.replace(TASK_PREFIX_RE, '').trim();
  const detail = stripped && !GENERIC_TASK_NAMES.has(stripped.toLowerCase()) ? stripped : '';
  return {
    primary: detail ? t('任务', 'Task') : t('任务派发', 'Task dispatch'),
    detail,
    icon: 'task',
  };
}

function AutomatedSourceIcon({ kind }: { kind: AutomatedDisplay['icon'] }) {
  switch (kind) {
    case 'schedule':
      return <Clock size={12} strokeWidth={2.1} aria-hidden="true" />;
    case 'webhook':
      return <Zap size={12} strokeWidth={2.1} aria-hidden="true" />;
    case 'calendar':
      return <Calendar size={12} strokeWidth={2.1} aria-hidden="true" />;
    case 'mail':
      return <Mail size={12} strokeWidth={2.1} aria-hidden="true" />;
    case 'rule':
      return <Bell size={12} strokeWidth={2.1} aria-hidden="true" />;
    case 'task':
      return <ClipboardList size={12} strokeWidth={2.1} aria-hidden="true" />;
  }
}

/**
 * 紧凑来源徽标：「名字 · 频道」或自动任务专属图标+标签 + 可选方向/类别小标签。
 * 设备与 ID 不出现在可见文本、title 或 aria-label 中（身份区分由宿主 knownBots 名字承担）。
 */
export function MessageAttribution({ attribution, className }: MessageAttributionProps) {
  const t = useText();
  const a = attribution;
  const sourceKind = getAutomatedSourceKind(a);
  if (!sourceKind && (a.channel === 'primary' || a.kind === 'host')) return null;

  const directionOutgoing = a.direction === 'outgoing';
  const isUser = a.kind === 'user';

  const categoryLabel =
    a.category === 'notice'
      ? t('通知', 'notice')
      : a.category === 'request'
        ? t('请求', 'request')
        : a.category === 'reply'
          ? t('回复', 'reply')
          : '';

  const automated = sourceKind ? resolveAutomatedDisplay(sourceKind, a.name, t) : null;
  const sender = automated ? automated.primary : senderLabel(a, t);
  const secondary = automated ? automated.detail : channelLabel(a.channel, t);

  const full = [sender, secondary, directionOutgoing ? t('发出', 'outgoing') : '', categoryLabel]
    .filter(Boolean)
    .join(' · ');

  return (
    <span
      className={`msg-attr msg-attr-${a.kind}${sourceKind ? ` msg-attr-source-${sourceKind}` : ''}${directionOutgoing ? ' msg-attr-out' : ' msg-attr-in'}${className ? ' ' + className : ''}`}
      title={full}
      aria-label={t(`来源：${full}`, `source: ${full}`)}
      data-channel={a.channel}
      data-kind={a.kind}
      data-source-kind={sourceKind ?? undefined}
      data-user={isUser ? 'true' : undefined}
    >
      {automated ? (
        <span className="msg-attr-icon" aria-hidden="true">
          <AutomatedSourceIcon kind={automated.icon} />
        </span>
      ) : null}
      <span className="msg-attr-sender">{sender}</span>
      {secondary ? (
        <>
          <span className="msg-attr-sep" aria-hidden="true">·</span>
          <span className="msg-attr-channel">{secondary}</span>
        </>
      ) : null}
      {directionOutgoing ? (
        <>
          <span className="msg-attr-sep" aria-hidden="true">·</span>
          <span className="msg-attr-dir">{t('发出', 'out')}</span>
        </>
      ) : null}
      {categoryLabel ? (
        <>
          <span className="msg-attr-sep" aria-hidden="true">·</span>
          <span className="msg-attr-category">{categoryLabel}</span>
        </>
      ) : null}
    </span>
  );
}

export default MessageAttribution;
