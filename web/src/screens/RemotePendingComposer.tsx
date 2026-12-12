import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ListPlus, MicOff, Paperclip, RefreshCw, Square, X, Zap } from 'lucide-react';
import type { BodyPart, CenterFileRecord, CenterFileRefPart } from '../../../center-contract/index.js';
import {
  BotHost,
  type HostSubmission,
  type QueuedTurnItem,
  type TurnDeliveryMode,
} from '../native';
import { mobileHaptic } from '../native/tauri-host';
import { useReceiptRecovery } from '../useReceiptRecovery';
import { sameBrokerTarget } from '../connection/identity.ts';
import { composerReceiptIdentityCurrent, readComposerReceipt, sameComposerInput } from '../connection/composerReceipt.ts';
import { useChatComposer } from '../../../desktop/web/src/chatComposer';
import { settleComposerAttempt } from '../../../desktop/web/src/chatComposerDelivery';
import type { DesktopIdentity, DesktopPanelApi } from '../connection/types.ts';
import type {
  ImageAttachment,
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
  type CenterFileUploadProgress,
  type CenterFilesTransport,
  type FileMentionEditorHandle,
} from '../center-files';
import {
  canSteerBotActivity,
  resolveComposerActionKind,
  type BotActivity,
} from '../botActivity';
import {
  mergeQueuedStripItems,
  type UnifiedQueuedStripItem,
} from '../composerFlowControl';
import { canDispatchPrimaryChatSlash, formatQuoteReplyPrefix, preparePrimaryChatSend } from '../composer-enhancements/primaryChatSend';
import { isQueueRecallEditorCurrent, listPendingForRecall, recallQueuedSnapshot, type CaptureRemoteQueueEditor, type QueueRecallMode } from '../queuedRecall';
import { ComposerEditBanner, PendingQueueStrip, type QuoteReplyItem } from '../ComposerFlowStrips';
import {
  TextAttachmentPills,
  createPastedTextAttachment,
  getSteerModifierLabel,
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
  type ChatPendingEntry,
  type RemoteTaskContext,
} from './types';

export interface RemotePendingComposerProps {
  api: DesktopPanelApi;
  identity: DesktopIdentity;
  botId: string;
  botRole: string;
  composerOptions?: ReactNode;
  editorSession: number;
  queueEditorRef: RefObject<CaptureRemoteQueueEditor | null>;
  activity: BotActivity;
  turnAdmission?: { requestId: string; phase: string } | null;
  liveQueuedItems?: readonly QueuedTurnItem[];
  editingTurn?: ActiveEditingTurn | null;
  canSubmitEdit: boolean;
  editSubmitting?: boolean;
  onChangeEditTurn?: (patch: Partial<Pick<ActiveEditingTurn, 'text' | 'bodyParts' | 'attachments'>>) => void;
  onCancelEditTurn?: () => void;
  onSubmitEditTurn?: () => void;
  /** 统一活动状态允许停止（排队/准备/运行/让位/失败受理）。 */
  canStop?: boolean;
  showComposerStop: boolean;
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
  onRequestStop(stop: () => void): void;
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
  readRecoveryEntry(): ChatPendingEntry | undefined;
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
  composerOptions,
  editorSession,
  queueEditorRef,
  activity,
  turnAdmission = null,
  liveQueuedItems,
  editingTurn = null,
  canSubmitEdit,
  editSubmitting = false,
  onChangeEditTurn,
  onCancelEditTurn,
  onSubmitEditTurn,
  canStop = false,
  showComposerStop,
  stopping = false,
  online,
  onOffline,
  composerMenuOpen,
  onToggleComposerMenu,
  onRunCommand,
  commandBusy,
  onAbort,
  onRequestStop,
  onAccepted,
  onStarted,
  onPersist,
  onQueued,
  pending,
  readRecoveryEntry,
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
  const outboxOwner = useMemo(() => ({}), [api, botId, identity.profileId, identity.kind, identity.generation, identity.targetDeviceId]);
  const [outboxPage, setOutboxPage] = useState<{ owner: object; records: PendingRecord[] }>();
  const outboxPendingItems = outboxPage?.owner === outboxOwner ? outboxPage.records : null;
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
  const draftSessionRef = useRef(0);
  const outboxFetchSeqRef = useRef(0);
  const [uploadItems, setUploadItems] = useState<CenterFileUploadProgress[]>([]);
  const [fileUploading, setFileUploading] = useState(false);
  const [pastedTexts, setPastedTexts] = useState<PastedTextAttachment[]>([]);
  const pastedTextCounterRef = useRef(1);
  const activeQuoteRef = useRef(activeQuote);
  activeQuoteRef.current = activeQuote;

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

  useLayoutEffect(() => {
    draftSessionRef.current += 1;
  }, [
    editorSession,
    api,
    botId,
    identity.profileId,
    identity.targetDeviceId,
    identity.generation,
    composer.key,
  ]);

  useLayoutEffect(() => {
    composerSessionRef.current += 1;
  }, [
    editorSession,
    api,
    botId,
    identity.profileId,
    identity.targetDeviceId,
    identity.generation,
    composer.key,
    editingTurn?.botKey,
    editingTurn?.scopeKey,
    editingTurn?.entryId,
  ]);

  function captureQueueEditor(ownerCurrent = () => true, mode: QueueRecallMode = 'manual') {
    const session = mode === 'manual' ? composerSessionRef : draftSessionRef;
    const seq = session.current;
    return composer.captureQueueRecall(() => isQueueRecallEditorCurrent(
      mode,
      () => mountedRef.current && session.current === seq && ownerCurrent(),
      () => Boolean(editingTurnRef.current),
    ));
  }
  useLayoutEffect(() => {
    queueEditorRef.current = (owner, current, mode = 'manual') => owner.api === api && owner.botId === botId && sameBrokerTarget(owner.identity, identity)
      ? captureQueueEditor(current, mode) : null;
    return () => { queueEditorRef.current = null; };
  });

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
        : formatQuoteReplyPrefix(pendingQuote.text);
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
      const { records } = await listPendingForRecall({ api, identity, botId });
      if (!mountedRef.current || outboxFetchSeqRef.current !== seq) return;
      setOutboxPage({ owner: outboxOwner, records });
    } catch {
      // Ignore local outbox read errors
    }
  }, [api, identity, botId, outboxOwner]);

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
    const session = draftSessionRef.current;
    setNotice('');
    setStopError('');
    try {
      await onAbort();
    } catch (error) {
      if (mountedRef.current && draftSessionRef.current === session) setStopError(errorText(error));
    } finally {
      if (mountedRef.current && draftSessionRef.current === session) void refreshOutboxPending();
    }
  };

  const recallRemoteQueuedItems = async (items: readonly UnifiedQueuedStripItem[], restore = true) => {
    if (queueBusy || stopBusy) return;
    if (restore && (composer.attempt || blocked)) {
      setNotice(t('请等发送结果确认后再撤回排队消息。', 'Wait for the send result before recalling queued messages.'), 'warning');
      return;
    }
    const editor = captureQueueEditor();
    if (!editor.current()) return;
    setQueueBusy(true);
    setNotice('');
    try {
      const target = { editor, botId, outbox: { api, identity, botId }, fetchAttachment: remoteFetcher, onConfirmed: onClearPending, t };
      const confirmed = await recallQueuedSnapshot(target, items, requestId => {
        if (!online || !api.transportConnected) throw new Error(t('目标设备离线。', 'Target offline.'));
        return api.call(identity, 'withdrawQueued', { botId, requestId });
      }, restore);
      if (restore && confirmed.length && editor.current()) editorRef.current?.focus();
    } catch (error) {
      if (editor.current()) setNotice(errorText(error));
    } finally {
      if (editor.current()) void refreshOutboxPending();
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

  const reportRejected = (requestId: string, errorCode?: string, showNotice = true) => {
    onClearPending(requestId);
    if (!showNotice || !mountedRef.current) return;
    setNotice(errorCode === 'AGY_HISTORY_CHANGED'
      ? t('跨服务商切换模型后无法继续原对话，请先输入 /clear 开启新会话。', 'Use /clear to start a new session after switching providers.')
      : t('请求未被接收，详情见发送记录。', 'The request was not accepted. See Send Records for details.'), 'warning');
  };

  const attempt = composer.attempt;
  const unresolved = attempt?.phase === 'unconfirmed' && attempt.input.kind === 'primary' &&
    attempt.input.botId === botId && attempt.input.targetDeviceId === identity.targetDeviceId ? attempt : null;
  const submitted = unresolved?.input.kind === 'primary' ? unresolved.input : null;
  const ownerKey = `remote:${identity.profileId}:${identity.targetDeviceId}:${botId}`;
  const cold = !attempt && blocked && pending?.botKey === ownerKey ? pending : undefined;
  const requestId = submitted?.requestId ?? cold?.requestId;
  const recoveredAttempt = useRef('');
  useEffect(() => {
    if (!unresolved || !submitted || recoveredAttempt.current === unresolved.id ||
        (pending && (pending.requestId !== submitted.requestId || pending.botKey !== ownerKey || pending.phase === 'accepted'))) return;
    recoveredAttempt.current = unresolved.id;
    if (!pending) onStarted(submitted.requestId, submitted.text, submitted.attachments, submitted.delivery, submitted.bodyParts);
    if (pending?.phase !== 'recovering') onUnconfirmed(submitted.requestId);
  }, [unresolved, submitted, pending, ownerKey, onStarted, onUnconfirmed]);

  useReceiptRecovery(JSON.stringify([composer.key, identity.generation, pending?.scopeKey, requestId]), Boolean(composer.key && requestId),
    online && api.transportConnected, async active => {
      if (!requestId || !composer.key || !pending || pending.botKey !== ownerKey || pending.requestId !== requestId) return;
      const entry = readRecoveryEntry();
      if (!entry || entry.pending !== pending) return;
      const input = { kind: 'primary' as const, targetDeviceId: identity.targetDeviceId, botId, requestId, text: pending.text,
        bodyParts: pending.bodyParts, attachments: pending.attachments, delivery: pending.delivery };
      if (submitted && !sameComposerInput(input, submitted)) return;
      const sameView = () => mountedRef.current && composerKeyRef.current === composer.key && readRecoveryEntry() === entry &&
        !sending.current && composerReceiptIdentityCurrent(api, identity);
      const current = () => active() && sameView();
      const outcome = unresolved
        ? await composer.reconcile({ key: composer.key, attemptId: unresolved.id }, { current, silent: true, pendingId: pending.pendingId, knownReceipt: entry.receipt })
        : await readComposerReceipt(api, identity, input, pending.pendingId ?? null, () => !composerAttemptRef.current && current(), entry.receipt);
      // Finishing the hot handle can itself stop the poll; the parent entry still fences its UI effects.
      if (!sameView() || (!unresolved && (!active() || composerAttemptRef.current))) return;
      if (outcome.action !== 'finished') {
        if (outcome.recordId && !pending.pendingId) onQueued(requestId, outcome.recordId);
        return;
      }
      if (outcome.disposition === 'rejected') reportRejected(requestId, outcome.errorCode ?? undefined);
      else if (outcome.receipt) {
        if (outcome.receipt !== entry.receipt) onAccepted(outcome.receipt);
      } else {
        onClearPending(requestId);
        if (outcome.disposition === 'queued') {
          setNotice(t('消息仍在待发送列表中，未自动发送。', 'Message remains in the pending queue. It was not sent automatically.'), 'info');
        }
      }
      void refreshOutboxPending();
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
          draftSessionRef.current += 1;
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

  const primaryDraft = {
    text: composer.text,
    bodyParts: composer.bodyParts,
    attachments: composer.attachments,
    pastedTexts,
    quoteText: activeQuote?.text,
    taskPrefix: taskContext?.prefix,
    filePathLines: composer.files.map(file => `${t('[文件路径引用，未上传]', '[File path reference, not uploaded]')} ${file.path}`),
  };
  const slash = useSlashAutocomplete({
    text: effectiveText,
    allowTypedCommands: canDispatchPrimaryChatSlash(primaryDraft),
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
  const editReady = canSubmitEdit && online && api.transportConnected && !editSubmitting && !waitingForReceipt &&
    !composer.attempt && !commandLocked && !imageUploading && !fileUploading;
  const send = async (delivery: TurnDeliveryMode = 'followUp') => {
    if (editingTurn) {
      if (editReady && !sending.current) onSubmitEditTurn?.();
      return;
    }
    if (isPreLlmPhase || isStoppingPhase || waitingForReceipt || sending.current || commandLocked || blocked || imageUploading) return;
    const prepared = preparePrimaryChatSend(primaryDraft, {
      includeModel: Boolean(onOpenModel), includeContext: Boolean(onOpenContext),
    });
    if (!prepared) return;
    if (prepared.kind === 'command') {
      await runCommand(prepared.command);
      return;
    }
    if (prepared.kind === 'shortcut') {
      composer.editText('');
      if (prepared.command === '/model') onOpenModel?.();
      else onOpenContext?.();
      return;
    }
    if (!online || !api.transportConnected) {
      onOffline();
      return;
    }
    if (!composerReceiptIdentityCurrent(api, identity)) return;
    const { rawText: trimmed, payload } = prepared;
    const capturedPastedTexts = pastedTexts;
    const capturedQuote = activeQuote;
    const frozenTaskContext = taskContext;
    composerSessionRef.current += 1;
    draftSessionRef.current += 1;
    const started = composer.beginSend({
      kind: 'primary',
      targetDeviceId: identity.targetDeviceId,
      botId,
      requestId: uuid(),
      ...payload,
      ...(delivery === 'steer' ? { delivery: 'steer' } : {}),
    }, action => {
      if (capturedPastedTexts.length) {
        setPastedTexts(prev => {
          const rest = prev.filter(item => !capturedPastedTexts.includes(item));
          return action === 'restore' ? [...capturedPastedTexts, ...rest] : rest;
        });
      }
      if (capturedQuote) {
        if (action === 'consume' && activeQuoteRef.current === capturedQuote) onClearQuote?.();
        if (action === 'restore' && (!activeQuoteRef.current || activeQuoteRef.current === capturedQuote)) onRestoreQuote?.(capturedQuote);
      }
    });
    if (!started || started.attempt.input.kind !== 'primary') return;
    const input = started.attempt.input;
    const { requestId } = input;
    const current = () => mountedRef.current && composerKeyRef.current === started.key && composerReceiptIdentityCurrent(api, identity);
    sending.current = true;
    setSendingNow(true);
    setNotice('');
    try {
      const result = await settleComposerAttempt(api, identity, composer, started, ({ id }) => onQueued(requestId, id), current, async () => {
        onStarted(requestId, input.text, input.attachments, input.delivery, input.bodyParts);
        onUserSend?.();
        await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        if (!current() || !composer.hasAttempt(started.handle)) throw new Error(t('连接或输入框已切换，未发送。', 'Connection or editor changed; not sent.'));
        if (!onPersist(requestId)) throw new Error(t('无法保存请求，未发送。', 'Cannot save request; not sent.'));
        if (!api.transportConnected) {
          onOffline();
          throw new Error(t('目标离线，未发送。', 'Target offline; not sent.'));
        }
      });
      // Ledger callbacks are scoped by the original requestId; transient UI belongs only to its source editor.
      if (result.kind === 'superseded') return;
      if (result.kind === 'not-sent') {
        onClearPending(requestId);
        if (current()) setNotice(errorText(result.error));
      } else if (result.kind === 'queued') {
        onClearPending(requestId);
        if (current()) setNotice(t('消息仍在待发送列表中，请显式发送。', 'Message remains in the pending queue. Send it explicitly.'), 'info');
      } else if (result.kind === 'rejected') {
        reportRejected(requestId, result.record.lastError?.code, current());
      } else if (result.kind === 'accepted') {
        if (result.receipt && composerReceiptIdentityCurrent(api, identity)) {
          try { onAccepted(result.receipt); }
          catch (error) { api.reportError(error); }
        } else onClearPending(requestId);
        if (current()) mobileHaptic('tick');
        if (result.receipt && current() && trimmed) onTaskMessageSent?.(trimmed, frozenTaskContext);
      } else {
        onUnconfirmed(requestId);
      }
    } catch (error) {
      if (current()) setNotice(errorText(error));
    } finally {
      sending.current = false;
      if (mountedRef.current) setSendingNow(false);
      if (current()) void refreshOutboxPending();
    }
  };

  const dockActionsRef = useRef({
    composer,
    outboxOwner,
    editorSession,
    recallRemoteQueuedItems,
    steerRemoteQueuedItem,
  });
  dockActionsRef.current = {
    composer,
    outboxOwner,
    editorSession,
    recallRemoteQueuedItems,
    steerRemoteQueuedItem,
  };

  const hasComposerAttempt = Boolean(composer.attempt);
  const isEditing = Boolean(editingTurn);

  const remoteDockItems = useMemo<ConditionDockItem[]>(() => {
    const items: ConditionDockItem[] = [];

    if (!isEditing && queuedStripItems.length > 0) {
      const recall = (snapshot: readonly UnifiedQueuedStripItem[], restore = true) => {
        const actions = dockActionsRef.current;
        if (actions.outboxOwner === outboxOwner && actions.editorSession === editorSession) void actions.recallRemoteQueuedItems(snapshot, restore);
      };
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
            onRecall={item => recall([item])}
            onRecallAll={snapshot => recall(snapshot)}
            onDiscard={item => recall([item], false)}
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
    outboxOwner,
    editorSession,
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

  const sendLabel = editingTurn ? t('保存并重发', 'Save & resend')
    : isLlmRunningPhase ? t('排队发送', 'Queue message') : t('发送', 'Send');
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

      <div className="grok-composer-previews">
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

      </div>
      <div ref={composerRowRef} className={`grok-composer-row${editingTurn ? ' is-editing' : ''}`}>
        <div className="grok-composer-pill">
          <div className="grok-composer-editor">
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
              disabled={Boolean(editSubmitting) || commandLocked || (!editingTurn && (Boolean(composer.attempt) || blocked))}
              placeholder={
                editingTurn
                  ? t('修改消息内容…', 'Edit message…')
                  : botRole.length > 8
                    ? t('发消息…', 'Message…')
                    : t(`向 ${botRole} 发消息…`, `Message ${botRole}…`)
              }
              slashActive={slash.open}
              submitOnEnter={!coarsePointer}
              onSubmit={() => void send('followUp')}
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
                  void recallRemoteQueuedItems([queuedStripItems[queuedStripItems.length - 1]]);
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
                  void send(canSteerRemote ? 'steer' : 'followUp');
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

        </div>
        <div className="grok-composer-toolbar">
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
          {composerOptions}
          {!editingTurn && !hasRemoteDraft && !showComposerStop && !isStoppingPhase && (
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
              <MicOff size={19} aria-hidden="true" />
            </button>
          )}

          <div className="grok-composer-actions">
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
                      disabled={(Boolean(editingTurn) && !editReady) || waitingForReceipt || Boolean(editSubmitting) || (!effectiveText.trim() && !hasRemoteFileRefs && effectiveAttachments.length === 0 && !hasRemotePastedTexts) || imageUploading || (!editingTurn && (Boolean(composer.attempt) || blocked)) || commandLocked}
                      onClick={() => void send('followUp')}
                      aria-label={sendLabel}
                      title={coarsePointer ? undefined : `${sendLabel} (Enter)`}
                      aria-busy={imageUploading || undefined}
                    >
                      {!editingTurn && isLlmRunningPhase && !imageUploading
                        ? <ListPlus size={20} aria-hidden="true" />
                        : <SendButtonIcon busy={imageUploading} size={20} />}
                    </button>
                  </>
                ) : null}
                {showComposerStop ? (
                  <button
                    type="button"
                    className="grok-composer-action-pill stop"
                    aria-label={t('停止此 Bot', 'Stop this bot')}
                    onClick={() => onRequestStop(runAbort)}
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
