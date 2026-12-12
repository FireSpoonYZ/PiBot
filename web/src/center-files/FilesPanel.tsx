import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type FormEvent as ReactFormEvent,
} from 'react';
import {
  AtSign,
  ChevronDown,
  Download,
  FolderOpen,
  LayoutGrid,
  List,
  Loader2,
  RefreshCw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { useText } from '../ui';
import { formatFileSize, getFileBadgeLabel, getFileExtension } from './bodyParts';
import { FileDetailContent, FileKindIcon, FilePreviewModal } from './FilePreviewModal';
import { UploadProgressStrip } from './UploadProgressStrip';
import type {
  CenterFileKind,
  CenterFilePolicy,
  CenterFileRecord,
  CenterFilesTransport,
  CenterFileUploadProgress,
} from './types';
import './FilesPanel.css';

export interface FilesPanelProps {
  transport: CenterFilesTransport | null;
  canEditPolicy?: boolean;
  onQuoteInChat?: (file: CenterFileRecord) => void;
  compact?: boolean;
  unavailableMessage?: string;
  refreshKey?: number;
  /** 为 false 时把 transport.subscribeInvalidation 委托给外壳（通过 refreshKey 驱动刷新）；默认 true 由面板独立订阅。 */
  subscribeInvalidation?: boolean;
  className?: string;
}

type UiKindFilter = 'all' | 'doc' | 'image' | 'data' | 'code' | 'archive' | 'media' | 'other';

const DOC_EXTENSIONS = new Set([
  'pdf',
  'doc',
  'docx',
  'odt',
  'rtf',
  'md',
  'markdown',
  'txt',
  'ppt',
  'pptx',
  'epub',
  'pages',
  'key',
]);

const DATA_EXTENSIONS = new Set([
  'csv',
  'tsv',
  'xls',
  'xlsx',
  'ods',
  'parquet',
  'ndjson',
  'jsonl',
  'sql',
  'sqlite',
  'db',
  'numbers',
]);

const CODE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'kts',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'cs',
  'rb',
  'php',
  'swift',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'bat',
  'cmd',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'ini',
  'env',
  'xml',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'gradle',
  'conf',
  'cfg',
  'properties',
  'lock',
  'dockerfile',
]);

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

function serverKindForFilter(filter: UiKindFilter): CenterFileKind | 'all' {
  switch (filter) {
    case 'image':
    case 'archive':
    case 'media':
    case 'other':
      return filter;
    default:
      return 'all';
  }
}

function matchesUiFilter(file: CenterFileRecord, filter: UiKindFilter): boolean {
  if (filter === 'all') return true;
  const ext = getFileExtension(file.name);
  switch (filter) {
    case 'image':
      return file.kind === 'image';
    case 'archive':
      return file.kind === 'archive';
    case 'media':
      return file.kind === 'media';
    case 'other':
      return file.kind === 'other';
    case 'doc':
      return file.kind === 'pdf' || DOC_EXTENSIONS.has(ext);
    case 'data':
      return DATA_EXTENSIONS.has(ext);
    case 'code':
      return CODE_EXTENSIONS.has(ext) || (file.kind === 'text' && !DOC_EXTENSIONS.has(ext) && !DATA_EXTENSIONS.has(ext));
    default:
      return true;
  }
}

function formatShortTime(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const locale = typeof navigator !== 'undefined' && navigator.language ? navigator.language : undefined;
  return date.toLocaleString(locale, {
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

function useNarrowViewport(compact: boolean, panel: { current: HTMLDivElement | null }): boolean {
  const [narrow, setNarrow] = useState<boolean>(() => {
    if (compact) return true;
    if (typeof window === 'undefined') return false;
    return window.innerWidth <= 820;
  });

  useEffect(() => {
    if (compact) {
      setNarrow(true);
      return;
    }
    // The Center rail and desktop sidebar can leave a narrow panel in a wide window.
    if (panel.current && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < 720));
      observer.observe(panel.current);
      return () => observer.disconnect();
    }
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(max-width: 820px)');
    setNarrow(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, [compact, panel]);

  return narrow;
}

export function FilesPanel({
  transport,
  canEditPolicy = false,
  onQuoteInChat,
  compact = false,
  unavailableMessage,
  refreshKey,
  subscribeInvalidation = true,
  className,
}: FilesPanelProps) {
  const t = useText();
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const useModalForPreview = useNarrowViewport(compact, panelRef);

  const [items, setItems] = useState<CenterFileRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [policy, setPolicy] = useState<CenterFilePolicy | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState('');

  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<UiKindFilter>('all');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');

  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [uploads, setUploads] = useState<CenterFileUploadProgress[]>([]);
  const retryFilesRef = useRef<Map<string, File>>(new Map());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepthRef = useRef(0);

  // Owner Policy editor state
  const [policyOpen, setPolicyOpen] = useState(false);
  const [maxFileMiB, setMaxFileMiB] = useState('256');
  const [quotaGiB, setQuotaGiB] = useState('10');
  const [policySaving, setPolicySaving] = useState(false);
  const [policyError, setPolicyError] = useState('');
  const [policySavedNotice, setPolicySavedNotice] = useState('');

  const [panelNotice, setPanelNotice] = useState('');
  const [panelError, setPanelError] = useState('');

  const loadGenRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const loadPolicy = useCallback(async () => {
    if (!transport) return;
    try {
      const nextPolicy = await transport.getPolicy();
      setPolicy(nextPolicy);
      setMaxFileMiB(String(Math.max(1, Math.round(nextPolicy.maxFileBytes / MIB))));
      setQuotaGiB(
        Number((nextPolicy.quotaBytes / GIB).toFixed(2)).toString(),
      );
    } catch {
      // Policy errors are surfaced alongside list load if Center is offline.
    }
  }, [transport]);

  const loadFiles = useCallback(
    async (opts: { append?: boolean; cursor?: string | null } = {}) => {
      if (!transport) return;
      const append = opts.append === true;
      const gen = append ? loadGenRef.current : ++loadGenRef.current;

      if (append) setLoadingMore(true);
      else setLoading(true);
      setLoadError('');

      try {
        const serverKind = serverKindForFilter(kindFilter);
        const isVirtualFilter =
          kindFilter === 'doc' || kindFilter === 'data' || kindFilter === 'code';
        const res = await transport.list({
          q: debouncedQuery || undefined,
          kind: serverKind,
          cursor: append ? opts.cursor ?? null : null,
          limit: isVirtualFilter ? 100 : 40,
        });
        if (gen !== loadGenRef.current) return;
        const incoming = Array.isArray(res.items) ? res.items : [];
        setItems(prev => {
          if (!append) return incoming;
          const seen = new Set(prev.map(i => i.fileId));
          return [...prev, ...incoming.filter(i => !seen.has(i.fileId))];
        });
        setNextCursor(res.nextCursor ?? null);
      } catch (err) {
        if (gen !== loadGenRef.current) return;
        setLoadError(errMsg(err, t('无法加载中心文件列表', 'Failed to load Center files')));
      } finally {
        if (gen === loadGenRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [debouncedQuery, kindFilter, t, transport],
  );

  const refreshAll = useCallback(() => {
    void loadFiles({ append: false });
    void loadPolicy();
  }, [loadFiles, loadPolicy]);

  useEffect(() => {
    if (!transport) {
      setItems([]);
      setPolicy(null);
      setNextCursor(null);
      setSelectedId(null);
      return;
    }
    refreshAll();
  }, [transport, refreshAll, refreshKey]);

  useEffect(() => {
    if (!subscribeInvalidation || !transport?.subscribeInvalidation) return;
    return transport.subscribeInvalidation(() => {
      refreshAll();
    });
  }, [subscribeInvalidation, transport, refreshAll]);

  const visibleItems = useMemo(
    () => items.filter(item => matchesUiFilter(item, kindFilter)),
    [items, kindFilter],
  );

  const selectedFile = useMemo(
    () => (selectedId ? items.find(item => item.fileId === selectedId) ?? null : null),
    [items, selectedId],
  );

  const upsertProgress = useCallback((progress: CenterFileUploadProgress) => {
    setUploads(prev => {
      const idx = prev.findIndex(item => item.taskId === progress.taskId);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = progress;
        return next;
      }
      return [...prev, progress];
    });
    if (progress.status === 'done') {
      window.setTimeout(() => {
        setUploads(prev => prev.filter(item => item.taskId !== progress.taskId));
      }, 2800);
    }
  }, []);

  const startWebFilesUpload = useCallback(
    async (files: File[]) => {
      if (!transport?.uploadFiles || files.length === 0) return;
      setPanelError('');
      setPanelNotice('');
      const pendingByName = new Map<string, File>();
      for (const file of files) pendingByName.set(file.name, file);

      try {
        const uploaded = await transport.uploadFiles(files, progress => {
          const matchedFile = pendingByName.get(progress.fileName);
          if (matchedFile) retryFilesRef.current.set(progress.taskId, matchedFile);
          if (progress.status === 'done' || progress.status === 'cancelled') {
            retryFilesRef.current.delete(progress.taskId);
          }
          upsertProgress(progress);
        });
        if (uploaded.length > 0) {
          setPanelNotice(t(`已上传 ${uploaded.length} 个文件到中心文件库`, `Uploaded ${uploaded.length} file(s) to Center`));
          refreshAll();
        }
      } catch (err) {
        setPanelError(errMsg(err, t('文件上传失败', 'Upload failed')));
      }
    },
    [refreshAll, t, transport, upsertProgress],
  );

  const handleUploadButtonClick = useCallback(async () => {
    if (!transport) return;
    if (transport.pickAndUpload) {
      setPanelError('');
      setPanelNotice('');
      try {
        const uploaded = await transport.pickAndUpload(progress => {
          upsertProgress(progress);
        });
        if (uploaded.length > 0) {
          setPanelNotice(t(`已上传 ${uploaded.length} 个文件到中心文件库`, `Uploaded ${uploaded.length} file(s) to Center`));
          refreshAll();
        }
      } catch (err) {
        setPanelError(errMsg(err, t('选择或上传文件失败', 'Failed to pick or upload files')));
      }
      return;
    }
    if (transport.uploadFiles) {
      fileInputRef.current?.click();
    }
  }, [refreshAll, t, transport, upsertProgress]);

  const handleCancelUpload = useCallback(
    (taskId: string) => {
      void transport?.cancelUpload?.(taskId);
    },
    [transport],
  );

  const handleRetryUpload = useCallback(
    (item: CenterFileUploadProgress) => {
      const file = retryFilesRef.current.get(item.taskId);
      setUploads(prev => prev.filter(u => u.taskId !== item.taskId));
      if (file) {
        retryFilesRef.current.delete(item.taskId);
        void startWebFilesUpload([file]);
      }
    },
    [startWebFilesUpload],
  );

  const handleDismissUpload = useCallback((taskId: string) => {
    retryFilesRef.current.delete(taskId);
    setUploads(prev => prev.filter(u => u.taskId !== taskId));
  }, []);

  const handleQuickDownload = useCallback(
    async (file: CenterFileRecord) => {
      if (!transport) return;
      setPanelError('');
      try {
        const res = await transport.download(file);
        if (res?.savedPath) {
          setPanelNotice(t(`已下载：${file.name}`, `Downloaded: ${file.name}`));
        }
      } catch (err) {
        setPanelError(errMsg(err, t('下载失败', 'Download failed')));
      }
    },
    [t, transport],
  );

  const handleSavePolicy = useCallback(
    async (event: ReactFormEvent) => {
      event.preventDefault();
      if (!transport?.setPolicy || !policy || policySaving) return;
      setPolicyError('');
      setPolicySavedNotice('');

      const parsedMaxMiB = Number(maxFileMiB);
      const parsedQuotaGiB = Number(quotaGiB);
      if (!Number.isFinite(parsedMaxMiB) || parsedMaxMiB <= 0) {
        setPolicyError(t('单文件上限必须为正数（MiB）。', 'Max file size must be a positive number (MiB).'));
        return;
      }
      if (!Number.isFinite(parsedQuotaGiB) || parsedQuotaGiB <= 0) {
        setPolicyError(t('总空间配额必须为正数（GiB）。', 'Total quota must be a positive number (GiB).'));
        return;
      }

      const maxFileBytes = Math.round(parsedMaxMiB * MIB);
      const quotaBytes = Math.round(parsedQuotaGiB * GIB);
      if (maxFileBytes > quotaBytes) {
        setPolicyError(
          t('单文件上限不能大于总空间配额。', 'Max file size cannot exceed total quota.'),
        );
        return;
      }

      setPolicySaving(true);
      try {
        const updated = await transport.setPolicy({
          maxFileBytes,
          quotaBytes,
          expectedRevision: policy.revision,
        });
        setPolicy(updated);
        setMaxFileMiB(String(Math.max(1, Math.round(updated.maxFileBytes / MIB))));
        setQuotaGiB(Number((updated.quotaBytes / GIB).toFixed(2)).toString());
        setPolicySavedNotice(t('配额策略已保存', 'Quota policy saved'));
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === 'REVISION_CONFLICT') {
          setPolicyError(
            t('策略已被其他会话更新，已刷新最新数值，请确认后重试。', 'Policy was updated elsewhere. Reloaded latest values; please confirm and save again.'),
          );
          void loadPolicy();
        } else if (code === 'FILE_CONFLICT') {
          setPolicyError(
            t('新的总配额低于当前已用与上传中空间，已刷新最新用量，请调高配额后重试。', 'New quota is below current used and in-flight bytes. Reloaded latest usage; increase quota and try again.'),
          );
          void loadPolicy();
        } else {
          setPolicyError(errMsg(err, t('保存配额策略失败', 'Failed to save quota policy')));
        }
      } finally {
        setPolicySaving(false);
      }
    },
    [loadPolicy, maxFileMiB, policy, policySaving, quotaGiB, t, transport],
  );

  const fileKinds: readonly { id: UiKindFilter; label: string }[] = useMemo(
    () => [
      { id: 'all', label: t('全部类型', 'All types') },
      { id: 'doc', label: t('文档', 'Docs') },
      { id: 'image', label: t('图片', 'Images') },
      { id: 'data', label: t('表格数据', 'Data') },
      { id: 'code', label: t('代码配置', 'Code') },
      { id: 'archive', label: t('压缩包', 'Archives') },
      { id: 'media', label: t('音视频', 'Media') },
      { id: 'other', label: t('其他', 'Other') },
    ],
    [t],
  );

  // Only enable HTML5 drag-drop when transport.uploadFiles exists (Web browser),
  // avoiding duplicate triggers alongside Tauri's native WindowEvent::DragDrop.
  const canHtmlDrop = Boolean(transport?.uploadFiles);
  const canUploadAny = Boolean(transport?.pickAndUpload || transport?.uploadFiles);

  const handleDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!canHtmlDrop) return;
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!canHtmlDrop) return;
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!canHtmlDrop) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!canHtmlDrop) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    const dropped = Array.from(event.dataTransfer.files || []);
    if (dropped.length > 0) {
      void startWebFilesUpload(dropped);
    }
  };

  const handleSelectFile = (file: CenterFileRecord) => {
    setSelectedId(file.fileId);
  };

  const closeDrawer = () => {
    setSelectedId(null);
    (openerRef.current?.isConnected ? openerRef.current : searchRef.current)?.focus();
  };

  useEffect(() => {
    if (selectedId && !useModalForPreview) drawerRef.current?.focus({ preventScroll: true });
  }, [selectedId, useModalForPreview]);

  const handleFileRenamed = (updated: CenterFileRecord) => {
    setItems(prev => prev.map(item => (item.fileId === updated.fileId ? updated : item)));
  };

  const handleFileDeleted = (fileId: string) => {
    setItems(prev => prev.filter(item => item.fileId !== fileId));
    if (selectedId === fileId) {
      const row = openerRef.current;
      const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
      setSelectedId(null);
      requestAnimationFrame(() => {
        if (adjacent instanceof HTMLElement && adjacent.isConnected) adjacent.focus();
        else panelRef.current?.focus();
      });
    }
    void loadPolicy();
  };

  if (!transport) {
    return (
      <div ref={panelRef} className={['cf-panel', compact ? 'is-compact' : '', className].filter(Boolean).join(' ')}>
        <div className="cf-empty">
          <div className="cf-empty-icon" aria-hidden="true">
            <FolderOpen size={22} />
          </div>
          <p className="cf-empty-title">{t('中心文件库暂不可用', 'Center Files unavailable')}</p>
          <p className="cf-empty-desc">
            {unavailableMessage || t('当前未连接到中心服务，连接中心后即可在所有设备间共享、预览与引用文件。', 'Connect to a PiBot Center to store, preview, download, and reference files across devices.')}
          </p>
        </div>
      </div>
    );
  }

  const usedPct =
    policy && policy.quotaBytes > 0
      ? Math.min(100, Math.round(((policy.usedBytes + policy.inFlightBytes) / policy.quotaBytes) * 100))
      : 0;
  const quotaTone = usedPct >= 95 ? 'is-danger' : usedPct >= 85 ? 'is-warn' : '';
  const showPolicyEditorToggle = Boolean(canEditPolicy && transport.setPolicy);
  const grid = viewMode === 'grid' && !compact;
  const switchViewLabel = grid ? t('切换到列表视图', 'Switch to list view') : t('切换到网格视图', 'Switch to grid view');

  const renderFile = (file: CenterFileRecord) => (
    <>
      <span className="cf-file-icon-box" aria-hidden="true">
        <FileKindIcon kind={file.kind} size={22} />
      </span>
      <div className="cf-file-main">
        <div className="cf-file-name" title={file.name}>
          <span className="sr-only">{t('查看文件：', 'Inspect file: ')}</span>{file.name}
        </div>
        <div className="cf-file-meta">
          <span className="cf-file-badge">{getFileBadgeLabel(file)}</span>
          <span>{formatFileSize(file.sizeBytes)}</span>
          {file.createdAt && <time dateTime={file.createdAt}>{formatShortTime(file.createdAt)}</time>}
        </div>
      </div>
      <div className="cf-file-actions">
        {onQuoteInChat && (
          <button
            type="button"
            className="ui-icon-btn is-ghost"
            title={t('在对话中引用', 'Quote in chat')}
            aria-label={t(`在对话中引用 ${file.name}`, `Quote ${file.name} in chat`)}
            onClick={e => {
              e.stopPropagation();
              onQuoteInChat(file);
            }}
          >
            <AtSign size={18} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="ui-icon-btn is-ghost"
          title={t('下载', 'Download')}
          aria-label={t(`下载 ${file.name}`, `Download ${file.name}`)}
          onClick={e => {
            e.stopPropagation();
            void handleQuickDownload(file);
          }}
        >
          <Download size={18} aria-hidden="true" />
        </button>
      </div>
    </>
  );

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      className={['cf-panel', compact ? 'is-compact' : '', className].filter(Boolean).join(' ')}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dragging ? (
        <div className="cf-drop-overlay" aria-hidden="true">
          <Upload size={26} />
          <span>{t('松手上传到中心文件库', 'Drop files to upload to Center')}</span>
        </div>
      ) : null}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="cf-hidden-input"
        tabIndex={-1}
        aria-hidden="true"
        onChange={event => {
          const picked = Array.from(event.target.files || []);
          event.target.value = '';
          if (picked.length > 0) void startWebFilesUpload(picked);
        }}
      />

      <header className="cf-panel-header">
        <div className="cf-panel-header-top">
          <div className="cf-panel-title-wrap">
            <h1 className="cf-panel-title">{t('文件', 'Files')}</h1>
            <span className="cf-panel-count" role="status">
              {t(`${visibleItems.length} 项`, `${visibleItems.length} items`)}
            </span>
          </div>

          <div className="cf-panel-header-actions">
            {policy && (
              <button
                type="button"
                className={`ui-btn is-ghost cf-storage-toggle ${quotaTone}`}
                aria-expanded={policyOpen}
                onClick={() => {
                  setPolicyError('');
                  setPolicySavedNotice('');
                  setPolicyOpen(prev => !prev);
                }}
              >
                {showPolicyEditorToggle ? t('配额', 'Quota') : t('空间', 'Storage')}
                {quotaTone && t(` · 已用 ${usedPct}%`, ` · ${usedPct}% used`)}
                <ChevronDown size={18} aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              className="ui-icon-btn is-ghost"
              aria-label={t('刷新文件列表', 'Refresh files')}
              title={t('刷新文件列表', 'Refresh files')}
              disabled={loading}
              onClick={refreshAll}
            >
              <RefreshCw size={18} className={loading ? 'cf-spin' : undefined} aria-hidden="true" />
            </button>

            {canUploadAny ? (
              <button
                type="button"
                className="ui-btn is-primary"
                onClick={() => void handleUploadButtonClick()}
              >
                <Upload size={18} aria-hidden="true" />
                <span>{t('上传', 'Upload')}</span>
              </button>
            ) : null}
          </div>
        </div>

        {policy && policyOpen ? (
          <div className="cf-quota-row">
            <div className="cf-quota-meta">
              <span>
                {t('已用空间', 'Storage')}: {formatFileSize(policy.usedBytes)} / {formatFileSize(policy.quotaBytes)}
                {policy.inFlightBytes > 0
                  ? t(`（上传中 ${formatFileSize(policy.inFlightBytes)}）`, ` (${formatFileSize(policy.inFlightBytes)} uploading)`)
                  : ''}
              </span>
              <span>
                {t(`单文件上限 ${formatFileSize(policy.maxFileBytes)}`, `Max file ${formatFileSize(policy.maxFileBytes)}`)}
              </span>
            </div>
            <div
              className="cf-quota-track"
              role="progressbar"
              aria-label={t('文件库空间用量（含上传中）', 'File storage used, including uploads in progress')}
              aria-valuenow={usedPct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className={`cf-quota-fill ${quotaTone}`} style={{ width: `${usedPct}%` }} />
            </div>
          </div>
        ) : null}

        {policyOpen && showPolicyEditorToggle && policy ? (
          <form className="cf-policy-box" onSubmit={e => void handleSavePolicy(e)}>
            <div className="cf-policy-grid">
              <label className="cf-field">
                <span className="cf-field-label">{t('单文件大小上限 (MiB)', 'Max file size (MiB)')}</span>
                <input
                  type="number"
                  min={1}
                  step={1}
                  className="cf-input"
                  value={maxFileMiB}
                  disabled={policySaving}
                  onChange={e => setMaxFileMiB(e.target.value)}
                />
              </label>
              <label className="cf-field">
                <span className="cf-field-label">{t('文件库总配额 (GiB)', 'Library quota (GiB)')}</span>
                <input
                  type="number"
                  min={0.1}
                  step={0.5}
                  className="cf-input"
                  value={quotaGiB}
                  disabled={policySaving}
                  onChange={e => setQuotaGiB(e.target.value)}
                />
              </label>
            </div>
            {policyError ? (
              <div className="cf-banner is-danger" role="alert">
                <span>{policyError}</span>
              </div>
            ) : null}
            {policySavedNotice ? (
              <div className="cf-banner is-success" role="status">
                <span>{policySavedNotice}</span>
              </div>
            ) : null}
            <div className="cf-policy-footer">
              <span className="cf-policy-hint">
                {t('调低单文件上限不影响已有文件；总配额不能低于当前已用空间。', 'Lowering max file size keeps existing files; quota cannot be below current usage.')}
              </span>
              <button type="submit" className="ui-btn is-primary" disabled={policySaving}>
                {policySaving ? t('保存中…', 'Saving…') : t('保存策略', 'Save policy')}
              </button>
            </div>
          </form>
        ) : null}
      </header>

      <div className="cf-toolbar">
        <div className="cf-search-box">
          <Search size={18} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={searchInput}
            placeholder={t('搜索文件', 'Search files')}
            aria-label={t('按文件名搜索', 'Search by file name')}
            onChange={e => setSearchInput(e.target.value)}
          />
          {searchInput && (
            <button
              type="button"
              className="ui-icon-btn is-ghost"
              aria-label={t('清空搜索', 'Clear search')}
              onClick={() => {
                setSearchInput('');
                searchRef.current?.focus();
              }}
            >
              <X size={18} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="cf-view-options">
          <select
            className="cf-kind-select"
            aria-label={t('按文件类型筛选', 'Filter by file type')}
            value={kindFilter}
            onChange={e => setKindFilter(e.target.value as UiKindFilter)}
          >
            {fileKinds.map(kind => <option key={kind.id} value={kind.id}>{kind.label}</option>)}
          </select>
          {!compact && (
            <button
              type="button"
              className="ui-icon-btn is-ghost"
              aria-label={switchViewLabel}
              title={switchViewLabel}
              onClick={() => setViewMode(grid ? 'list' : 'grid')}
            >
              {grid ? <List aria-hidden="true" /> : <LayoutGrid aria-hidden="true" />}
            </button>
          )}
        </div>
      </div>

      <UploadProgressStrip
        items={uploads}
        onCancel={handleCancelUpload}
        onRetry={handleRetryUpload}
        onDismiss={handleDismissUpload}
      />

      {panelError ? (
        <div className="cf-banner is-danger" role="alert">
          <span>{panelError}</span>
          <button type="button" className="ui-icon-btn is-ghost" aria-label={t('关闭错误提示', 'Dismiss error')} onClick={() => setPanelError('')}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {panelNotice ? (
        <div className="cf-banner is-success" role="status">
          <span>{panelNotice}</span>
          <button type="button" className="ui-icon-btn is-ghost" aria-label={t('关闭提示', 'Dismiss notice')} onClick={() => setPanelNotice('')}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {loadError ? (
        <div className="cf-banner is-danger" role="alert">
          <span>{loadError}</span>
          <button type="button" className="ui-btn is-secondary" onClick={refreshAll}>
            {t('重试', 'Retry')}
          </button>
        </div>
      ) : null}

      <div className="cf-workspace">
        <div className="cf-workspace-main">
          {loading && items.length === 0 ? (
            <div className="cf-empty" role="status">
              <Loader2 size={20} className="cf-spin" aria-hidden="true" />
              <p className="cf-empty-desc">{t('正在加载文件库…', 'Loading Center files…')}</p>
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="cf-empty">
              <div className="cf-empty-icon" aria-hidden="true">
                <FolderOpen size={22} />
              </div>
              <p className="cf-empty-title">
                {debouncedQuery || kindFilter !== 'all'
                  ? t('没有匹配的文件', 'No matching files')
                  : t('中心文件库为空', 'No files in Center yet')}
              </p>
              <p className="cf-empty-desc">
                {debouncedQuery || kindFilter !== 'all'
                  ? t('请尝试调整搜索词或切换文件类型筛选。', 'Try another search query or clear the type filter.')
                  : canHtmlDrop
                    ? t('点击上传或直接拖入文件，上传后可在任意设备对话中用 @ 引用。', 'Click Upload or drop files here to reference them with @ in any chat.')
                    : t('点击上方按钮上传文件，上传后可在任意设备对话中用 @ 引用。', 'Upload files to preview, download, and reference them with @ in any chat.')}
              </p>
              {debouncedQuery || kindFilter !== 'all' ? (
                <button
                  type="button"
                  className="ui-btn is-secondary"
                  onClick={() => {
                    searchRef.current?.focus();
                    setSearchInput('');
                    setDebouncedQuery('');
                    setKindFilter('all');
                  }}
                >
                  {t('重置筛选', 'Clear filters')}
                </button>
              ) : null}
            </div>
          ) : grid ? (
            <div className="cf-file-grid" role="list" aria-label={t('文件列表', 'Files')}>
              {visibleItems.map(file => {
                const isSelected = selectedId === file.fileId;
                return (
                  <div
                    key={file.fileId}
                    role="listitem"
                    className={`cf-file-card${isSelected ? ' is-selected' : ''}`}
                    ref={isSelected ? openerRef : undefined}
                    aria-current={isSelected || undefined}
                    tabIndex={0}
                    onClick={() => handleSelectFile(file)}
                    onKeyDown={e => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectFile(file);
                      }
                    }}
                  >
                    {renderFile(file)}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="cf-file-list" role="list" aria-label={t('文件列表', 'Files')}>
              {visibleItems.map(file => {
                const isSelected = selectedId === file.fileId;
                return (
                  <div
                    key={file.fileId}
                    role="listitem"
                    className={`cf-file-row${isSelected ? ' is-selected' : ''}`}
                    ref={isSelected ? openerRef : undefined}
                    aria-current={isSelected || undefined}
                    tabIndex={0}
                    onClick={() => handleSelectFile(file)}
                    onKeyDown={e => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectFile(file);
                      }
                    }}
                  >
                    {renderFile(file)}
                  </div>
                );
              })}
            </div>
          )}

          {nextCursor ? (
            <div className="cf-pagination">
              <button
                type="button"
                className="ui-btn is-secondary"
                disabled={loadingMore}
                onClick={() => void loadFiles({ append: true, cursor: nextCursor })}
              >
                {loadingMore ? (
                  <Loader2 size={18} className="cf-spin" aria-hidden="true" />
                ) : null}
                <span>{loadingMore ? t('加载中…', 'Loading…') : t('加载更多', 'Load more')}</span>
              </button>
            </div>
          ) : null}
        </div>

        {!useModalForPreview && selectedFile ? (
          <aside
            ref={drawerRef}
            tabIndex={-1}
            className="cf-drawer"
            aria-label={t(`文件预览：${selectedFile.name}`, `File preview: ${selectedFile.name}`)}
            onKeyDown={event => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              closeDrawer();
            }}
          >
            <div className="cf-drawer-head">
              <h2 className="cf-drawer-title" title={selectedFile.name}>{selectedFile.name}</h2>
              <button
                type="button"
                className="ui-icon-btn is-ghost"
                aria-label={t('关闭预览', 'Close preview')}
                onClick={closeDrawer}
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div className="cf-drawer-body" key={selectedFile.fileId}>
              <FileDetailContent
                file={selectedFile}
                transport={transport}
                onQuoteInChat={onQuoteInChat}
                onRenamed={handleFileRenamed}
                onDeleted={handleFileDeleted}
              />
            </div>
          </aside>
        ) : null}
      </div>

      <FilePreviewModal
        file={useModalForPreview ? selectedFile : null}
        transport={transport}
        open={useModalForPreview && selectedFile !== null}
        onClose={() => setSelectedId(null)}
        onQuoteInChat={onQuoteInChat}
        onRenamed={handleFileRenamed}
        onDeleted={handleFileDeleted}
      />
    </div>
  );
}
