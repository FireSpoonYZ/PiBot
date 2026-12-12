import { AlertCircle, CheckCircle2, Loader2, RotateCcw, X } from 'lucide-react';
import { Button, IconButton } from '../components/ui';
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
                <Loader2 size={18} className="cf-spin" />
              ) : item.status === 'done' ? (
                <CheckCircle2 size={18} />
              ) : (
                <AlertCircle size={18} />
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
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t(`取消上传 ${item.fileName}`, `Cancel upload of ${item.fileName}`)}
                  onClick={() => onCancel(item.taskId)}
                >
                  {t('取消', 'Cancel')}
                </Button>
              ) : null}
              {item.status === 'error' && onRetry ? (
                <Button
                  size="sm"
                  variant="ghost"
                  leadingIcon={<RotateCcw />}
                  aria-label={t(`重试上传 ${item.fileName}`, `Retry upload of ${item.fileName}`)}
                  onClick={() => onRetry(item)}
                >
                  {t('重试', 'Retry')}
                </Button>
              ) : null}
              {item.status !== 'uploading' && onDismiss ? (
                <IconButton
                  size="sm"
                  label={t(`关闭 ${item.fileName} 的提示`, `Dismiss notice for ${item.fileName}`)}
                  onClick={() => onDismiss(item.taskId)}
                >
                  <X aria-hidden="true" />
                </IconButton>
              ) : null}
            </div>
          </div>
        );
      })}

      {hasIncomplete ? (
        <div className="cf-upload-strip-note">
          <span>
            {t('上传未完成的文件不会随消息发送', 'Files cannot be sent in chat until the upload finishes.')}
          </span>
        </div>
      ) : null}
    </div>
  );
}
