import { RefreshCw, Square, X, Zap } from 'lucide-react';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { getSteerModifierLabel, useModifierSteerPreview } from '../composer-enhancements';
import type { TurnDeliveryMode } from '../native';
import { SendButtonIcon } from '../SendButtonIcon';
import { useText } from '../ui';

interface ComposerShellProps {
  rowRef: RefObject<HTMLDivElement | null>;
  editing: boolean;
  children: ReactNode;
  attachment: ReactNode;
  meta: ReactNode;
  actions: ReactNode;
}

export function ComposerShell({ rowRef, editing, children, attachment, meta, actions }: ComposerShellProps) {
  return (
    <div ref={rowRef} className={`grok-composer-row grok-composer-pill${editing ? ' is-editing' : ''}`}>
      {children}
      <div className="grok-composer-toolbar">
        {attachment}
        {meta}
        {actions}
      </div>
    </div>
  );
}

interface ComposerActionsProps {
  hasDraft: boolean;
  editing: boolean;
  editSubmitting: boolean;
  waiting: boolean;
  sendDisabled: boolean;
  queue: boolean;
  canSteer: boolean;
  coarsePointer: boolean;
  showStop: boolean;
  stopping: boolean;
  voiceButton?: ReactElement | null;
  onSend(delivery: TurnDeliveryMode): void;
  onCancelEdit?(): void;
  onStop(): void;
}

export function ComposerActions({
  hasDraft, editing, editSubmitting, waiting, sendDisabled, queue, canSteer, coarsePointer,
  showStop, stopping, voiceButton, onSend, onCancelEdit, onStop,
}: ComposerActionsProps) {
  const t = useText();
  const busy = !stopping && (waiting || editSubmitting);
  const ready = hasDraft && !busy && !stopping;
  const showSteer = ready && canSteer && !editing && !voiceButton;
  const steerPreview = useModifierSteerPreview(showSteer && !coarsePointer && !sendDisabled);
  const modifier = getSteerModifierLabel();
  const cancelLabel = t('取消编辑 (Esc)', 'Cancel editing (Esc)');
  const sendLabel = editing ? t('保存并重发', 'Save & resend') : queue ? t('排队发送', 'Queue message') : t('发送', 'Send');

  return (
    <div className="grok-composer-actions">
      {editing && onCancelEdit ? (
        <button
          type="button"
          className="grok-composer-edit-cancel-btn"
          aria-label={cancelLabel}
          title={cancelLabel}
          disabled={editSubmitting}
          onClick={onCancelEdit}
        >
          <X size={15} aria-hidden="true" />
        </button>
      ) : null}
      {showSteer ? (
        <button
          type="button"
          className={`grok-composer-steer-btn${steerPreview ? ' is-steer-preview' : ''}`}
          data-steer-preview={steerPreview ? 'true' : undefined}
          aria-label={t('打断并立即发送', 'Interrupt & send immediately')}
          title={coarsePointer ? undefined : t(`打断并立即发送 (${modifier}+Enter)`, `Interrupt & send immediately (${modifier}+Enter)`)}
          disabled={sendDisabled}
          onClick={() => onSend('steer')}
        >
          <Zap size={16} aria-hidden="true" />
        </button>
      ) : null}
      {showStop || stopping ? (
        <button
          type="button"
          className="grok-composer-action-pill stop"
          aria-label={stopping ? t('正在停止…', 'Stopping…') : t('停止此 Bot', 'Stop this bot')}
          disabled={stopping}
          onClick={onStop}
        >
          {stopping ? <RefreshCw size={14} className="grok-spin" aria-hidden="true" /> : <Square size={15} aria-hidden="true" />}
        </button>
      ) : null}
      {voiceButton ?? (
        <button
          type="button"
          className="grok-composer-action-pill send"
          aria-label={busy ? t('正在等待…', 'Waiting…') : sendLabel}
          aria-busy={busy}
          disabled={!ready || sendDisabled}
          onClick={() => onSend('followUp')}
        >
          <SendButtonIcon busy={busy} />
        </button>
      )}
    </div>
  );
}
