import { Download, File, FileArchive, FileCode2, FileImage, FileText, Film } from 'lucide-react';
import { useText } from '../ui';
import { hasCenterFileRefs } from './bodyParts';
import type {
  BodyPart,
  CenterFileKind,
  CenterFileRecord,
  CenterFileRefPart,
  CenterFileResolveItem,
} from './types';
import './FileMentionEditor.css';

export type ResolvedFileMap =
  | ReadonlyMap<string, CenterFileResolveItem>
  | Readonly<Record<string, CenterFileResolveItem>>;

export interface InlineFileBodyProps {
  text: string;
  bodyParts?: readonly BodyPart[] | null;
  libraryId?: string | null;
  resolvedMap?: ResolvedFileMap | null;
  onClickFile: (ref: CenterFileRefPart, resolved?: CenterFileRecord) => void;
  onDownloadFile?: (ref: CenterFileRefPart, resolved?: CenterFileRecord) => void;
  className?: string;
}

function lookupResolved(
  resolvedMap: ResolvedFileMap | null | undefined,
  fileId: string,
): CenterFileResolveItem | undefined {
  if (!resolvedMap) return undefined;
  if (typeof (resolvedMap as ReadonlyMap<string, CenterFileResolveItem>).get === 'function') {
    return (resolvedMap as ReadonlyMap<string, CenterFileResolveItem>).get(fileId);
  }
  return (resolvedMap as Readonly<Record<string, CenterFileResolveItem>>)[fileId];
}

function KindMiniIcon({ kind }: { kind?: CenterFileKind }) {
  switch (kind) {
    case 'image':
      return <FileImage size={13} aria-hidden="true" />;
    case 'pdf':
      return <FileText size={13} aria-hidden="true" />;
    case 'text':
      return <FileCode2 size={13} aria-hidden="true" />;
    case 'archive':
      return <FileArchive size={13} aria-hidden="true" />;
    case 'media':
      return <Film size={13} aria-hidden="true" />;
    default:
      return <File size={13} aria-hidden="true" />;
  }
}

export function InlineFileBody({
  text,
  bodyParts,
  libraryId,
  resolvedMap,
  onClickFile,
  onDownloadFile,
  className,
}: InlineFileBodyProps) {
  const t = useText();
  const rootClass = ['cf-inline-body', className].filter(Boolean).join(' ');

  if (!bodyParts || bodyParts.length === 0 || !hasCenterFileRefs(bodyParts)) {
    return <span className={rootClass}>{text}</span>;
  }

  return (
    <span className={rootClass}>
      {bodyParts.map((part, idx) => {
        if (part.type === 'text') {
          return <span key={`t-${idx}`}>{part.text}</span>;
        }

        const otherLibrary = Boolean(libraryId && part.libraryId !== libraryId);
        // Missing resolution entry means offline / 401 / pending lookup — never fake as deleted.
        const resolved = otherLibrary ? undefined : lookupResolved(resolvedMap, part.fileId);
        const isRemoved = !otherLibrary && resolved?.status === 'not_found';
        const activeRecord = !otherLibrary && resolved?.status === 'active' ? resolved.file : undefined;
        const displayName = activeRecord?.name || part.nameAtInsert;
        const chipCls = [
          'cf-body-chip',
          isRemoved ? 'is-removed' : '',
          otherLibrary ? 'is-other-library' : '',
        ]
          .filter(Boolean)
          .join(' ');

        const statusLabel = otherLibrary
          ? t('其他中心', 'Other center')
          : isRemoved
            ? t('已从中心移除', 'Removed')
            : null;

        const canDownload = Boolean(onDownloadFile) && !isRemoved && !otherLibrary;

        return (
          <span key={`f-${idx}-${part.fileId}`} className={chipCls}>
            <button
              type="button"
              className="cf-body-chip-main"
              title={
                statusLabel
                  ? `@${displayName} · ${statusLabel}`
                  : t(`查看文件 @${displayName}`, `Inspect @${displayName}`)
              }
              onClick={event => {
                event.stopPropagation();
                onClickFile(part, activeRecord);
              }}
            >
              <KindMiniIcon kind={activeRecord?.kind} />
              <span className="cf-body-chip-name">@{displayName}</span>
              {statusLabel ? <span className="cf-body-chip-status">· {statusLabel}</span> : null}
            </button>
            {canDownload ? (
              <button
                type="button"
                className="cf-body-chip-dl"
                aria-label={t(`下载 ${displayName}`, `Download ${displayName}`)}
                title={t(`下载 ${displayName}`, `Download ${displayName}`)}
                onClick={event => {
                  event.stopPropagation();
                  onDownloadFile?.(part, activeRecord);
                }}
              >
                <Download size={12} aria-hidden="true" />
              </button>
            ) : null}
          </span>
        );
      })}
    </span>
  );
}
