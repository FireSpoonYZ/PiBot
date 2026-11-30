import { useMemo } from 'react';
import type * as React from 'react';
import { ExternalLink } from 'lucide-react';
import { FilesPanel } from '../center-files/FilesPanel';
import { createWebFilesTransport } from '../center-files/webTransport';
import type { CenterFileRecord, CenterFilesTransport } from '../center-files/types';
import { useText } from '../ui';
import { CaNotice } from './primitives';
import type { FetchCenterTransport } from './transport';
import type { CenterTransport } from './types';

function isFetchCenterTransport(transport: CenterTransport): transport is FetchCenterTransport {
  return typeof (transport as Partial<FetchCenterTransport>).getCsrfToken === 'function';
}

export function FilesTab({
  transport,
  filesTransport,
  canEditPolicy,
  embedded = false,
  onQuoteInChat,
  onOpenExternal,
}: {
  transport: CenterTransport;
  filesTransport?: CenterFilesTransport | null;
  canEditPolicy?: boolean;
  embedded?: boolean;
  onQuoteInChat?: (file: CenterFileRecord) => void;
  onOpenExternal?: () => void;
}): React.JSX.Element {
  const t = useText();
  const webSessionTransport = isFetchCenterTransport(transport);

  const fallbackWebFilesTransport = useMemo<CenterFilesTransport | null>(() => {
    if (filesTransport) return null;
    if (!webSessionTransport) return null;
    return createWebFilesTransport({
      getCsrfToken: () => transport.getCsrfToken(),
    });
  }, [filesTransport, transport, webSessionTransport]);

  const activeFilesTransport = filesTransport ?? fallbackWebFilesTransport;
  const effectiveCanEditPolicy =
    canEditPolicy ?? (webSessionTransport && !embedded);

  if (!activeFilesTransport) {
    return (
      <section className="ca-section">
        <div className="ca-section-body">
          <CaNotice
            tone="info"
            action={
              onOpenExternal ? (
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-sm"
                  onClick={onOpenExternal}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  <span>{t('在浏览器打开中心文件库', 'Open Center Files in browser')}</span>
                </button>
              ) : undefined
            }
          >
            {t(
              '当前嵌入式通道不支持直接读写中心文件库，请使用应用主导航的「文件」页面或在浏览器中打开中心管理。',
              'Direct file transfers are not available over this embedded admin channel. Use the app Files view or open Center Admin in your browser.',
            )}
          </CaNotice>
        </div>
      </section>
    );
  }

  return (
    <FilesPanel
      transport={activeFilesTransport}
      canEditPolicy={effectiveCanEditPolicy}
      onQuoteInChat={onQuoteInChat}
      compact={embedded}
    />
  );
}
