import { Download, Eye } from 'lucide-react';
import { Button } from '../components/ui';
import { FileKindIcon } from './FilePreviewModal';
import { useText } from '../ui';
import { formatFileSize, getFileBadgeLabel, publishedPresentationToRecord } from './bodyParts';
import type {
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
          <FileKindIcon kind={record.kind} size={22} />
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
        <Button
          size="sm"
          variant="ghost"
          leadingIcon={<Eye />}
          disabled={isRemoved}
          onClick={() => onPreview(record, presentation)}
        >
          {record.previewKind === 'none' ? t('详情', 'Details') : t('预览', 'Preview')}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          leadingIcon={<Download />}
          disabled={isRemoved}
          onClick={() => onDownload(record, presentation)}
        >
          {t('下载', 'Download')}
        </Button>
      </div>
    </div>
  );
}
