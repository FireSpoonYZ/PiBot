import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button, registerOverlayBackHandler } from '../components/ui';
import { mobileHaptic } from '../native/tauri-host';
import { useText } from '../ui';
import { isCoarsePointer, useCoarsePointer } from '../useCoarsePointer';
import type { GlobalTasksController } from './useGlobalTasks';

export interface TaskCreateViewProps {
  controller: GlobalTasksController;
  onClose: () => void;
}

export function TaskCreateView({ controller, onClose }: TaskCreateViewProps) {
  const t = useText();
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const isCoarse = useCoarsePointer();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const trimmed = controller.createDraft.trim();
  const hasDraft = trimmed.length > 0;
  const effectiveError = validationError || submitError;

  // Focus textarea on mount ONLY on non-coarse pointers so touch keyboards never pop up unexpectedly.
  useEffect(() => {
    if (isCoarsePointer()) return;
    textareaRef.current?.focus();
  }, []);

  const handleBack = useCallback(() => {
    if (submitting) return;
    controller.markDraftLeftUnpublished();
    onClose();
  }, [controller, onClose, submitting]);

  const handleBackRef = useRef(handleBack);
  handleBackRef.current = handleBack;

  useEffect(() => {
    return registerOverlayBackHandler(() => {
      handleBackRef.current();
    });
  }, []);

  const handleSubmit = async () => {
    if (submitting) return;
    if (!hasDraft) {
      setValidationError(t('请先写下任务内容再发布。', 'Please describe the task before publishing.'));
      textareaRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setValidationError(null);
    setSubmitError(null);
    try {
      await controller.createTask({ text: trimmed });
      mobileHaptic('confirm');
      onClose();
    } catch (err) {
      setSubmitError(
        err instanceof Error && err.message
          ? err.message
          : String(err || t('发布任务失败', 'Failed to publish task')),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      handleBack();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const handleViewKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.defaultPrevented) return;
    if (event.key === 'Escape' && !submitting) {
      event.preventDefault();
      handleBack();
    }
  };

  const describedBy = [hintId, effectiveError ? errorId : ''].filter(Boolean).join(' ');

  return (
    <div className="tasks-scroll" onKeyDown={handleViewKeyDown}>
      <div className="tasks-container">
        <header className="detail-topbar">
          <Button variant="ghost" className="back-btn" leadingIcon={<ArrowLeft />} onClick={handleBack} disabled={submitting}>
            {t('任务', 'Tasks')}
          </Button>
        </header>

        <section className="create-page">
          <h1><label htmlFor={inputId}>{t('新建任务', 'New task')}</label></h1>
          <textarea
            ref={textareaRef}
            id={inputId}
            className="create-page-textarea"
            value={controller.createDraft}
            aria-invalid={Boolean(effectiveError) || undefined}
            aria-describedby={describedBy}
            onChange={event => {
              setValidationError(null);
              setSubmitError(null);
              controller.setCreateDraft(event.target.value);
            }}
            onKeyDown={handleKeyDown}
            placeholder={t('需要 Bot 做什么？', 'What should the Bot do?')}
            disabled={submitting}
          />

          {effectiveError ? (
            <div id={errorId} className="tasks-error-strip" role="alert">
              <span>{effectiveError}</span>
            </div>
          ) : null}

          <div className="create-page-footer">
            <span id={hintId} className="create-page-hint">
              {hasDraft && controller.showDraftSaved
                ? t('已恢复未发布的草稿', 'Draft restored')
                : t('Bot 会自动安排分工', 'A Bot will assign the work')}
              {!isCoarse && t(' · Ctrl/⌘+Enter 发布 · Esc 返回', ' · Ctrl/⌘+Enter to publish · Esc to go back')}
            </span>
            <Button disabled={!hasDraft || submitting} onClick={() => void handleSubmit()}>
              {submitting ? t('发布中…', 'Publishing…') : t('发布任务', 'Publish task')}
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}
