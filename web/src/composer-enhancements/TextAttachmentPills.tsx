import { Check, Copy, FileText, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dialog } from '../components/ui';
import { useText } from '../ui';
import { countTextLines, type PastedTextAttachment } from './textAttachmentHelpers.ts';
import './composer-enhancements.css';

export {
  TEXT_PILL_MAX_CHARS,
  TEXT_PILL_MAX_LINES,
  countTextLines,
  createPastedTextAttachment,
  serializeMessageWithTextAttachments,
  shouldConvertPasteToTextPill,
  type PastedTextAttachment,
} from './textAttachmentHelpers.ts';

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand for restricted WebViews.
  }
  if (typeof document === 'undefined' || !document.body) return false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export interface TextAttachmentPillsProps {
  attachments: readonly PastedTextAttachment[];
  onRemove?: (id: string) => void;
  disabled?: boolean;
  className?: string;
}

export function TextAttachmentPills({
  attachments,
  onRemove,
  disabled = false,
  className = '',
}: TextAttachmentPillsProps) {
  const t = useText();
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const previewAttachment = previewId
    ? (attachments.find((item) => item.id === previewId) ?? null)
    : null;

  useEffect(() => {
    if (previewId && !previewAttachment) {
      setPreviewId(null);
    }
  }, [previewId, previewAttachment]);

  useEffect(() => {
    setCopyState('idle');
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [previewId]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    if (!previewAttachment) return;
    const ok = await copyTextSafe(previewAttachment.content);
    setCopyState(ok ? 'copied' : 'error');
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopyState('idle');
    }, 1800);
  }, [previewAttachment]);

  if (attachments.length === 0) return null;

  const displayNameOf = (att: PastedTextAttachment, idx: number) =>
    att.name.trim() || t(`粘贴文本-${idx + 1}`, `Pasted text-${idx + 1}`);

  const previewIndex = previewAttachment
    ? Math.max(0, attachments.findIndex((item) => item.id === previewAttachment.id))
    : 0;
  const previewTitle = previewAttachment ? displayNameOf(previewAttachment, previewIndex) : '';

  return (
    <>
      <div
        className={['ce-text-pills', className].filter(Boolean).join(' ')}
        role="list"
        aria-label={t('粘贴文本附件', 'Pasted text attachments')}
      >
        {attachments.map((att, idx) => {
          const name = displayNameOf(att, idx);
          const lineCount = att.lines > 0 ? att.lines : countTextLines(att.content);
          return (
            <div key={att.id} role="listitem" className="ce-text-pill">
              <button
                type="button"
                className="ce-text-pill-open"
                aria-haspopup="dialog"
                onClick={() => setPreviewId(att.id)}
                title={t(`预览 ${name}（${lineCount} 行 · ${att.chars} 字符）`, `Preview ${name} (${lineCount} lines · ${att.chars} chars)`)}
              >
                <FileText size={18} className="ce-text-pill-icon" aria-hidden="true" />
                <span className="ce-text-pill-name">{name}</span>
                <span className="ce-text-pill-dot" aria-hidden="true">·</span>
                <span className="ce-text-pill-meta tabular-nums">
                  {t(`${lineCount} 行`, `${lineCount} lines`)}
                </span>
              </button>
              {onRemove ? (
                <button
                  type="button"
                  className="ce-text-pill-remove"
                  disabled={disabled}
                  aria-label={t(`移除 ${name}`, `Remove ${name}`)}
                  title={t('移除此粘贴文本', 'Remove pasted text')}
                  onClick={() => onRemove(att.id)}
                >
                  <X size={18} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      <Dialog
        open={Boolean(previewAttachment)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPreviewId(null);
        }}
        title={previewTitle}
        description={
          previewAttachment
            ? t(`共 ${previewAttachment.lines} 行，${previewAttachment.chars} 字符`, `${previewAttachment.lines} lines, ${previewAttachment.chars} characters`)
            : undefined
        }
        className="ce-text-preview-dialog"
      >
        {previewAttachment ? (
          <div className="ce-text-preview-body">
            <div className="ce-text-preview-toolbar">
              <span className="ce-text-preview-stats tabular-nums" aria-hidden="true">
                {t(`${previewAttachment.lines} 行 · ${previewAttachment.chars} 字符`, `${previewAttachment.lines} lines · ${previewAttachment.chars} chars`)}
              </span>
              <div className="ce-text-preview-actions">
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon={copyState === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  onClick={() => void handleCopy()}
                >
                  {copyState === 'copied'
                    ? t('已复制', 'Copied')
                    : copyState === 'error'
                      ? t('复制失败', 'Copy failed')
                      : t('复制内容', 'Copy')}
                </Button>
                {onRemove && !disabled ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    leadingIcon={<Trash2 size={14} aria-hidden="true" />}
                    onClick={() => {
                      const idToRemove = previewAttachment.id;
                      setPreviewId(null);
                      onRemove(idToRemove);
                    }}
                  >
                    {t('移除', 'Remove')}
                  </Button>
                ) : null}
              </div>
            </div>
            <pre className="ce-text-preview-pre" tabIndex={0}>
              {previewAttachment.content}
            </pre>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
