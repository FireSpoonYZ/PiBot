import { useCallback, useEffect, useRef, useState, type FormEvent as ReactFormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AtSign,
  Check,
  Copy,
  Download,
  ExternalLink,
  File,
  FileArchive,
  FileCode2,
  FileImage,
  FileText,
  Film,
  Loader2,
  Pencil,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import { registerOverlayBackHandler } from '../components/ui/overlayStack';
import { useText } from '../ui';
import { formatFileSize, getFileBadgeLabel, validateCenterFileName } from './bodyParts';
import type {
  CenterFileKind,
  CenterFilePreviewResult,
  CenterFileRecord,
  CenterFilesTransport,
} from './types';
import './FilesPanel.css';

const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/=\s]+$/;

function isSafePreviewImageUrl(value: string): boolean {
  return SAFE_IMAGE_DATA_URL_RE.test(value);
}

function formatCreatedAt(iso: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const locale = typeof navigator !== 'undefined' && navigator.language ? navigator.language : undefined;
  return date.toLocaleString(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function errMsg(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

export function FileKindIcon({ kind, size = 18 }: { kind: CenterFileKind; size?: number }) {
  switch (kind) {
    case 'image':
      return <FileImage size={size} aria-hidden="true" />;
    case 'pdf':
      return <FileText size={size} aria-hidden="true" />;
    case 'text':
      return <FileCode2 size={size} aria-hidden="true" />;
    case 'archive':
      return <FileArchive size={size} aria-hidden="true" />;
    case 'media':
      return <Film size={size} aria-hidden="true" />;
    default:
      return <File size={size} aria-hidden="true" />;
  }
}

export interface FileDetailContentProps {
  file: CenterFileRecord;
  transport: CenterFilesTransport | null;
  onQuoteInChat?: (file: CenterFileRecord) => void;
  onDeleted?: (fileId: string) => void;
  onRenamed?: (file: CenterFileRecord) => void;
  onDownloaded?: (file: CenterFileRecord, result: { savedPath?: string; opened?: boolean }) => void;
  onAfterActionClose?: () => void;
}

export function FileDetailContent({
  file,
  transport,
  onQuoteInChat,
  onDeleted,
  onRenamed,
  onDownloaded,
  onAfterActionClose,
}: FileDetailContentProps) {
  const t = useText();
  const [preview, setPreview] = useState<CenterFilePreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [wrapText, setWrapText] = useState(true);
  const [copiedText, setCopiedText] = useState(false);

  const [downloading, setDownloading] = useState(false);
  const [lastSavedPath, setLastSavedPath] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');

  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(file.name);
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState('');

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const previewGenRef = useRef(0);

  useEffect(() => {
    setRenameDraft(file.name);
    setRenaming(false);
    setRenameError('');
    setConfirmDelete(false);
    setActionError('');
    setActionNotice('');
    setLastSavedPath(null);
    setCopiedText(false);
  }, [file.fileId, file.name]);

  useEffect(() => {
    const gen = ++previewGenRef.current;
    setPreview(null);
    setPreviewError('');
    if (!transport) return;
    if (file.previewKind === 'none') {
      setPreview({ kind: 'none' });
      setPreviewLoading(false);
      return;
    }

    setPreviewLoading(true);
    void transport
      .preview(file.fileId)
      .then(result => {
        if (gen !== previewGenRef.current) return;
        if (result.kind === 'image' && !isSafePreviewImageUrl(result.dataUrl)) {
          setPreview({ kind: 'none' });
        } else {
          setPreview(result);
        }
      })
      .catch(err => {
        if (gen !== previewGenRef.current) return;
        setPreviewError(errMsg(err, t('加载预览失败', 'Failed to load preview')));
      })
      .finally(() => {
        if (gen === previewGenRef.current) setPreviewLoading(false);
      });

    return () => {
      previewGenRef.current += 1;
    };
  }, [file.fileId, file.previewKind, transport, t]);

  const handleDownload = useCallback(
    async (saveAs?: boolean) => {
      if (!transport || downloading) return;
      setDownloading(true);
      setActionError('');
      setActionNotice('');
      try {
        const result = await transport.download(file, saveAs ? { saveAs: true } : undefined);
        if (result?.savedPath) {
          setLastSavedPath(result.savedPath);
          setActionNotice(t('已保存到下载目录', 'Saved to Downloads'));
        }
        onDownloaded?.(file, result ?? {});
      } catch (err) {
        setActionError(errMsg(err, t('下载失败', 'Download failed')));
      } finally {
        setDownloading(false);
      }
    },
    [downloading, file, onDownloaded, t, transport],
  );

  const handleOpenDownloaded = useCallback(async () => {
    if (!transport?.openDownloaded || !lastSavedPath) return;
    setActionError('');
    try {
      await transport.openDownloaded(lastSavedPath);
    } catch (err) {
      setActionError(errMsg(err, t('无法打开已下载文件', 'Unable to open downloaded file')));
    }
  }, [lastSavedPath, t, transport]);

  const handleRenameSubmit = useCallback(
    async (event: ReactFormEvent) => {
      event.preventDefault();
      if (!transport || renameBusy) return;
      const trimmed = renameDraft.trim();
      let validated: string;
      try {
        validated = validateCenterFileName(trimmed);
      } catch (err) {
        setRenameError(errMsg(err, t('文件名格式无效', 'Invalid file name')));
        return;
      }
      if (validated === file.name) {
        setRenaming(false);
        return;
      }
      setRenameBusy(true);
      setRenameError('');
      try {
        const updated = await transport.rename(file.fileId, validated);
        setRenaming(false);
        setActionNotice(t('已重命名', 'File renamed'));
        onRenamed?.(updated);
      } catch (err) {
        setRenameError(errMsg(err, t('重命名失败', 'Rename failed')));
      } finally {
        setRenameBusy(false);
      }
    },
    [file.fileId, file.name, onRenamed, renameBusy, renameDraft, t, transport],
  );

  const handleDeleteConfirm = useCallback(async () => {
    if (!transport || deleteBusy) return;
    setDeleteBusy(true);
    setActionError('');
    try {
      await transport.remove(file.fileId);
      setConfirmDelete(false);
      onDeleted?.(file.fileId);
      onAfterActionClose?.();
    } catch (err) {
      setActionError(errMsg(err, t('删除失败，请稍后重试', 'Delete failed. Please try again.')));
    } finally {
      setDeleteBusy(false);
    }
  }, [deleteBusy, file.fileId, onAfterActionClose, onDeleted, t, transport]);

  const handleCopyPreviewText = useCallback(async () => {
    if (!preview || preview.kind !== 'text') return;
    try {
      await navigator.clipboard?.writeText(preview.text);
      setCopiedText(true);
      window.setTimeout(() => setCopiedText(false), 1600);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }, [preview]);

  const badge = getFileBadgeLabel(file);

  return (
    <>
      <div className="cf-preview-stage">
        {previewLoading ? (
          <div className="cf-preview-loading" role="status">
            <Loader2 size={15} className="cf-spin" aria-hidden="true" />
            <span>{t('正在加载预览…', 'Loading preview…')}</span>
          </div>
        ) : previewError ? (
          <div className="cf-banner is-danger" role="alert">
            <span>{previewError}</span>
          </div>
        ) : preview?.kind === 'text' ? (
          <>
            <div className="cf-preview-text-head">
              <span>
                {preview.truncated
                  ? t('已截断预览（仅展示前 64 KiB，下载查看完整内容）', 'Truncated preview (first 64 KiB; download for full content)')
                  : t('纯文本安全预览', 'Safe plain-text preview')}
              </span>
              <div style={{ display: 'inline-flex', gap: 4 }}>
                <button
                  type="button"
                  className="cf-btn is-ghost is-sm"
                  onClick={() => setWrapText(prev => !prev)}
                >
                  <WrapText size={12} aria-hidden="true" />
                  <span>{wrapText ? t('不换行', 'No wrap') : t('自动换行', 'Wrap')}</span>
                </button>
                <button
                  type="button"
                  className="cf-btn is-ghost is-sm"
                  onClick={() => void handleCopyPreviewText()}
                >
                  {copiedText ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copiedText ? t('已复制', 'Copied') : t('复制', 'Copy')}</span>
                </button>
              </div>
            </div>
            {/* Rendered strictly as a React text node — never innerHTML. */}
            <pre className={`cf-preview-text${wrapText ? ' is-wrap' : ''}`}>{preview.text}</pre>
          </>
        ) : preview?.kind === 'image' && isSafePreviewImageUrl(preview.dataUrl) ? (
          <div className="cf-preview-image-wrap">
            <img src={preview.dataUrl} alt={file.name} className="cf-preview-image" />
          </div>
        ) : (
          <div className="cf-preview-none">
            <FileKindIcon kind={file.kind} size={28} />
            <span>
              {t(
                '此文件格式不支持在线预览，请下载到本地查看。',
                'Inline preview is not available for this format. Download to inspect locally.',
              )}
            </span>
          </div>
        )}
      </div>

      {actionError ? (
        <div className="cf-banner is-danger" role="alert">
          <span>{actionError}</span>
        </div>
      ) : null}

      {actionNotice ? (
        <div className="cf-banner is-success" role="status">
          <span>{actionNotice}</span>
          {lastSavedPath && transport?.openDownloaded ? (
            <button type="button" className="cf-btn is-sm" onClick={() => void handleOpenDownloaded()}>
              <ExternalLink size={12} aria-hidden="true" />
              <span>{t('用其他应用打开', 'Open with another app')}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="cf-detail-actions">
        <button
          type="button"
          className="cf-btn is-primary"
          disabled={!transport || downloading}
          onClick={() => void handleDownload(false)}
        >
          {downloading ? (
            <Loader2 size={13} className="cf-spin" aria-hidden="true" />
          ) : (
            <Download size={13} aria-hidden="true" />
          )}
          <span>{downloading ? t('下载中…', 'Downloading…') : t('下载', 'Download')}</span>
        </button>

        {onQuoteInChat ? (
          <button
            type="button"
            className="cf-btn"
            onClick={() => {
              onQuoteInChat(file);
              onAfterActionClose?.();
            }}
          >
            <AtSign size={13} aria-hidden="true" />
            <span>{t('去对话 @引用', 'Quote in chat')}</span>
          </button>
        ) : null}

        <button
          type="button"
          className="cf-btn"
          disabled={!transport || deleteBusy}
          onClick={() => {
            setConfirmDelete(false);
            setRenameDraft(file.name);
            setRenameError('');
            setRenaming(prev => !prev);
          }}
        >
          <Pencil size={13} aria-hidden="true" />
          <span>{t('重命名', 'Rename')}</span>
        </button>

        <button
          type="button"
          className="cf-btn is-danger"
          disabled={!transport || renameBusy}
          onClick={() => {
            setRenaming(false);
            setConfirmDelete(prev => !prev);
          }}
        >
          <Trash2 size={13} aria-hidden="true" />
          <span>{t('删除', 'Delete')}</span>
        </button>
      </div>

      {renaming ? (
        <form className="cf-inline-form" onSubmit={e => void handleRenameSubmit(e)}>
          <label className="cf-inline-form-title" htmlFor={`cf-rename-${file.fileId}`}>
            {t('重命名文件（不影响既有对话引用）', 'Rename file (existing chat references stay valid)')}
          </label>
          <input
            id={`cf-rename-${file.fileId}`}
            type="text"
            className="cf-input"
            value={renameDraft}
            disabled={renameBusy}
            autoFocus
            onChange={e => {
              setRenameDraft(e.target.value);
              setRenameError('');
            }}
          />
          {renameError ? (
            <span className="cf-inline-form-desc" style={{ color: 'var(--state-danger, var(--color-danger))' }}>
              {renameError}
            </span>
          ) : null}
          <div className="cf-inline-form-row">
            <button
              type="button"
              className="cf-btn is-sm"
              disabled={renameBusy}
              onClick={() => setRenaming(false)}
            >
              {t('取消', 'Cancel')}
            </button>
            <button type="submit" className="cf-btn is-primary is-sm" disabled={renameBusy}>
              {renameBusy ? t('保存中…', 'Saving…') : t('保存', 'Save')}
            </button>
          </div>
        </form>
      ) : null}

      {confirmDelete ? (
        <div className="cf-inline-form is-danger" role="alertdialog" aria-label={t('确认删除文件', 'Confirm delete file')}>
          <p className="cf-inline-form-title">{t(`确认删除「${file.name}」？`, `Delete "${file.name}"?`)}</p>
          <p className="cf-inline-form-desc">
            {t(
              '删除后将立即释放中心存储额度且无法恢复。历史对话中的文字仍会保留，但该文件引用将变为不可下载。',
              'This frees Center storage immediately and cannot be undone. Chat text remains, but references to this file will become unavailable.',
            )}
          </p>
          <div className="cf-inline-form-row">
            <button
              type="button"
              className="cf-btn is-sm"
              disabled={deleteBusy}
              onClick={() => setConfirmDelete(false)}
            >
              {t('取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="cf-btn is-danger-solid is-sm"
              disabled={deleteBusy}
              onClick={() => void handleDeleteConfirm()}
            >
              {deleteBusy ? t('删除中…', 'Deleting…') : t('确认删除', 'Delete permanently')}
            </button>
          </div>
        </div>
      ) : null}

      <dl className="cf-meta-list">
        <dt>{t('类型', 'Type')}</dt>
        <dd>
          <span className="cf-file-badge">{badge}</span>{' '}
          <span className="cf-meta-mono">{file.mime}</span>
        </dd>
        <dt>{t('大小', 'Size')}</dt>
        <dd>{formatFileSize(file.sizeBytes)}</dd>
        {file.createdAt ? (
          <>
            <dt>{t('上传时间', 'Uploaded')}</dt>
            <dd>{formatCreatedAt(file.createdAt)}</dd>
          </>
        ) : null}
        <dt>SHA-256</dt>
        <dd className="cf-meta-mono" title={file.sha256}>
          {file.sha256 ? `${file.sha256.slice(0, 16)}…${file.sha256.slice(-8)}` : '—'}
        </dd>
      </dl>
    </>
  );
}

export interface FilePreviewModalProps {
  file: CenterFileRecord | null;
  transport: CenterFilesTransport | null;
  open: boolean;
  onClose: () => void;
  onQuoteInChat?: (file: CenterFileRecord) => void;
  onDeleted?: (fileId: string) => void;
  onRenamed?: (file: CenterFileRecord) => void;
  onDownloaded?: (file: CenterFileRecord, result: { savedPath?: string; opened?: boolean }) => void;
}

export function FilePreviewModal({
  file,
  transport,
  open,
  onClose,
  onQuoteInChat,
  onDeleted,
  onRenamed,
  onDownloaded,
}: FilePreviewModalProps) {
  const t = useText();
  const [displayFile, setDisplayFile] = useState<CenterFileRecord | null>(file);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    setDisplayFile(file);
  }, [file]);

  const activeFile = displayFile ?? file;
  const isVisible = open && activeFile !== null;

  useEffect(() => {
    if (!isVisible) return;
    return registerOverlayBackHandler(() => onCloseRef.current());
  }, [isVisible]);

  if (!activeFile) return null;

  return (
    <Dialog.Root
      open={isVisible}
      onOpenChange={nextOpen => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog.Portal>
        <div className="cf-modal-portal">
          <Dialog.Overlay className="cf-modal-overlay" />
          <Dialog.Content
            className="cf-modal-content"
            data-ui-dialog={isVisible ? 'open' : undefined}
          >
            <header className="cf-modal-header">
              <div className="cf-modal-title-group">
                <Dialog.Title className="cf-modal-title" title={activeFile.name}>
                  {activeFile.name}
                </Dialog.Title>
                <Dialog.Description className="cf-modal-sub">
                  {getFileBadgeLabel(activeFile)} · {formatFileSize(activeFile.sizeBytes)}
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="cf-btn is-ghost is-icon"
                  aria-label={t('关闭', 'Close')}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </header>

            <div className="cf-modal-body">
              <FileDetailContent
                file={activeFile}
                transport={transport}
                onQuoteInChat={onQuoteInChat}
                onDeleted={onDeleted}
                onRenamed={updated => {
                  setDisplayFile(updated);
                  onRenamed?.(updated);
                }}
                onDownloaded={onDownloaded}
                onAfterActionClose={onClose}
              />
            </div>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
