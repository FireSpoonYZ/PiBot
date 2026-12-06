import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Mic, Paperclip, RefreshCw, Square, X, Zap } from 'lucide-react';
import type { BodyPart, CenterFileRecord, CenterFileRefPart } from '../../../center-contract/index.js';
import {
  BotHost,
  type HostSubmission,
  type QueuedTurnItem,
  type TurnDeliveryMode,
  type WithdrawnTurnItem,
} from '../native';
import { mobileHaptic } from '../native/tauri-host';
import { useReceiptRecovery } from '../useReceiptRecovery';
import { useChatComposer } from '../../../desktop/web/src/chatComposer';
import type { DesktopDraftEntry, DesktopIdentity, DesktopPanelApi } from '../../../desktop/web/src/types';
import type {
  ImageAttachment,
  PendingCursor,
  PendingListPage,
  PendingRecord,
} from '../../../host-core/index.js';
import {
  FileMentionEditor,
  UploadProgressStrip,
  createCenterFileRefPart,
  flattenBodyParts,
  hasCenterFileRefs,
  normalizeBodyParts,
  plainTextToBodyParts,
  transformBodyPartsWithPrefix,
  type CenterFileUploadProgress,
  type CenterFilesTransport,
  type FileMentionEditorHandle,
} from '../center-files';
import {
  canSteerBotActivity,
  resolveComposerActionKind,
  shouldShowComposerStop,
  type BotActivity,
} from '../botActivity';
import {
  extractEditableUserText,
  mergeQueuedStripItems,
  resolveAttachmentMetasByIds,
  type UnifiedQueuedStripItem,
} from '../composerFlowControl';
import { ComposerEditBanner, PendingQueueStrip, type QuoteReplyItem } from '../ComposerFlowStrips';
import {
  TextAttachmentPills,
  createPastedTextAttachment,
  getSteerModifierLabel,
  serializeMessageWithTextAttachments,
  shouldConvertPasteToTextPill,
  useModifierSteerPreview,
  type PastedTextAttachment,
} from '../composer-enhancements';
import {
  IMAGE_MAX_COUNT,
  IMAGE_MAX_TOTAL_BYTES,
  ImageAttachmentThumb,
  ImagePickError,
  attachmentFileName,
  attachmentIdOf,
  normalizeImageFile,
  pickImagesFromInput,
  type AttachmentFetcher,
  type ImageAttachmentData,
  type PickedImageSource,
} from '../imageAttachments';
import { errorText, useText } from '../ui';
import { SmoothExpand } from '../layout';
import { useNotice, type NoticeTone } from '../notice';
import { SendButtonIcon } from '../SendButtonIcon';
import {
  appendTextToBodyParts,
  parseSlashCommand,
  parseUiSlashCommand,
  stripTrailingHostAttachmentLinesFromBodyParts,
  trimBodyParts,
  useSlashAutocomplete,
  uuid,
  type SlashCommandName,
} from '../hub/shared';
import {
  ConditionDock,
  ConfirmDialog,
  type ConditionDockItem,
} from '../components/ui';
import { ComposerPlusMenu, ComposerSlashPopover } from '../components/ComposerPopovers';
import {
  useIsCoarsePointer,
  type ActiveEditingTurn,
  type ChatPending,
  type RemoteTaskContext,
} from './types';

function formatQuoteReplyPrefix(quote: QuoteReplyItem | null | undefined): string {
  const raw = quote?.text?.trim();
  if (!raw) return '';
  const quoted = raw
    .split(/\r\n|\r|\n/)
    .slice(0, 6)
    .map(line => `> ${line}`)
    .join('\n');
  return `${quoted}\n\n`;
}

export interface RemotePendingComposerProps {
  api: DesktopPanelApi;
  identity: DesktopIdentity;
  botId: string;
  botRole: string;
  activity: BotActivity;
  turnAdmission?: { requestId: string; phase: string } | null;
  liveQueuedItems?: readonly QueuedTurnItem[];
  editingTurn?: ActiveEditingTurn | null;
  editSubmitting?: boolean;
  onChangeEditTurn?: (patch: Partial<Pick<ActiveEditingTurn, 'text' | 'bodyParts' | 'attachments'>>) => void;
  onCancelEditTurn?: () => void;
  onSubmitEditTurn?: () => void;
  /** 统一活动状态允许停止（排队/准备/运行/让位/失败受理）。 */
  canStop?: boolean;
  /** 停止已受理、正在确认；发送/草稿/上传都不解除它。 */
  stopping?: boolean;
  online: boolean;
  onOffline(): void;
  composerMenuOpen: boolean;
  onToggleComposerMenu(): void;
  /** 执行 /clear 与 /compact；true 表示服务端已成功（可清命令输入），false 表示 UI 已切走后不再报错的过期结果。 */
  onRunCommand(command: SlashCommandName): Promise<boolean>;
  /** 顶栏菜单等 Host 侧发起的命令执行中：锁住输入与发送，避免绕过。 */
  commandBusy?: boolean;
  /** 停止此 Bot：调用方等待 Promise；失败由调用方统一提示，此处不吞错。 */
  onAbort(): Promise<unknown>;
  onAccepted(receipt: HostSubmission): void;
  onStarted(
    requestId: string,
    text: string,
    attachmentIds: string[] | undefined,
    delivery?: TurnDeliveryMode,
    bodyParts?: BodyPart[],
  ): void;
  onPersist(requestId: string): boolean;
  onQueued(requestId: string, pendingId: string): void;
  pending?: ChatPending;
  blocked: boolean;
  onUnconfirmed(requestId: string): void;
  onClearPending(requestId: string): void;
  onUserSend?(): void;
  pendingQuote?: { seq: number; text: string; mode?: 'quote' | 'append' } | null;
  onConsumedQuote?: () => void;
  pendingFileQuote?: { seq: number; files: CenterFileRecord[] } | null;
  onConsumedFileQuote?: () => void;
  filesTransport?: CenterFilesTransport | null;
  onPreviewFile?: (ref: CenterFileRefPart) => void;
  taskContext?: RemoteTaskContext;
  onTaskMessageSent?: (rawText: string, capturedContext?: RemoteTaskContext) => void;
  floatingDockContainer?: HTMLElement | null;
  onDockItemsChange?: (items: ConditionDockItem[]) => void;
  hideInlineEditBanner?: boolean;
  activeQuote?: QuoteReplyItem | null;
  onClearQuote?: () => void;
  onRestoreQuote?: (quote: QuoteReplyItem) => void;
  onOpenModel?: () => void;
  onOpenContext?: () => void;
}

export function RemotePendingComposer({
  api,
  identity,
  botId,
  botRole,
  activity,
  turnAdmission = null,
  liveQueuedItems,
  editingTurn = null,
  editSubmitting = false,
  onChangeEditTurn,
  onCancelEditTurn,
  onSubmitEditTurn,
  canStop = false,
  stopping = false,
  online,
  onOffline,
  composerMenuOpen,
  onToggleComposerMenu,
  onRunCommand,
  commandBusy,
  onAbort,
  onAccepted,
  onStarted,
  onPersist,
  onQueued,
  pending,
  blocked,
  onUnconfirmed,
  onClearPending,
  onUserSend,
  pendingQuote,
  onConsumedQuote,
  pendingFileQuote,
  onConsumedFileQuote,
  filesTransport = null,
  onPreviewFile,
  taskContext,
  onTaskMessageSent,
  floatingDockContainer,
  onDockItemsChange,
  hideInlineEditBanner = false,
  activeQuote = null,
  onClearQuote,
  onRestoreQuote,
  onOpenModel,
  onOpenContext,
}: RemotePendingComposerProps) {
  const t = useText();
  const { notify, dismiss } = useNotice();
  const coarsePointer = useIsCoarsePointer();
  const target = useMemo(() => ({ kind: 'primary' as const, id: botId }), [botId]);
  const composer = useChatComposer({ api, identity, target });
  const composerKeyRef = useRef(composer.key);
  composerKeyRef.current = composer.key;
  const composerTextRef = useRef(composer.text);
  composerTextRef.current = composer.text;
  const composerBodyPartsRef = useRef(composer.bodyParts);
  composerBodyPartsRef.current = composer.bodyParts;
  const composerAttachmentsRef = useRef(composer.attachments);
  composerAttachmentsRef.current = composer.attachments;
  const composerAttemptRef = useRef(composer.attempt);
  composerAttemptRef.current = composer.attempt;
  const [noticeState, setNoticeState] = useState<{ text: string; tone: NoticeTone; seq: number }>({
    text: '',
    tone: 'error',
    seq: 0,
  });
  const setNotice = useCallback((text: string, tone: NoticeTone = 'error') => {
    setNoticeState(prev => ({ text, tone, seq: text ? prev.seq + 1 : prev.seq }));
  }, []);
  const [imageErrorState, setImageErrorState] = useState<{ text: string; seq: number }>({
    text: '',
    seq: 0,
  });
  const setImageError = useCallback((text: string) => {
    setImageErrorState(prev => ({ text, seq: text ? prev.seq + 1 : prev.seq }));
  }, []);
  const [stopErrorState, setStopErrorState] = useState<{ text: string; seq: number }>({
    text: '',
    seq: 0,
  });
  const setStopError = useCallback((text: string) => {
    setStopErrorState(prev => ({ text, seq: text ? prev.seq + 1 : prev.seq }));
  }, []);
  const [queueBusy, setQueueBusy] = useState(false);
  const [outboxPendingItems, setOutboxPendingItems] = useState<PendingRecord[]>([]);
  /** 选图/上传在途：禁重复选择与发送（state 驱动 UI disabled）；归属冻结到发起时的 identity/botId/composerKey。 */
  const [imageUploading, setImageUploading] = useState(false);
  const remoteFetcher = useMemo<AttachmentFetcher>(() => {
    return async (attachmentId) => api.call(identity, 'getAttachment', { botId, attachmentId }) as Promise<ImageAttachmentData>;
  }, [api, identity, botId]);

  const botNoticeKey = taskContext?.botKey || `${identity.profileId}:${identity.targetDeviceId}:${botId}`;
  const errorNoticeId = `remote-composer-error:${botNoticeKey}`;
  const imageErrorNoticeId = `remote-composer-image-error:${botNoticeKey}`;
  const unsupportedNoticeId = `remote-composer-unsupported:${botNoticeKey}`;

  const effectiveText = editingTurn ? editingTurn.text : composer.text;
  const effectiveBodyParts = useMemo<BodyPart[]>(() => {
    if (editingTurn) {
      return editingTurn.bodyParts && editingTurn.bodyParts.length > 0
        ? editingTurn.bodyParts
        : plainTextToBodyParts(editingTurn.text);
    }
    return composer.bodyParts;
  }, [editingTurn, composer.bodyParts]);
  const hasRemoteFileRefs = hasCenterFileRefs(effectiveBodyParts);
  const effectiveAttachments = editingTurn ? editingTurn.attachments : composer.attachments;
  const editingTurnRef = useRef(editingTurn);
  editingTurnRef.current = editingTurn;
  const [editBannerMounted, setEditBannerMounted] = useState(Boolean(editingTurn));
  const mountedRef = useRef(true);
  const composerSessionRef = useRef(0);
  const outboxFetchSeqRef = useRef(0);
  const [uploadItems, setUploadItems] = useState<CenterFileUploadProgress[]>([]);
  const [fileUploading, setFileUploading] = useState(false);
  const [pastedTexts, setPastedTexts] = useState<PastedTextAttachment[]>([]);
  const pastedTextCounterRef = useRef(1);

  useEffect(() => {
    setPastedTexts([]);
    pastedTextCounterRef.current = 1;
  }, [botId, identity.profileId, identity.targetDeviceId, identity.generation, composer.key]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    composerSessionRef.current += 1;
  }, [
    botId,
    identity.profileId,
    identity.targetDeviceId,
    identity.generation,
    composer.key,
    editingTurn?.botKey,
    editingTurn?.scopeKey,
    editingTurn?.entryId,
  ]);

  useEffect(() => {
    if (editingTurn) {
      setEditBannerMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setEditBannerMounted(false), 240);
    return () => window.clearTimeout(timer);
  }, [editingTurn]);

  const primaryErrorText = noticeState.text || stopErrorState.text;
  const primaryErrorTone: NoticeTone = noticeState.text ? noticeState.tone : 'error';
  const primaryErrorSeq = noticeState.text ? noticeState.seq : stopErrorState.seq;

  useEffect(() => {
    if (primaryErrorText) {
      notify({
        id: errorNoticeId,
        tone: primaryErrorTone,
        title: primaryErrorText,
      });
    } else {
      dismiss(errorNoticeId);
    }
  }, [primaryErrorText, primaryErrorTone, primaryErrorSeq, errorNoticeId, notify, dismiss]);

  useEffect(() => {
    if (imageErrorState.text) {
      notify({
        id: imageErrorNoticeId,
        tone: 'error',
        title: imageErrorState.text,
      });
    } else {
      dismiss(imageErrorNoticeId);
    }
  }, [imageErrorState.text, imageErrorState.seq, imageErrorNoticeId, notify, dismiss]);

  useEffect(() => {
    return () => {
      dismiss(errorNoticeId);
      dismiss(imageErrorNoticeId);
      dismiss(unsupportedNoticeId);
    };
  }, [errorNoticeId, imageErrorNoticeId, unsupportedNoticeId, dismiss]);

  useEffect(() => {
    if (!pendingQuote || editingTurn || composer.attempt || blocked) return;
    const insertion =
      pendingQuote.mode === 'append'
        ? pendingQuote.text
        : pendingQuote.text
            .split('\n')
            .slice(0, 6)
            .map(line => `> ${line}`)
            .join('\n') + '\n\n';
    if (hasCenterFileRefs(composer.bodyParts)) {
      composer.editBodyParts(appendTextToBodyParts(composer.bodyParts, insertion, '\n'));
    } else {
      const next = composer.text ? `${composer.text.trimEnd()}\n${insertion}` : insertion;
      composer.editText(next);
    }
    onConsumedQuote?.();
    requestAnimationFrame(() => editorRef.current?.focus());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingQuote?.seq, Boolean(editingTurn), Boolean(composer.attempt), blocked]);

  useEffect(() => {
    if (
      !pendingFileQuote ||
      pendingFileQuote.files.length === 0 ||
      composer.attempt ||
      blocked ||
      commandBusy ||
      editSubmitting
    ) {
      return;
    }
    if (editorRef.current) {
      editorRef.current.insertFileChips(pendingFileQuote.files);
      requestAnimationFrame(() => editorRef.current?.focus());
    } else {
      const refs = pendingFileQuote.files.map(createCenterFileRefPart);
      if (editingTurn) {
        const base =
          editingTurn.bodyParts && editingTurn.bodyParts.length > 0
            ? editingTurn.bodyParts
            : plainTextToBodyParts(editingTurn.text);
        const nextParts = normalizeBodyParts([
          ...base,
          ...(base.length > 0 ? [{ type: 'text' as const, text: ' ' }] : []),
          ...refs,
        ]);
        onChangeEditTurn?.({ text: flattenBodyParts(nextParts), bodyParts: nextParts });
      } else {
        const nextParts = normalizeBodyParts([
          ...composer.bodyParts,
          ...(composer.bodyParts.length > 0 ? [{ type: 'text' as const, text: ' ' }] : []),
          ...refs,
        ]);
        composer.editBodyParts(nextParts);
      }
    }
    onConsumedFileQuote?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingFileQuote?.seq, Boolean(composer.attempt), blocked, Boolean(commandBusy), Boolean(editSubmitting)]);

  useEffect(() => {
    if (editingTurn?.entryId) {
      requestAnimationFrame(() => editorRef.current?.focus());
    }
  }, [editingTurn?.entryId]);

  const refreshOutboxPending = useCallback(async () => {
    const seq = ++outboxFetchSeqRef.current;
    try {
      const page = await api.pending(identity, 'pending_list', { options: { state: 'pending', limit: 50 } });
      if (!mountedRef.current || outboxFetchSeqRef.current !== seq) return;
      setOutboxPendingItems(
        page.items.filter(
          item => item.kind === 'primary' && item.botId === botId && item.targetDeviceId === identity.targetDeviceId,
        ),
      );
    } catch {
      // Ignore local outbox read errors
    }
  }, [api, identity, botId]);

  useEffect(() => {
    void refreshOutboxPending();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshOutboxPending();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [refreshOutboxPending]);

  const queuedStripItems = useMemo(() => {
    const items = mergeQueuedStripItems(liveQueuedItems, outboxPendingItems, botId, identity.targetDeviceId);
    const hiddenIds = new Set<string>();
    if (turnAdmission && turnAdmission.phase !== 'queued') {
      hiddenIds.add(turnAdmission.requestId);
    }
    if (activity.phase === 'preparing' && activity.requestId) {
      hiddenIds.add(activity.requestId);
    }
    return hiddenIds.size > 0 ? items.filter(item => !hiddenIds.has(item.requestId)) : items;
  }, [liveQueuedItems, outboxPendingItems, botId, identity.targetDeviceId, turnAdmission, activity.phase, activity.requestId]);

  /** Tauri（Android）界面才有原生选图/拍照；浏览器走 input type=file。 */
  const inTauriUi = (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined;

  /** 上传选图到目标 Host 并把元数据加入当前输入或编辑态；归属冻结在发起时 identity/botId/composerKey/editScope。
   *  addAttachment 的 expectedKey 是原子 guard（keyRef 实时比较），编辑态额外校验 mountedRef + botKey/scopeKey/entryId，
   *  切换 Bot/身份或退出编辑后未完成批次中止，防止跨目标泄漏。相同图片 id（content SHA-256）去重；总数 ≤16。 */
  const uploadRemoteImages = useCallback(
    async (
      sources: PickedImageSource[],
      capturedComposerKey: string | null,
      targetEdit?: { botKey: string; scopeKey: string; entryId: number },
    ) => {
      if ((!capturedComposerKey && !targetEdit) || sources.length === 0) return;
      const isEditStillActive = (): ActiveEditingTurn | null => {
        if (!targetEdit || !mountedRef.current) return null;
        const cur = editingTurnRef.current;
        if (
          !cur ||
          cur.entryId !== targetEdit.entryId ||
          cur.botKey !== targetEdit.botKey ||
          cur.scopeKey !== targetEdit.scopeKey
        ) {
          return null;
        }
        return cur;
      };
      const isComposerStillActive = (): boolean =>
        mountedRef.current &&
        !editingTurnRef.current &&
        Boolean(capturedComposerKey) &&
        composerKeyRef.current === capturedComposerKey &&
        !composerAttemptRef.current;

      const frozenIdentity = { ...identity };
      const initialEdit = targetEdit ? isEditStillActive() : null;
      if (targetEdit && !initialEdit) return;
      if (!targetEdit && !isComposerStillActive()) return;
      const currentList = targetEdit ? initialEdit!.attachments : composerAttachmentsRef.current;
      const existing = new Set(currentList.map((a) => a.id));
      const queued: { source: PickedImageSource; id: string }[] = [];
      for (const source of sources) {
        const id = await attachmentIdOf(source.data);
        if (existing.has(id)) continue;
        existing.add(id);
        queued.push({ source, id });
      }
      if (currentList.length + queued.length > IMAGE_MAX_COUNT) {
        throw new ImagePickError('IMAGE_TOO_MANY', t(`最多 ${IMAGE_MAX_COUNT} 张图片，本次未上传。`, `At most ${IMAGE_MAX_COUNT} images; nothing uploaded.`));
      }
      const totalBytes = currentList.reduce((sum, a) => sum + a.size, 0)
        + queued.reduce((sum, item) => sum + item.source.size, 0);
      if (totalBytes > IMAGE_MAX_TOTAL_BYTES) {
        throw new ImagePickError('IMAGE_TOO_LARGE', t(`图片总大小超过 ${IMAGE_MAX_TOTAL_BYTES / 1048576}MB，本次未上传。`, `Total image size exceeds ${IMAGE_MAX_TOTAL_BYTES / 1048576}MB; nothing uploaded.`));
      }
      const addedEditAttachments: ImageAttachment[] = [];
      for (const item of queued) {
        if (targetEdit ? !isEditStillActive() : !isComposerStillActive()) return;
        const att = (await api.call(frozenIdentity, 'uploadAttachment', {
          botId,
          name: attachmentFileName(item.source.name, item.source.mimeType),
          mimeType: item.source.mimeType,
          data: item.source.data,
        })) as ImageAttachment;
        if (targetEdit) {
          const cur = isEditStillActive();
          if (!cur) return;
          if (!addedEditAttachments.some(a => a.id === att.id)) {
            addedEditAttachments.push(att);
          }
          const merged = [...cur.attachments];
          for (const added of addedEditAttachments) {
            if (!merged.some(a => a.id === added.id) && merged.length < IMAGE_MAX_COUNT) {
              merged.push(added);
            }
          }
          if (merged.length !== cur.attachments.length) {
            onChangeEditTurn?.({ attachments: merged });
          }
        } else if (capturedComposerKey) {
          if (!isComposerStillActive()) return;
          // expectedKey 原子校验：当前 key 已切换（新 Bot/重连/换代）时拒绝，中止剩余批次。
          if (!composer.addAttachment(att, capturedComposerKey)) return;
        }
      }
    },
    [api, identity, botId, composer, onChangeEditTurn, t],
  );

  const pickRemoteImages = useCallback((source: 'photos' | 'camera', pastedFiles?: File[]) => {
    if (pastedFiles && pastedFiles.length === 0) return;
    const curEdit = editingTurnRef.current;
    const targetEdit = curEdit
      ? { botKey: curEdit.botKey, scopeKey: curEdit.scopeKey, entryId: curEdit.entryId }
      : undefined;
    const capturedComposerKey = composerKeyRef.current;
    const capturedSession = composerSessionRef.current;
    if (
      imageUploading ||
      (!capturedComposerKey && !targetEdit) ||
      Boolean(composer.attempt) ||
      blocked ||
      Boolean(commandBusy) ||
      Boolean(editSubmitting)
    ) {
      return;
    }
    setImageError('');
    const release = () => {
      if (mountedRef.current) setImageUploading(false);
    };
    const handleSources = async (sources: PickedImageSource[]) => {
      if (sources.length === 0 || !mountedRef.current || composerSessionRef.current !== capturedSession) return;
      await uploadRemoteImages(sources, capturedComposerKey, targetEdit);
    };
    const handleFiles = async (files: File[]) => {
      const normalized = await Promise.all(files.map((file) => normalizeImageFile(file, file.name)));
      await handleSources(normalized);
    };
    setImageUploading(true);
    if (pastedFiles) {
      void handleFiles(pastedFiles)
        .catch((error) => { if (mountedRef.current) setImageError(errorText(error)); })
        .finally(release);
      return;
    }
    if (inTauriUi) {
      void BotHost.pickImages({ source }).then(
        (result) => handleSources(result.cancelled ? [] : result.images),
      )
        .catch((error) => { if (mountedRef.current) setImageError(errorText(error)); })
        .finally(release);
      return;
    }
    pickImagesFromInput({
      onPicked: async (files) => {
        try {
          await handleFiles(files);
        } catch (error) {
          if (mountedRef.current) setImageError(errorText(error));
        }
      },
      onSettled: release,
    });
  }, [imageUploading, composer.attempt, blocked, commandBusy, editSubmitting, inTauriUi, uploadRemoteImages, setImageError]);
  const [slashBusy, setSlashBusy] = useState<SlashCommandName>();
  const slashBusyRef = useRef(false);
  const sending = useRef(false);
  const [sendingNow, setSendingNow] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const editorRef = useRef<FileMentionEditorHandle | null>(null);
  const composerRowRef = useRef<HTMLDivElement | null>(null);

  const handlePickCenterFiles = useCallback(async () => {
    if (!filesTransport?.pickAndUpload || fileUploading) return;
    const capturedSession = composerSessionRef.current;
    const capturedComposerKey = composerKeyRef.current;
    const capturedEdit = editingTurnRef.current
      ? {
          botKey: editingTurnRef.current.botKey,
          scopeKey: editingTurnRef.current.scopeKey,
          entryId: editingTurnRef.current.entryId,
        }
      : null;
    setFileUploading(true);
    try {
      const uploaded = await filesTransport.pickAndUpload(progress => {
        if (!mountedRef.current) return;
        setUploadItems(prev => {
          const idx = prev.findIndex(item => item.taskId === progress.taskId);
          if (idx === -1) return [...prev, progress];
          const next = [...prev];
          next[idx] = progress;
          return next;
        });
      });
      if (!mountedRef.current) return;
      setUploadItems(prev => prev.filter(item => item.status !== 'done'));
      if (uploaded.length === 0) return;
      const curEdit = editingTurnRef.current;
      const stillSameSession =
        composerSessionRef.current === capturedSession &&
        composerKeyRef.current === capturedComposerKey &&
        !composerAttemptRef.current &&
        curEdit?.entryId === capturedEdit?.entryId &&
        curEdit?.botKey === capturedEdit?.botKey &&
        curEdit?.scopeKey === capturedEdit?.scopeKey;
      if (stillSameSession) {
        if (editorRef.current) {
          editorRef.current.insertFileChips(uploaded);
        } else {
          const refs = uploaded.map(createCenterFileRefPart);
          if (curEdit) {
            const base = curEdit.bodyParts && curEdit.bodyParts.length > 0
              ? curEdit.bodyParts
              : plainTextToBodyParts(curEdit.text);
            const nextParts = normalizeBodyParts([
              ...base,
              ...(base.length > 0 ? [{ type: 'text' as const, text: ' ' }] : []),
              ...refs,
            ]);
            onChangeEditTurn?.({ text: flattenBodyParts(nextParts), bodyParts: nextParts });
          } else {
            const currentParts = composerBodyPartsRef.current;
            const nextParts = normalizeBodyParts([
              ...currentParts,
              ...(currentParts.length > 0 ? [{ type: 'text' as const, text: ' ' }] : []),
              ...refs,
            ]);
            composer.editBodyParts(nextParts);
          }
        }
      } else {
        notify({
          id: `remote-file-not-inserted:${botNoticeKey}`,
          tone: 'info',
          title: t(`已入库 ${uploaded.length} 个文件，未插入当前输入框`,
            `Uploaded ${uploaded.length} file(s) to Center; not inserted into current input`),
          durationMs: 4000,
        });
      }
    } catch (error) {
      if (mountedRef.current) {
        notify({
          id: `remote-file-upload-error:${botNoticeKey}`,
          tone: 'error',
          title: t('上传中心文件失败', 'Failed to upload file to Center'),
          detail: errorText(error),
        });
      }
    } finally {
      if (mountedRef.current) setFileUploading(false);
    }
  }, [filesTransport, fileUploading, composer, onChangeEditTurn, notify, botNoticeKey, t]);
  /** 停止与发送并存、独立：不被 attempt/上传/action.busy 锁禁，只防重复。 */
  const stopBusy = Boolean(stopping);
  const runAbort = async () => {
    if (stopBusy) return;
    setStopError('');
    try {
      await onAbort();
      void refreshOutboxPending();
    } catch (error) {
      setStopError(errorText(error));
    }
  };

  const recallRemoteQueuedItem = async (item: UnifiedQueuedStripItem, mergeIntoDraft = true) => {
    if (queueBusy) return;
    if (mergeIntoDraft && (composer.attempt || blocked)) {
      setNotice(
        t('请等发送结果确认后再撤回排队消息。', 'Wait for the send result before recalling queued messages.'),
        'warning',
      );
      return;
    }
    const frozenKey = composerKeyRef.current ?? undefined;
    setQueueBusy(true);
    setNotice('');
    try {
      let withdrawn: WithdrawnTurnItem[] = [];
      if (item.source === 'outbox' && item.outboxRecord) {
        const cancelled = await api.pending(identity, 'pending_cancel', { id: item.outboxRecord.id });
        if (cancelled.state === 'rejected') {
          withdrawn = [{
            requestId: item.outboxRecord.requestId,
            text: item.outboxRecord.text,
            ...(item.outboxRecord.bodyParts?.length ? { bodyParts: item.outboxRecord.bodyParts } : {}),
            ...(item.outboxRecord.attachments?.length ? { attachments: item.outboxRecord.attachments } : {}),
            delivery: item.outboxRecord.delivery ?? 'followUp',
          }];
        }
      } else {
        if (!online || !api.transportConnected) {
          onOffline();
          return;
        }
        const res = await api.call(identity, 'withdrawQueued', { botId, requestId: item.requestId });
        withdrawn = res.withdrawn ?? [];
      }
      for (const w of withdrawn) {
        onClearPending(w.requestId);
      }
      if (mergeIntoDraft && withdrawn.length > 0) {
        const attachmentIds = withdrawn.flatMap(w => w.attachments ?? []);
        const resolvedAtts = await resolveAttachmentMetasByIds(
          attachmentIds,
          attachmentIds.length > 0 ? remoteFetcher : null,
        );
        composer.mergeRecalled(
          withdrawn.map(w => extractEditableUserText(w.text)),
          resolvedAtts,
          frozenKey,
          withdrawn.map(w =>
            w.bodyParts && hasCenterFileRefs(w.bodyParts)
              ? stripTrailingHostAttachmentLinesFromBodyParts(w.bodyParts, extractEditableUserText)
              : undefined,
          ),
        );
        if (mountedRef.current) requestAnimationFrame(() => editorRef.current?.focus());
      }
      void refreshOutboxPending();
    } catch (error) {
      if (mountedRef.current) setNotice(errorText(error));
    } finally {
      if (mountedRef.current) setQueueBusy(false);
    }
  };

  const recallAllRemoteQueued = async () => {
    if (queueBusy) return;
    if (composer.attempt || blocked) {
      setNotice(
        t('请等发送结果确认后再撤回排队消息。', 'Wait for the send result before recalling queued messages.'),
        'warning',
      );
      return;
    }
    const frozenKey = composerKeyRef.current ?? undefined;
    setQueueBusy(true);
    setNotice('');
    try {
      const outboxWithdrawn: WithdrawnTurnItem[] = [];
      for (const rec of outboxPendingItems) {
        if (rec.kind !== 'primary') continue;
        const cancelled = await api.pending(identity, 'pending_cancel', { id: rec.id }).catch(() => null);
        if (cancelled?.state === 'rejected') {
          outboxWithdrawn.push({
            requestId: rec.requestId,
            text: rec.text,
            ...(rec.bodyParts?.length ? { bodyParts: rec.bodyParts } : {}),
            ...(rec.attachments?.length ? { attachments: rec.attachments } : {}),
            delivery: rec.delivery ?? 'followUp',
          });
        }
      }
      let hostWithdrawn: WithdrawnTurnItem[] = [];
      if (online && api.transportConnected) {
        const res = await api.call(identity, 'withdrawQueued', { botId });
        hostWithdrawn = res.withdrawn ?? [];
      }
      const combined: WithdrawnTurnItem[] = [];
      const seen = new Set<string>();
      for (const w of [...hostWithdrawn, ...outboxWithdrawn]) {
        if (!w?.requestId || seen.has(w.requestId)) continue;
        seen.add(w.requestId);
        combined.push(w);
        onClearPending(w.requestId);
      }
      if (combined.length > 0) {
        const attachmentIds = combined.flatMap(w => w.attachments ?? []);
        const resolvedAtts = await resolveAttachmentMetasByIds(
          attachmentIds,
          attachmentIds.length > 0 ? remoteFetcher : null,
        );
        composer.mergeRecalled(
          combined.map(w => extractEditableUserText(w.text)),
          resolvedAtts,
          frozenKey,
          combined.map(w =>
            w.bodyParts && hasCenterFileRefs(w.bodyParts)
              ? stripTrailingHostAttachmentLinesFromBodyParts(w.bodyParts, extractEditableUserText)
              : undefined,
          ),
        );
        if (mountedRef.current) requestAnimationFrame(() => editorRef.current?.focus());
      }
      void refreshOutboxPending();
    } catch (error) {
      if (mountedRef.current) setNotice(errorText(error));
    } finally {
      if (mountedRef.current) setQueueBusy(false);
    }
  };

  const steerRemoteQueuedItem = async (item: UnifiedQueuedStripItem) => {
    if (queueBusy || item.source !== 'host' || !canSteerRemote) return;
    if (!online || !api.transportConnected) {
      onOffline();
      return;
    }
    setQueueBusy(true);
    setNotice('');
    try {
      await api.call(identity, 'steerQueued', { botId, requestId: item.requestId });
    } catch (error) {
      if (mountedRef.current) setNotice(errorText(error));
    } finally {
      if (mountedRef.current) setQueueBusy(false);
    }
  };

  // The editor can restore a rejected send only while this exact input is still mounted.
  const localSubmission = useRef<{
    requestId: string;
    key: string;
    content: DesktopDraftEntry;
    pastedTexts?: PastedTextAttachment[];
    quote?: QuoteReplyItem | null;
  } | null>(null);
  const reportRejected = (requestId: string, errorCode?: string) => {
    onClearPending(requestId);
    if (!mountedRef.current) return;
    const original = localSubmission.current;
    if (original?.requestId === requestId && original.key === composerKeyRef.current) {
      localSubmission.current = null;
      const { text, files, attachments, bodyParts } = original.content;
      for (const file of files) composer.addFile(file);
      composer.mergeRecalled([text], attachments, original.key, bodyParts ? [bodyParts] : undefined);
      if (original.pastedTexts && original.pastedTexts.length > 0) {
        setPastedTexts(prev => [...original.pastedTexts!, ...prev]);
      }
      if (original.quote) {
        onRestoreQuote?.(original.quote);
      }
    }
    setNotice(errorCode === 'AGY_HISTORY_CHANGED'
      ? t('跨服务商切换模型后无法继续原对话，请先输入 /clear 开启新会话。', 'Use /clear to start a new session after switching providers.')
      : t('请求未被接收，详情见发送记录。', 'The request was not accepted. See Send Records for details.'), 'warning');
  };

  const attempt = composer.attempt;
  const unresolved = attempt?.phase === 'unconfirmed' && attempt.input.kind === 'primary' &&
    attempt.input.botId === botId && attempt.input.targetDeviceId === identity.targetDeviceId ? attempt : null;
  const submitted = unresolved?.input.kind === 'primary' ? unresolved.input : null;
  const requestId = submitted?.requestId ?? (!attempt && blocked ? pending?.requestId : undefined);
  const requestText = submitted?.text ?? pending?.text;
  const recoveredAttempt = useRef('');
  useEffect(() => {
    if (!unresolved || !submitted || recoveredAttempt.current === unresolved.id) return;
    recoveredAttempt.current = unresolved.id;
    onStarted(submitted.requestId, submitted.text, submitted.attachments, submitted.delivery, submitted.bodyParts);
    onUnconfirmed(submitted.requestId);
  }, [unresolved, submitted, onStarted, onUnconfirmed]);

  useReceiptRecovery(JSON.stringify([composer.key, identity.generation, requestId]), Boolean(composer.key && requestId),
    online && api.transportConnected, async current => {
      if (!requestId || !composer.key) return;
      const handle = unresolved && { key: composer.key, attemptId: unresolved.id };
      const matches = (item: PendingRecord) => item.kind === 'primary' && item.requestId === requestId &&
        item.botId === botId && item.targetDeviceId === identity.targetDeviceId && item.text === requestText;
      const id = unresolved?.pendingId ?? (pending?.requestId === requestId ? pending.pendingId : null);
      let record = id ? await api.pending(identity, 'pending_get', { id }) : null;
      if (!record) {
        let cursor: PendingCursor | null = null;
        for (let n = 0; n < 20 && current(); n++) {
          const page: PendingListPage = await api.pending(identity, 'pending_list', { options: { limit: 50, cursor } });
          record = page.items.find(matches) ?? null;
          if (record || !page.nextCursor) break;
          cursor = page.nextCursor;
        }
      }
      if (!current() || (record && !matches(record))) return;
      if (record?.state === 'sending' || record?.state === 'unconfirmed') {
        record = await api.pending(identity, 'pending_reconcile', { id: record.id });
        if (!current() || (record && !matches(record))) return;
      }
      if (record && (record.state === 'rejected' || record.state === 'pending')) {
        if (handle) {
          composer.setPending(handle, record.id);
          composer.finishSend(handle);
        }
        if (record.state === 'rejected') reportRejected(requestId, record.lastError?.code);
        else {
          // Release the optimistic UI only. The durable pending record is still available for an explicit send.
          onClearPending(requestId);
          setNotice(t('消息仍在待发送列表中，未自动发送。', 'Message remains in the pending queue. It was not sent automatically.'), 'info');
        }
        void refreshOutboxPending();
        return;
      }
      const receipt = record?.state === 'accepted' && record.receipt
        ? record.receipt as unknown as HostSubmission
        : await api.call(identity, 'getSubmission', { botId, requestId });
      if (!current() || !receipt || receipt.requestId !== requestId) return;
      if (handle) composer.finishSend(handle);
      localSubmission.current = null;
      onAccepted(receipt as HostSubmission);
    });

  // 命令先等后端成功，成功后才清空当前输入；失败/离线不宣称已保存，仅保留本会话当前输入框内容。
  const commandLocked = Boolean(commandBusy) || Boolean(slashBusy);
  const runCommand = async (command: SlashCommandName) => {
    if (sending.current || slashBusyRef.current || commandLocked || blocked || composer.attempt) return;
    if (!online || !api.transportConnected) {
      onOffline();
      return;
    }
    const textBefore = composerTextRef.current;
    const keyBefore = composerKeyRef.current;
    slashBusyRef.current = true;
    setSlashBusy(command);
    // 进度提示由 Host 的 clearNotice（status）统一展示；此处不重复写错误卡片。
    setNotice('');
    try {
      const applied = await onRunCommand(command);
      // 仅服务端确认成功且当前输入正是命令文本时清掉命令输入；保留无关输入、文件引用与图片附件。
      if (applied) {
        if (
          mountedRef.current &&
          composerKeyRef.current === keyBefore &&
          textBefore.trim() === command &&
          composerTextRef.current.trim() === command
        ) {
          composerSessionRef.current += 1;
          composer.editText('');
        }
        if (mountedRef.current) {
          setNotice('');
          if (command === '/clear') setStopError('');
        }
      }
    } catch (error) {
      if (mountedRef.current) setNotice(errorText(error));
    } finally {
      slashBusyRef.current = false;
      if (mountedRef.current) setSlashBusy(undefined);
    }
  };

  const slash = useSlashAutocomplete({
    text: effectiveText,
    disabled: Boolean(editingTurn) || Boolean(composer.attempt) || blocked || commandLocked || hasRemoteFileRefs,
    onText: text => composer.editText(text),
    onRun: command => void runCommand(command),
    onOpenModel,
    onOpenContext,
  });

  const waitingForReceipt =
    sendingNow ||
    blocked ||
    Boolean(composer.attempt && composer.attempt.phase !== 'not-sent');
  const isRemoteSending =
    waitingForReceipt ||
    Boolean(editSubmitting) ||
    pending?.phase === 'sending' ||
    Boolean(composer.attempt && (composer.attempt.phase === 'locked' || composer.attempt.phase === 'enqueued'));
  const hasRemotePastedTexts = !editingTurn && pastedTexts.length > 0;
  const hasRemoteDraft =
    Boolean(effectiveText.trim()) ||
    hasRemoteFileRefs ||
    effectiveAttachments.length > 0 ||
    hasRemotePastedTexts;
  const remoteComposerAction = resolveComposerActionKind({
    phase: activity.phase,
    online,
    isSending: isRemoteSending,
    isStopping: stopBusy,
    hasDraft: hasRemoteDraft,
    canStop,
  });
  const isStoppingPhase = remoteComposerAction === 'stopping';
  const isPreLlmPhase = remoteComposerAction === 'loading';
  const isLlmRunningPhase = remoteComposerAction === 'queue' || remoteComposerAction === 'stop';
  const canSteerRemote = canSteerBotActivity({
    activity,
    online: online && api.transportConnected,
    archived: false,
    isStopping: stopBusy || isStoppingPhase,
  });
  const steerPreviewActive =
    !coarsePointer &&
    !editingTurn &&
    canSteerRemote &&
    hasRemoteDraft &&
    !isPreLlmPhase &&
    !isStoppingPhase &&
    !waitingForReceipt &&
    !editSubmitting &&
    !imageUploading &&
    !commandLocked &&
    !blocked &&
    !composer.attempt;
  const steerModifierHeld = useModifierSteerPreview(steerPreviewActive);
  const steerModifierLabel = useMemo(() => getSteerModifierLabel(), []);
  const showRemoteComposerStop =
    !editSubmitting &&
    shouldShowComposerStop({
      phase: activity.phase,
      online,
      archived: false,
      isStopping: isStoppingPhase,
      canStop,
    });

  const send = async (delivery: TurnDeliveryMode = 'followUp') => {
    if (editingTurn) {
      onSubmitEditTurn?.();
      return;
    }
    if (isPreLlmPhase || isStoppingPhase || waitingForReceipt || sending.current || commandLocked || blocked || imageUploading) return;
    const hasChips = hasCenterFileRefs(composer.bodyParts);
    const trimmedParts = hasChips ? trimBodyParts(composer.bodyParts) : [];
    const trimmed = hasChips ? flattenBodyParts(trimmedParts) : composer.text.trim();
    const attachmentIds = composer.attachments.map((a) => a.id);
    const capturedPastedTexts = pastedTexts;
    const capturedQuote = activeQuote;
    if (!trimmed && !hasChips && attachmentIds.length === 0 && capturedPastedTexts.length === 0) return;
    const command = !hasChips ? parseSlashCommand(trimmed) : undefined;
    if (command && attachmentIds.length === 0 && capturedPastedTexts.length === 0) {
      await runCommand(command);
      return;
    }
    const uiCommand = !hasChips && attachmentIds.length === 0 && capturedPastedTexts.length === 0
      ? parseUiSlashCommand(trimmed)
      : undefined;
    if (uiCommand === '/model' && onOpenModel) {
      composer.editText('');
      onOpenModel();
      return;
    }
    if (uiCommand === '/context' && onOpenContext) {
      composer.editText('');
      onOpenContext();
      return;
    }
    if (!online || !api.transportConnected) {
      onOffline();
      return;
    }
    const frozenTaskContext = taskContext;
    const quotePrefix = formatQuoteReplyPrefix(capturedQuote);
    const prefix = `${frozenTaskContext?.prefix ?? ''}${quotePrefix}`;
    const filesSuffix = composer.files.length
      ? composer.files.map(file => `${t('[文件路径引用，未上传]', '[File path reference, not uploaded]')} ${file.path}`).join('\n')
      : '';
    let finalBodyParts: BodyPart[] | undefined;
    let text: string;
    if (hasChips) {
      let parts = prefix ? transformBodyPartsWithPrefix(prefix, trimmedParts) : trimmedParts;
      if (capturedPastedTexts.length > 0) {
        const pastedSerialized = serializeMessageWithTextAttachments('', capturedPastedTexts);
        if (pastedSerialized) {
          parts = appendTextToBodyParts(parts, pastedSerialized, '\n\n');
        }
      }
      if (filesSuffix) {
        parts = normalizeBodyParts([
          ...parts,
          { type: 'text', text: `${parts.length > 0 ? '\n' : ''}${filesSuffix}` },
        ]);
      } else {
        parts = normalizeBodyParts(parts);
      }
      finalBodyParts = parts;
      text = flattenBodyParts(parts);
    } else {
      const mergedDraft = serializeMessageWithTextAttachments(trimmed, capturedPastedTexts);
      const bodyText = prefix ? (mergedDraft ? `${prefix}${mergedDraft}` : prefix.trimEnd()) : mergedDraft;
      text = bodyText + (filesSuffix ? (bodyText ? '\n' : '') + filesSuffix : '');
    }
    composerSessionRef.current += 1;
    const started = composer.beginSend({
      kind: 'primary',
      targetDeviceId: identity.targetDeviceId,
      botId,
      requestId: uuid(),
      text,
      ...(finalBodyParts ? { bodyParts: finalBodyParts } : {}),
      ...(attachmentIds.length ? { attachments: attachmentIds } : {}),
      ...(delivery === 'steer' ? { delivery: 'steer' } : {}),
    });
    if (!started || started.attempt.input.kind !== 'primary') return;
    if (capturedPastedTexts.length > 0) {
      setPastedTexts([]);
      pastedTextCounterRef.current = 1;
    }
    if (capturedQuote) {
      onClearQuote?.();
    }
    const restoreExtraDraft = () => {
      if (mountedRef.current && capturedPastedTexts.length > 0) {
        setPastedTexts(prev => [...capturedPastedTexts, ...prev]);
      }
      if (capturedQuote) {
        onRestoreQuote?.(capturedQuote);
      }
    };
    sending.current = true;
    setSendingNow(true);
    const requestId = started.attempt.input.requestId;
    localSubmission.current = {
      requestId,
      key: started.handle.key,
      content: { text: composer.text, files: composer.files, attachments: composer.attachments, bodyParts: composer.bodyParts },
      ...(capturedPastedTexts.length > 0 ? { pastedTexts: capturedPastedTexts } : {}),
      ...(capturedQuote ? { quote: capturedQuote } : {}),
    };
    onStarted(requestId, text, started.attempt.input.attachments, started.attempt.input.delivery, finalBodyParts);
    onUserSend?.();
    setNotice('');
    try {
      await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      if (!onPersist(requestId)) {
        composer.markNotSent(started.handle, t('无法保存请求', 'Cannot save request'));
        composer.releaseIfNotSent(started.handle);
        localSubmission.current = null;
        restoreExtraDraft();
        onClearPending(requestId);
        if (mountedRef.current) setNotice(t('无法保存请求，未发送。', 'Cannot save request; not sent.'));
        return;
      }
      if (!api.transportConnected) {
        composer.markNotSent(started.handle, t('目标离线', 'Target offline'));
        composer.releaseIfNotSent(started.handle);
        localSubmission.current = null;
        restoreExtraDraft();
        onClearPending(requestId);
        onOffline();
        return;
      }
      let enqueuedPending;
      try {
        enqueuedPending = await api.pending(identity, 'pending_enqueue', { input: started.attempt.input });
      } catch (error) {
        const message = errorText(error);
        if ((error as { outcome?: string })?.outcome === 'not-sent') {
          composer.markNotSent(started.handle, message);
          composer.releaseIfNotSent(started.handle);
          localSubmission.current = null;
          restoreExtraDraft();
          onClearPending(requestId);
          if (mountedRef.current) setNotice(message);
        } else {
          composer.markUnconfirmed(started.handle);
          onUnconfirmed(requestId);
          if (mountedRef.current) setNotice('');
        }
        return;
      }
      composer.setPending(started.handle, enqueuedPending.id);
      onQueued(requestId, enqueuedPending.id);
      if (!api.transportConnected) {
        composer.markUnconfirmed(started.handle);
        onUnconfirmed(requestId);
        if (mountedRef.current) setNotice('');
        void refreshOutboxPending();
        return;
      }
      try {
        const sent = await api.pending(identity, 'pending_send', { id: enqueuedPending.id });
        if (sent.state === 'accepted') {
          localSubmission.current = null;
          composer.finishSend(started.handle);
          if (mountedRef.current) {
            mobileHaptic('tick');
            setNotice('');
          }
          if (sent.receipt) onAccepted(sent.receipt as unknown as HostSubmission);
          if (trimmed) onTaskMessageSent?.(trimmed, frozenTaskContext);
        } else if (sent.state === 'rejected') {
          composer.finishSend(started.handle);
          reportRejected(requestId, sent.lastError?.code);
        } else {
          composer.markUnconfirmed(started.handle);
          onUnconfirmed(requestId);
          if (mountedRef.current) setNotice('');
        }
      } catch {
        composer.markUnconfirmed(started.handle);
        onUnconfirmed(requestId);
        if (mountedRef.current) setNotice('');
      }
      void refreshOutboxPending();
    } finally {
      sending.current = false;
      if (mountedRef.current) setSendingNow(false);
    }
  };

  const dockActionsRef = useRef({
    composer,
    recallRemoteQueuedItem,
    recallAllRemoteQueued,
    steerRemoteQueuedItem,
  });
  dockActionsRef.current = {
    composer,
    recallRemoteQueuedItem,
    recallAllRemoteQueued,
    steerRemoteQueuedItem,
  };

  const hasComposerAttempt = Boolean(composer.attempt);
  const isEditing = Boolean(editingTurn);

  const remoteDockItems = useMemo<ConditionDockItem[]>(() => {
    const items: ConditionDockItem[] = [];

    if (!isEditing && queuedStripItems.length > 0) {
      items.push({
        id: 'remote-queue',
        priority: 30,
        tone: 'neutral',
        label: t('排队消息', 'Queue'),
        badge: queuedStripItems.length,
        defaultExpanded: true,
        render: () => (
          <PendingQueueStrip
            items={queuedStripItems}
            disabled={queueBusy || stopBusy}
            canSteer={canSteerRemote}
            onRecall={item => void dockActionsRef.current.recallRemoteQueuedItem(item, true)}
            onRecallAll={() => void dockActionsRef.current.recallAllRemoteQueued()}
            onDiscard={item => void dockActionsRef.current.recallRemoteQueuedItem(item, false)}
            onSteer={canSteerRemote ? (item => void dockActionsRef.current.steerRemoteQueuedItem(item)) : undefined}
            tr={t}
          />
        ),
      });
    }

    if (!isEditing && composer.files.length > 0) {
      items.push({
        id: 'remote-files',
        priority: 20,
        tone: 'neutral',
        label: t('引用文件', 'Files'),
        badge: composer.files.length,
        defaultExpanded: true,
        render: () => (
          <div className="grok-composer-files-row remote-composer-files-row">
            {composer.files.map((file, index) => (
              <span key={`${file.path}:${index}`} className="grok-model-quick-chip active remote-file-chip">
                <span className="remote-file-chip-name">{file.name}</span>
                <button
                  type="button"
                  className="remote-file-chip-remove"
                  disabled={hasComposerAttempt || blocked}
                  onClick={() => dockActionsRef.current.composer.removeFile(index)}
                  aria-label={t(`移除文件 ${file.name}`, `Remove file ${file.name}`)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        ),
      });
    }

    return items;
  }, [
    hasComposerAttempt,
    isEditing,
    queuedStripItems,
    queueBusy,
    stopBusy,
    canSteerRemote,
    composer.files,
    blocked,
    t,
  ]);

  useEffect(() => {
    if (!onDockItemsChange) return;
    onDockItemsChange(remoteDockItems);
  }, [onDockItemsChange, remoteDockItems]);

  useEffect(() => {
    if (!onDockItemsChange) return;
    return () => {
      onDockItemsChange([]);
    };
  }, [onDockItemsChange]);

  const standaloneDock = !onDockItemsChange && remoteDockItems.length > 0 ? (
    <ConditionDock items={remoteDockItems} className="remote-condition-dock" />
  ) : null;

  const voiceOnlyMessage = t('语音输入仅支持本机 Bot', 'Voice input is only available for local Bots');

  return (
    <>
      {standaloneDock
        ? floatingDockContainer
          ? createPortal(standaloneDock, floatingDockContainer)
          : (
              <div className="remote-composer-inline-dock">
                {standaloneDock}
              </div>
            )
        : null}

      <ComposerSlashPopover
        open={slash.open}
        query={effectiveText}
        listboxId={slash.listboxId}
        matches={slash.matches}
        activeIndex={slash.activeIndex}
        optionProps={slash.optionProps}
        anchorRef={composerRowRef}
      />

      {!hideInlineEditBanner ? (
        <SmoothExpand open={Boolean(editingTurn)}>
          {editingTurn || editBannerMounted ? (
            <ComposerEditBanner
              disabled={!editingTurn || Boolean(editSubmitting)}
              onCancel={() => onCancelEditTurn?.()}
              tr={t}
            />
          ) : null}
        </SmoothExpand>
      ) : null}

      <SmoothExpand open={uploadItems.length > 0}>
        {uploadItems.length > 0 ? (
          <div style={{ marginBottom: 6 }}>
            <UploadProgressStrip
              items={uploadItems}
              onCancel={
                filesTransport?.cancelUpload
                  ? taskId => void filesTransport.cancelUpload!(taskId).catch(() => {})
                  : undefined
              }
              onDismiss={taskId => setUploadItems(prev => prev.filter(item => item.taskId !== taskId))}
            />
          </div>
        ) : null}
      </SmoothExpand>

      <SmoothExpand open={hasRemotePastedTexts}>
        {hasRemotePastedTexts ? (
          <TextAttachmentPills
            attachments={pastedTexts}
            disabled={Boolean(composer.attempt) || blocked || commandLocked || Boolean(editSubmitting)}
            onRemove={id => setPastedTexts(prev => prev.filter(item => item.id !== id))}
          />
        ) : null}
      </SmoothExpand>

      <SmoothExpand open={effectiveAttachments.length > 0}>
        {effectiveAttachments.length > 0 ? (
          <div className="attachments" role="group" aria-label={t('附件', 'Attachments')}>
            {effectiveAttachments.map((att, index) => (
              <ImageAttachmentThumb
                key={att.id}
                attachment={att}
                fetcher={remoteFetcher}
                disabled={Boolean(composer.attempt) || blocked || commandLocked || Boolean(editSubmitting)}
                onRemove={() => {
                  if (editingTurn) {
                    onChangeEditTurn?.({ attachments: editingTurn.attachments.filter((_, i) => i !== index) });
                  } else {
                    composer.removeAttachment(index);
                  }
                }}
                t={t}
              />
            ))}
          </div>
        ) : null}
      </SmoothExpand>

      <div ref={composerRowRef} className="grok-composer-row">
        <ComposerPlusMenu
          open={composerMenuOpen}
          onOpenChange={next => {
            if (next !== composerMenuOpen) onToggleComposerMenu();
          }}
          inTauriUi={inTauriUi}
          imageDisabled={
            effectiveAttachments.length >= IMAGE_MAX_COUNT ||
            imageUploading ||
            Boolean(composer.attempt) ||
            blocked ||
            commandLocked ||
            Boolean(editSubmitting)
          }
          onPickPhotos={() => pickRemoteImages('photos')}
          onPickCamera={() => pickRemoteImages('camera')}
          clearDisabled={Boolean(editingTurn)}
          onRequestClear={() => setClearConfirmOpen(true)}
        />

        <div className={`grok-composer-pill${editingTurn ? ' is-editing' : ''}`}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <FileMentionEditor
              editorRef={editorRef}
              valueParts={effectiveBodyParts}
              onChange={(nextParts, plainText) => {
                if (editingTurn) {
                  onChangeEditTurn?.({
                    text: plainText,
                    bodyParts: hasCenterFileRefs(nextParts) ? nextParts : undefined,
                  });
                } else {
                  composer.editBodyParts(nextParts);
                }
              }}
              transport={filesTransport}
              disabled={Boolean(composer.attempt) || blocked || commandLocked || Boolean(editSubmitting)}
              placeholder={
                editingTurn
                  ? t('修改消息内容…', 'Edit message…')
                  : botRole.length > 8
                    ? t('发消息…', 'Message…')
                    : t(`向 ${botRole} 发消息…`, `Message ${botRole}…`)
              }
              slashActive={slash.open}
              submitOnEnter={!coarsePointer}
              onSubmit={() => {
                if (editingTurn) onSubmitEditTurn?.();
                else if (!isPreLlmPhase && !isStoppingPhase) void send('followUp');
              }}
              onPickUpload={filesTransport?.pickAndUpload ? () => void handlePickCenterFiles() : undefined}
              onClickFile={onPreviewFile}
              onPasteImages={files => pickRemoteImages('photos', files)}
              onPaste={e => {
                if (editingTurn || Boolean(composer.attempt) || blocked || commandLocked || Boolean(editSubmitting)) return;
                const items = e.clipboardData?.items;
                if (items && Array.from(items).some(item => item.type.startsWith('image/'))) return;
                const plain = e.clipboardData?.getData('text/plain') ?? '';
                if (!plain || !shouldConvertPasteToTextPill(plain)) return;
                e.preventDefault();
                const nextIdx = pastedTextCounterRef.current++;
                setPastedTexts(prev => [...prev, createPastedTextAttachment(plain, nextIdx)]);
              }}
              ariaLabel={t('消息', 'Message')}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape' && editingTurn && !editSubmitting) {
                  e.preventDefault();
                  onCancelEditTurn?.();
                  return;
                }
                if (e.altKey && e.key === 'ArrowUp' && !editingTurn && queuedStripItems.length > 0 && !queueBusy) {
                  e.preventDefault();
                  void recallRemoteQueuedItem(queuedStripItems[queuedStripItems.length - 1], true);
                  return;
                }
                if (slash.onKeyDown(e)) return;
                if (e.key === 'Escape' && !editingTurn && activeQuote) {
                  e.preventDefault();
                  onClearQuote?.();
                  return;
                }
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  if (editingTurn) onSubmitEditTurn?.();
                  else if (!isPreLlmPhase && !isStoppingPhase) void send(canSteerRemote ? 'steer' : 'followUp');
                }
              }}
            />
          </div>

          {filesTransport?.pickAndUpload ? (
            <button
              type="button"
              className="grok-composer-mic-inline"
              aria-label={t('上传中心文件', 'Upload file to Center')}
              title={coarsePointer ? undefined : t('上传中心文件', 'Upload file to Center')}
              disabled={fileUploading || Boolean(composer.attempt) || blocked || commandLocked || Boolean(editSubmitting)}
              onClick={() => void handlePickCenterFiles()}
            >
              <Paperclip size={18} aria-hidden="true" />
            </button>
          ) : null}

          {!editingTurn && !hasRemoteDraft && !showRemoteComposerStop && !isStoppingPhase && (
            <button
              type="button"
              className="grok-composer-mic-inline is-unsupported"
              aria-disabled="true"
              aria-label={voiceOnlyMessage}
              title={coarsePointer ? undefined : voiceOnlyMessage}
              onClick={() =>
                notify({
                  id: unsupportedNoticeId,
                  tone: 'warning',
                  title: voiceOnlyMessage,
                  durationMs: 3000,
                })
              }
            >
              <Mic size={19} aria-hidden="true" />
            </button>
          )}

          <div className="grok-composer-actions">
            {editingTurn && onCancelEditTurn ? (
              <button
                type="button"
                className="grok-composer-edit-cancel-btn"
                aria-label={t('取消编辑 (Esc)', 'Cancel editing (Esc)')}
                title={t('取消编辑 (Esc)', 'Cancel editing (Esc)')}
                disabled={Boolean(editSubmitting)}
                onClick={onCancelEditTurn}
              >
                <X size={15} aria-hidden="true" />
              </button>
            ) : null}
            {isStoppingPhase ? (
              <button
                type="button"
                className="grok-composer-action-pill stop"
                aria-label={t('正在停止…', 'Stopping…')}
                disabled
              >
                <RefreshCw size={14} className="grok-spin" />
              </button>
            ) : (
              <>
                {!(isPreLlmPhase || waitingForReceipt || editSubmitting) && hasRemoteDraft ? (
                  <>
                    {!editingTurn && canSteerRemote ? (
                      <button
                        type="button"
                        className={`grok-composer-steer-btn${steerModifierHeld ? ' is-steer-preview' : ''}`}
                        data-steer-preview={steerModifierHeld ? 'true' : undefined}
                        aria-label={t('打断并立即发送', 'Interrupt & send immediately')}
                        title={coarsePointer ? undefined : t(`打断并立即发送 (${steerModifierLabel}+Enter)`, `Interrupt & send immediately (${steerModifierLabel}+Enter)`)}
                        disabled={waitingForReceipt || imageUploading || Boolean(composer.attempt) || blocked || commandLocked}
                        onClick={() => void send('steer')}
                      >
                        <Zap size={16} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="grok-composer-action-pill send"
                      disabled={waitingForReceipt || Boolean(editSubmitting) || (!effectiveText.trim() && !hasRemoteFileRefs && effectiveAttachments.length === 0 && !hasRemotePastedTexts) || imageUploading || (!editingTurn && (Boolean(composer.attempt) || blocked)) || commandLocked}
                      onClick={() => void send('followUp')}
                      aria-label={editingTurn ? t('保存并重发', 'Save & resend') : isLlmRunningPhase ? t('排队发送', 'Queue message') : t('发送', 'Send')}
                    >
                      <SendButtonIcon busy={false} />
                    </button>
                  </>
                ) : null}
                {showRemoteComposerStop ? (
                  <button
                    type="button"
                    className="grok-composer-action-pill stop"
                    aria-label={t('停止此 Bot', 'Stop this bot')}
                    onClick={() => void runAbort()}
                  >
                    <Square size={15} />
                  </button>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={clearConfirmOpen}
        title={t('清空对话历史', 'Clear Conversation History')}
        description={t('确定要清空当前对话记录并重置上下文吗？此操作不可撤销。',
          'Clear the current conversation history and reset context? This cannot be undone.')}
        danger
        onCancel={() => setClearConfirmOpen(false)}
        onConfirm={() => {
          mobileHaptic('confirm');
          setClearConfirmOpen(false);
          void runCommand('/clear');
        }}
      />
    </>
  );
}
