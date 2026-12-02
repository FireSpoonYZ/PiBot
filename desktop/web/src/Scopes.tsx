import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowDown,
  MessageSquare,
  Plus,
  Quote,
  RefreshCw,
  Reply,
  SendHorizontal,
  Upload,
  Users,
  X,
} from 'lucide-react';
import type { DesktopObservationEvent, DesktopViewApi, ObservationHandle } from './types';
import { isScopeWritableApi } from './scope-api';
import type { MemberApiResolver, RoomApiResolver, ScopeReadApi } from './scope-api';
import type {
  BotRecord,
  MessageCursor,
  MessageHistoryCursor,
  MessageMember,
  MessageHistoryPage,
  PendingEnqueueInput,
  PendingRecord,
  ScopeInfo,
  StoredMessage,
} from '../../../host-core/index.js';
import { useDrafts } from './drafts';
import { ActionBar, Button, InlineBanner } from '../../../web/src/components/ui';
import { useCollapseToolOutput, useHideToolOutput, useText } from '../../../web/src/ui';
import { GrokBotWorkingSlot, resolveBotAvatarPreset } from '../../../web/src/GrokBotAvatar';
import { botAvatarKey } from '../../../web/src/botAvatarSync';
import { resolveAssistantFailureDetail, type KnownBotSummary } from '../../../web/src/chatTurnModel';
import { buildDmScopeTimeline } from '../../../web/src/dmScopeTimeline';
import { useDmScopeExecution } from '../../../web/src/useDmScopeExecution';
import { DmScopeExecutionRow } from '../../../web/src/DmScopeExecutionRow';
import {
  ConversationChatHeader,
  ConversationGroupAvatar,
  ConversationMessage,
  ConversationRow,
  ConversationTimeDivider,
  conversationMemberName,
  conversationTitle,
  createScopeDetailSyncState,
  errorCodeOf,
  isBoundScopeTailCursor,
  isScopeDirectoryUnsupportedError,
  isScopeLiveRevokedError,
  onScopeDetailHint,
  onScopeDetailLiveMode,
  onScopeDetailReadFinished,
  onScopeDetailReadStarted,
  scopeInfoFromDirectoryEntry,
  useScopeConversations,
} from '../../../web/src/gbot-ui';
import type {
  ConversationBot,
  ScopeConversationSource,
  ScopeDetailSyncAction,
  ScopeDetailSyncState,
  ScopeLiveMode,
} from '../../../web/src/gbot-ui';
import {
  GroupSettings,
  isNotSent,
  isScopeDeleted,
  memberAvatar,
  scopeDeviceName,
  sessionKey,
} from './GroupSettings';
import type { ScopeBotInfo } from './GroupSettings';
import {
  FileMentionEditor,
  FilePreviewModal,
  InlineFileBody,
  UploadProgressStrip,
  extractCenterFileRefs,
  flattenBodyParts,
  hasCenterFileRefs,
  readBodyParts,
  type BodyPart,
  type CenterFileRecord,
  type CenterFileRefPart,
  type CenterFileResolveItem,
  type CenterFilesTransport,
  type FileMentionEditorHandle,
} from '../../../web/src/center-files';
import { trimBodyPartsForSend, type DesktopMainFileDropEvent } from './centerFilesApi';
import {
  useCenterFileResolutions,
  useMainDropZone,
  useUploadProgressStripState,
} from './useCenterFilesHooks';
import './Scopes.css';
import './scope-ui.css';

export type { ScopeBotInfo } from './GroupSettings';

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/**
 * 消息作者可读名：bot 作者用可信 sourceDeviceId + botId 匹配已知目录，
 * user 作者回退通用“我”。绝不输出 botId/deviceId/scopeId。
 */
function authorName(
  m: StoredMessage,
  bots: readonly ConversationBot[],
  t: (zh: string, en: string) => string,
): string {
  const author = m.message.author;
  if (author.kind !== 'bot') return t('我', 'Me');
  return conversationMemberName({ deviceId: m.message.sourceDeviceId, botId: author.botId }, bots, t);
}

/** 历史分页参数：分页 lane 确认的 ScopeHistoryOptions 形状（order/tailCursor）；ascending 保持旧契约。 */
type ScopeHistoryParams = {
  scopeId: string;
  limit: number;
  cursor?: MessageHistoryPage['nextCursor'];
  order?: 'ascending' | 'descending';
};
/** 分页 lane 已确认 tailCursor 每页必有（空页为 null）；本 worktree 的 d.ts 未含该字段，经此读取保持向前兼容。 */
type ScopeHistoryPage = MessageHistoryPage & { tailCursor?: MessageCursor | null };
function pageTail(page: MessageHistoryPage): MessageCursor | null {
  return (page as ScopeHistoryPage).tailCursor ?? null;
}

/** 历史条目按 messageId 去重追加（初始倒序页、prepend 旧页、poll 增量共用）。 */
function dedupeAppend(prev: StoredMessage[], incoming: StoredMessage[]): StoredMessage[] {
  const seen = new Set(prev.map((m) => m.message.messageId));
  const added = incoming.filter((m) => !seen.has(m.message.messageId));
  return added.length === 0 ? prev : [...prev, ...added];
}

/**
 * knownBots（宿主目录，含归档/远端）与 api.listBots（实时）按 deviceId+botId 合并：
 * 实时结果同身份优先，同时保留目录提供的自然设备名、平台与描述信息。
 */
function mergeKnownBots(listed: BotRecord[], known: readonly ScopeBotInfo[] | undefined): ScopeBotInfo[] {
  const map = new Map<string, ScopeBotInfo>();
  for (const b of known ?? []) map.set(`${b.deviceId}:${b.botId}`, { ...b });
  for (const b of listed) {
    const prev = map.get(`${b.deviceId}:${b.botId}`);
    map.set(`${b.deviceId}:${b.botId}`, {
      ...prev,
      deviceId: b.deviceId,
      botId: b.botId,
      role: b.role,
      isPrimary: b.isPrimary,
      description: b.description || prev?.description,
    });
  }
  return [...map.values()];
}

type RoomSendRecordsTarget = { deviceId: string; scopeId: string; recordId?: string };

type ScopeQuoteFileRequest = { seq: number; file: CenterFileRecord };

function ScopeFileMessage({
  message,
  authorName: senderName,
  bodyParts,
  libraryId,
  resolvedMap,
  replyQuote,
  onReply,
  onClickFile,
  onDownloadFile,
}: {
  message: StoredMessage;
  authorName: string;
  bodyParts: readonly BodyPart[];
  libraryId: string | null;
  resolvedMap: Readonly<Record<string, CenterFileResolveItem>>;
  replyQuote?: { author: string; text: string } | null;
  onReply?: () => void;
  onClickFile: (ref: CenterFileRefPart, resolved?: CenterFileRecord) => void;
  onDownloadFile?: (ref: CenterFileRefPart, resolved?: CenterFileRecord) => void;
}) {
  const t = useText();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  useEffect(() => {
    if (copyState === 'idle') return;
    const timeout = window.setTimeout(() => setCopyState('idle'), 1_400);
    return () => window.clearTimeout(timeout);
  }, [copyState]);

  const envelope = message.message;
  const isUser = envelope.author.kind === 'user';
  const copyText = envelope.text || flattenBodyParts(bodyParts);

  const copy = () => {
    if (!navigator.clipboard || !copyText) {
      setCopyState('error');
      return;
    }
    void navigator.clipboard
      .writeText(copyText)
      .then(() => setCopyState('copied'))
      .catch(() => setCopyState('error'));
  };

  const copyLabel =
    copyState === 'copied'
      ? t('已复制', 'Copied')
      : copyState === 'error'
        ? t('复制失败', 'Copy failed')
        : t('复制', 'Copy');

  return (
    <div
      className={`conversation-chat-message${isUser ? ' conversation-chat-message--user' : ''}`}
      data-side={isUser ? 'user' : 'agent'}
    >
      <div className="conversation-chat-message__origin">
        <span className="conversation-chat-message__name">{senderName}</span>
        <span className="conversation-chat-message__badge">
          {isUser ? t('用户', 'You') : 'Bot'}
        </span>
      </div>
      <div className="conversation-chat-message__body">
        {replyQuote ? (
          <blockquote className="conversation-chat-message__quote" title={replyQuote.text}>
            <span className="conversation-chat-message__quote-head">
              <Quote aria-hidden="true" className="conversation-chat-message__quote-icon" size={13} />
              <span className="conversation-chat-message__quote-author">{replyQuote.author}</span>
            </span>
            <span className="conversation-chat-message__quote-text">{replyQuote.text}</span>
          </blockquote>
        ) : null}
        <div className="conversation-chat-message__bubble">
          <InlineFileBody
            text={envelope.text}
            bodyParts={bodyParts}
            libraryId={libraryId}
            resolvedMap={resolvedMap}
            onClickFile={onClickFile}
            onDownloadFile={onDownloadFile}
          />
        </div>
        <div className="conversation-chat-message__actions">
          <button
            aria-label={copyLabel}
            className="conversation-chat-message__action"
            data-copied={copyState === 'copied' || undefined}
            onClick={copy}
            type="button"
          >
            <svg aria-hidden="true" fill="none" height="13" viewBox="0 0 16 16" width="13">
              {copyState === 'copied' ? (
                <path
                  d="m3.5 8.25 2.5 2.5 6-6"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="1.4"
                />
              ) : (
                <>
                  <rect
                    height="8"
                    rx="1.5"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    width="8"
                    x="3.5"
                    y="4.5"
                  />
                  <path
                    d="M6 4.5V3.25A1.25 1.25 0 0 1 7.25 2h5A1.25 1.25 0 0 1 13.5 3.25v5A1.25 1.25 0 0 1 12.25 9.5H11.5"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeWidth="1.2"
                  />
                </>
              )}
            </svg>
            <span>{copyLabel}</span>
          </button>
          {onReply ? (
            <button
              aria-label={t('回复', 'Reply')}
              className="conversation-chat-message__action"
              onClick={onReply}
              type="button"
            >
              <Reply size={13} aria-hidden="true" />
              <span>{t('回复', 'Reply')}</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function RoomComposer({
  api,
  scopeId,
  replyTo,
  onReplyTo,
  onAccepted,
  deviceName,
  onOpenSendRecords,
  filesTransport,
  pageActive = true,
  dropZoneContainerRef,
  quoteFileRequest,
  onQuoteFileConsumed,
  onPreviewFile,
}: {
  api: DesktopViewApi;
  scopeId: string;
  replyTo: string | null;
  onReplyTo: (id: string | null) => void;
  /** 仅在“确定受理”后触发只读历史刷新；刷新失败不得改变发送结果。 */
  onAccepted: () => void;
  deviceName?: string;
  onOpenSendRecords?: (target: RoomSendRecordsTarget) => void;
  filesTransport?: CenterFilesTransport | null;
  pageActive?: boolean;
  dropZoneContainerRef?: React.RefObject<HTMLElement | null>;
  quoteFileRequest?: ScopeQuoteFileRequest | null;
  onQuoteFileConsumed?: (seq: number) => void;
  onPreviewFile?: (ref: CenterFileRefPart) => void;
}) {
  const t = useText();
  const identity = api.identity;
  const desktop = deviceName !== undefined;
  const recordsLabel = desktop ? t('发送记录', 'Send records') : t('待发送面板', 'Pending queue');
  const draftTarget = useMemo(() => ({ kind: 'room' as const, id: scopeId }), [scopeId]);
  const drafts = useDrafts({ api, identity, target: draftTarget });
  const [sendState, setSendState] = useState<'idle' | 'sending'>('idle');
  const [sendError, setSendError] = useState<string | null>(null);
  const [dropNotice, setDropNotice] = useState<string | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [lastRecord, setLastRecord] = useState<{ deviceId: string; id: string; accepted: boolean } | null>(null);
  const [recOutcome, setRecOutcome] = useState<{ action: string; found: boolean; recordId: string | null; recordState: string | null } | null>(null);
  const [coarsePointer, setCoarsePointer] = useState(
    () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(pointer: coarse)');
    setCoarsePointer(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setCoarsePointer(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(onChange);
      return () => mql.removeListener(onChange);
    }
  }, []);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<FileMentionEditorHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lockedRef = useRef(false);
  const mountedRef = useRef(true);
  const lastConsumedQuoteSeqRef = useRef(0);
  const draftSessionSeqRef = useRef(0);
  const dropOriginRef = useRef<{ scopeId: string; draftKey: string | null; draftSessionSeq: number } | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!dropNotice) return;
    const timer = window.setTimeout(() => setDropNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [dropNotice]);

  const disabled = sendState === 'sending' || lockedRef.current || drafts.busy || !!drafts.attempt;
  const contextRef = useRef({ scopeId, draftKey: drafts.key, disabled, pageActive });
  contextRef.current = { scopeId, draftKey: drafts.key, disabled, pageActive };

  const uploadStrip = useUploadProgressStripState(Boolean(desktop && pageActive && filesTransport));

  const handleMainDropEvent = useCallback(
    (ev: DesktopMainFileDropEvent) => {
      const ctx = contextRef.current;
      if (ev.phase === 'enter') {
        dropOriginRef.current = {
          scopeId: ctx.scopeId,
          draftKey: ctx.draftKey,
          draftSessionSeq: draftSessionSeqRef.current,
        };
        return;
      }
      if (ev.phase === 'leave') {
        // Keep dropOriginRef intact: desktop-rust emits `leave` when the drop begins
        // (to clear hover overlay while uploading) before emitting `done`/`error`.
        return;
      }
      const origin = dropOriginRef.current;
      dropOriginRef.current = null;
      const sameContext =
        origin !== null &&
        !ctx.disabled &&
        ctx.pageActive &&
        Boolean(ctx.draftKey) &&
        origin.scopeId === ctx.scopeId &&
        origin.draftKey === ctx.draftKey &&
        origin.draftSessionSeq === draftSessionSeqRef.current;

      if (ev.phase === 'done') {
        const uploaded = ev.files ?? [];
        const skippedCount = ev.skipped?.length ?? 0;
        if (uploaded.length > 0) {
          if (sameContext && editorRef.current) {
            editorRef.current.insertFileChips(uploaded);
            editorRef.current.focus();
            if (skippedCount > 0) {
              setDropNotice(
                t(
                  `已插入 ${uploaded.length} 个文件，已跳过 ${skippedCount} 个不支持项。`,
                  `Inserted ${uploaded.length} file(s); skipped ${skippedCount} unsupported item(s).`,
                ),
              );
            }
          } else {
            setDropNotice(
              t(
                '文件已入库，未插入当前输入框。',
                'Files saved to Center Files, not inserted into the active input.',
              ),
            );
          }
        } else if (skippedCount > 0) {
          setDropNotice(
            t(
              `已跳过 ${skippedCount} 个不支持拖入的项目（仅支持普通文件）。`,
              `Skipped ${skippedCount} unsupported item(s) (regular files only).`,
            ),
          );
        }
        return;
      }

      if (ev.phase === 'error') {
        const uploaded = ev.files ?? [];
        if (uploaded.length > 0) {
          if (sameContext && editorRef.current) {
            editorRef.current.insertFileChips(uploaded);
            editorRef.current.focus();
            setDropNotice(
              ev.error
                ? t(`部分文件已插入，其余失败：${ev.error}`, `Inserted some files; remaining failed: ${ev.error}`)
                : t('部分文件已入库并插入，其余上传失败或被跳过。', 'Some files uploaded and inserted; others failed or were skipped.'),
            );
          } else {
            setDropNotice(
              t('部分文件已入库，未插入当前输入框。', 'Some files saved to Center Files, not inserted.'),
            );
          }
        } else if (ev.error) {
          setDropNotice(ev.error);
        }
      }
    },
    [t],
  );

  const { dropHover } = useMainDropZone({
    containerRef: dropZoneContainerRef ?? composerRef,
    active: Boolean(desktop && pageActive && filesTransport),
    target: 'chat',
    onDropEvent: handleMainDropEvent,
  });

  useEffect(() => {
    if (!quoteFileRequest || quoteFileRequest.seq === lastConsumedQuoteSeqRef.current) return;
    if (disabled || !editorRef.current) return;
    lastConsumedQuoteSeqRef.current = quoteFileRequest.seq;
    editorRef.current.insertFileChips([quoteFileRequest.file]);
    editorRef.current.focus();
    onQuoteFileConsumed?.(quoteFileRequest.seq);
  }, [quoteFileRequest, disabled, onQuoteFileConsumed]);

  function onChangeBodyParts(nextParts: BodyPart[]) {
    drafts.editBodyParts(nextParts);
    if (sendError) setSendError(null);
    if (dropNotice) setDropNotice(null);
    if (lastRecord?.accepted) setLastRecord(null);
  }

  async function handleUploadFiles(files: File[]) {
    if (!filesTransport?.uploadFiles || files.length === 0 || uploadBusy) return;
    const origin = {
      scopeId: contextRef.current.scopeId,
      draftKey: contextRef.current.draftKey,
      draftSessionSeq: draftSessionSeqRef.current,
    };
    setUploadBusy(true);
    try {
      const uploaded = await filesTransport.uploadFiles(files, uploadStrip.upsert);
      if (!mountedRef.current) return;
      const ctx = contextRef.current;
      const sameContext =
        !ctx.disabled &&
        ctx.scopeId === origin.scopeId &&
        ctx.draftKey === origin.draftKey &&
        draftSessionSeqRef.current === origin.draftSessionSeq &&
        Boolean(editorRef.current);
      if (uploaded.length > 0) {
        if (sameContext) {
          editorRef.current?.insertFileChips(uploaded);
          editorRef.current?.focus();
        } else {
          setDropNotice(t('文件已入库，未插入当前输入框。', 'Files saved to Center Files, not inserted.'));
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setDropNotice(err instanceof Error ? err.message : t('文件上传失败', 'File upload failed'));
      }
    } finally {
      if (mountedRef.current) setUploadBusy(false);
    }
  }

  async function handlePickUpload() {
    if (!filesTransport || uploadBusy || disabled) return;
    if (filesTransport.pickAndUpload) {
      const origin = {
        scopeId: contextRef.current.scopeId,
        draftKey: contextRef.current.draftKey,
        draftSessionSeq: draftSessionSeqRef.current,
      };
      setUploadBusy(true);
      try {
        const uploaded = await filesTransport.pickAndUpload(uploadStrip.upsert);
        if (!mountedRef.current) return;
        const ctx = contextRef.current;
        const sameContext =
          !ctx.disabled &&
          ctx.scopeId === origin.scopeId &&
          ctx.draftKey === origin.draftKey &&
          draftSessionSeqRef.current === origin.draftSessionSeq &&
          Boolean(editorRef.current);
        if (uploaded.length > 0) {
          if (sameContext) {
            editorRef.current?.insertFileChips(uploaded);
            editorRef.current?.focus();
          } else {
            setDropNotice(t('文件已入库，未插入当前输入框。', 'Files saved to Center Files, not inserted.'));
          }
        }
      } catch (err) {
        if (mountedRef.current) {
          setDropNotice(err instanceof Error ? err.message : t('上传文件失败', 'Failed to upload files'));
        }
      } finally {
        if (mountedRef.current) setUploadBusy(false);
      }
      return;
    }
    if (filesTransport.uploadFiles) {
      fileInputRef.current?.click();
    }
  }

  function setReply(id: string | null) {
    onReplyTo(id);
    if (sendError) setSendError(null);
  }

  async function handleSend() {
    if (!identity || sendState !== 'idle' || lockedRef.current) return;
    const prepared = trimBodyPartsForSend(drafts.bodyParts);
    if (!prepared.text && !hasCenterFileRefs(prepared.bodyParts)) return;
    const messageId = crypto.randomUUID();
    const input: PendingEnqueueInput = {
      kind: 'room',
      targetDeviceId: identity.targetDeviceId,
      scopeId,
      messageId,
      text: prepared.text,
      ...(prepared.bodyParts ? { bodyParts: prepared.bodyParts } : {}),
      replyTo: replyTo,
    };
    const started = drafts.beginSend(input);
    if (!started) return;
    draftSessionSeqRef.current += 1;
    lockedRef.current = true;
    setSendState('sending');
    setSendError(null);
    setRecOutcome(null);
    setLastRecord(null);
    await drafts.waitQuiet(started.handle);
    // 只发送冻结副本：await 后不重组 replyTo/业务 ID。
    const frozen = started.attempt.input;
    try {
      let rec: PendingRecord | null = null;
      try {
        rec = await api.pending(identity, 'pending_enqueue', { input: frozen });
      } catch (e) {
        api.reportError(e);
        // 只有本阶段明确 not-sent（无队列记录）才可声称未入队。
        if (isNotSent(e)) {
          const errMsg = t(
            '发送未入队。原消息未产生队列记录，可恢复编辑后重试。',
            'Message was not queued. You can resume editing and try again.',
          );
          drafts.markNotSent(started.handle, errMsg);
          setSendError(errMsg);
        } else {
          const errMsg = t(
            '发送结果未确认。已冻结原发送记录，不会自动补发；请查询发送状态确认。',
            'Send result is unconfirmed. The original record is frozen and will not auto-resend; check send status to verify.',
          );
          drafts.markUnconfirmed(started.handle);
          setSendError(errMsg);
        }
        return;
      }
      if (!rec) return;
      drafts.setPending(started.handle, rec.id);
      const pendingId = rec.id;
      if (desktop && mountedRef.current) setLastRecord({ deviceId: rec.targetDeviceId, id: pendingId, accepted: false });
      const cleared = await drafts.confirmCleared(started.handle);
      if (cleared !== 'cleared') {
        const errMsg = cleared === 'conflict'
          ? t(
              '草稿尚未清空：磁盘草稿已被更新。原发送记录保留且未发送；请查看新版草稿并选择“保留新版草稿，结束旧尝试”，不会自动清空或补发。',
              'Draft not cleared: a newer draft exists on disk. The queued message was not sent; review the newer draft and choose “Keep newer draft & end attempt”.',
            )
          : t(
              `草稿尚未清空：消息已入队但未远程发送，请在${recordsLabel}中处理。`,
              `Draft not cleared: the message is queued locally and not yet sent remotely. Handle it in ${recordsLabel}.`,
            );
        drafts.markFailed(started.handle, errMsg);
        setSendError(errMsg);
        return;
      }
      if (mountedRef.current) onReplyTo(null);
      if (!api.transportConnected || (desktop && sessionKey(api.identity) !== sessionKey(identity))) {
        drafts.finishSend(started.handle);
        setSendError(desktop
          ? t(
              `消息已入队。${deviceName}可用后，请从发送记录继续发送。`,
              `Message queued. Continue sending from Send records once ${deviceName} is available.`,
            )
          : t(
              '离线：消息已入队，连接后请在待发送面板显式发送。',
              'Offline: message queued. Send it explicitly from Pending queue once connected.',
            ));
        return;
      }
      try {
        const sent = await api.pending(identity, 'pending_send', { id: pendingId });
        reportSendRecord(started.handle, sent);
      } catch (e) {
        // 回执丢失/超时/未知：已入队，保留原 ID 锁，绝不标未入队。
        api.reportError(e);
        drafts.markUnconfirmed(started.handle);
        setSendError(t(
          '发送回执未确认。消息已入队，不会自动补发；请查询发送状态确认。',
          'Send receipt unconfirmed. The message is queued and will not auto-resend; check send status to verify.',
        ));
      }
    } finally {
      lockedRef.current = false;
      setSendState('idle');
    }
  }

  function reportSendRecord(handle: { key: string; attemptId: string }, rec: PendingRecord) {
    if (desktop && mountedRef.current) setLastRecord({ deviceId: rec.targetDeviceId, id: rec.id, accepted: rec.state === 'accepted' });
    if (rec.state === 'accepted') {
      drafts.finishSend(handle);
      // 受理只说明已受理；完成与否以 live/原回执为准，界面不断言。
      // 已受理是成功路径：清错误条并刷新只读历史，不用 error-banner 展示。
      setSendError(null);
      if (mountedRef.current) onAccepted();
    } else if (rec.state === 'rejected') {
      // 确定终态：本地 attempt 结束，原记录保留在待发送面板
      drafts.finishSend(handle);
      setSendError(t(`发送被拒。可查看${recordsLabel}了解详情。`, `Message rejected. Check ${recordsLabel} for details.`));
    } else if (rec.state === 'unconfirmed') {
      const errMsg = desktop
        ? t('发送结果未确认，可在发送记录核对。', 'Send result unconfirmed; verify in Send records.')
        : t('发送结果未确认，请等待待发送面板对账。', 'Send result unconfirmed; reconcile in Pending queue.');
      drafts.markUnconfirmed(handle);
      setSendError(errMsg);
    } else {
      drafts.finishSend(handle);
      setSendError(t('消息已入队，等待发送结果。', 'Message queued; awaiting send result.'));
    }
  }

  async function queryPending() {
    if (!identity || !drafts.attempt || !drafts.key) return;
    const handle = { key: drafts.key, attemptId: drafts.attempt.id };
    const deviceId = drafts.attempt.owner.targetDeviceId;
    const outcome = await drafts.reconcile(handle);
    if (!mountedRef.current) return;
    setRecOutcome(outcome);
    if (desktop && outcome.recordId) {
      setLastRecord({ deviceId, id: outcome.recordId, accepted: outcome.recordState === 'accepted' });
    }
    if (outcome.action === 'finished') {
      setSendError(desktop && outcome.recordState === 'accepted' ? null : t('发送状态已确定，本地发送尝试已结束。', 'Send status resolved; local send attempt finished.'));
      // 只读对账也确认受理时刷新消息；读失败只进 histError。
      if (outcome.recordState === 'accepted') onAccepted();
    } else if (outcome.action === 'kept') {
      setSendError(t('已找到原发送记录，仍在等待终态。', 'Found original send record; still awaiting final status.'));
    } else if (outcome.action === 'ready-clear-retry') {
      setSendError(t('已确认原发送记录，可重试清空本地草稿。', 'Original send record confirmed; you can retry clearing the local draft.'));
    } else {
      setSendError(t('未找到匹配的发送记录；保持未确认状态，不会自动补发。', 'No matching send record found; staying unconfirmed without auto-resending.'));
    }
  }

  async function retryClearVerified() {
    if (!identity || !drafts.attempt || !drafts.key) return;
    const handle = { key: drafts.key, attemptId: drafts.attempt.id };
    const r = await drafts.retryClearAfterVerify(handle);
    if (r === 'cleared') {
      setRecOutcome(null);
      setSendError(t(`本地草稿已清空，可从${recordsLabel}继续发送。`, `Local draft cleared; continue sending from ${recordsLabel}.`));
    } else if (r === 'conflict') {
      setSendError(t(
        '草稿尚未清空：磁盘草稿已被更新；请查看新版草稿并选择“保留新版草稿，结束旧尝试”。',
        'Draft not cleared: disk draft updated. Review it and choose “Keep newer draft & end attempt”.',
      ));
    } else {
      setSendError(t('重试本地清空失败，仍保持当前状态。', 'Failed to retry clearing local draft; keeping current state.'));
    }
  }

  function adoptNewerDraft() {
    if (!drafts.attempt || !drafts.key) return;
    const handle = { key: drafts.key, attemptId: drafts.attempt.id };
    const r = drafts.adoptNewerDraftAndFinish(handle);
    if (r.ok) {
      setRecOutcome(null);
      setSendError(t(`已保留新版草稿。旧消息尚未发送，可在${recordsLabel}查看。`, `Kept newer draft. The earlier message was not sent and can be inspected in ${recordsLabel}.`));
    } else {
      setSendError(r.error ?? t('无法采用新版草稿', 'Unable to adopt newer draft'));
    }
  }

  function releaseNotSent() {
    if (!drafts.attempt || !drafts.key) return;
    const handle = { key: drafts.key, attemptId: drafts.attempt.id };
    const r = drafts.releaseIfNotSent(handle);
    if (r.ok) {
      setRecOutcome(null);
      setSendError(t('已恢复编辑（确认未入队）。', 'Editing restored (confirmed not queued).'));
    } else {
      setSendError(r.error ?? t('无法恢复编辑', 'Unable to restore editing'));
    }
  }

  const canSend =
    !disabled &&
    !!identity &&
    !!drafts.key &&
    (Boolean(drafts.text.trim()) || hasCenterFileRefs(drafts.bodyParts)) &&
    !drafts.savePaused;
  const attempt = drafts.attempt;
  const recordTarget: RoomSendRecordsTarget | null = attempt
    ? attempt.pendingId || attempt.phase === 'unconfirmed'
      ? { deviceId: attempt.owner.targetDeviceId, scopeId, recordId: attempt.pendingId ?? undefined }
      : null
    : lastRecord ? { deviceId: lastRecord.deviceId, scopeId, recordId: lastRecord.id } : null;
  const recordLinkAction = onOpenSendRecords && recordTarget ? (
    <button type="button" className="scope-send-record-link" onClick={() => onOpenSendRecords(recordTarget)}>
      {t('查看发送记录', 'View send records')}
    </button>
  ) : null;
  const conflictSummary = drafts.conflict
    ? t('磁盘上的新版草稿：', 'Newer draft on disk: ')
      + (truncate(drafts.conflict.text, 160) || t('（空文本）', '(empty text)'))
      + (drafts.conflict.files.length > 0
        ? t(`（${drafts.conflict.files.length} 个文件引用）`, ` (${drafts.conflict.files.length} file refs)`)
        : '')
    : null;

  // 单一优先级状态栏：attempt 冻结/未确认 > 草稿保存失败 > 磁盘草稿冲突 > 移动端发送错误 > 文件拖放/上传提示；绝不堆叠多条横幅。
  let composerNotice: ReactNode = null;
  if (attempt) {
    if (attempt.phase === 'not-sent') {
      composerNotice = (
        <InlineBanner
          tone="attention"
          role="alert"
          compact
          title={t('发送未入队。', 'Message was not queued.')}
          detail={sendError ?? t('原消息未产生队列记录，可恢复编辑后重试。', 'No queue record was created; resume editing to retry.')}
          actions={
            <>
              <Button variant="secondary" size="sm" onClick={() => releaseNotSent()}>
                {t('恢复编辑', 'Resume editing')}
              </Button>
              {drafts.error ? (
                <Button variant="secondary" size="sm" onClick={drafts.retrySave}>
                  {t('重试保存', 'Retry save')}
                </Button>
              ) : null}
            </>
          }
        />
      );
    } else {
      const canQuery = attempt.phase === 'cleared' || attempt.phase === 'failed' || attempt.phase === 'unconfirmed';
      const detailLines = [sendError, conflictSummary].filter((line): line is string => Boolean(line));
      const hasNoticeActions = Boolean(
        canQuery || (drafts.conflict && recOutcome?.found) || recOutcome?.action === 'ready-clear-retry' || drafts.error || (onOpenSendRecords && recordTarget),
      );
      composerNotice = (
        <InlineBanner
          tone={attempt.phase === 'unconfirmed' ? 'attention' : 'danger'}
          role="alert"
          compact
          title={t('正在确认发送状态，消息不会自动补发。', 'Confirming send status; message will not auto-resend.')}
          detail={detailLines.length > 0 ? detailLines.join(' ') : undefined}
          actions={hasNoticeActions ? (
            <>
              {canQuery ? (
                <Button variant="secondary" size="sm" onClick={() => void queryPending()}>
                  {t('查询发送状态', 'Check status')}
                </Button>
              ) : null}
              {drafts.conflict && recOutcome?.found ? (
                <Button variant="secondary" size="sm" onClick={() => adoptNewerDraft()}>
                  {t('保留新版草稿，结束旧尝试', 'Keep newer draft & finish')}
                </Button>
              ) : null}
              {recOutcome?.action === 'ready-clear-retry' ? (
                <Button variant="secondary" size="sm" onClick={() => void retryClearVerified()}>
                  {t('重试清空草稿', 'Retry clear draft')}
                </Button>
              ) : null}
              {drafts.error ? (
                <Button variant="secondary" size="sm" onClick={drafts.retrySave}>
                  {t('重试保存', 'Retry save')}
                </Button>
              ) : null}
              {recordLinkAction}
            </>
          ) : undefined}
        />
      );
    }
  } else if (drafts.error) {
    composerNotice = (
      <InlineBanner
        tone="danger"
        role="alert"
        compact
        title={t('草稿保存失败，本地输入已保留。', 'Failed to save draft; your input is kept locally.')}
        actions={
          <Button variant="secondary" size="sm" onClick={drafts.retrySave}>
            {t('重试保存', 'Retry save')}
          </Button>
        }
      />
    );
  } else if (conflictSummary) {
    composerNotice = (
      <InlineBanner
        tone="attention"
        role="status"
        compact
        title={t('磁盘上的新版草稿', 'Newer draft on disk')}
        detail={conflictSummary}
      />
    );
  } else if (!desktop && sendError) {
    composerNotice = <InlineBanner tone="danger" role="alert" compact title={sendError} />;
  } else if (dropNotice) {
    composerNotice = <InlineBanner tone="info" role="status" compact title={dropNotice} />;
  }

  const canUploadFiles = Boolean(filesTransport && (filesTransport.pickAndUpload || filesTransport.uploadFiles));

  return (
    <div
      ref={composerRef}
      className={`composer scope-composer${dropHover ? ' is-drop-hover' : ''}`}
    >
      {composerNotice}
      {uploadStrip.items.length > 0 ? (
        <div className="scope-composer-upload-strip">
          <UploadProgressStrip
            items={uploadStrip.items}
            onCancel={
              filesTransport?.cancelUpload
                ? (taskId) => {
                    void filesTransport.cancelUpload?.(taskId).catch(() => {});
                  }
                : undefined
            }
            onDismiss={uploadStrip.dismiss}
          />
        </div>
      ) : null}
      {replyTo ? (
        <div className="message-replyto scope-reply-bar">
          <Reply size={13} aria-hidden="true" />
          <span>{t('正在回复一条消息', 'Replying to a message')}</span>
          <button
            type="button"
            className="icon-button"
            onClick={() => setReply(null)}
            disabled={disabled}
            title={t('取消回复', 'Cancel reply')}
            aria-label={t('取消回复', 'Cancel reply')}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      <div className="scope-composer-row">
        {canUploadFiles ? (
          <>
            <button
              type="button"
              className="icon-button scope-upload-btn"
              onClick={() => void handlePickUpload()}
              disabled={disabled || uploadBusy}
              title={t('上传文件到中心并引用', 'Upload file to Center Files')}
              aria-label={t('上传文件到中心并引用', 'Upload file to Center Files')}
            >
              <Upload size={15} aria-hidden="true" />
            </button>
            {!filesTransport?.pickAndUpload && filesTransport?.uploadFiles ? (
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const picked = e.target.files ? Array.from(e.target.files) : [];
                  e.target.value = '';
                  if (picked.length > 0) void handleUploadFiles(picked);
                }}
              />
            ) : null}
          </>
        ) : null}
        <FileMentionEditor
          editorRef={editorRef}
          className="composer-input scope-composer-input"
          valueParts={drafts.bodyParts}
          onChange={onChangeBodyParts}
          transport={filesTransport ?? null}
          ariaLabel={t('群聊消息输入框', 'Group chat message')}
          placeholder={
            filesTransport
              ? t(
                  '给群聊发消息… 输入 @ 引用中心文件（Enter 发送，Shift+Enter 换行）',
                  'Message group… Type @ to mention Center files (Enter to send, Shift+Enter for newline)',
                )
              : t(
                  '给群聊发消息…（Enter 发送，Shift+Enter 换行）',
                  'Message group… (Enter to send, Shift+Enter for newline)',
                )
          }
          disabled={disabled}
          submitOnEnter={!coarsePointer}
          onSubmit={() => {
            void handleSend();
          }}
          onPickUpload={canUploadFiles ? () => { void handlePickUpload(); } : undefined}
          onUploadFiles={filesTransport?.uploadFiles ? (files) => { void handleUploadFiles(files); } : undefined}
          onClickFile={onPreviewFile}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
        <button
          type="button"
          className="primary-button scope-send-btn"
          onClick={() => void handleSend()}
          disabled={!canSend}
          title={t('发送（Enter）', 'Send (Enter)')}
        >
          <SendHorizontal size={15} aria-hidden="true" />
          {sendState === 'sending' ? t('发送中…', 'Sending…') : t('发送', 'Send')}
        </button>
      </div>
      {desktop ? (
        <div className="scope-composer-footnote">
          <span>
            {api.transportConnected
              ? t('草稿保存在本机。', 'Draft saved locally.')
              : t(`${deviceName}暂时不可用。草稿保存在本机。`, `${deviceName} is temporarily unavailable. Draft saved locally.`)}
          </span>
          {!attempt && (sendError || lastRecord?.accepted || recordLinkAction) ? (
            <span role="status">
              {sendError ?? (lastRecord?.accepted ? t('消息已受理。', 'Message accepted.') : '')}
              {recordLinkAction}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 成员编辑：只能从已知 Bot 候选（本目标 Host listBots + 宿主目录）选择，
 * 列表显示姓名头像；不再手输 deviceId/botId。
 */
function MemberEditor({ current, candidates, names, onChange }: {
  current: MessageMember[];
  /** 可新增候选（宿主可传未归档子集）；归档过滤只影响新增，不隐藏现有成员。 */
  candidates: readonly ConversationBot[];
  /** 成员名字/头像目录：始终用 knownBots 合并全集（含已归档的现有成员）。 */
  names: readonly ConversationBot[];
  onChange: (members: MessageMember[]) => void;
}) {
  const t = useText();
  const choices = candidates.filter(
    (b) => !current.some((m) => m.deviceId === b.deviceId && m.botId === b.botId),
  );
  return (
    <div className="form-grid">
      {choices.length > 0 ? (
        <div className="field">
          <label>{t('添加成员', 'Add members')}</label>
          <div className="member-quick-row">
            {choices.map((b) => (
              <button
                key={`${b.deviceId}:${b.botId}`}
                type="button"
                className="member-chip"
                onClick={() => onChange([...current, { deviceId: b.deviceId, botId: b.botId }])}
                title={t(`添加成员 ${b.role}`, `Add member ${b.role}`)}
              >
                {memberAvatar(b, names, 22)}
                <span className="member-chip-name">{b.role}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <ul className="member-list">
        {current.map((m) => {
          const memberLabel = conversationMemberName(m, names, t);
          return (
            <li key={`${m.deviceId}:${m.botId}`} className="member-row">
              <span className="member-row-avatar">{memberAvatar(m, names, 26)}</span>
              <span className="member-row-text">
                <span className="entity-title">{memberLabel}</span>
              </span>
              <button
                type="button"
                className="icon-button"
                title={t(`移除成员 ${memberLabel}`, `Remove member ${memberLabel}`)}
                aria-label={t(`移除成员 ${memberLabel}`, `Remove member ${memberLabel}`)}
                onClick={() => onChange(current.filter((x) => !(x.deviceId === m.deviceId && x.botId === m.botId)))}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ScopeDetail({
  api,
  variant,
  onOpenSendRecords,
  participant,
  scope,
  bots,
  onChanged,
  pageActive = true,
  canWrite,
  onBack,
  onOpenLink,
  resolveRoomApi,
  resolveMemberApi,
  memberCandidates,
  onDeleted,
  onHistoryViewed,
  settingsOpen,
  onSettingsOpenChange,
  filesTransport,
  quoteFileRequest,
  onQuoteFileConsumed,
}: {
  api: ScopeReadApi;
  variant: 'desktop' | 'mobile';
  onOpenSendRecords?: (target: RoomSendRecordsTarget) => void;
  participant?: MessageMember;
  scope: ScopeInfo;
  bots: readonly ScopeBotInfo[];
  onChanged: (s: ScopeInfo) => void;
  pageActive?: boolean;
  /** 完整写 API + !readOnly 才为 true；只读模式隐藏全部编辑/发送控件。 */
  canWrite: boolean;
  /** 头部返回：detailOnly 回宿主；受控 DM 内容页回列表（回调由父 Scopes 统一装配）。 */
  onBack?: () => void;
  /** Markdown 链接打开方式（桌面 Tauri 无 mobile 桥时传入）。 */
  onOpenLink?: (href: string) => void | Promise<unknown>;
  /** 群聊写端解析器：send/members 分别路由真实 DesktopViewApi；返回 null 表示写端未连接。 */
  resolveRoomApi?: RoomApiResolver;
  /** DM 成员只读端解析器：按成员 deviceId 路由可读 ScopeReadApi（本机优先直连，远端走目标 API）。 */
  resolveMemberApi?: MemberApiResolver;
  /** 新增成员候选（未归档 Bot）；缺省用 bots；现有成员名字始终走 bots。 */
  memberCandidates?: readonly ScopeBotInfo[];
  /** 群详情删除成功或远端检测到群已删除时触发。 */
  onDeleted?: () => void;
  onHistoryViewed?: (scopeId: string, lastMessageAt: string) => void;
  /** 受控群详情设置页开关（仅 room 生效；缺省走内部状态）。 */
  settingsOpen?: boolean;
  /** 群详情设置页开关变更回调。 */
  onSettingsOpenChange?: (open: boolean) => void;
  filesTransport?: CenterFilesTransport | null;
  quoteFileRequest?: ScopeQuoteFileRequest | null;
  onQuoteFileConsumed?: (seq: number) => void;
}) {
  const t = useText();
  const [hideToolOutput] = useHideToolOutput();
  const [collapseToolOutput] = useCollapseToolOutput();
  const identity = api.identity;
  const sess = sessionKey(identity);
  const online = api.transportConnected;
  const isRoom = scope.scope.kind === 'room';
  const desktop = variant === 'desktop';
  /**
   * 群聊写端：resolver 路由（send 走成员所在可用 Host，members 只可达 authority）；
   * 未提供 resolver 时回退“读取 api 本身是权威节点完整 DesktopViewApi”的原路径。
   * 按 resolver + scopeId/revision + api + 在线态缓存；DM 永不解析（外层已强制只读）。
   */
  const sendApi = useMemo<DesktopViewApi | null>(() => {
    if (!isRoom) return null;
    if (resolveRoomApi) return resolveRoomApi(scope, 'send');
    return isScopeWritableApi(api) ? api : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolveRoomApi, api, isRoom, scope.scope.scopeId, scope.scope.revision, online]);
  const membersApi = useMemo<DesktopViewApi | null>(() => {
    if (!isRoom || !scope.authorityDeviceId) return null;
    if (resolveRoomApi) return resolveRoomApi(scope, 'members');
    return scope.isAuthority && isScopeWritableApi(api) ? api : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolveRoomApi, api, isRoom, scope.authorityDeviceId, scope.isAuthority, scope.scope.scopeId, scope.scope.revision, online]);
  const sendDeviceId = sendApi?.identity?.targetDeviceId;
  const sendDeviceName = sendDeviceId ? scopeDeviceName(sendDeviceId, bots, api) || t('成员设备', 'Member device') : t('成员设备', 'Member device');

  const [settingsOpenState, setSettingsOpenState] = useState(false);
  const isSettingsControlled = settingsOpen !== undefined;
  const showSettings = isRoom && (isSettingsControlled ? Boolean(settingsOpen) : settingsOpenState);
  /** 同一群聊内首次打开设置后保持挂载（切换回聊天时用 CSS 隐藏），避免丢弃未确认的 CAS 冻结状态或编辑草稿；切换不同 scopeId 时重置。 */
  const [settingsMounted, setSettingsMounted] = useState(() => isRoom && showSettings);
  useEffect(() => {
    if (showSettings && isRoom) setSettingsMounted(true);
  }, [showSettings, isRoom]);

  const changeSettingsOpen = useCallback(
    (nextOpen: boolean) => {
      if (!isSettingsControlled) {
        setSettingsOpenState(nextOpen);
      }
      onSettingsOpenChange?.(nextOpen);
    },
    [isSettingsControlled, onSettingsOpenChange],
  );

  const [roomReply, setRoomReply] = useState<string | null>(null);
  const [history, setHistory] = useState<MessageHistoryPage['items']>([]);
  /** 向更早历史翻页的 descending 游标（MessageHistoryCursor 'history-before'）；null 表示没有更早页。 */
  const [histCursor, setHistCursor] = useState<MessageHistoryPage['nextCursor']>(null);
  const [histLoading, setHistLoading] = useState(() => Boolean(identity && online));
  const [histError, setHistError] = useState<string | null>(null);
  const histCursorRef = useRef<MessageHistoryPage['nextCursor']>(null);
  /** 增量接续锚点：严格绑定 (targetDeviceId, scopeId) 的最新 ascending 'history' 游标。 */
  const tailCursorRef = useRef<MessageCursor | null>(null);
  const targetDeviceId = identity?.targetDeviceId ?? '';
  /** 详情同步状态机（水位、在途通知合并、重连/撤权/旧端降级）。 */
  const syncStateRef = useRef<ScopeDetailSyncState>(
    createScopeDetailSyncState(targetDeviceId, scope.scope.scopeId, scope.scope.revision),
  );
  const [liveMode, setLiveMode] = useState<ScopeLiveMode>('connecting');
  const [authorityFallback, setAuthorityFallback] = useState(false);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onDeletedRef = useRef(onDeleted);
  onDeletedRef.current = onDeleted;
  const loadHistoryRef = useRef<(reset: boolean) => Promise<void>>(async () => {});
  const pollNewRef = useRef<() => Promise<void>>(async () => {});
  /** scopeHistory 请求序号：旧 reset/分页/轮询结果不得覆盖新请求或新视图。 */
  const histSeqRef = useRef(0);
  /** 同步在途标记：history 读取（reset/loadOlder/poll）合计最多一个在途；
   *  poll 与显式加载不会同时推进 seq 使对方丢 finally。 */
  const histBusyRef = useRef(false);
  const statePollBusyRef = useRef(false);
  /** 本页未命中的引用消息正文缓存：messageId → quote；undefined 表示尚未加载。 */
  const [replyQuotes, setReplyQuotes] = useState<Record<string, { author: string; text: string } | null>>({});
  /** 消息区滚动容器：prepend 旧页与吸底/新消息指示都挂这里。 */
  const msgListRef = useRef<HTMLDivElement | null>(null);
  /** 设置页打开前保存的消息滚动位置与底部标记：关闭设置页后原位恢复。 */
  const savedScrollTopRef = useRef<number | null>(null);
  const wasAtBottomRef = useRef(true);
  const prevShowSettingsRef = useRef(showSettings);
  /** 新消息计数：有新条目且视口不在底部时累加，点指示器回到底部清零。 */
  const [newCount, setNewCount] = useState(0);
  /** prepend 待应用的滚动补偿（渲染前记录 scrollHeight/Top，layout 后恢复）。 */
  const prependScrollRef = useRef<{ height: number; top: number } | null>(null);
  /** 初始倒序页到达后吸底一次（用户在历史中段不强制拽底）。 */
  const stickBottomRef = useRef(true);
  /** 文档可见性：页面隐藏时暂停轮询，恢复后下一轮 poll 沿 tailCursor 补齐。 */
  const [docVisible, setDocVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    const onVisibility = (): void => setDocVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // 远端同步或属性检测到当前群已被删除时，立即触发退出。
  useEffect(() => {
    if (isScopeDeleted(scope)) {
      onDeleted?.();
    }
  }, [scope, onDeleted]);

  /** 当前视口是否在底部（设置页隐藏消息容器时复用进入设置前的底部布尔）。 */
  function listAtBottom(): boolean {
    if (showSettings) return wasAtBottomRef.current;
    const el = msgListRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  }

  const runDetailAction = useCallback((action: ScopeDetailSyncAction) => {
    if (!mountedRef.current) return;
    if (action.type === 'deleted') {
      onDeletedRef.current?.();
    } else if (action.type === 'reload_history') {
      void loadHistoryRef.current(true);
    } else if (action.type === 'poll_new') {
      void pollNewRef.current();
    }
  }, []);

  /**
   * 全量重载：倒序取最新一页再反转为正序渲染，tailCursor 严格绑定 (deviceId, scopeId)。
   * reset 不保留旧条目（换 scope/换设备/显式刷新语义一致），由 useLayoutEffect 吸底。
   */
  const loadHistory = useCallback(async (reset: boolean) => {
    // 卸载后（包括迟到的 onAccepted）不再发新读取。
    if (!identity || !api.transportConnected || !mountedRef.current) return;
    const localSess = sess;
    const localScope = scope.scope.scopeId;
    const localDeviceId = identity.targetDeviceId;
    const seq = ++histSeqRef.current;
    histBusyRef.current = true;
    syncStateRef.current = onScopeDetailReadStarted(syncStateRef.current);
    if (reset) stickBottomRef.current = true;
    setHistLoading(true);
    let readOk = false;
    let readDeleted = false;
    try {
      const params: ScopeHistoryParams = { scopeId: localScope, limit: 30, order: 'descending' };
      const page = await api.call(identity, 'scopeHistory', params);
      if (seq !== histSeqRef.current || !mountedRef.current) return;
      if (sessionKey(api.identity) !== localSess) return;
      // items 倒序到达，渲染统一为正序；tailCursor 严格校验设备与 scope 绑定。
      const items = [...page.items].reverse();
      setHistory(items);
      histCursorRef.current = page.nextCursor;
      setHistCursor(page.nextCursor);
      const rawTail = pageTail(page);
      tailCursorRef.current = isBoundScopeTailCursor(rawTail, localDeviceId, localScope) ? rawTail : null;
      setHistError(null);
      readOk = true;
    } catch (e) {
      if (seq !== histSeqRef.current || !mountedRef.current) return;
      if (sessionKey(api.identity) === localSess) {
        const code = errorCodeOf(e);
        if (code === 'SCOPE_NOT_FOUND' || code === 'SCOPE_DELETED') {
          readDeleted = true;
        } else {
          setHistError(t('消息加载失败，请重试。', 'Failed to load messages. Please retry.'));
          api.reportError(e);
        }
      }
    } finally {
      // 只有自己仍是当前 seq 时才释放同步标记、结算读中通知并更新 loading。
      if (seq === histSeqRef.current) {
        histBusyRef.current = false;
        setHistLoading(false);
        if (mountedRef.current && sessionKey(api.identity) === localSess) {
          const settled = onScopeDetailReadFinished(syncStateRef.current, {
            ok: readOk,
            tailCursor: tailCursorRef.current,
            deleted: readDeleted,
          });
          syncStateRef.current = settled.state;
          if (settled.action.type !== 'noop') {
            queueMicrotask(() => runDetailAction(settled.action));
          }
        }
      }
    }
  }, [api, scope.scope.scopeId, identity, sess, t, runDetailAction]);

  /** 向更早翻页：prepend 渲染前冻结滚动位置，layout 里恢复。 */
  const loadOlder = useCallback(async () => {
    if (!identity || !api.transportConnected || !mountedRef.current) return;
    const cursorAt = histCursorRef.current;
    if (!cursorAt) return;
    const localSess = sess;
    const localScope = scope.scope.scopeId;
    const seq = ++histSeqRef.current;
    histBusyRef.current = true;
    syncStateRef.current = onScopeDetailReadStarted(syncStateRef.current);
    const el = msgListRef.current;
    if (el) prependScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
    setHistLoading(true);
    let readOk = false;
    try {
      const page = await api.call(identity, 'scopeHistory', {
        scopeId: localScope,
        limit: 30,
        cursor: cursorAt,
        order: 'descending',
      });
      if (seq !== histSeqRef.current || !mountedRef.current) return;
      if (sessionKey(api.identity) !== localSess) return;
      const older = [...page.items].reverse();
      if (older.length === 0) prependScrollRef.current = null;
      setHistory((prev) => dedupeAppend(older, prev));
      // 空页不推进 histCursor：保持可重试同一 cursor，不把旧页游标清成 null 后无法再加载更早。
      if (older.length > 0) {
        histCursorRef.current = page.nextCursor;
        setHistCursor(page.nextCursor);
      }
      // tailCursor 只由最新页/增量读取维护；旧页（历史更小的 localId）绝不回写。
      setHistError(null);
      readOk = true;
    } catch (e) {
      prependScrollRef.current = null;
      if (seq !== histSeqRef.current || !mountedRef.current) return;
      if (sessionKey(api.identity) === localSess) {
        setHistError(t('消息加载失败，请重试。', 'Failed to load messages. Please retry.'));
        api.reportError(e);
      }
    } finally {
      if (seq === histSeqRef.current) {
        histBusyRef.current = false;
        setHistLoading(false);
        if (mountedRef.current && sessionKey(api.identity) === localSess) {
          const settled = onScopeDetailReadFinished(syncStateRef.current, {
            ok: readOk,
            tailCursor: tailCursorRef.current,
          });
          syncStateRef.current = settled.state;
          if (settled.action.type !== 'noop') {
            queueMicrotask(() => runDetailAction(settled.action));
          }
        }
      }
    }
  }, [api, scope.scope.scopeId, identity, sess, t, runDetailAction]);

  /**
   * 增量接续：沿绑定到 (deviceId, scopeId) 的 tailCursor ascending 逐页 drain 到 nextCursor === null；
   * 空群首条（tailCursor 为 null）无游标 ascending 读取并同样按 nextCursor drain 完突发多页。
   * 读取期间到达的新通知记录在 syncStateRef，在 finally 中按最新水位决定是否补读，既不丢消息也不重复读。
   */
  const pollNew = useCallback(async () => {
    if (!identity || !api.transportConnected) return;
    const localSess = sess;
    const localScope = scope.scope.scopeId;
    const localDeviceId = identity.targetDeviceId;
    if (histBusyRef.current) {
      syncStateRef.current = { ...syncStateRef.current, pendingCatchUp: true };
      return;
    }
    const rawTail = tailCursorRef.current;
    if (rawTail && !isBoundScopeTailCursor(rawTail, localDeviceId, localScope)) {
      tailCursorRef.current = null;
      void loadHistory(true);
      return;
    }
    const tail = rawTail && isBoundScopeTailCursor(rawTail, localDeviceId, localScope) ? rawTail : null;
    const seq = ++histSeqRef.current;
    histBusyRef.current = true;
    syncStateRef.current = onScopeDetailReadStarted(syncStateRef.current);
    let cursor: MessageHistoryCursor | null = tail;
    let firstPage = true;
    let guard = 0;
    let readOk = false;
    let invalidCursor = false;
    let readDeleted = false;
    try {
      while ((cursor !== null || firstPage) && guard < 20) {
        firstPage = false;
        guard += 1;
        const page: MessageHistoryPage = await api.call(identity, 'scopeHistory', {
          scopeId: localScope,
          limit: 30,
          ...(cursor ? { cursor } : {}),
        });
        if (seq !== histSeqRef.current || !mountedRef.current) return;
        if (sessionKey(api.identity) !== localSess) return;
        // 每页立即显示 + 推进 tail：已取页不等后续页全部成功，中途失败/过期不丢已读消息。
        if (page.items.length > 0) {
          const wasAtBottom = listAtBottom();
          setHistory((prev) => dedupeAppend(prev, page.items));
          if (wasAtBottom) stickBottomRef.current = true;
          else setNewCount((n) => n + page.items.length);
        }
        const itemTail = pageTail(page);
        if (itemTail && isBoundScopeTailCursor(itemTail, localDeviceId, localScope)) {
          tailCursorRef.current = itemTail;
        }
        cursor = page.nextCursor;
      }
      readOk = true;
    } catch (e) {
      if (seq === histSeqRef.current && mountedRef.current && sessionKey(api.identity) === localSess) {
        const code = errorCodeOf(e);
        if (code === 'SCOPE_NOT_FOUND' || code === 'SCOPE_DELETED') {
          readDeleted = true;
        } else if (code === 'INVALID_ARGUMENT' && tail !== null) {
          tailCursorRef.current = null;
          invalidCursor = true;
        } else {
          api.reportError(e);
        }
      }
    } finally {
      if (seq === histSeqRef.current) {
        histBusyRef.current = false;
        if (mountedRef.current && sessionKey(api.identity) === localSess) {
          const settled = onScopeDetailReadFinished(syncStateRef.current, {
            ok: readOk,
            tailCursor: tailCursorRef.current,
            invalidCursor,
            deleted: readDeleted,
          });
          syncStateRef.current = settled.state;
          if (settled.action.type !== 'noop') {
            queueMicrotask(() => runDetailAction(settled.action));
          }
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, scope.scope.scopeId, identity, sess, showSettings, loadHistory, runDetailAction]);

  loadHistoryRef.current = loadHistory;
  pollNewRef.current = pollNew;

  /** 被动元数据检查：及时发现远端群解散（deletedAt）或群名/成员版本更新。 */
  const pollScopeState = useCallback(async () => {
    if (!isRoom || !mountedRef.current || statePollBusyRef.current) return;
    const sourceApi = membersApi && membersApi.identity && membersApi.transportConnected ? membersApi : api;
    const sourceId = sourceApi.identity;
    if (!sourceId || !sourceApi.transportConnected) return;
    const localSess = sessionKey(sourceId);
    const localScope = scope.scope.scopeId;
    statePollBusyRef.current = true;
    try {
      const latest = await sourceApi.call(sourceId, 'getScopeState', { scopeId: localScope });
      if (!mountedRef.current || sessionKey(sourceApi.identity) !== localSess) return;
      if (latest.scope.scopeId !== localScope) return;
      if (isScopeDeleted(latest)) {
        onDeleted?.();
        return;
      }
      if (
        latest.scope.revision !== scope.scope.revision ||
        latest.isAuthority !== scope.isAuthority ||
        latest.authorityDeviceId !== scope.authorityDeviceId
      ) {
        onChanged(latest);
      }
    } catch (e) {
      if (
        mountedRef.current &&
        sessionKey(sourceApi.identity) === localSess &&
        e &&
        typeof e === 'object' &&
        (e as { code?: unknown }).code === 'SCOPE_NOT_FOUND'
      ) {
        onDeleted?.();
      }
    } finally {
      statePollBusyRef.current = false;
    }
  }, [isRoom, membersApi, api, scope, onChanged, onDeleted]);

  const handleDmMemberSettled = useCallback(() => {
    void pollNew();
  }, [pollNew]);

  // 仅 Bot DM 会话接入双端执行流（observe + 渐进式 raw 历史）；群聊（isRoom === true）完全不启用。
  const dmExecution = useDmScopeExecution({
    enabled: !isRoom,
    scopeId: scope.scope.scopeId,
    members: scope.scope.members,
    fallbackApi: api,
    resolveMemberApi,
    active: pageActive && docVisible,
    ledgerMessages: isRoom ? undefined : history,
    onMemberSettled: handleDmMemberSettled,
  });

  const dmKnownBots = useMemo<KnownBotSummary[]>(
    () => (isRoom ? [] : bots.map((b) => ({ botId: b.botId, deviceId: b.deviceId, role: b.role }))),
    [isRoom, bots],
  );

  const dmTimeline = useMemo(
    () =>
      isRoom
        ? null
        : buildDmScopeTimeline({
            scopeId: scope.scope.scopeId,
            ledgerMessages: history,
            members: dmExecution.sources,
            knownBots: dmKnownBots,
            hideToolOutput,
            hasEarlierLedger: Boolean(histCursor),
          }),
    [isRoom, scope.scope.scopeId, history, dmExecution.sources, dmKnownBots, hideToolOutput, histCursor],
  );

  const dmOfflinePeerNames = useMemo(() => {
    if (isRoom) return [];
    return dmExecution.sources
      .filter((s) => s.unavailableReason === 'offline')
      .map((s) => conversationMemberName(s.member, bots, t));
  }, [isRoom, dmExecution.sources, bots, t]);

  const dmVisibleLiveStatuses = useMemo(
    () =>
      dmTimeline
        ? dmTimeline.liveStatuses.filter(
            (s) => s.isBusy || Boolean(s.failureDetail) || s.activity.phase === 'stopped',
          )
        : [],
    [dmTimeline],
  );

  const dmAnyLiveBusy = Boolean(dmTimeline?.liveStatuses.some((s) => s.isBusy));

  const dmScrollSig = useMemo(() => {
    if (!dmTimeline) return '';
    const lastItem = dmTimeline.items.at(-1);
    const tailSummary =
      lastItem?.kind === 'execution'
        ? (() => {
            const blockSig = lastItem.turn.blocks
              ? lastItem.turn.blocks
                  .map((b) =>
                    b.kind === 'tools'
                      ? `T${b.tools.map((tool) => `${tool.id}:${tool.status}:${tool.output?.length ?? 0}`).join(',')}`
                      : `${b.kind[0]}${b.text.length}`,
                  )
                  .join(';')
              : `${lastItem.turn.text.length}:${lastItem.turn.thinking?.length ?? 0}:${lastItem.turn.tools?.map((tool) => `${tool.id}:${tool.status}:${tool.output?.length ?? 0}`).join(',') ?? ''}`;
            return `${lastItem.key}:${blockSig}:${lastItem.turn.error ?? ''}:${lastItem.isLive ? 1 : 0}`;
          })()
        : lastItem?.key ?? '';
    const liveSummary = dmVisibleLiveStatuses
      .map(
        (s) =>
          `${s.member.deviceId}:${s.member.botId}:${s.isBusy ? 1 : 0}:${s.isStreaming ? 1 : 0}:${s.activeToolName ?? ''}:${s.hasThinking ? 1 : 0}:${s.failureDetail ?? ''}`,
      )
      .join('|');
    return `${dmTimeline.items.length}#${tailSummary}#${liveSummary}`;
  }, [dmTimeline, dmVisibleLiveStatuses]);
  const prevDmScrollSigRef = useRef(dmScrollSig);

  // 渲染后应用滚动补偿：prepend 保持视口；吸底标记优先；DM 实时执行流在底部时保持跟随；设置页关闭后恢复进入设置前的滚动位置。
  useLayoutEffect(() => {
    const dmChanged = !isRoom && prevDmScrollSigRef.current !== dmScrollSig;
    prevDmScrollSigRef.current = dmScrollSig;
    const justClosedSettings = prevShowSettingsRef.current && !showSettings;
    prevShowSettingsRef.current = showSettings;
    if (showSettings) return;
    const el = msgListRef.current;
    if (!el) return;
    const pending = prependScrollRef.current;
    if (pending) {
      prependScrollRef.current = null;
      el.scrollTop = el.scrollHeight - pending.height + pending.top;
      savedScrollTopRef.current = el.scrollTop;
      return;
    }
    if (stickBottomRef.current) {
      stickBottomRef.current = false;
      el.scrollTop = el.scrollHeight;
      savedScrollTopRef.current = el.scrollTop;
      wasAtBottomRef.current = true;
      return;
    }
    if (dmChanged && wasAtBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      savedScrollTopRef.current = el.scrollTop;
      return;
    }
    if (justClosedSettings && savedScrollTopRef.current !== null) {
      el.scrollTop = savedScrollTopRef.current;
    }
  }, [history, showSettings, isRoom, dmScrollSig]);

  const latestMessage = history.at(-1)?.message;
  useEffect(() => {
    if (
      isRoom && pageActive && docVisible && !showSettings &&
      newCount === 0 && wasAtBottomRef.current && latestMessage?.scopeId === scope.scope.scopeId
    ) {
      onHistoryViewed?.(latestMessage.scopeId, latestMessage.createdAt);
    }
  }, [isRoom, pageActive, docVisible, showSettings, newCount, latestMessage, scope.scope.scopeId, onHistoryViewed]);

  // 被回复消息不在本页时按 messageId 单独取回；缓存防重复请求与重复渲染抖动。
  useEffect(() => {
    if (!identity || !api.transportConnected) return;
    const inPage = new Set(history.map((m) => m.message.messageId));
    const missing = history
      .map((m) => m.message.replyTo)
      .filter((r): r is string => !!r && !inPage.has(r) && !(r in replyQuotes));
    if (missing.length === 0) return;
    const localSess = sess;
    const localScope = scope.scope.scopeId;
    let cancelled = false;
    void Promise.all(
      missing.map(async (id) => {
        try {
          const stored = await api.call(identity, 'getScopeMessage', { scopeId: localScope, messageId: id });
          return [id, stored ? { author: authorName(stored, bots, t), text: stored.message.text } : null] as const;
        } catch {
          return [id, null] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled || !mountedRef.current || sessionKey(api.identity) !== localSess) return;
      setReplyQuotes((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
    });
    return () => { cancelled = true; };
  }, [history, replyQuotes, api, identity, sess, scope.scope.scopeId, bots, t]);

  function onMsgListScroll() {
    if (showSettings) return;
    const el = msgListRef.current;
    if (!el) return;
    savedScrollTopRef.current = el.scrollTop;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    wasAtBottomRef.current = atBottom;
    if (atBottom) setNewCount(0);
  }

  function jumpToLatest() {
    const el = msgListRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      savedScrollTopRef.current = el.scrollTop;
    }
    wasAtBottomRef.current = true;
    setNewCount(0);
  }

  function openSettings() {
    if (!isRoom) return;
    const el = msgListRef.current;
    if (el && !showSettings) {
      savedScrollTopRef.current = el.scrollTop;
      wasAtBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    }
    changeSettingsOpen(true);
  }

  const prevBindingRef = useRef({ scopeId: scope.scope.scopeId, targetDeviceId });
  // 切换 scope 或切换目标设备：重置绑定到旧 (deviceId, scopeId) 的 tailCursor 与历史；
  // 同设备/同 scope 仅 generation 变化（重连）时不清空已加载历史与 tailCursor。
  useEffect(() => {
    const prev = prevBindingRef.current;
    const scopeChanged = prev.scopeId !== scope.scope.scopeId;
    const deviceChanged = targetDeviceId !== '' && prev.targetDeviceId !== '' && prev.targetDeviceId !== targetDeviceId;
    if (targetDeviceId !== '' && prev.targetDeviceId === '') {
      prevBindingRef.current = { scopeId: scope.scope.scopeId, targetDeviceId };
      if (syncStateRef.current.deviceId === '') {
        syncStateRef.current = { ...syncStateRef.current, deviceId: targetDeviceId };
      }
    }
    if (!scopeChanged && !deviceChanged) return;
    prevBindingRef.current = {
      scopeId: scope.scope.scopeId,
      targetDeviceId: targetDeviceId || prev.targetDeviceId,
    };
    histSeqRef.current += 1;
    histBusyRef.current = false;
    statePollBusyRef.current = false;
    histCursorRef.current = null;
    tailCursorRef.current = null;
    syncStateRef.current = createScopeDetailSyncState(
      targetDeviceId,
      scope.scope.scopeId,
      scope.scope.revision,
    );
    setLiveMode('connecting');
    setAuthorityFallback(false);
    prependScrollRef.current = null;
    savedScrollTopRef.current = null;
    wasAtBottomRef.current = true;
    stickBottomRef.current = true;
    setHistory([]);
    setHistCursor(null);
    setHistError(null);
    setHistLoading(Boolean(identity && online));
    setNewCount(0);
    setReplyQuotes({});
    if (scopeChanged) {
      setSettingsOpenState(false);
      setSettingsMounted(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.scope.scopeId, targetDeviceId]);

  // 详情页单 scope live 观察（按水位触发 tailCursor 增量读，无变化零 scopeHistory / getScopeState）。
  useEffect(() => {
    if (!identity || !online || !pageActive || !docVisible) return;
    const localScope = scope.scope.scopeId;
    const localSess = sess;
    const localDeviceId = identity.targetDeviceId;
    let disposed = false;
    let handle: ObservationHandle | null = null;
    let reconnectTimer: number | null = null;
    let backoffMs = 1500;

    const updateMode = (nextMode: ScopeLiveMode) => {
      syncStateRef.current = onScopeDetailLiveMode(syncStateRef.current, nextMode);
      setLiveMode((prev) => (prev === nextMode ? prev : nextMode));
    };

    const closeHandle = () => {
      const current = handle;
      handle = null;
      if (current) void current.close().catch(() => {});
    };

    const clearReconnect = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || !mountedRef.current || !api.transportConnected || sessionKey(api.identity) !== localSess) {
        return;
      }
      if (reconnectTimer !== null) return;
      const delayMs = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 15000);
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!disposed && mountedRef.current && api.transportConnected && sessionKey(api.identity) === localSess) {
          openWatch();
        }
      }, delayMs);
    };

    const handleFailure = (err: unknown) => {
      if (disposed || !mountedRef.current || sessionKey(api.identity) !== localSess) return;
      closeHandle();
      if (isScopeLiveRevokedError(err)) {
        updateMode('revoked');
        api.reportError(err);
        return;
      }
      if (isScopeDirectoryUnsupportedError(err)) {
        updateMode('fallback');
        return;
      }
      scheduleReconnect();
    };

    const openWatch = () => {
      if (disposed || !mountedRef.current || !api.transportConnected || sessionKey(api.identity) !== localSess) return;
      closeHandle();
      updateMode('connecting');
      const onEvent = (ev: DesktopObservationEvent) => {
        if (disposed || !mountedRef.current || sessionKey(api.identity) !== localSess) return;
        if ('error' in ev) {
          handleFailure(ev.error);
          return;
        }
        const frame = ev.frame;
        if (frame.type === 'end') {
          closeHandle();
          if (frame.reason !== 'retired') scheduleReconnect();
          return;
        }
        if (frame.type !== 'scope-snapshot' && frame.type !== 'scope-update') return;
        if (frame.deviceId !== localDeviceId) return;
        backoffMs = 1500;
        updateMode('live');

        if (frame.deletedScopeIds.includes(localScope)) {
          const res = onScopeDetailHint(syncStateRef.current, { deleted: true });
          syncStateRef.current = res.state;
          runDetailAction(res.action);
          return;
        }
        const entry =
          frame.type === 'scope-snapshot'
            ? frame.items.find((item) => item.scope.scopeId === localScope)
            : frame.upsert.find((item) => item.scope.scopeId === localScope);
        if (!entry) return;

        const curScope = scopeRef.current;
        if (
          entry.scope.revision !== curScope.scope.revision ||
          entry.scope.title !== curScope.scope.title ||
          entry.isAuthority !== curScope.isAuthority ||
          entry.authorityDeviceId !== curScope.authorityDeviceId
        ) {
          onChangedRef.current(scopeInfoFromDirectoryEntry(entry));
        }

        const res = onScopeDetailHint(syncStateRef.current, {
          summary: entry.summary,
          revision: entry.scope.revision,
        });
        syncStateRef.current = res.state;
        if (res.action.type !== 'noop') {
          runDetailAction(res.action);
        }
      };

      try {
        handle = api.observe(identity, { kind: 'scopes', scopeId: localScope }, onEvent);
      } catch (err) {
        handleFailure(err);
        return;
      }
      const currentHandle = handle;
      void currentHandle.ready.catch((err) => {
        if (handle === currentHandle) handleFailure(err);
      });
    };

    openWatch();
    return () => {
      disposed = true;
      clearReconnect();
      closeHandle();
    };
  }, [api, identity, sess, online, pageActive, docVisible, scope.scope.scopeId, runDetailAction]);

  // 详情读取自非权威副本且权威节点在线时，单独监听权威节点的元数据/墓碑变更（不触碰本地 tailCursor）。
  const authorityWatchId =
    isRoom &&
    membersApi &&
    membersApi.identity &&
    membersApi.transportConnected &&
    membersApi.identity.targetDeviceId !== targetDeviceId
      ? membersApi.identity
      : null;
  const authorityWatchSess = sessionKey(authorityWatchId);
  useEffect(() => {
    setAuthorityFallback(false);
    if (!isRoom || !membersApi || !authorityWatchId || !pageActive || !docVisible) return;
    const localScope = scope.scope.scopeId;
    const localAuthDeviceId = authorityWatchId.targetDeviceId;
    let disposed = false;
    let handle: ObservationHandle | null = null;
    let reconnectTimer: number | null = null;
    let backoffMs = 1500;

    const closeHandle = () => {
      const current = handle;
      handle = null;
      if (current) void current.close().catch(() => {});
    };

    const clearReconnect = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || !mountedRef.current || !membersApi.transportConnected) return;
      if (reconnectTimer !== null) return;
      const delayMs = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 15000);
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!disposed && mountedRef.current && membersApi.transportConnected) openAuthWatch();
      }, delayMs);
    };

    const handleFailure = (err: unknown) => {
      if (disposed || !mountedRef.current) return;
      closeHandle();
      if (isScopeLiveRevokedError(err)) return;
      if (isScopeDirectoryUnsupportedError(err)) {
        setAuthorityFallback(true);
        return;
      }
      scheduleReconnect();
    };

    const openAuthWatch = () => {
      if (disposed || !mountedRef.current || !membersApi.transportConnected) return;
      closeHandle();
      const onEvent = (ev: DesktopObservationEvent) => {
        if (disposed || !mountedRef.current || sessionKey(membersApi.identity) !== authorityWatchSess) return;
        if ('error' in ev) {
          handleFailure(ev.error);
          return;
        }
        const frame = ev.frame;
        if (frame.type === 'end') {
          closeHandle();
          if (frame.reason !== 'retired') scheduleReconnect();
          return;
        }
        if (frame.type !== 'scope-snapshot' && frame.type !== 'scope-update') return;
        if (frame.deviceId !== localAuthDeviceId) return;
        backoffMs = 1500;
        setAuthorityFallback(false);
        if (frame.deletedScopeIds.includes(localScope)) {
          onDeletedRef.current?.();
          return;
        }
        const entry =
          frame.type === 'scope-snapshot'
            ? frame.items.find((item) => item.scope.scopeId === localScope)
            : frame.upsert.find((item) => item.scope.scopeId === localScope);
        if (!entry) return;
        const curScope = scopeRef.current;
        if (
          entry.scope.revision > curScope.scope.revision ||
          (entry.scope.revision === curScope.scope.revision && entry.scope.title !== curScope.scope.title)
        ) {
          onChangedRef.current(scopeInfoFromDirectoryEntry(entry));
        }
      };

      try {
        handle = membersApi.observe(authorityWatchId, { kind: 'scopes', scopeId: localScope }, onEvent);
      } catch (err) {
        handleFailure(err);
        return;
      }
      const currentHandle = handle;
      void currentHandle.ready.catch((err) => {
        if (handle === currentHandle) handleFailure(err);
      });
    };

    openAuthWatch();
    return () => {
      disposed = true;
      clearReconnect();
      closeHandle();
    };
  }, [isRoom, membersApi, authorityWatchId, authorityWatchSess, pageActive, docVisible, scope.scope.scopeId]);

  // 初始加载与旧端重连：首次进入（尚未 loaded）读取首屏历史；同设备重连在 live 路径由 scope-snapshot
  // 比对水位决定是否增量读（无新消息零读取），仅 fallback 路径立即沿 tailCursor 增量接续。
  useEffect(() => {
    if (!identity || !online) return;
    if (!syncStateRef.current.loaded) {
      void loadHistory(true);
      return;
    }
    if (syncStateRef.current.liveMode === 'fallback') {
      void pollNew();
      if (isRoom) void pollScopeState();
    }
  }, [loadHistory, pollNew, pollScopeState, identity, online, isRoom]);

  // 仅旧端 fallback 模式才启用 2s 轮询；live 健康或已撤权时完全停表。
  useEffect(() => {
    if (!identity || !online || !pageActive || !docVisible) return;
    if (liveMode !== 'fallback' && !authorityFallback) return;
    if (liveMode === 'fallback' && syncStateRef.current.loaded) {
      void pollNew();
      if (isRoom) void pollScopeState();
    } else if (authorityFallback && isRoom) {
      void pollScopeState();
    }
    const timer = window.setInterval(() => {
      if (liveMode === 'fallback') {
        void pollNew();
        if (isRoom) void pollScopeState();
      } else if (authorityFallback && isRoom) {
        void pollScopeState();
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [pollNew, pollScopeState, identity, online, pageActive, docVisible, liveMode, authorityFallback, isRoom]);

  const memberCount = scope.scope.members.length;
  const title = desktop && !isRoom && participant
    ? dmRowTitle(scope, bots, t, participant)
    : conversationTitle(scope.scope, bots, t);
  // 单一优先级房间状态栏：历史加载错误优先于离线提示，不堆叠多条横幅。
  const roomStatusBar: ReactNode = histError ? (
    <div style={{ flex: 'none', padding: '8px 16px 0' }}>
      <InlineBanner
        tone="danger"
        role="alert"
        compact
        className="scope-inline-banner"
        title={histError}
        detail={!online ? t('当前处于离线状态，恢复连接后可重新加载消息。', 'Currently offline; reconnect to reload messages.') : undefined}
        actions={(
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void loadHistory(true)}
            disabled={!online || histLoading}
          >
            {histLoading ? t('正在加载…', 'Loading…') : t('重新加载消息', 'Reload messages')}
          </Button>
        )}
      />
    </div>
  ) : !online ? (
    <div style={{ flex: 'none', padding: '8px 16px 0' }}>
      <InlineBanner
        tone="attention"
        role="status"
        compact
        className="scope-inline-banner"
        title={t('离线：显示最后读取的消息，不自动请求。', 'Offline: showing last fetched messages without auto-refresh.')}
      />
    </div>
  ) : null;

  const chatSurfaceRef = useRef<HTMLDivElement | null>(null);
  const [previewFile, setPreviewFile] = useState<CenterFileRecord | null>(null);
  const [fileNotice, setFileNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!fileNotice) return;
    const timer = window.setTimeout(() => setFileNotice(null), 4500);
    return () => window.clearTimeout(timer);
  }, [fileNotice]);

  const onscreenFileIds = useMemo(() => {
    const ids = new Set<string>();
    for (const msg of history) {
      const parts = readBodyParts((msg.message as { bodyParts?: unknown }).bodyParts);
      if (!parts) continue;
      for (const ref of extractCenterFileRefs(parts)) {
        ids.add(ref.fileId);
      }
    }
    return [...ids];
  }, [history]);

  const {
    libraryId: centerLibraryId,
    resolvedMap: centerResolvedMap,
    refresh: refreshCenterFiles,
  } = useCenterFileResolutions(filesTransport, onscreenFileIds);

  const resolveFileRef = useCallback(
    async (ref: CenterFileRefPart, resolved?: CenterFileRecord): Promise<CenterFileRecord | null> => {
      if (resolved) return resolved;
      const cached = centerResolvedMap[ref.fileId];
      if (cached?.status === 'active' && cached.file) return cached.file;
      if (cached?.status === 'not_found') {
        setFileNotice(t(`文件 @${ref.nameAtInsert} 已从中心移除。`, `File @${ref.nameAtInsert} was removed from Center.`));
        return null;
      }
      if (!filesTransport) {
        setFileNotice(t('中心文件库当前不可用。', 'Center Files is currently unavailable.'));
        return null;
      }
      try {
        const res = await filesTransport.resolve([ref.fileId]);
        if (!mountedRef.current) return null;
        const item = res.items.find((it) => it.fileId === ref.fileId);
        if (item?.status === 'active' && item.file) return item.file;
        if (item?.status === 'not_found') {
          refreshCenterFiles();
          setFileNotice(t(`文件 @${ref.nameAtInsert} 已从中心移除。`, `File @${ref.nameAtInsert} was removed from Center.`));
          return null;
        }
        setFileNotice(t(`无法读取文件 @${ref.nameAtInsert}。`, `Unable to load file @${ref.nameAtInsert}.`));
        return null;
      } catch (err) {
        if (mountedRef.current) {
          setFileNotice(err instanceof Error ? err.message : t('读取文件失败。', 'Failed to load file.'));
        }
        return null;
      }
    },
    [centerResolvedMap, filesTransport, refreshCenterFiles, t],
  );

  const handleClickFileRef = useCallback(
    async (ref: CenterFileRefPart, resolved?: CenterFileRecord) => {
      const record = await resolveFileRef(ref, resolved);
      if (record && mountedRef.current) {
        setPreviewFile(record);
      }
    },
    [resolveFileRef],
  );

  const handleDownloadFileRef = useCallback(
    async (ref: CenterFileRefPart, resolved?: CenterFileRecord) => {
      if (!filesTransport) {
        setFileNotice(t('中心文件库当前不可用。', 'Center Files is currently unavailable.'));
        return;
      }
      const record = await resolveFileRef(ref, resolved);
      if (!record || !mountedRef.current) return;
      try {
        const result = await filesTransport.download(record, { saveAs: false });
        if (!mountedRef.current) return;
        if (result?.savedPath) {
          setFileNotice(t(`已保存到：${result.savedPath}`, `Saved to: ${result.savedPath}`));
        } else {
          setFileNotice(t(`已开始下载 ${record.name}`, `Started downloading ${record.name}`));
        }
      } catch (err) {
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        if (code === 'CANCELLED') return;
        if (mountedRef.current) {
          setFileNotice(err instanceof Error ? err.message : t('下载文件失败。', 'Failed to download file.'));
        }
      }
    },
    [filesTransport, resolveFileRef, t],
  );

  return (
    <div className="scope-detail">
      <div
        ref={chatSurfaceRef}
        className={showSettings ? 'scope-chat-surface scope-chat-surface-hidden' : 'scope-chat-surface'}
        hidden={showSettings}
        aria-hidden={showSettings || undefined}
      >
        <ConversationChatHeader
          title={title}
          subtitle={isRoom ? t(`${memberCount} 位成员`, `${memberCount} members`) : undefined}
          avatar={<ConversationGroupAvatar members={scope.scope.members} bots={bots} size={30} />}
          onBack={onBack}
          readOnly={!canWrite}
          onOpenMenu={isRoom && !desktop ? openSettings : undefined}
          onShowMembers={isRoom && desktop ? openSettings : undefined}
          membersLabel={isRoom && desktop ? t('管理群聊', 'Manage group') : undefined}
        />

        {roomStatusBar}

        {fileNotice ? (
          <div style={{ flex: 'none', padding: '8px 16px 0' }}>
            <InlineBanner tone="info" role="status" compact className="scope-inline-banner" title={fileNotice} />
          </div>
        ) : null}

        {!isRoom && online && dmOfflinePeerNames.length > 0 ? (
          <p className="scope-dm-offline-caption" role="status">
            {dmOfflinePeerNames.length === 1
              ? t(`「${dmOfflinePeerNames[0]}」所在设备离线，仅显示已同步消息。`, `${dmOfflinePeerNames[0]}'s device is offline; showing synced messages only.`)
              : t(`${dmOfflinePeerNames.join('、')}所在设备离线，仅显示已同步消息。`, `${dmOfflinePeerNames.join(', ')}'s devices are offline; showing synced messages only.`)}
          </p>
        ) : null}

        {/* room/DM 均可被动查看 scopeHistory 与分页；仅 room + 可写 API 允许用户消息输入。 */}
        <div className="message-list scope-message-list" ref={msgListRef} onScroll={onMsgListScroll}>
          {histCursor && !histLoading ? (
            <button type="button" className="load-more scope-load-earlier" onClick={() => void loadOlder()} disabled={!online}>
              {t('加载更早消息', 'Load earlier messages')}
            </button>
          ) : null}
          {isRoom ? (
            <>
              {history.length === 0 && !histLoading && !histError ? (
                <div className="empty-state">{t('暂无消息。', 'No messages yet.')}</div>
              ) : null}
              {history.map((msg, i) => {
                const replyTo = msg.message.replyTo;
                const replySource = replyTo ? history.find((m) => m.message.messageId === replyTo) : undefined;
                const replyQuote = replyTo
                  ? replySource
                    ? { author: authorName(replySource, bots, t), text: replySource.message.text }
                    : replyQuotes[replyTo] ?? null
                  : null;
                const divider = i === 0
                  ? <ConversationTimeDivider at={msg.message.createdAt} />
                  : <ConversationTimeDivider at={msg.message.createdAt} previousAt={history[i - 1].message.createdAt} />;
                const msgBodyParts = readBodyParts((msg.message as { bodyParts?: unknown }).bodyParts);
                return (
                  <div key={msg.message.messageId} className="scope-message-wrap">
                    {divider}
                    {msgBodyParts && hasCenterFileRefs(msgBodyParts) ? (
                      <ScopeFileMessage
                        message={msg}
                        authorName={authorName(msg, bots, t)}
                        bodyParts={msgBodyParts}
                        libraryId={centerLibraryId}
                        resolvedMap={centerResolvedMap}
                        replyQuote={replyQuote}
                        onReply={canWrite && isRoom ? () => setRoomReply(msg.message.messageId) : undefined}
                        onClickFile={(ref, resolved) => { void handleClickFileRef(ref, resolved); }}
                        onDownloadFile={filesTransport ? (ref, resolved) => { void handleDownloadFileRef(ref, resolved); } : undefined}
                      />
                    ) : (
                      <ConversationMessage
                        message={msg}
                        authorName={authorName(msg, bots, t)}
                        replyQuote={replyQuote}
                        onReply={canWrite && isRoom ? () => setRoomReply(msg.message.messageId) : undefined}
                        onOpenLink={onOpenLink}
                      />
                    )}
                  </div>
                );
              })}
            </>
          ) : dmTimeline ? (
            <>
              {dmTimeline.items.length === 0 && !dmAnyLiveBusy && dmVisibleLiveStatuses.length === 0 && !histLoading && !histError ? (
                <div className="empty-state">{t('暂无消息。', 'No messages yet.')}</div>
              ) : null}
              {(() => {
                let prevLedgerCreatedAt: string | null = null;
                return dmTimeline.items.map((item) => {
                  if (item.kind === 'ledger') {
                    const msg = item.message;
                    const replyTo = msg.message.replyTo;
                    const replySource = replyTo ? history.find((m) => m.message.messageId === replyTo) : undefined;
                    const replyQuote = replyTo
                      ? replySource
                        ? { author: authorName(replySource, bots, t), text: replySource.message.text }
                        : replyQuotes[replyTo] ?? null
                      : null;
                    const divider = prevLedgerCreatedAt === null
                      ? <ConversationTimeDivider at={msg.message.createdAt} />
                      : <ConversationTimeDivider at={msg.message.createdAt} previousAt={prevLedgerCreatedAt} />;
                    prevLedgerCreatedAt = msg.message.createdAt;
                    const msgBodyParts = readBodyParts((msg.message as { bodyParts?: unknown }).bodyParts);
                    return (
                      <div key={item.key} className="scope-message-wrap">
                        {divider}
                        {msgBodyParts && hasCenterFileRefs(msgBodyParts) ? (
                          <ScopeFileMessage
                            message={msg}
                            authorName={authorName(msg, bots, t)}
                            bodyParts={msgBodyParts}
                            libraryId={centerLibraryId}
                            resolvedMap={centerResolvedMap}
                            replyQuote={replyQuote}
                            onClickFile={(ref, resolved) => { void handleClickFileRef(ref, resolved); }}
                            onDownloadFile={filesTransport ? (ref, resolved) => { void handleDownloadFileRef(ref, resolved); } : undefined}
                          />
                        ) : (
                          <ConversationMessage
                            message={msg}
                            authorName={authorName(msg, bots, t)}
                            replyQuote={replyQuote}
                            onOpenLink={onOpenLink}
                          />
                        )}
                      </div>
                    );
                  }
                  const memberBot = bots.find(
                    (b) => b.deviceId === item.member.deviceId && b.botId === item.member.botId,
                  );
                  const memberKey = botAvatarKey(item.member);
                  const memberPreset = resolveBotAvatarPreset(
                    memberKey,
                    memberBot?.role,
                    memberBot?.isPrimary,
                  );
                  return (
                    <div key={item.key} className="scope-message-wrap">
                      <DmScopeExecutionRow
                        item={item}
                        scopeId={scope.scope.scopeId}
                        authorName={conversationMemberName(item.member, bots, t)}
                        avatarPreset={memberPreset}
                        botKey={memberKey}
                        variant={variant}
                        hideToolOutput={hideToolOutput}
                        collapseToolOutput={collapseToolOutput}
                        onOpenLink={onOpenLink}
                      />
                    </div>
                  );
                });
              })()}
              {dmVisibleLiveStatuses.length > 0 ? (
                <div className="scope-dm-live-slots">
                  {dmVisibleLiveStatuses.map((status) => {
                    const memberBot = bots.find(
                      (b) => b.deviceId === status.member.deviceId && b.botId === status.member.botId,
                    );
                    const memberKey = botAvatarKey(status.member);
                    const memberPreset = resolveBotAvatarPreset(
                      memberKey,
                      memberBot?.role,
                      memberBot?.isPrimary,
                    );
                    const memberName = conversationMemberName(status.member, bots, t);
                    const failureDetail = status.failureDetail
                      ? resolveAssistantFailureDetail(status.failureDetail, t)
                      : null;
                    return (
                      <div key={`live:${memberKey}`} className="scope-dm-live-slot">
                        <span className="scope-dm-live-slot-name">{memberName}</span>
                        <GrokBotWorkingSlot
                          botKey={`dm:${scope.scope.scopeId}:${memberKey}`}
                          preset={memberPreset}
                          isBusy={status.isBusy}
                          isStreaming={status.isStreaming}
                          activeToolName={hideToolOutput ? null : status.activeToolName}
                          hasThinking={!hideToolOutput && status.hasThinking}
                          startedAt={status.startedAt}
                          activity={status.activity}
                          hasError={Boolean(failureDetail)}
                          failure={failureDetail ? { detail: failureDetail } : undefined}
                          reserveSlot={false}
                          t={t}
                        />
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </>
          ) : null}
          {newCount > 0 ? (
            <button type="button" className="scope-new-banner" onClick={jumpToLatest}>
              <ArrowDown size={13} aria-hidden="true" />
              <span>{t(`查看 ${newCount} 条新消息`, newCount === 1 ? '1 new message' : `${newCount} new messages`)}</span>
            </button>
          ) : null}
        </div>

        {canWrite && isRoom ? (
          sendApi ? (
            <RoomComposer
              api={sendApi}
              scopeId={scope.scope.scopeId}
              replyTo={roomReply}
              onReplyTo={setRoomReply}
              onAccepted={() => void (desktop ? pollNew() : loadHistory(true))}
              deviceName={desktop ? sendDeviceName : undefined}
              onOpenSendRecords={desktop ? onOpenSendRecords : undefined}
              filesTransport={filesTransport}
              pageActive={pageActive && !showSettings}
              dropZoneContainerRef={chatSurfaceRef}
              quoteFileRequest={quoteFileRequest}
              onQuoteFileConsumed={onQuoteFileConsumed}
              onPreviewFile={(ref) => { void handleClickFileRef(ref); }}
            />
          ) : (
            /* 有 resolver 但写端未就绪：待连接禁用区，不标“只读”。 */
            <div className="composer scope-composer">
              <InlineBanner
                tone="attention"
                role="status"
                compact
                title={desktop
                  ? t('暂时连不上群聊的成员设备。草稿保存在本机。', 'Temporarily unable to reach a member device. Drafts are saved locally.')
                  : t('写通道待连接，暂不能发送；连接后可正常输入。', 'Send channel not connected yet; you can type once connected.')}
              />
              <div className="scope-composer-row">
                <textarea
                  className="composer-input scope-composer-input"
                  rows={2}
                  disabled
                  aria-label={t('群聊消息输入框（暂不可用）', 'Group chat message (unavailable)')}
                  placeholder={t('给群聊发消息…（Enter 发送，Shift+Enter 换行）', 'Message group… (Enter to send, Shift+Enter for newline)')}
                />
                <button type="button" className="primary-button scope-send-btn" disabled title={t('发送（Enter）', 'Send (Enter)')}>
                  <SendHorizontal size={15} aria-hidden="true" />
                  {t('发送', 'Send')}
                </button>
              </div>
            </div>
          )
        ) : !desktop ? (
          <p className="hint scope-readonly-hint">{t('仅供查看', 'View only')}</p>
        ) : null}
      </div>

      {isRoom && (settingsMounted || showSettings) ? (
        <div
          className={showSettings ? 'scope-chat-surface' : 'scope-chat-surface scope-chat-surface-hidden'}
          hidden={!showSettings}
          aria-hidden={!showSettings || undefined}
        >
          <GroupSettings
            key={scope.scope.scopeId}
            api={api}
            variant={variant}
            open={showSettings}
            active={pageActive}
            membersApi={membersApi}
            scope={scope}
            bots={bots}
            memberCandidates={memberCandidates ?? bots}
            canWrite={canWrite}
            onChanged={onChanged}
            onClose={() => changeSettingsOpen(false)}
            onDeleted={onDeleted}
          />
        </div>
      ) : null}

      <FilePreviewModal
        file={previewFile}
        transport={filesTransport ?? null}
        open={Boolean(previewFile)}
        onClose={() => setPreviewFile(null)}
        onDeleted={() => {
          setPreviewFile(null);
          refreshCenterFiles();
        }}
        onRenamed={(updated) => {
          setPreviewFile(updated);
          refreshCenterFiles();
        }}
        onDownloaded={(file, result) => {
          if (result.savedPath) {
            setFileNotice(t(`已保存到：${result.savedPath}`, `Saved to: ${result.savedPath}`));
          } else {
            setFileNotice(t(`已开始下载 ${file.name}`, `Started downloading ${file.name}`));
          }
        }}
      />
    </div>
  );
}

function ScopeCreateForm({ api, bots, onCreated }: {
  api: DesktopViewApi;
  bots: readonly ConversationBot[];
  onCreated: (s: ScopeInfo) => void;
}) {
  const t = useText();
  const identity = api.identity;
  const [kind, setKind] = useState<'room' | 'dm'>('room');
  const [members, setMembers] = useState<MessageMember[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  async function submit() {
    if (!identity || busy) return;
    // room 最少 2 个成员（后端已拒绝单成员房间）；DM 固定 2 个。
    if (kind === 'room' && members.length < 2) {
      setError(t('群聊至少需要 2 个成员 Bot', 'A group chat needs at least 2 Bots'));
      return;
    }
    if (kind === 'dm' && members.length !== 2) {
      setError(t('智能体私聊固定两个 Bot', 'An agent DM requires exactly 2 Bots'));
      return;
    }
    setBusy(true);
    setError(null);
    const requestId = crypto.randomUUID();
    try {
      const scope = await api.mutateIntent(identity, 'createScope', {
        input: { requestId, kind, members },
      });
      if (!mountedRef.current) return;
      setKind('room');
      setMembers([]);
      onCreated(scope);
    } catch (e) {
      if (!mountedRef.current) return;
      setError(t('创建会话失败，请重试；未确认完成不会自动重发。', 'Failed to create conversation. Please retry; unconfirmed attempts will not auto-resend.'));
      api.reportError(e);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <form className="form-grid scope-create-form" onSubmit={(ev) => { ev.preventDefault(); void submit(); }}>
      <div className="field">
        <label>{t('类型', 'Type')}</label>
        <div className="kind-row pill-tabs scope-kind-tabs" role="radiogroup" aria-label={t('会话类型', 'Conversation type')}>
          <button
            type="button"
            role="radio"
            aria-checked={kind === 'room'}
            className={kind === 'room' ? 'active' : ''}
            onClick={() => setKind('room')}
            disabled={busy}
          >
            <Users size={13} aria-hidden="true" /> {t('群聊房间', 'Group chat')}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={kind === 'dm'}
            className={kind === 'dm' ? 'active' : ''}
            onClick={() => setKind('dm')}
            disabled={busy}
          >
            <MessageSquare size={13} aria-hidden="true" /> {t('智能体私聊', 'Agent DM')}
          </button>
        </div>
      </div>
      <MemberEditor current={members} candidates={bots} names={bots} onChange={setMembers} />
      {error ? <InlineBanner tone="danger" role="alert" compact title={error} /> : null}
      <ActionBar align="end" className="form-actions">
        <button type="submit" className="primary-button" disabled={busy || !identity || !api.transportConnected}>
          {busy ? t('正在创建会话…', 'Creating conversation…') : t('创建会话', 'Create conversation')}
        </button>
      </ActionBar>
    </form>
  );
}

/** DM 行标题：另一成员名字（participant 是自身则取对方）；多会话靠预览/时间区分，不追加 scope ID。 */
function dmRowTitle(
  scope: ScopeInfo,
  bots: readonly ConversationBot[],
  t: (zh: string, en: string) => string,
  self?: MessageMember,
): string {
  const peers = self
    ? scope.scope.members.filter((m) => !(m.deviceId === self.deviceId && m.botId === self.botId))
    : scope.scope.members;
  const target = peers.length > 0 ? peers : scope.scope.members;
  return target.map((m) => conversationMemberName(m, bots, t)).join(t('、', ', '));
}

export function Scopes({
  api,
  pageActive = true,
  variant = 'mobile',
  onOpenSendRecords,
  initialBotId,
  initialScopeId,
  initialScope = null,
  readOnly = false,
  onStopBot,
  onOpenBot,
  scopeKind,
  participant,
  participantName,
  selectedScopeId,
  onSelectScope,
  onBack,
  detailOnly = false,
  knownBots,
  onOpenLink,
  resolveRoomApi,
  resolveMemberApi,
  memberCandidates,
  onDeleted,
  onHistoryViewed,
  settingsOpen,
  onSettingsOpenChange,
  filesTransport,
  quoteFileRequest,
  onQuoteFileConsumed,
}: {
  /** 完整视图 API（远端桌面/移动远端）或本机只读窄 API（mobile lane 适配器）。 */
  api: DesktopViewApi | ScopeReadApi;
  pageActive?: boolean;
  variant?: 'desktop' | 'mobile';
  onOpenSendRecords?: (target: RoomSendRecordsTarget) => void;
  /** 进入时预选 scope。 */
  initialScopeId?: string;
  /** 进入时已知的 scope 快照（首屏直出会话头与输入栏，后台静默校准最新状态，避免闪加载中）。 */
  initialScope?: ScopeInfo | null;
  /** 兼容保留：宿主旧导航传入；新消息界面不再按 Bot 筛选消息。 */
  initialBotId?: string;
  /** 强制只读浏览：即便 api 是完整实现也不显示编辑/发送/成员变更控件。 */
  readOnly?: boolean;
  /** 兼容保留：成员观察面板已移除，此回调不再触发。 */
  onStopBot?: (botId: string) => Promise<void>;
  /** 兼容保留：成员观察面板已移除，此回调不再触发。 */
  onOpenBot?: (botId: string, deviceId: string) => void;
  /** 只列出指定类型的 scope；participant 另行强制 dm。 */
  scopeKind?: 'room' | 'dm';
  /** DM 私聊列表参与者：列表仅含同 deviceId+botId 成员的 dm scope，不自动进入第一条。 */
  participant?: MessageMember;
  /** participant 列表标题（“A 的私聊”的 A）；缺省用目录名。 */
  participantName?: string;
  /** 受控选中：明确 null 只显示列表；不传则走内部选中状态（兼容旧行为）。 */
  selectedScopeId?: string | null;
  /** 受控选择回调：行点击与返回都经它通知父级（系统返回逐级清空 selectedScopeId）。 */
  onSelectScope?: (scopeId: string | null) => void;
  /** detailOnly 详情页与 DM 列表页的返回入口（回到来源列表/Hub）。 */
  onBack?: () => void;
  /** 只渲染详情区（群聊从主列表直达内容）：不显示另一份群聊/私聊列表。 */
  detailOnly?: boolean;
  /** 宿主已知 Bot 目录（含归档/远端）：与 api.listBots 按 deviceId+botId 合并后统一命名。 */
  knownBots?: readonly ScopeBotInfo[];
  /** Markdown 链接打开方式（桌面 Tauri 无 mobile 桥时传入）。 */
  onOpenLink?: (href: string) => void | Promise<unknown>;
  /** 群聊写端解析器：传入即表示群聊提供可写入口（写端未就绪时详情降级为待连接，不标只读）。 */
  resolveRoomApi?: RoomApiResolver;
  /** DM 成员只读端解析器：按成员 deviceId 路由可读 ScopeReadApi（本机优先直连，远端走目标 API）。 */
  resolveMemberApi?: MemberApiResolver;
  /** 新增成员候选（未归档 Bot）；缺省用合并目录；现有成员名字始终走 knownBots。 */
  memberCandidates?: readonly ScopeBotInfo[];
  /** 群详情删除成功或远端检测到群已删除时触发：父级回到 Hub / 清 stage 并刷新群列表、移除置顶。 */
  onDeleted?: () => void;
  /** 用户在可见群聊中查看到最新消息时通知会话列表。 */
  onHistoryViewed?: (scopeId: string, lastMessageAt: string) => void;
  /** 受控群详情设置页开关（仅 room 生效；缺省走内部状态）。 */
  settingsOpen?: boolean;
  /** 群详情设置页开关变更回调（三点进入 true，设置页返回 false）。 */
  onSettingsOpenChange?: (open: boolean) => void;
  /** 中心文件库传输层（桌面与支持中心文件的宿主可选传入）。 */
  filesTransport?: CenterFilesTransport | null;
  /** 从中心文件库“引用到当前聊天”请求。 */
  quoteFileRequest?: ScopeQuoteFileRequest | null;
  onQuoteFileConsumed?: (seq: number) => void;
}) {
  void initialBotId;
  void onStopBot;
  void onOpenBot;
  const t = useText();
  /** 写控件统一门槛：真实写方法全部存在 + 未声明只读。 */
  const canWrite = !readOnly && isScopeWritableApi(api);
  const identity = api.identity;
  const sess = sessionKey(identity);
  const online = api.transportConnected;
  const targetKey = identity ? `${identity.profileId}|${identity.kind}|${identity.targetDeviceId}` : null;
  const [selectedIdState, setSelectedIdState] = useState<string | null>(initialScopeId ?? null);
  /** 受控时以 selectedScopeId 为准（明确 null 只显示列表）；否则内部状态，兼容旧调用方。 */
  const isControlled = selectedScopeId !== undefined;
  const selectedId = isControlled ? selectedScopeId : selectedIdState;
  const setSelectedId = (id: string | null) => {
    onSelectScope?.(id);
    if (!isControlled) setSelectedIdState(id);
  };
  const [selected, setSelected] = useState<ScopeInfo | null>(() =>
    initialScope && (!initialScopeId || initialScope.scope.scopeId === initialScopeId)
      ? initialScope
      : null,
  );
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailRetryTick, setDetailRetryTick] = useState(0);
  const [showCreate, setShowCreate] = useState(false);
  const [bots, setBots] = useState<BotRecord[]>([]);
  /** 目录 + 实时 listBots 合并后的命名/头像表（已知优先 listBots，目录提供归档/远端名与设备名）。 */
  const mergedBots = useMemo(() => mergeKnownBots(bots, knownBots), [bots, knownBots]);
  const dmLabel = variant === 'desktop' ? t('智能体间通信', 'Agent communications') : t('私聊', 'Direct chats');
  const participantLabel = participant ? (participantName ?? conversationMemberName(participant, mergedBots, t)) : '';
  const listTitle = participant
    ? t(`${participantLabel}的${dmLabel}`, `${participantLabel} · ${dmLabel}`)
    : scopeKind === 'dm'
      ? dmLabel
      : scopeKind === 'room'
        ? t('群聊', 'Group chats')
        : t('群聊 / 智能体私聊', 'Groups / Agent DMs');
  /** participant/scopeKind=dm 路径为只读 DM 浏览：隐藏创建等写入口。 */
  const showCreateEntry = canWrite && !participant && scopeKind !== 'dm' && !detailOnly;
  /**
   * 会话行列表（两种类型同用 ConversationRow + 真实预览/时间）：
   * DM participant/scopeKind 过滤由 useScopeConversations + 下方 rowConversations 负责；
   * useScopeConversations 的 kind 只在纯 DM 列表时下发，混合列表取全类型自行过滤。
   */
  const rowListMode = !detailOnly;
  const convSources = useMemo<ScopeConversationSource[]>(
    () => (identity && rowListMode ? [{ api, identity, bots: mergedBots, label: targetKey ?? undefined }] : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, sess, identity, mergedBots, rowListMode, targetKey],
  );
  const convList = useScopeConversations(
    convSources,
    pageActive,
    participant || scopeKind === 'dm' ? 'dm' : undefined,
  );
  /** participant 过滤在 kind=dm 之上再要求 deviceId+botId 成员匹配；同时过滤已删除墓碑。 */
  const rowConversations = useMemo(
    () => convList.items.filter((c) => {
      if (isScopeDeleted(c.scope)) return false;
      if (scopeKind && c.scope.scope.kind !== scopeKind) return false;
      if (participant) {
        return c.scope.scope.kind === 'dm'
          && c.scope.scope.members.some((m) => m.deviceId === participant.deviceId && m.botId === participant.botId);
      }
      return true;
    }),
    [convList.items, scopeKind, participant],
  );
  const scopesSeqRef = useRef(0);
  const botsSessRef = useRef('');
  const targetKeyRef = useRef<string | null>(targetKey);
  const refreshConversations = convList.refresh;
  const markConversationDeleted = convList.markDeleted;

  const handleScopeDeleted = useCallback(() => {
    onSettingsOpenChange?.(false);
    if (selectedId) markConversationDeleted(selectedId);
    setSelected(null);
    setDetailError(null);
    if (!detailOnly) {
      onSelectScope?.(null);
      if (!isControlled) setSelectedIdState(null);
      refreshConversations();
    }
    if (onDeleted) {
      onDeleted();
    } else if (detailOnly) {
      onBack?.();
    }
  }, [detailOnly, isControlled, selectedId, onSelectScope, onDeleted, onBack, onSettingsOpenChange, refreshConversations, markConversationDeleted]);

  useEffect(() => () => { scopesSeqRef.current += 1; }, []);

  useEffect(() => {
    // 断开（generation 变化）保留同 profile+target 已加载列表/选择，供离线草稿与入队；
    // 真正换 profile/target 才清旧显示。
    // 换目标/断开时清选择；列表项由 useScopeConversations 的账户快照机制管理。
    if (targetKey === null) {
      targetKeyRef.current = null;
      setSelectedId(null);
      setSelected(null);
      return;
    }
    if (targetKeyRef.current !== targetKey) {
      targetKeyRef.current = targetKey;
      setSelectedId(null);
      setSelected(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  // 初次加载后应用 initialScopeId 导航（仅一次；换目标后重新生效）。
  // 选中交给选中 effect 直接 getScopeState 并核对 kind/participant，
  // 不依赖列表第一页出现（scope 多于首页时不至永远空白）。
  const initialNavDoneRef = useRef(false);
  useEffect(() => {
    if (initialNavDoneRef.current || !initialScopeId) return;
    initialNavDoneRef.current = true;
    setSelectedId(initialScopeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialScopeId]);

  // 换目标（profile/target）时重新允许初始导航。
  useEffect(() => {
    initialNavDoneRef.current = false;
  }, [targetKey]);

  useEffect(() => {
    if (!identity || !selectedId) {
      setSelected(null);
      setDetailError(null);
      return;
    }
    // 离线不自动 call：保留同目标最后读取的详情。
    if (!api.transportConnected) return;
    const localSess = sess;
    let cancelled = false;
    void api.call(identity, 'getScopeState', { scopeId: selectedId }).then((s) => {
      if (!cancelled && sessionKey(api.identity) === localSess) {
        if (isScopeDeleted(s)) {
          handleScopeDeleted();
          return;
        }
        // 详情核对：scopeKind/participant 不匹配的内容绝不渲染。
        if (scopeKind && s.scope.kind !== scopeKind) {
          setSelected(null);
          setDetailError(t('该会话不是预期的类型，已停止显示。', 'This conversation does not match the expected type and is hidden.'));
          return;
        }
        if (participant && !(s.scope.kind === 'dm' && s.scope.members.some((m) => m.deviceId === participant.deviceId && m.botId === participant.botId))) {
          setSelected(null);
          setDetailError(t('该会话不属于此 Bot 的私聊，已停止显示。', 'This conversation is not a direct chat for this Bot.'));
          return;
        }
        setSelected(s);
        setDetailError(null);
      }
    }).catch((e) => {
      if (!cancelled && sessionKey(api.identity) === localSess) {
        if (e && typeof e === 'object' && (e as { code?: unknown }).code === 'SCOPE_NOT_FOUND') {
          handleScopeDeleted();
          return;
        }
        setDetailError(t('会话加载失败，请重试。', 'Failed to load conversation. Please retry.'));
        api.reportError(e);
      }
    });
    return () => { cancelled = true; };
  }, [api, sess, identity, selectedId, online, scopeKind, participant, handleScopeDeleted, detailRetryTick, t]);

  useEffect(() => {
    if (!identity || botsSessRef.current === sess || !api.transportConnected) return;
    const localSess = sess;
    let cancelled = false;
    void api.call(identity, 'listBots', {}).then((bs) => {
      if (!cancelled && sessionKey(api.identity) === localSess) {
        setBots(bs);
        botsSessRef.current = localSess;
      }
    }).catch((e) => {
      if (!cancelled && sessionKey(api.identity) === localSess) api.reportError(e);
    });
    return () => { cancelled = true; };
  }, [api, sess, identity, online]);

  function selectScope(id: string) {
    onSettingsOpenChange?.(false);
    const known = rowConversations.find((c) => c.scope.scope.scopeId === id)?.scope;
    if (known) setSelected(known);
    setSelectedId(id);
  }

  /** 详情写权限：仅群聊且未声明只读；有 resolver 即视为可写入口，无 resolver 回退完整 api 原路径；DM 强制只读。 */
  const detailCanWrite = Boolean(
    !readOnly
    && !participant
    && scopeKind !== 'dm'
    && selected?.scope.kind === 'room'
    && (resolveRoomApi != null || isScopeWritableApi(api)),
  );
  /** 详情返回：detailOnly 回宿主；受控 DM 内容页回 DM 列表；内部选择回列表。 */
  const detailBack = detailOnly ? onBack : () => {
    onSettingsOpenChange?.(false);
    setSelectedId(null);
  };

  return (
    <div
      className={
        'conversation-layout scope-shell'
        + (variant === 'desktop' ? ' scope-shell-desktop' : '')
        + (variant === 'desktop' && (participant || scopeKind === 'dm') ? ' scope-shell-desktop-dm' : '')
        + (selectedId ? ' scope-shell-detail-open' : '')
        + (detailOnly ? ' scope-shell-detail-only' : '')
      }
    >
      <aside className="entity-list scope-list">
        <ConversationChatHeader
          title={listTitle}
          avatar={
            participant
              ? memberAvatar(participant, mergedBots, 30)
              : scopeKind === 'dm'
                ? <MessageSquare size={18} aria-hidden="true" />
                : <Users size={18} aria-hidden="true" />
          }
          onBack={!detailOnly ? onBack : undefined}
        />
        <ActionBar align="between" className="scope-list-toolbar">
          <button
            type="button"
            className="icon-button"
            onClick={() => convList.refresh()}
            disabled={!online || convList.loading}
            title={t('刷新会话列表', 'Refresh conversations')}
            aria-label={t('刷新会话列表', 'Refresh conversations')}
          >
            <RefreshCw size={14} aria-hidden="true" className={convList.loading ? 'scope-spin' : undefined} />
          </button>
          {showCreateEntry ? (
            <button type="button" className="toolbar-btn" onClick={() => setShowCreate((v) => !v)} disabled={!identity}>
              <Plus size={13} aria-hidden="true" />
              {showCreate ? t('取消新建', 'Cancel creation') : t('新建会话', 'New conversation')}
            </button>
          ) : null}
        </ActionBar>
        {convList.error ? (
          <InlineBanner
            tone="danger"
            role="alert"
            compact
            className="scope-list-banner"
            title={t('会话列表加载失败，请重试。', 'Failed to load conversations. Please retry.')}
            detail={!online ? t('当前处于离线状态，恢复连接后可重新加载。', 'Currently offline; reconnect to reload.') : undefined}
            actions={(
              <Button
                variant="secondary"
                size="sm"
                onClick={() => convList.refresh()}
                disabled={!online || convList.loading}
              >
                {t('重新加载列表', 'Reload list')}
              </Button>
            )}
          />
        ) : !online ? (
          <InlineBanner
            tone="attention"
            role="status"
            compact
            className="scope-list-banner"
            title={t('离线：显示最后读取的会话列表，不自动请求。', 'Offline: showing cached conversations without auto-refresh.')}
          />
        ) : null}
        {showCreate && showCreateEntry && identity && isScopeWritableApi(api) ? (
          <ScopeCreateForm
            api={api}
            bots={mergedBots}
            onCreated={(s) => {
              setShowCreate(false);
              selectScope(s.scope.scopeId);
            }}
          />
        ) : null}
        {rowConversations.length === 0 && (!identity || !online || convList.loaded) && !convList.loading && !convList.error ? (
          <div className="empty-state">
            {participant
              ? (variant === 'desktop' ? t('暂无智能体间通信。', 'No agent communications yet.') : t('该 Bot 暂无私聊。', 'No direct chats for this Bot.'))
              : t('暂无会话。', 'No conversations yet.')}
            {!participant && identity
              ? t('点击“新建会话”创建。', ' Click “New conversation” to create one.')
              : (!identity ? t('请先连接。', ' Connect first.') : '')}
          </div>
        ) : (
          <ul className="entity-list-items">
            {rowConversations.map((c) => (
              <li key={c.key}>
                <ConversationRow
                  title={
                    participant
                      ? dmRowTitle(c.scope, mergedBots, t, participant)
                      : conversationTitle(c.scope.scope, mergedBots, t)
                  }
                  preview={c.lastPreview}
                  timestamp={c.lastActivityAt}
                  avatar={
                    <ConversationGroupAvatar
                      members={c.scope.scope.members}
                      bots={mergedBots}
                      size={34}
                    />
                  }
                  selected={selectedId === c.scope.scope.scopeId}
                  onOpen={() => selectScope(c.scope.scope.scopeId)}
                />
              </li>
            ))}
          </ul>
        )}
      </aside>
      <section className="chat-pane">
        {identity && selected && selected.scope.scopeId === selectedId && !isScopeDeleted(selected)
          && (!scopeKind || selected.scope.kind === scopeKind)
          && (!participant || (selected.scope.kind === 'dm' && selected.scope.members.some((m) => m.deviceId === participant.deviceId && m.botId === participant.botId))) ? (
          <ScopeDetail
            key={`${selected.scope.scopeId}_${targetKey}`}
            api={api}
            variant={variant}
            onOpenSendRecords={onOpenSendRecords}
            participant={participant}
            scope={selected}
            bots={mergedBots}
            onChanged={(s) => {
              if (isScopeDeleted(s)) {
                handleScopeDeleted();
                return;
              }
              setSelected(s);
            }}
            pageActive={pageActive}
            // DM 路径（participant/scopeKind=dm/所选 scope 为 dm）强制只读：写控件隐藏。
            canWrite={detailCanWrite}
            onBack={detailBack}
            onOpenLink={onOpenLink}
            resolveRoomApi={resolveRoomApi}
            resolveMemberApi={resolveMemberApi}
            memberCandidates={memberCandidates}
            onDeleted={handleScopeDeleted}
            onHistoryViewed={onHistoryViewed}
            settingsOpen={settingsOpen}
            onSettingsOpenChange={onSettingsOpenChange}
            filesTransport={filesTransport}
            quoteFileRequest={quoteFileRequest}
            onQuoteFileConsumed={onQuoteFileConsumed}
          />
        ) : detailError ? (
          <div className="scope-detail-error">
            <InlineBanner
              tone="danger"
              role="alert"
              title={detailError}
              detail={!online ? t('当前处于离线状态，恢复连接后可重新加载会话。', 'Currently offline; reconnect to reload this conversation.') : undefined}
              actions={selectedId ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!online}
                  onClick={() => setDetailRetryTick((n) => n + 1)}
                >
                  {t('重新加载会话', 'Reload conversation')}
                </Button>
              ) : undefined}
            />
          </div>
        ) : detailOnly && selectedId ? null : (
          <div className="empty-state">
            {variant === 'desktop' && (participant || scopeKind === 'dm')
              ? t('选择一条通信查看详情。', 'Select a conversation to view details.')
              : t('在左侧选择一个群聊或私聊查看详情。', 'Select a group or direct chat from the list.')}
          </div>
        )}
      </section>
    </div>
  );
}
