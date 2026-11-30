import { AlertCircle, CheckCircle2, Loader2, RotateCcw, X } from 'lucide-react';
import { useText } from '../ui';
import { formatFileSize } from './bodyParts';
import type { CenterFileUploadProgress } from './types';
import './FileMentionEditor.css';

export interface UploadProgressStripProps {
  items: readonly CenterFileUploadProgress[];
  onCancel?: (taskId: string) => void;
  onRetry?: (item: CenterFileUploadProgress) => void;
  onDismiss?: (taskId: string) => void;
  className?: string;
}

export function UploadProgressStrip({
  items,
  onCancel,
  onRetry,
  onDismiss,
  className,
}: UploadProgressStripProps) {
  const t = useText();

  if (!items || items.length === 0) return null;

  const hasIncomplete = items.some(item => item.status === 'uploading' || item.status === 'error');

  return (
    <div
      className={['cf-upload-strip', className].filter(Boolean).join(' ')}
      role="status"
      aria-live="polite"
    >
      {items.map(item => {
        const hasTotal = typeof item.totalBytes === 'number' && item.totalBytes > 0;
        const percent =
          hasTotal && item.totalBytes
            ? Math.min(100, Math.max(0, Math.round((item.loadedBytes / item.totalBytes) * 100)))
            : null;
        const progressMeta =
          item.status === 'uploading'
            ? percent !== null
              ? `${percent}% · ${formatFileSize(item.loadedBytes)} / ${formatFileSize(item.totalBytes!)}`
              : item.loadedBytes > 0
                ? formatFileSize(item.loadedBytes)
                : t('上传中…', 'Uploading…')
            : item.status === 'done'
              ? t('已入库', 'Uploaded')
              : item.status === 'cancelled'
                ? t('已取消', 'Cancelled')
                : item.error || t('上传失败', 'Upload failed');

        return (
          <div key={item.taskId} className={`cf-upload-strip-row is-${item.status}`}>
            <span className="cf-upload-strip-icon" aria-hidden="true">
              {item.status === 'uploading' ? (
                <Loader2 size={14} className="cf-spin" />
              ) : item.status === 'done' ? (
                <CheckCircle2 size={14} />
              ) : (
                <AlertCircle size={14} />
              )}
            </span>

            <div className="cf-upload-strip-main">
              <div className="cf-upload-strip-line">
                <span className="cf-upload-strip-name" title={item.fileName}>
                  {item.fileName}
                </span>
                <span className="cf-upload-strip-meta" title={progressMeta}>
                  {progressMeta}
                </span>
              </div>
              {item.status === 'uploading' ? (
                <div className="cf-upload-strip-bar" aria-hidden="true">
                  <div
                    className={`cf-upload-strip-bar-fill${percent === null ? ' is-indeterminate' : ''}`}
                    style={percent !== null ? { width: `${percent}%` } : undefined}
                  />
                </div>
              ) : null}
            </div>

            <div className="cf-upload-strip-actions">
              {item.status === 'uploading' && onCancel ? (
                <button
                  type="button"
                  className="cf-upload-strip-btn"
                  onClick={() => onCancel(item.taskId)}
                >
                  {t('取消', 'Cancel')}
                </button>
              ) : null}
              {item.status === 'error' && onRetry ? (
                <button
                  type="button"
                  className="cf-upload-strip-btn"
                  onClick={() => onRetry(item)}
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  <span>{t('重试', 'Retry')}</span>
                </button>
              ) : null}
              {item.status !== 'uploading' && onDismiss ? (
                <button
                  type="button"
                  className="cf-upload-strip-btn is-icon"
                  aria-label={t('关闭提示', 'Dismiss')}
                  title={t('关闭提示', 'Dismiss')}
                  onClick={() => onDismiss(item.taskId)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
        );
      })}

      {hasIncomplete ? (
        <div className="cf-upload-strip-note">
          <span>
            {t(
              '未完成文件不会随本条发送',
              'Incomplete files will not be sent with this message',
            )}
          </span>
        </div>
      ) : null}
    </div>
  );
}
