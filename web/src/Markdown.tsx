import { isValidElement, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { Check, Copy, TextWrap } from 'lucide-react';
import { copyToClipboard } from './center-admin/primitives';
import { CollapsibleUserBubble } from './chat-enhancements/CollapsibleUserBubble';
import { splitMarkdownBlocks } from './markdownBlocks.ts';
import { HighlightedCode, parseCodeLanguage } from './markdownHighlight';
import { classifyMarkdownLink } from './markdownLink';
import { mobileLocalRequest } from './native/tauri-host';
import { ErrorNotice, useAction, useText } from './ui';
import './Markdown.css';

export { splitMarkdownBlocks, type MarkdownBlock } from './markdownBlocks.ts';

export interface MarkdownProps {
  text: string;
  /** Only opt in for chat output, never for approval or permission details. */
  foldLongCode?: boolean;
  /** 覆盖 HTTPS 网页打开方式（桌面端 Tauri 没有 mobile 桥时传入）。 */
  onOpenLink?: (href: string) => void | Promise<unknown>;
}

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];

function extractPlainText(node: ReactNode): string | null {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (node == null || typeof node === 'boolean') return '';
  if (Array.isArray(node)) {
    let out = '';
    for (let i = 0; i < node.length; i += 1) {
      const part = extractPlainText(node[i]);
      if (part === null) return null;
      out += part;
    }
    return out;
  }
  return null;
}

function extractCodeFromPreChildren(children: ReactNode): { code: string; language: string } | null {
  const candidate = Array.isArray(children) && children.length === 1 ? children[0] : children;
  if (!isValidElement<{ className?: string; children?: ReactNode }>(candidate)) return null;
  if (candidate.type !== 'code') return null;
  const raw = extractPlainText(candidate.props.children);
  if (raw === null) return null;
  const code = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  const language = parseCodeLanguage(
    typeof candidate.props.className === 'string' ? candidate.props.className : undefined,
  );
  return { code, language };
}

interface MarkdownCodeBlockProps {
  code: string;
  foldLongCode: boolean;
  language: string;
  onCopyError: (message: string) => void;
  onCopySuccess: () => void;
}

const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  code,
  foldLongCode,
  language,
  onCopyError,
  onCopySuccess,
}: MarkdownCodeBlockProps) {
  const t = useText();
  const [wrapped, setWrapped] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const handleCopy = useCallback(async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const ok = await copyToClipboard(code);
    if (ok) {
      setCopyState('copied');
      onCopySuccess();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopyState('idle');
      }, 1800);
      return;
    }
    setCopyState('error');
    onCopyError(t('复制代码失败，请手动选中复制。', 'Could not copy code. Please select and copy manually.'));
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopyState('idle');
    }, 2400);
  }, [code, onCopyError, onCopySuccess, t]);

  const body = (
    <pre className={`md-code-pre${wrapped ? ' is-wrapped' : ''}`} tabIndex={0}>
      <code className={language !== 'code' ? `language-${language}` : undefined}>
        <HighlightedCode code={code} language={language} />
      </code>
    </pre>
  );

  return (
    <div className={`md-code-card${wrapped ? ' is-wrapped' : ''}`} data-language={language}>
      <div className="md-code-header" data-find-skip="true" data-no-quote="true">
        <span className="md-code-lang">{language}</span>
        <div className="md-code-actions">
          <button
            type="button"
            className={`md-code-btn${wrapped ? ' is-active' : ''}`}
            aria-pressed={wrapped}
            onClick={() => setWrapped((prev) => !prev)}
            title={wrapped ? t('取消自动换行', 'Disable word wrap') : t('自动换行', 'Wrap lines')}
          >
            <TextWrap size={18} aria-hidden="true" />
            <span className="sr-only">{t('自动换行', 'Wrap lines')}</span>
          </button>
          <button
            type="button"
            className={`md-code-btn${copyState === 'copied' ? ' is-copied' : copyState === 'error' ? ' is-error' : ''}`}
            onClick={() => { void handleCopy(); }}
            title={copyState === 'copied' ? t('已复制', 'Copied') : t('复制代码', 'Copy code')}
          >
            {copyState === 'copied' ? <Check size={18} aria-hidden="true" /> : <Copy size={18} aria-hidden="true" />}
            <span aria-live="polite">
              {copyState === 'copied'
                ? t('已复制', 'Copied')
                : copyState === 'error'
                  ? t('复制失败', 'Copy failed')
                  : t('复制代码', 'Copy code')}
            </span>
          </button>
        </div>
      </div>
      {foldLongCode ? (
        <CollapsibleUserBubble text={code} maxLines={18} maxChars={Infinity} collapsedMaxHeight={288}>
          {body}
        </CollapsibleUserBubble>
      ) : body}
    </div>
  );
});

interface MarkdownProseBlockProps {
  content: string;
  components: Components;
}

const MarkdownProseBlock = memo(function MarkdownProseBlock({
  content,
  components,
}: MarkdownProseBlockProps) {
  return (
    <ReactMarkdown
      skipHtml
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={components}
    >
      {content}
    </ReactMarkdown>
  );
});

export const Markdown = memo(function Markdown({ text, onOpenLink, foldLongCode = false }: MarkdownProps) {
  const action = useAction();
  const t = useText();
  const [pathNotice, setPathNotice] = useState<{ path: string; copied?: boolean } | null>(null);
  const onOpenLinkRef = useRef(onOpenLink);
  onOpenLinkRef.current = onOpenLink;
  const setActionError = action.setError;
  const runAction = action.run;

  const handleOpenWebLink = useCallback((href: string) => {
    setPathNotice(null);
    const open = onOpenLinkRef.current ?? ((url: string) => mobileLocalRequest('openCenter', { url }));
    void runAction(async () => {
      await open(href);
    });
  }, [runAction]);

  const handleShowHostPath = useCallback((path: string) => {
    setActionError('');
    setPathNotice({ path });
  }, [setActionError]);

  const handleCopyError = useCallback((message: string) => {
    setActionError(message);
  }, [setActionError]);

  const handleCopySuccess = useCallback(() => {
    setActionError('');
  }, [setActionError]);

  const copyPath = useCallback(() => {
    if (!pathNotice) return;
    const target = pathNotice;
    void runAction(async () => {
      if (!await copyToClipboard(target.path)) {
        throw new Error(t('复制失败，可展开详情手动复制路径。', 'Could not copy. Expand the details to copy the path manually.'));
      }
      setPathNotice((current) => (current === target ? { ...target, copied: true } : current));
    });
  }, [pathNotice, runAction, t]);

  const components = useMemo<Components>(() => ({
    a: ({ href, children }) => {
      const link = classifyMarkdownLink(href);
      if (!link) return <>{children}</>;
      if (link.kind === 'host-path') {
        return (
          <button
            type="button"
            className="markdown-host-path"
            title={t('查看 Host 路径', 'Show Host path')}
            onClick={() => handleShowHostPath(link.path)}
          >
            {children}
          </button>
        );
      }
      return (
        <a
          href={link.href}
          onClick={(event) => {
            event.preventDefault();
            handleOpenWebLink(link.href);
          }}
        >
          {children}
        </a>
      );
    },
    img: ({ alt }) => <span className="secondary">{alt}</span>,
    pre: ({ children }) => {
      const extracted = extractCodeFromPreChildren(children);
      if (extracted) {
        return (
          <MarkdownCodeBlock
            code={extracted.code}
            foldLongCode={foldLongCode}
            language={extracted.language}
            onCopyError={handleCopyError}
            onCopySuccess={handleCopySuccess}
          />
        );
      }
      return <pre tabIndex={0}>{children}</pre>;
    },
    table: ({ children }) => (
      <div className="table-scroll" tabIndex={0} role="region" aria-label={t('可横向滚动表格', 'Scrollable table')}>
        <table>{children}</table>
      </div>
    ),
  }), [foldLongCode, handleCopyError, handleCopySuccess, handleOpenWebLink, handleShowHostPath, t]);

  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);

  return (
    <div className="markdown">
      {blocks.map((block, index) => (
        block.kind === 'code' ? (
          <MarkdownCodeBlock
            key={`code-${index}`}
            code={block.code}
            foldLongCode={foldLongCode}
            language={block.language}
            onCopyError={handleCopyError}
            onCopySuccess={handleCopySuccess}
          />
        ) : (
          <MarkdownProseBlock
            key={`md-${index}`}
            content={block.content}
            components={components}
          />
        )
      ))}
      {pathNotice && (
        <ErrorNotice
          compact
          tone="info"
          title={t('这是 Host 路径，不是网页链接', 'This is a Host path, not a web link')}
          description={t('请在 Bot 所在的 Host 上查看，或请 Bot 把所需内容发到聊天里。', 'Open it on the Bot’s Host, or ask the Bot to send the relevant content in chat.')}
          detail={pathNotice.path}
          actionLabel={pathNotice.copied ? t('已复制', 'Copied') : t('复制路径', 'Copy path')}
          onAction={copyPath}
          onDismiss={() => {
            setPathNotice(null);
            setActionError('');
          }}
        />
      )}
      <ErrorNotice error={action.error} />
    </div>
  );
});
