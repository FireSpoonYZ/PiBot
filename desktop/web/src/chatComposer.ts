import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  BodyPart,
  DesktopDraftFileRef,
  DesktopIdentity,
  DesktopViewApi,
} from './types';
import type {
  ImageAttachment,
  PendingEnqueueInput,
  PrimarySubmission,
} from '../../../host-core/index.js';
import { composerReceiptIdentityCurrent, keepComposerReceipt, readComposerReceipt, type ReconcileOutcome } from '../../../web/src/connection/composerReceipt.ts';
export type { ReconcileOutcome } from '../../../web/src/connection/composerReceipt.ts';
import { sameBrokerTarget } from '../../../web/src/connection/identity.ts';
import type { QuoteReplyItem } from '../../../web/src/ComposerFlowStrips';
import { createPastedTextAttachment, type PastedTextAttachment } from '../../../web/src/composer-enhancements/textAttachmentHelpers.ts';
import { mergeRecalledParts, type QueueRecallEditor } from '../../../web/src/queuedRecall.ts';
import {
  IMAGE_MAX_COUNT,
  dedupeAttachmentMetas,
} from '../../../web/src/composerFlowControl.ts';
import {
  bodyPartsEqual,
  compactComposerParts,
  extractCenterFileRefs,
  flattenBodyParts,
} from '../../../web/src/center-files/bodyParts.ts';

export interface ChatComposerTarget {
  kind: 'primary' | 'room';
  id: string;
  /** 主聊目录尚未给出会话 ID 时不跨挂载恢复；群聊由 scopeId 标识。 */
  conversationId?: string | null;
}

export type ChatComposerAttemptPhase =
  | 'locked'
  | 'enqueued'
  | 'not-sent'
  | 'unconfirmed';

/** 一次发送 attempt：冻结完整 input/owner、提交快照与已知 pending.id（仅真正在途/未确认跨挂载保留）。 */
export interface ChatComposerAttempt {
  /** attemptId（本会话本地锁标识，非业务 ID）。 */
  id: string;
  /** 冻结身份副本：对账/队列查询使用，避免断开或切换后丢失原请求定位。 */
  owner: DesktopIdentity;
  kind: 'primary' | 'room';
  phase: ChatComposerAttemptPhase;
  /** 冻结完整 PendingEnqueueInput：target/bot 或 scope/replyTo/实际发送文本。 */
  input: PendingEnqueueInput;
  pendingId: string | null;
  error: string | null;
}

/** 固定 handle：后续所有 attempt 操作按 handle 定位并核对 attemptId。 */
export interface ChatComposerHandle {
  key: string;
  attemptId: string;
}

export type ReconcileAction = ReconcileOutcome['action'];

export interface ChatComposerState {
  /** 当前身份/会话键（非持久化键），切换身份或目标时立即更换以隔离迟到异步回调。 */
  key: string | null;
  /** Same trusted owner: retain the DOM selection and IME, never reuse this key for async work. */
  editorKey: string | null;
  text: string;
  bodyParts: BodyPart[];
  files: DesktopDraftFileRef[];
  attachments: ImageAttachment[];
  pastedTexts: PastedTextAttachment[];
  addPastedText(content: string): void;
  removePastedText(id: string): void;
  quoteReply: QuoteReplyItem | null;
  setQuoteReply(quote: QuoteReplyItem | null): void;
  replyTo: string | null;
  setReplyTo(id: string | null): void;
  busy: boolean;
  attempt: ChatComposerAttempt | null;
  editText(v: string): void;
  editBodyParts(parts: readonly BodyPart[]): void;
  addFile(ref: DesktopDraftFileRef): void;
  removeFile(index: number): void;
  /** 仅已成功上传到目标 Host 的附件才允许进入当前输入（按 id 去重，上限 16 张）。
   *  expectedKey 提供原子归属校验：当前会话 key 不匹配/同 id 已存在/超限/锁定中均拒绝并返回 false。 */
  addAttachment(att: ImageAttachment, expectedKey?: string): boolean;
  removeAttachment(index: number): void;
  /** 将撤回的排队消息文本、内联中心文件引用与已上传图片合并至当前输入最前（不覆盖未发输入）。 */
  mergeRecalled(
    recalledTexts: readonly string[],
    recalledAttachments?: readonly ImageAttachment[],
    expectedKey?: string,
    recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
  ): boolean;
  captureQueueRecall(isCurrent: () => boolean): QueueRecallEditor;
  /** /clear 等直连命令不经过发送账本。在途不能从草稿重新挂载，结束时仅保留原编辑器仍未清掉的输入。 */
  suspendCommandDraft(command: string): (() => void) | undefined;
  /** 同步取得唯一发送锁并冻结完整输入（首 await 前调用），返回实际冻结副本。 */
  beginSend(
    input: PendingEnqueueInput,
    updateDraftExtras?: (action: 'consume' | 'restore') => void,
  ): { key: string; handle: ChatComposerHandle; attempt: ChatComposerAttempt } | null;
  hasAttempt(handle: ChatComposerHandle): boolean;
  /** enqueue 成功后同步标记 enqueued、记录 pending.id，并仅清空该次发送对应的当前输入。 */
  setPending(handle: ChatComposerHandle, pendingId: string): void;
  /** 确定回执后结束 attempt（清锁并回收模块态）。 */
  finishSend(handle: ChatComposerHandle, restoreRejected?: boolean): void;
  /** enqueue 确定未产生记录（not-sent）：当前窗口保留原输入并可显式释放；已有 pendingId 则降级 unconfirmed。 */
  markNotSent(handle: ChatComposerHandle, error: string): void;
  /** 未确认：保留原记录信息与锁，phase -> unconfirmed（忙碌结束）。 */
  markUnconfirmed(handle: ChatComposerHandle): void;
  /** 只读对账：已入队、受理或拒绝均可结束未确认 attempt；在途发送仍由发送方结算。 */
  reconcile(handle: ChatComposerHandle, options?: { silent?: boolean; current?: () => boolean; pendingId?: string; knownReceipt?: PrimarySubmission }): Promise<ReconcileOutcome>;
  /** 仅凭调用方的明确未入队回执或既有 not-sent 阶段释放原输入；已有队列 ID 时总是拒绝。 */
  releaseIfNotSent(handle: ChatComposerHandle, confirmedBeforeEnqueue?: boolean): { ok: boolean; error?: string };
}

const EMPTY_BODY_PARTS: BodyPart[] = [];
const EMPTY_FILES: DesktopDraftFileRef[] = [];
const EMPTY_ATTACHMENTS: ImageAttachment[] = [];

function errText(e: unknown): string {
  if (e && typeof e === 'object') {
    const r = e as Record<string, unknown>;
    const code = typeof r.code === 'string' ? r.code : '';
    const message = typeof r.message === 'string' ? r.message : '';
    if (code) return message ? `${code}: ${message}` : code;
    if (message) return message;
  }
  return String(e);
}

function isMidFlightPhase(phase: ChatComposerAttemptPhase): boolean {
  return phase === 'locked' || phase === 'enqueued';
}

function composerOwner(api: DesktopViewApi, identity: DesktopIdentity | null, target: ChatComposerTarget) {
  if (!identity || !composerReceiptIdentityCurrent(api, identity)) return null;
  const snapshot = api.snapshot;
  const profile = snapshot?.state.profiles.find(p => p.id === identity.profileId && p.kind === identity.kind);
  const account = profile?.kind === 'relay' ? profile.deviceId : identity.targetDeviceId;
  const conversationId = target.kind === 'primary' ? target.conversationId : target.id;
  // 连接代次只约束本次编辑与异步回调；跨重连恢复必须能核实客户端、端点和账号。
  const targetKey = JSON.stringify([
    snapshot?.clientId, identity.profileId, identity.kind, profile?.url, account,
    identity.targetDeviceId, target.kind, target.id, conversationId,
  ]);
  const cacheable = Boolean(snapshot?.clientId && identity.profileId && profile?.url && account &&
    identity.targetDeviceId && target.id && conversationId);
  return { targetKey, cacheable, generation: identity.generation };
}

let nextSessionSeq = 0;

function allocateSessionKey(targetKey: string): string {
  nextSessionSeq += 1;
  return `${targetKey}#${nextSessionSeq}`;
}

function targetKeyFromSessionKey(sessionKey: string): string | null {
  const idx = sessionKey.lastIndexOf('#');
  if (idx <= 0) return null;
  const suffix = sessionKey.slice(idx + 1);
  if (!/^\d+$/.test(suffix)) return null;
  return sessionKey.slice(0, idx);
}

interface RecalledBuffer {
  texts: readonly string[];
  bodyPartsList?: readonly (readonly BodyPart[] | undefined)[];
  attachments: readonly ImageAttachment[];
  current?: () => boolean;
}

interface ActiveAttemptRecord {
  attempt: ChatComposerAttempt;
  /** 发起本次发送的会话键，setPending 仅清空该会话的当前输入。 */
  sourceSessionKey: string;
}

interface MountedComposerHandle {
  getSessionKey(): string | null;
  clearInputForSession(expectedSessionKey: string): void;
  finishDraft(restore: boolean, saved?: ComposerEditorState): void;
  flushRecalled(): void;
}

interface ComposerEditorState {
  targetKey: string | null;
  sessionKey: string | null;
  generation?: number;
  cacheable: boolean;
  text: string;
  bodyParts: BodyPart[];
  files: DesktopDraftFileRef[];
  attachments: ImageAttachment[];
  pastedTexts: PastedTextAttachment[];
  pasteSeq: number;
  quoteReply: QuoteReplyItem | null;
  replyTo: string | null;
}

const emptyDraft = {
  text: '', bodyParts: EMPTY_BODY_PARTS, files: EMPTY_FILES, attachments: EMPTY_ATTACHMENTS,
  pastedTexts: [] as PastedTextAttachment[], pasteSeq: 0, quoteReply: null, replyTo: null,
};
const MAX_DRAFTS = 40;
const drafts = new Map<string, ComposerEditorState>();

function hasDraft(editor: ComposerEditorState): boolean {
  return Boolean(editor.text || editor.bodyParts.length || editor.files.length || editor.attachments.length ||
    editor.pastedTexts.length || editor.quoteReply || editor.replyTo);
}

// 写入已提交的编辑操作而非卸载快照，避免 A → B → A 迟到的清理覆盖较新的输入。
function rememberDraft(editor: ComposerEditorState) {
  if (!editor.cacheable || !editor.targetKey) return;
  drafts.delete(editor.targetKey);
  if (!hasDraft(editor)) return;
  drafts.set(editor.targetKey, editor);
  if (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value!);
}

function createInitialEditor(owner: ReturnType<typeof composerOwner>): ComposerEditorState {
  const targetKey = owner?.targetKey ?? null;
  const saved = owner?.cacheable && !activeAttempts.has(owner.targetKey) ? drafts.get(owner.targetKey) : null;
  return {
    ...(saved ?? emptyDraft),
    targetKey,
    cacheable: owner?.cacheable ?? false,
    generation: owner?.generation,
    sessionKey: targetKey ? allocateSessionKey(targetKey) : null,
  };
}

/** 在途/未确认 attempt 独立于有界草稿；即使草稿被淘汰，发送锁也不能丢。 */
const activeAttempts = new Map<string, ActiveAttemptRecord>();
const attemptListeners = new Map<string, Set<() => void>>();
const mountedComposers = new Map<string, Set<MountedComposerHandle>>();

function subscribeAttemptTarget(targetKey: string, listener: () => void): () => void {
  let set = attemptListeners.get(targetKey);
  if (!set) {
    set = new Set();
    attemptListeners.set(targetKey, set);
  }
  set.add(listener);
  return () => {
    const s = attemptListeners.get(targetKey);
    if (s) {
      s.delete(listener);
      if (s.size === 0) attemptListeners.delete(targetKey);
    }
  };
}

function notifyAttemptChange(targetKey: string): void {
  const set = attemptListeners.get(targetKey);
  if (!set) return;
  for (const listener of [...set]) listener();
}

function registerMountedComposer(targetKey: string, handle: MountedComposerHandle): () => void {
  let set = mountedComposers.get(targetKey);
  if (!set) {
    set = new Set();
    mountedComposers.set(targetKey, set);
  }
  set.add(handle);
  return () => {
    const s = mountedComposers.get(targetKey);
    if (s) {
      s.delete(handle);
      if (s.size === 0) mountedComposers.delete(targetKey);
    }
  };
}

function isSessionMounted(targetKey: string, sessionKey: string): boolean {
  const set = mountedComposers.get(targetKey);
  if (!set) return false;
  for (const handle of set) {
    if (handle.getSessionKey() === sessionKey) return true;
  }
  return false;
}

function clearSessionInput(targetKey: string, expectedSessionKey: string): void {
  const set = mountedComposers.get(targetKey);
  if (!set) return;
  for (const handle of [...set]) {
    handle.clearInputForSession(expectedSessionKey);
  }
}

function endAttempt(targetKey: string, restore = false): void {
  const source = activeAttempts.get(targetKey)?.sourceSessionKey;
  const saved = drafts.get(targetKey);
  activeAttempts.delete(targetKey);
  if (!restore && saved?.sessionKey === source) drafts.delete(targetKey);
  for (const composer of mountedComposers.get(targetKey) ?? []) {
    if (composer.getSessionKey() === source) composer.finishDraft(restore);
    else if (restore && saved?.sessionKey === source) composer.finishDraft(true, saved);
    composer.flushRecalled();
  }
  notifyAttemptChange(targetKey);
}

interface AttemptLookup {
  targetKey: string;
  record: ActiveAttemptRecord;
}

/** 核对 handle 仍指向同一 targetKey 下的同一 attemptId；异步结果应用前必须重查。 */
function currentAttempt(handle: ChatComposerHandle): AttemptLookup | null {
  const tk = targetKeyFromSessionKey(handle.key);
  if (!tk) return null;
  const record = activeAttempts.get(tk);
  if (!record || record.attempt.id !== handle.attemptId) return null;
  return { targetKey: tk, record };
}

function mergeRecalledIntoEditor(
  cur: ComposerEditorState,
  recalledTexts: readonly string[],
  recalledAttachments: readonly ImageAttachment[],
  recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
): ComposerEditorState | null {
  const incomingAtts = recalledAttachments.map((a) => ({ ...a }));
  const merged = mergeRecalledParts(cur.text, cur.bodyParts, recalledTexts, recalledBodyParts);
  const nextAtts = dedupeAttachmentMetas(cur.attachments, incomingAtts, IMAGE_MAX_COUNT);
  const textChanged = merged.text !== cur.text;
  const partsChanged = !bodyPartsEqual(merged.bodyParts, cur.bodyParts);
  const attsChanged =
    nextAtts.length !== cur.attachments.length ||
    !nextAtts.every((a, i) => a.id === cur.attachments[i]?.id);
  if (!textChanged && !partsChanged && !attsChanged) return null;
  return {
    ...cur,
    text: textChanged ? merged.text : cur.text,
    bodyParts: partsChanged ? merged.bodyParts : cur.bodyParts,
    attachments: attsChanged ? (nextAtts.length > 0 ? nextAtts : EMPTY_ATTACHMENTS) : cur.attachments,
  };
}

/**
 * 聊天输入框状态 + 在途发送 attempt 管理（仅内存）。
 * - 同一可信目标可恢复未发送输入；每次重新挂载/重连仍分配新会话 key，不能沿用旧上传或撤回回调。
 * - 仅真正在途/未确认 attempt 跨挂载保留于模块级 activeAttempts，确定终态或释放后立即删除。
 * - attempt/回执通知不复制 bodyParts/files/attachments 引用，避免打断活跃 IME 组合输入。
 */
export function useChatComposer(opts: {
  api: DesktopViewApi;
  identity: DesktopIdentity | null;
  target: ChatComposerTarget;
}): ChatComposerState {
  const { api, identity, target } = opts;
  const owner = composerOwner(api, identity, target);
  const targetKey = owner?.targetKey ?? null;

  const [editor, setEditor] = useState<ComposerEditorState>(() => createInitialEditor(owner));
  let activeEditor = editor;
  if (editor.targetKey !== targetKey || editor.generation !== owner?.generation) {
    activeEditor = createInitialEditor(owner);
    setEditor(activeEditor);
  }

  const mountedRef = useRef(true);
  const apiRef = useRef(api);
  apiRef.current = api;
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const editorRef = useRef<ComposerEditorState>(activeEditor);
  if (editor.targetKey === targetKey && editorRef.current.sessionKey !== editor.sessionKey) {
    editorRef.current = editor;
  }

  const subscribeAttempt = useCallback(
    (onStoreChange: () => void) => {
      if (!targetKey) return () => {};
      return subscribeAttemptTarget(targetKey, onStoreChange);
    },
    [targetKey],
  );

  const getAttemptSnapshot = useCallback((): ChatComposerAttempt | null => {
    if (!targetKey) return null;
    return activeAttempts.get(targetKey)?.attempt ?? null;
  }, [targetKey]);

  const attempt = useSyncExternalStore(subscribeAttempt, getAttemptSnapshot, getAttemptSnapshot);
  const busy = Boolean(attempt && isMidFlightPhase(attempt.phase));

  // 视图附加态的回调只属于提交时挂载的实例，不存入跨挂载草稿。
  const submittedDraft = useRef<{
    editor: ComposerEditorState;
    consumed: boolean;
    updateExtras?: (action: 'consume' | 'restore') => void;
  } | null>(null);

  const clearInputForSession = useCallback((expectedSessionKey: string) => {
    if (!mountedRef.current) return;
    const cur = editorRef.current;
    if (cur.sessionKey !== expectedSessionKey) return;
    const draft = submittedDraft.current;
    if (draft && !draft.consumed) {
      draft.consumed = true;
      draft.updateExtras?.('consume');
    }
    if (!hasDraft(cur)) return;
    // 发送锁期间不发布原输入，最终回执决定删除还是恢复。
    const next = { ...cur, ...emptyDraft };
    editorRef.current = next;
    setEditor(next);
  }, []);

  const updateEditor = useCallback((next: ComposerEditorState) => {
    rememberDraft(next);
    editorRef.current = next;
    setEditor(next);
  }, []);

  const applyRecalledLocal = useCallback(
    (
      recalledTexts: readonly string[],
      recalledAttachments: readonly ImageAttachment[],
      recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
    ): boolean => {
      if (!mountedRef.current) return false;
      const cur = editorRef.current;
      if (!cur.sessionKey || !cur.targetKey) return false;
      const next = mergeRecalledIntoEditor(cur, recalledTexts, recalledAttachments, recalledBodyParts);
      if (!next) return false;
      updateEditor(next);
      return true;
    },
    [updateEditor],
  );

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeSessionKey = activeEditor.sessionKey;
  // Withdrawn messages belong to this mounted editor, not to a future visit to the same bot.
  const recalled = useRef<RecalledBuffer[]>([]);
  useLayoutEffect(() => {
    if (!targetKey || !activeSessionKey) return;
    const mountedHandle: MountedComposerHandle = {
      getSessionKey: () => (mountedRef.current ? editorRef.current.sessionKey : null),
      clearInputForSession,
      finishDraft(restore, saved) {
        const cur = editorRef.current;
        if (saved) {
          if (cur.sessionKey === activeSessionKey && !hasDraft(cur)) {
            updateEditor({ ...saved, sessionKey: activeSessionKey, generation: cur.generation });
          }
          return;
        }
        const draft = submittedDraft.current;
        submittedDraft.current = null;
        if (!restore || !draft?.consumed || draft.editor.sessionKey !== activeSessionKey) return;
        updateEditor(draft.editor);
        draft.updateExtras?.('restore');
      },
      flushRecalled() {
        for (const buffer of recalled.current.splice(0)) {
          if (editorRef.current.sessionKey === activeSessionKey && (!buffer.current || buffer.current())) {
            applyRecalledLocal(buffer.texts, buffer.attachments, buffer.bodyPartsList);
          }
        }
      },
    };
    const unregister = registerMountedComposer(targetKey, mountedHandle);
    return () => {
      unregister();
      submittedDraft.current = null;
      recalled.current = [];
      const record = activeAttempts.get(targetKey);
      if (
        record &&
        record.sourceSessionKey === activeSessionKey &&
        record.attempt.phase === 'not-sent' &&
        !record.attempt.pendingId
      ) {
        endAttempt(targetKey, true);
      }
    };
  }, [targetKey, activeSessionKey, clearInputForSession, applyRecalledLocal, updateEditor]);

  const editable = useCallback(() => {
    const cur = editorRef.current;
    return mountedRef.current && cur.targetKey && cur.sessionKey === activeSessionKey && !activeAttempts.has(cur.targetKey) ? cur : null;
  }, [activeSessionKey]);
  const suspendCommandDraft = useCallback((command: string) => {
    const cur = editable();
    if (!cur?.targetKey || !cur.cacheable || cur.text.trim() !== command || cur.quoteReply ||
        cur.attachments.length || cur.files.length || cur.pastedTexts.length) return;
    drafts.delete(cur.targetKey);
    return () => {
      if (editable() === cur) rememberDraft(cur);
    };
  }, [editable]);
  const setQuoteReply = useCallback((quoteReply: QuoteReplyItem | null) => {
    const cur = editable();
    if (cur) updateEditor({ ...cur, quoteReply });
  }, [editable, updateEditor]);
  const setReplyTo = useCallback((replyTo: string | null) => {
    const cur = editable();
    if (cur) updateEditor({ ...cur, replyTo });
  }, [editable, updateEditor]);
  const addPastedText = useCallback((content: string) => {
    const cur = editable();
    if (!cur) return;
    const pasteSeq = cur.pasteSeq + 1;
    updateEditor({ ...cur, pasteSeq, pastedTexts: [...cur.pastedTexts, createPastedTextAttachment(content, pasteSeq)] });
  }, [editable, updateEditor]);
  const removePastedText = useCallback((id: string) => {
    const cur = editable();
    if (cur) updateEditor({ ...cur, pastedTexts: cur.pastedTexts.filter(item => item.id !== id) });
  }, [editable, updateEditor]);
  const editBodyParts = useCallback((parts: readonly BodyPart[]) => {
    const cur = editable();
    if (!cur) return;
    const bodyParts = compactComposerParts(parts);
    if (!bodyPartsEqual(cur.bodyParts, bodyParts)) updateEditor({ ...cur, text: flattenBodyParts(bodyParts), bodyParts });
  }, [editable, updateEditor]);
  const editText = useCallback((text: string) => editBodyParts(text ? [{ type: 'text', text }] : []), [editBodyParts]);
  const addFile = useCallback((file: DesktopDraftFileRef) => {
    const cur = editable();
    if (cur) updateEditor({ ...cur, files: [...cur.files, { ...file }] });
  }, [editable, updateEditor]);
  const removeFile = useCallback((index: number) => {
    const cur = editable();
    if (cur?.files[index]) updateEditor({ ...cur, files: cur.files.filter((_, i) => i !== index) });
  }, [editable, updateEditor]);
  const addAttachment = useCallback((att: ImageAttachment, expectedKey?: string) => {
    const cur = editable();
    if (!cur || (expectedKey !== undefined && expectedKey !== cur.sessionKey)) return false;
    if (cur.attachments.length >= IMAGE_MAX_COUNT || cur.attachments.some(a => a.id === att.id)) return false;
    updateEditor({ ...cur, attachments: [...cur.attachments, { ...att }] });
    return true;
  }, [editable, updateEditor]);
  const removeAttachment = useCallback((index: number) => {
    const cur = editable();
    if (cur?.attachments[index]) updateEditor({ ...cur, attachments: cur.attachments.filter((_, i) => i !== index) });
  }, [editable, updateEditor]);

  const mergeRecalled = useCallback(
    (
      recalledTexts: readonly string[],
      recalledAttachments: readonly ImageAttachment[] = [],
      expectedKey?: string,
      recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
      current?: () => boolean,
    ): boolean => {
      if (!mountedRef.current) return false;
      const cur = editorRef.current;
      if (!cur.sessionKey || !cur.targetKey || cur.sessionKey !== activeSessionKey) return false;
      if (expectedKey !== undefined && cur.sessionKey !== expectedKey) return false;
      if (activeAttempts.has(cur.targetKey)) {
        recalled.current.push({ texts: recalledTexts, attachments: recalledAttachments, bodyPartsList: recalledBodyParts, current });
        return true;
      }
      return applyRecalledLocal(recalledTexts, recalledAttachments, recalledBodyParts);
    },
    [activeSessionKey, applyRecalledLocal],
  );

  const handled = useMemo(() => new Set<string>(), [activeSessionKey, identity?.generation]);
  function captureQueueRecall(isCurrent: () => boolean): QueueRecallEditor {
    const current = () => {
      return Boolean(identity && apiRef.current === api && mountedRef.current && activeSessionKey &&
        editorRef.current.sessionKey === activeSessionKey && sameBrokerTarget(identityRef.current, identity) &&
        composerReceiptIdentityCurrent(api, identity) && isCurrent());
    };
    return {
      current, handled,
      attachments: () => [...editorRef.current.attachments, ...recalled.current.flatMap(b => !b.current || b.current() ? b.attachments : [])],
      merge: (texts, images, parts) => mergeRecalled(texts, images, activeSessionKey ?? undefined, parts, current),
    };
  }

  /** 同步加锁 + 冻结完整输入与提交快照（首 await 前）。 */
  const beginSend = useCallback(
    (
      input: PendingEnqueueInput,
      updateDraftExtras?: (action: 'consume' | 'restore') => void,
    ): { key: string; handle: ChatComposerHandle; attempt: ChatComposerAttempt } | null => {
      if (!mountedRef.current) return null;
      const cur = editorRef.current;
      const k = cur.sessionKey;
      const tk = cur.targetKey;
      const curIdentity = identityRef.current;
      if (!k || !tk || !curIdentity || k !== activeSessionKey || !composerReceiptIdentityCurrent(apiRef.current, curIdentity)) return null;
      if (input.targetDeviceId !== curIdentity.targetDeviceId || input.kind !== target.kind ||
          (input.kind === 'primary' ? input.botId : input.scopeId) !== target.id) return null;
      if (input.kind === 'primary' ? !input.requestId : !input.messageId) return null;
      // 图片-only 或中心文件芯片-only 提交允许纯文本为空；仍要求 kind 对应业务 ID。
      const primaryInput = input.kind === 'primary' ? input : null;
      const hasAttachments = primaryInput ? (primaryInput.attachments?.length ?? 0) > 0 : false;
      const hasFileRefs = Boolean(input.bodyParts && extractCenterFileRefs(input.bodyParts).length > 0);
      if (!input.text.trim() && !hasAttachments && !hasFileRefs) return null;
      if (activeAttempts.has(tk)) return null;

      const attemptId = crypto.randomUUID();
      const attemptRecord: ChatComposerAttempt = {
        id: attemptId,
        owner: { ...curIdentity },
        kind: input.kind,
        phase: 'locked',
        input: structuredClone(input),
        pendingId: null,
        error: null,
      };
      submittedDraft.current = {
        editor: cur,
        consumed: false,
        updateExtras: updateDraftExtras && (action => {
          try { updateDraftExtras(action); }
          catch (error) {
            try { apiRef.current.reportError(error); } catch { /* Still finish the draft and publish the lock change. */ }
          }
        }),
      };
      // 重新挂载后即使没有继续编辑，也要把草稿归属更新到本次发送的 session。
      rememberDraft(cur);
      activeAttempts.set(tk, {
        attempt: attemptRecord,
        sourceSessionKey: k,
      });
      notifyAttemptChange(tk);
      // 返回实际冻结副本：调用方只发送这份 input，await 后不重组身份/replyTo。
      return {
        key: k,
        handle: { key: k, attemptId },
        attempt: structuredClone(attemptRecord),
      };
    },
    [activeSessionKey, target.kind, target.id],
  );

  const setPending = useCallback(
    (handle: ChatComposerHandle, pendingId: string) => {
      const cur = currentAttempt(handle);
      if (!cur) return;
      const prev = cur.record.attempt;
      const changed = prev.phase !== 'enqueued' || prev.pendingId !== pendingId;
      if (changed) {
        cur.record.attempt = { ...prev, phase: 'enqueued', pendingId };
      }
      clearSessionInput(cur.targetKey, cur.record.sourceSessionKey);
      if (changed) notifyAttemptChange(cur.targetKey);
    },
    [],
  );

  const finishSend = useCallback((handle: ChatComposerHandle, restoreRejected = false) => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    if (!restoreRejected && !cur.record.attempt.pendingId) clearSessionInput(cur.targetKey, cur.record.sourceSessionKey);
    endAttempt(cur.targetKey, restoreRejected);
  }, []);

  const markNotSent = useCallback((handle: ChatComposerHandle, errorText: string) => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    const prev = cur.record.attempt;
    // 已有队列记录时不得声称未入队：降级为 unconfirmed 并保留原 ID。
    if (prev.pendingId) {
      cur.record.attempt = { ...prev, phase: 'unconfirmed', error: errorText };
      notifyAttemptChange(cur.targetKey);
      return;
    }
    const stillInSourceWindow =
      isSessionMounted(cur.targetKey, cur.record.sourceSessionKey) ||
      (mountedRef.current && editorRef.current.sessionKey === cur.record.sourceSessionKey);
    if (!stillInSourceWindow) {
      endAttempt(cur.targetKey, true);
      return;
    }
    cur.record.attempt = { ...prev, phase: 'not-sent', error: errorText };
    notifyAttemptChange(cur.targetKey);
  }, []);

  const markUnconfirmed = useCallback((handle: ChatComposerHandle) => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    const prev = cur.record.attempt;
    if (prev.phase === 'unconfirmed') return;
    // input/owner/pendingId 原样保留，只改阶段。
    cur.record.attempt = { ...prev, phase: 'unconfirmed' };
    notifyAttemptChange(cur.targetKey);
  }, []);

  const reconcile = useCallback<ChatComposerState['reconcile']>(async (handle, options) => {
    const started = currentAttempt(handle);
    const attempt = started?.record.attempt;
    if (!started || !attempt || attempt.phase !== 'unconfirmed') {
      return keepComposerReceipt('此发送不在未确认阶段，未应用只读对账。');
    }
    const identity = identityRef.current;
    const api = apiRef.current;
    if (!identity || started.targetKey !== editorRef.current.targetKey || handle.key !== editorRef.current.sessionKey ||
        identity.profileId !== attempt.owner.profileId || identity.kind !== attempt.owner.kind ||
        identity.targetDeviceId !== attempt.owner.targetDeviceId) {
      return keepComposerReceipt('请回到原连接和目标后对账，保持锁与冻结 ID。');
    }
    if (attempt.pendingId && options?.pendingId && attempt.pendingId !== options.pendingId) {
      return keepComposerReceipt('本地冻结的队列 ID 不一致，未应用结果。');
    }
    const current = () => mountedRef.current && editorRef.current.sessionKey === handle.key &&
      currentAttempt(handle)?.record.attempt === attempt && identityRef.current?.generation === identity.generation &&
      apiRef.current === api && composerReceiptIdentityCurrent(api, identity) && options?.current?.() !== false;
    try {
      const outcome = await readComposerReceipt(api, identity, attempt.input, attempt.pendingId ?? options?.pendingId ?? null, current, options?.knownReceipt);
      if (!current()) return keepComposerReceipt('查询期间会话或发送请求已改变，未应用结果。');
      if (outcome.action === 'finished') {
        finishSend(handle, outcome.restoreRejected);
      } else if (outcome.recordId && !attempt.pendingId) {
        started.record.attempt = { ...attempt, pendingId: outcome.recordId };
        clearSessionInput(started.targetKey, started.record.sourceSessionKey);
        notifyAttemptChange(started.targetKey);
      }
      return outcome;
    } catch (error) {
      if (current() && !options?.silent) api.reportError(error);
      return keepComposerReceipt(`查询失败（${errText(error)}）；保持未确认与锁，不会自动补发。`, 'unconfirmed');
    }
  }, [finishSend]);

  const releaseIfNotSent = useCallback((handle: ChatComposerHandle, confirmedBeforeEnqueue = false): { ok: boolean; error?: string } => {
    const cur = currentAttempt(handle);
    if (!cur) return { ok: false, error: 'attempt 不存在或已结束' };
    // 已有队列记录 / 已入队成功后任何阶段都不得释放，避免误解锁后换 ID 重发。
    if (cur.record.attempt.pendingId) return { ok: false, error: '已有队列记录，不允许释放编辑' };
    if (cur.record.attempt.phase !== 'not-sent' && !(confirmedBeforeEnqueue && cur.record.attempt.phase === 'locked')) {
      return { ok: false, error: '仅确定未入队（not-sent）可释放编辑' };
    }
    endAttempt(cur.targetKey, true);
    return { ok: true };
  }, []);

  return {
    key: activeEditor.sessionKey,
    editorKey: activeEditor.cacheable ? activeEditor.targetKey : activeEditor.sessionKey,
    text: activeEditor.text,
    bodyParts: activeEditor.bodyParts,
    files: activeEditor.files,
    attachments: activeEditor.attachments,
    pastedTexts: activeEditor.pastedTexts,
    quoteReply: activeEditor.quoteReply,
    replyTo: activeEditor.replyTo,
    addPastedText,
    removePastedText,
    setQuoteReply,
    setReplyTo,
    busy,
    attempt,
    editText,
    editBodyParts,
    addFile,
    removeFile,
    addAttachment,
    removeAttachment,
    mergeRecalled,
    captureQueueRecall,
    suspendCommandDraft,
    beginSend,
    hasAttempt: handle => currentAttempt(handle) !== null,
    setPending,
    finishSend,
    markNotSent,
    markUnconfirmed,
    reconcile,
    releaseIfNotSent,
  };
}
