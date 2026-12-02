import {
  Download,
  Eye,
  File,
  FileArchive,
  FileCode2,
  FileImage,
  FileText,
  Film,
} from 'lucide-react';
import { useText } from '../ui';
import { formatFileSize, getFileBadgeLabel, publishedPresentationToRecord } from './bodyParts';
import type {
  CenterFileKind,
  CenterFilePublishedPresentation,
  CenterFileRecord,
  CenterFileResolveItem,
} from './types';
import './FileMentionEditor.css';

export interface PublishedFileCardProps {
  presentation: CenterFilePublishedPresentation;
  resolved?: CenterFileResolveItem | null;
  onPreview: (file: CenterFileRecord, presentation: CenterFilePublishedPresentation) => void;
  onDownload: (file: CenterFileRecord, presentation: CenterFilePublishedPresentation) => void;
  className?: string;
}

function FileKindIcon({ kind }: { kind: CenterFileKind }) {
  switch (kind) {
    case 'image':
      return <FileImage size={17} aria-hidden="true" />;
    case 'pdf':
      return <FileText size={17} aria-hidden="true" />;
    case 'text':
      return <FileCode2 size={17} aria-hidden="true" />;
    case 'archive':
      return <FileArchive size={17} aria-hidden="true" />;
    case 'media':
      return <Film size={17} aria-hidden="true" />;
    default:
      return <File size={17} aria-hidden="true" />;
  }
}

export function PublishedFileCard({
  presentation,
  resolved,
  onPreview,
  onDownload,
  className,
}: PublishedFileCardProps) {
  const t = useText();
  const isRemoved = resolved?.status === 'not_found';
  const record = publishedPresentationToRecord(presentation, resolved);
  const badge = getFileBadgeLabel(record);

  return (
    <div
      className={['cf-published-card', isRemoved ? 'is-removed' : '', className]
        .filter(Boolean)
        .join(' ')}
      role="group"
      aria-label={record.name}
    >
      <div className="cf-published-card-left">
        <span className="cf-published-card-icon" aria-hidden="true">
          <FileKindIcon kind={record.kind} />
        </span>
        <div className="cf-published-card-info">
          <div className="cf-published-card-name" title={record.name}>
            {record.name}
          </div>
          <div className="cf-published-card-meta">
            <span className="cf-published-card-badge">{badge}</span>
            <span>{formatFileSize(record.sizeBytes)}</span>
            {isRemoved ? (
              <span className="cf-published-card-removed-tag">
                {t('已从中心移除，不可下载', 'Removed from Center')}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className="cf-published-card-actions">
        <button
          type="button"
          className="cf-published-card-btn"
          disabled={isRemoved}
          onClick={() => onPreview(record, presentation)}
        >
          <Eye size={13} aria-hidden="true" />
          <span>{record.previewKind === 'none' ? t('详情', 'Details') : t('预览', 'Preview')}</span>
        </button>
        <button
          type="button"
          className="cf-published-card-btn is-primary"
          disabled={isRemoved}
          onClick={() => onDownload(record, presentation)}
        >
          <Download size={13} aria-hidden="true" />
          <span>{t('下载', 'Download')}</span>
        </button>
      </div>
    </div>
  );
}
