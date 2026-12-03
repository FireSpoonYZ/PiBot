import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  BodyPart,
  DesktopDraftFileRef,
  DesktopIdentity,
  DesktopViewApi,
} from './types';
import type {
  ImageAttachment,
  PendingCursor,
  PendingEnqueueInput,
  PendingListPage,
  PendingRecord,
} from '../../../host-core/index.js';
import {
  dedupeAttachmentMetas,
  mergeWithdrawnIntoDraft,
} from '../../../web/src/composerFlowControl';
import {
  bodyPartsEqual,
  extractCenterFileRefs,
  flattenBodyParts,
} from '../../../web/src/center-files';

export interface ChatComposerTarget {
  kind: 'primary' | 'room';
  id: string;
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

export type ReconcileAction = 'finished' | 'kept' | 'unconfirmed';

export interface ReconcileOutcome {
  action: ReconcileAction;
  found: boolean;
  recordId: string | null;
  recordState: string | null;
  /** 非空表示查询未完成/需回到原连接/未遍历完等，可直接展示。 */
  note: string | null;
}

export interface ChatComposerState {
  /** 当前身份/会话键（非持久化键），切换身份或目标时立即更换以隔离迟到异步回调。 */
  key: string | null;
  text: string;
  bodyParts: BodyPart[];
  files: DesktopDraftFileRef[];
  attachments: ImageAttachment[];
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
  /** 同步取得唯一发送锁并冻结完整输入（首 await 前调用），返回实际冻结副本。 */
  beginSend(
    input: PendingEnqueueInput,
  ): { key: string; handle: ChatComposerHandle; attempt: ChatComposerAttempt } | null;
  /** enqueue 成功后同步标记 enqueued、记录 pending.id，并仅清空该次发送对应的当前输入。 */
  setPending(handle: ChatComposerHandle, pendingId: string): void;
  /** 确定回执后结束 attempt（清锁并回收模块态）。 */
  finishSend(handle: ChatComposerHandle): void;
  /** enqueue 确定未产生记录（not-sent）：当前窗口保留原输入并可显式释放；已有 pendingId 则降级 unconfirmed。 */
  markNotSent(handle: ChatComposerHandle, error: string): void;
  /** 未确认：保留原记录信息与锁，phase -> unconfirmed（忙碌结束）。 */
  markUnconfirmed(handle: ChatComposerHandle): void;
  /**
   * 只读对账：有 pending.id 用 pending_get（必要时显式 pending_reconcile）；
   * 无 id 或未命中用 pending_list 分页按冻结 kind/target/bot 或 scope/业务 ID 及载荷匹配。
   * 查到确定受理/终态结束本地 attempt；其余保持锁。
   */
  reconcile(handle: ChatComposerHandle, options?: { silent?: boolean }): Promise<ReconcileOutcome>;
  /** 仅限当前窗口内确定未入队（not-sent）释放编辑；未知状态绝不放行重发。 */
  releaseIfNotSent(handle: ChatComposerHandle): { ok: boolean; error?: string };
}

const MAX_COMPOSER_ATTACHMENTS = 16;
const MAX_COMPOSER_CENTER_FILE_REFS = 16;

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

/** 轻量安全规范化：合并相邻文本、去除空文本、超 16 个芯片时将多余项降级为纯文本，绝不抛异常。 */
function safeNormalizeParts(parts?: readonly BodyPart[]): BodyPart[] {
  if (!parts || parts.length === 0) return [];
  const out: BodyPart[] = [];
  let refCount = 0;
  const pushText = (text: string) => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === 'text') prev.text += text;
    else out.push({ type: 'text', text });
  };
  for (const part of parts) {
    if (part.type === 'text') {
      pushText(part.text);
    } else if (part.type === 'centerFile') {
      if (refCount < MAX_COMPOSER_CENTER_FILE_REFS) {
        refCount += 1;
        out.push({
          type: 'centerFile',
          libraryId: part.libraryId,
          fileId: part.fileId,
          nameAtInsert: part.nameAtInsert,
        });
      } else {
        pushText(`@${part.nameAtInsert}`);
      }
    }
  }
  return out;
}

function sameStringList(a?: readonly string[], b?: readonly string[]): boolean {
  const x = a ?? [];
  const y = b ?? [];
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i += 1) {
    if (x[i] !== y[i]) return false;
  }
  return true;
}

function mergeRecalledParts(
  existingText: string,
  existingParts: readonly BodyPart[],
  recalledTexts: readonly string[],
  recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
): { text: string; bodyParts: BodyPart[] } {
  const count = Math.max(recalledTexts.length, recalledBodyParts?.length ?? 0);
  const chunks: BodyPart[][] = [];
  let anyCenterFile = extractCenterFileRefs(existingParts).length > 0;
  for (let i = 0; i < count; i += 1) {
    const bp = recalledBodyParts?.[i];
    if (bp && bp.length > 0) {
      const norm = safeNormalizeParts(bp);
      const hasRefs = extractCenterFileRefs(norm).length > 0;
      if (hasRefs || flattenBodyParts(norm).trim().length > 0) {
        if (hasRefs) anyCenterFile = true;
        chunks.push(norm);
        continue;
      }
    }
    const t = recalledTexts[i];
    if (typeof t === 'string' && t.trim().length > 0) {
      chunks.push([{ type: 'text', text: t }]);
    }
  }
  if (!anyCenterFile) {
    const nextText = mergeWithdrawnIntoDraft(existingText, recalledTexts);
    return { text: nextText, bodyParts: nextText ? [{ type: 'text', text: nextText }] : EMPTY_BODY_PARTS };
  }
  if (chunks.length === 0) {
    const normExisting = safeNormalizeParts(existingParts);
    return {
      text: flattenBodyParts(normExisting),
      bodyParts: normExisting.length > 0 ? normExisting : EMPTY_BODY_PARTS,
    };
  }
  const existingNorm = safeNormalizeParts(existingParts);
  const hasExisting =
    extractCenterFileRefs(existingNorm).length > 0 || flattenBodyParts(existingNorm).trim().length > 0;
  const ordered = hasExisting ? [...chunks, existingNorm] : chunks;
  const combined: BodyPart[] = [];
  ordered.forEach((chunk, idx) => {
    if (idx > 0) combined.push({ type: 'text', text: '\n' });
    combined.push(...chunk);
  });
  const merged = safeNormalizeParts(combined);
  return {
    text: flattenBodyParts(merged),
    bodyParts: merged.length > 0 ? merged : EMPTY_BODY_PARTS,
  };
}

function isMidFlightPhase(phase: ChatComposerAttemptPhase): boolean {
  return phase === 'locked' || phase === 'enqueued';
}

function targetKeyOf(
  identity: DesktopIdentity,
  target: ChatComposerTarget,
): string {
  return JSON.stringify([
    identity.profileId,
    identity.kind,
    identity.targetDeviceId,
    target.kind,
    target.id,
  ]);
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
  texts: string[];
  bodyPartsList: (BodyPart[] | undefined)[];
  attachments: ImageAttachment[];
}

interface ActiveAttemptRecord {
  attempt: ChatComposerAttempt;
  /** 发起本次发送的会话键，setPending 仅清空该会话的当前输入。 */
  sourceSessionKey: string;
}

interface MountedComposerHandle {
  getSessionKey(): string | null;
  clearInputForSession(expectedSessionKey: string): void;
  flushRecalled(): void;
  applyRecalled(
    recalledTexts: readonly string[],
    recalledAttachments: readonly ImageAttachment[],
    recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
  ): boolean;
}

interface ComposerEditorState {
  targetKey: string | null;
  sessionKey: string | null;
  text: string;
  bodyParts: BodyPart[];
  files: DesktopDraftFileRef[];
  attachments: ImageAttachment[];
}

function createInitialEditor(targetKey: string | null): ComposerEditorState {
  return {
    targetKey,
    sessionKey: targetKey ? allocateSessionKey(targetKey) : null,
    text: '',
    bodyParts: EMPTY_BODY_PARTS,
    files: EMPTY_FILES,
    attachments: EMPTY_ATTACHMENTS,
  };
}

/** 仅保存真正在途/未确认 attempt（按 targetKey），结束时立即 delete，不缓存未发输入。 */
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

function endAttempt(targetKey: string): void {
  activeAttempts.delete(targetKey);
  for (const composer of mountedComposers.get(targetKey) ?? []) composer.flushRecalled();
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

/** 按冻结输入匹配待发送记录（kind/target/bot 或 scope/业务 ID，并核对文本、bodyParts、附件、投递模式与 room replyTo）。 */
function matchesInput(item: PendingRecord, input: PendingEnqueueInput): boolean {
  if (item.targetDeviceId !== input.targetDeviceId) return false;
  if (item.text !== input.text) return false;
  if (!bodyPartsEqual(item.bodyParts, input.bodyParts)) return false;
  if (input.kind === 'primary') {
    return (
      item.kind === 'primary' &&
      item.botId === input.botId &&
      item.requestId === input.requestId &&
      sameStringList(item.attachments, input.attachments) &&
      (item.delivery ?? 'followUp') === (input.delivery ?? 'followUp')
    );
  }
  return (
    item.kind === 'room' &&
    item.scopeId === input.scopeId &&
    item.messageId === input.messageId &&
    item.replyTo === (input.replyTo ?? null)
  );
}

function stashRecalledBuffer(
  prev: RecalledBuffer | null,
  recalledTexts: readonly string[],
  recalledAttachments: readonly ImageAttachment[],
  recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
): RecalledBuffer | null {
  const count = Math.max(recalledTexts.length, recalledBodyParts?.length ?? 0);
  const validTexts: string[] = [];
  const validParts: (BodyPart[] | undefined)[] = [];
  for (let i = 0; i < count; i += 1) {
    const bp = recalledBodyParts?.[i];
    const normBp = bp && bp.length > 0 ? safeNormalizeParts(bp) : undefined;
    const rawText = typeof recalledTexts[i] === 'string' ? recalledTexts[i] : '';
    const effectiveText = normBp ? flattenBodyParts(normBp) : rawText;
    if ((normBp && extractCenterFileRefs(normBp).length > 0) || effectiveText.trim().length > 0) {
      validTexts.push(effectiveText);
      validParts.push(normBp && extractCenterFileRefs(normBp).length > 0 ? normBp : undefined);
    }
  }
  const validAtts = dedupeAttachmentMetas(
    [],
    recalledAttachments.map((a) => ({ ...a })),
    MAX_COMPOSER_ATTACHMENTS,
  );
  if (validTexts.length === 0 && validAtts.length === 0) return prev;
  return {
    texts: prev ? [...validTexts, ...prev.texts] : validTexts,
    bodyPartsList: prev ? [...validParts, ...prev.bodyPartsList] : validParts,
    attachments: dedupeAttachmentMetas(prev ? prev.attachments : [], validAtts, MAX_COMPOSER_ATTACHMENTS),
  };
}

function mergeRecalledIntoEditor(
  cur: ComposerEditorState,
  recalledTexts: readonly string[],
  recalledAttachments: readonly ImageAttachment[],
  recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
): ComposerEditorState | null {
  const incomingAtts = recalledAttachments.map((a) => ({ ...a }));
  const merged = mergeRecalledParts(cur.text, cur.bodyParts, recalledTexts, recalledBodyParts);
  const nextAtts = dedupeAttachmentMetas(cur.attachments, incomingAtts, MAX_COMPOSER_ATTACHMENTS);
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
 * 将显式撤回的消息合并回对应目标：仅合入仍挂载的匹配输入框或对应在途 attempt，绝不创建离线草稿。
 */
export function mergeRecalledByTarget(
  identity: DesktopIdentity,
  target: ChatComposerTarget,
  recalledTexts: readonly string[],
  recalledAttachments: readonly ImageAttachment[] = [],
  recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
): boolean {
  if (!identity || !target?.id) return false;
  const tk = targetKeyOf(identity, target);
  const mounted = mountedComposers.get(tk);
  if (!mounted || mounted.size === 0) return false;
  let mergedAny = false;
  for (const handle of [...mounted]) {
    if (handle.applyRecalled(recalledTexts, recalledAttachments, recalledBodyParts)) {
      mergedAny = true;
    }
  }
  return mergedAny;
}

/**
 * 聊天输入框状态 + 在途发送 attempt 管理（不持久化、不回读、不跨会话缓存未发输入）。
 * - 输入内容（text/bodyParts/files/attachments）仅存于当前挂载实例；切换身份或目标时立即清空并分配新会话 key。
 * - 仅真正在途/未确认 attempt 跨挂载保留于模块级 activeAttempts，确定终态或释放后立即删除。
 * - attempt/回执通知不复制 bodyParts/files/attachments 引用，避免打断活跃 IME 组合输入。
 */
export function useChatComposer(opts: {
  api: DesktopViewApi;
  identity: DesktopIdentity | null;
  target: ChatComposerTarget;
}): ChatComposerState {
  const { api, identity, target } = opts;
  const targetKey = identity ? targetKeyOf(identity, target) : null;

  const [editor, setEditor] = useState<ComposerEditorState>(() => createInitialEditor(targetKey));
  let activeEditor = editor;
  if (editor.targetKey !== targetKey) {
    activeEditor = createInitialEditor(targetKey);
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

  const clearInputForSession = useCallback((expectedSessionKey: string) => {
    if (!mountedRef.current) return;
    const cur = editorRef.current;
    if (cur.sessionKey !== expectedSessionKey) return;
    if (
      cur.text === '' &&
      cur.bodyParts.length === 0 &&
      cur.files.length === 0 &&
      cur.attachments.length === 0
    ) {
      return;
    }
    const next: ComposerEditorState = {
      ...cur,
      text: '',
      bodyParts: EMPTY_BODY_PARTS,
      files: EMPTY_FILES,
      attachments: EMPTY_ATTACHMENTS,
    };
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
      editorRef.current = next;
      setEditor(next);
      return true;
    },
    [],
  );

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeSessionKey = activeEditor.sessionKey;
  // Withdrawn messages belong to this mounted editor, not to a future visit to the same bot.
  const recalled = useRef<RecalledBuffer | null>(null);
  useLayoutEffect(() => {
    if (!targetKey || !activeSessionKey) return;
    const mountedHandle: MountedComposerHandle = {
      getSessionKey: () => (mountedRef.current ? editorRef.current.sessionKey : null),
      clearInputForSession,
      flushRecalled() {
        const buffer = recalled.current;
        recalled.current = null;
        if (buffer && editorRef.current.sessionKey === activeSessionKey) {
          applyRecalledLocal(buffer.texts, buffer.attachments, buffer.bodyPartsList);
        }
      },
      applyRecalled: (recalledTexts, recalledAttachments, recalledBodyParts) => {
        if (!mountedRef.current || editorRef.current.sessionKey !== activeSessionKey) return false;
        if (activeAttempts.has(targetKey)) {
          const prev = recalled.current;
          recalled.current = stashRecalledBuffer(prev, recalledTexts, recalledAttachments, recalledBodyParts);
          return recalled.current !== prev;
        }
        return applyRecalledLocal(recalledTexts, recalledAttachments, recalledBodyParts);
      },
    };
    const unregister = registerMountedComposer(targetKey, mountedHandle);
    return () => {
      unregister();
      recalled.current = null;
      const record = activeAttempts.get(targetKey);
      if (
        record &&
        record.sourceSessionKey === activeSessionKey &&
        record.attempt.phase === 'not-sent' &&
        !record.attempt.pendingId
      ) {
        endAttempt(targetKey);
      }
    };
  }, [targetKey, activeSessionKey, clearInputForSession, applyRecalledLocal]);

  const editable = useCallback(() => {
    const cur = editorRef.current;
    return mountedRef.current && cur.targetKey && cur.sessionKey === activeSessionKey && !activeAttempts.has(cur.targetKey) ? cur : null;
  }, [activeSessionKey]);
  const updateEditor = useCallback((next: ComposerEditorState) => {
    editorRef.current = next;
    setEditor(next);
  }, []);
  const editBodyParts = useCallback((parts: readonly BodyPart[]) => {
    const cur = editable();
    if (!cur) return;
    const bodyParts = safeNormalizeParts(parts);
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
    if (cur.attachments.length >= MAX_COMPOSER_ATTACHMENTS || cur.attachments.some(a => a.id === att.id)) return false;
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
    ): boolean => {
      if (!mountedRef.current) return false;
      const cur = editorRef.current;
      if (!cur.sessionKey || !cur.targetKey || cur.sessionKey !== activeSessionKey) return false;
      if (expectedKey !== undefined && cur.sessionKey !== expectedKey) return false;
      const active = activeAttempts.get(cur.targetKey);
      if (active) {
        const prev = recalled.current;
        recalled.current = stashRecalledBuffer(prev, recalledTexts, recalledAttachments, recalledBodyParts);
        return recalled.current !== prev;
      }
      return applyRecalledLocal(recalledTexts, recalledAttachments, recalledBodyParts);
    },
    [activeSessionKey, applyRecalledLocal],
  );

  /** 同步加锁 + 冻结完整输入与提交快照（首 await 前）。 */
  const beginSend = useCallback(
    (
      input: PendingEnqueueInput,
    ): { key: string; handle: ChatComposerHandle; attempt: ChatComposerAttempt } | null => {
      if (!mountedRef.current) return null;
      const cur = editorRef.current;
      const k = cur.sessionKey;
      const tk = cur.targetKey;
      const curIdentity = identityRef.current;
      if (!k || !tk || !curIdentity || k !== activeSessionKey) return null;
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

  const finishSend = useCallback((handle: ChatComposerHandle) => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    if (!cur.record.attempt.pendingId) clearSessionInput(cur.targetKey, cur.record.sourceSessionKey);
    endAttempt(cur.targetKey);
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
      endAttempt(cur.targetKey);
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

  /**
   * 只读对账。返回 ReconcileOutcome：
   * - finished：查到确定受理/终态 → 已结束本地 attempt。
   * - kept：查到记录但状态未知/未终态，或当前连接与冻结 owner 不匹配 → 保持锁。
   * - unconfirmed：查不到 → 保持未确认与锁（绝不重新 enqueue/换 ID）。
   */
  const reconcile = useCallback(
    async (handle: ChatComposerHandle, options?: { silent?: boolean }): Promise<ReconcileOutcome> => {
      const started = currentAttempt(handle);
      if (!started) {
        return {
          action: 'kept',
          found: false,
          recordId: null,
          recordState: null,
          note: '本地 attempt 已结束或被新发送替换，未查询。',
        };
      }
      const curApi = apiRef.current;
      const owner = started.record.attempt.owner;
      const input = started.record.attempt.input;
      const current = curApi.identity;
      if (
        !current ||
        current.profileId !== owner.profileId ||
        (current.kind === 'local' && current.targetDeviceId !== owner.targetDeviceId) ||
        current.kind !== owner.kind
      ) {
        // 冻结 owner 的 generation 在断开/重连后必然过期；先核对同 profile/target/kind，不匹配保持锁。
        return {
          action: 'kept',
          found: false,
          recordId: null,
          recordState: null,
          note: '当前连接与冻结 attempt 不同（profile/target/kind）；请回到原连接后对账，保持锁与冻结 ID。',
        };
      }
      let queryIdentity: DesktopIdentity;
      try {
        // 只读查询用当前 generation，冻结 owner/input 不变。
        queryIdentity = curApi.identityForTarget(owner.targetDeviceId);
      } catch {
        return {
          action: 'kept',
          found: false,
          recordId: null,
          recordState: null,
          note: '当前连接与冻结 attempt 不同（profile/target/kind）；请回到原连接后对账，保持锁与冻结 ID。',
        };
      }

      const pendingId = started.record.attempt.pendingId;
      let found: PendingRecord | null = null;
      let queryError: string | null = null;

      if (pendingId) {
        let mismatchedRecord = false;
        try {
          const rec = await curApi.pending(queryIdentity, 'pending_get', { id: pendingId });
          if (rec) {
            if (matchesInput(rec, input)) {
              found = rec;
            } else {
              mismatchedRecord = true;
            }
          }
        } catch (e) {
          if (!options?.silent) curApi.reportError(e);
          queryError = errText(e);
        }
        // sending/unconfirmed 或本地未命中（排除归属不匹配记录）：显式只读 reconcile（需 transport），绝不 send。
        if (
          !mismatchedRecord &&
          (!found || found.state === 'sending' || found.state === 'unconfirmed') &&
          curApi.transportConnected
        ) {
          try {
            const rec = await curApi.pending(queryIdentity, 'pending_reconcile', { id: pendingId });
            if (rec) {
              if (matchesInput(rec, input)) {
                found = rec;
              } else {
                found = null;
              }
            }
          } catch (e) {
            if (!options?.silent) curApi.reportError(e);
            queryError = errText(e);
          }
        }
      }

      let exhausted = true;
      if (!found) {
        // 未知 pending.id 或未命中：pending_list 分页按冻结业务 ID + 载荷匹配，不 enqueue/不换 ID。
        let cursor: PendingCursor | null = null;
        exhausted = false;
        for (let pageNo = 0; pageNo < 20; pageNo += 1) {
          let page: PendingListPage;
          try {
            page = await curApi.pending(queryIdentity, 'pending_list', { options: { limit: 50, cursor } });
          } catch (e) {
            if (!options?.silent) curApi.reportError(e);
            queryError = errText(e);
            break;
          }
          const hit: PendingRecord | undefined = page.items.find((item) => matchesInput(item, input));
          if (hit) {
            found = hit;
            break;
          }
          cursor = page.nextCursor;
          if (!cursor) {
            exhausted = true;
            break;
          }
        }
      }

      // 应用前重检 handle：对账期间不得覆盖新 attempt。
      const cur = currentAttempt(handle);
      if (!cur) {
        return {
          action: 'kept',
          found: found !== null,
          recordId: found ? found.id : null,
          recordState: found ? found.state : null,
          note: '查询结果返回时本地 attempt 已变化，未应用；保持原记录信息。',
        };
      }

      if (!found) {
        return {
          action: 'unconfirmed',
          found: false,
          recordId: null,
          recordState: null,
          note: queryError
            ? `查询失败（${queryError}）；保持未确认与锁，绝不自动补发。`
            : exhausted
              ? '队列全部分页中未命中原记录；保持未确认与锁，绝不自动补发。'
              : '已检索 20 页仍未命中（队列可能更长，未遍历完）；保持未确认与锁，绝不自动补发。',
        };
      }

      const state = found.state;
      const definite = state === 'accepted' || state === 'rejected';
      const prev = cur.record.attempt;
      const attemptUpdated = prev.pendingId !== found.id || prev.phase === 'not-sent';
      if (attemptUpdated) {
        cur.record.attempt = {
          ...prev,
          pendingId: found.id,
          phase: prev.phase === 'not-sent' ? 'unconfirmed' : prev.phase,
        };
      }
      clearSessionInput(cur.targetKey, cur.record.sourceSessionKey);
      if (definite) {
        // 原记录已确定受理/终态：结束本地 attempt，不自动重发。
        finishSend(handle);
        return { action: 'finished', found: true, recordId: found.id, recordState: state, note: null };
      }
      if (attemptUpdated) {
        notifyAttemptChange(cur.targetKey);
      }
      return { action: 'kept', found: true, recordId: found.id, recordState: state, note: null };
    },
    [finishSend],
  );

  const releaseIfNotSent = useCallback((handle: ChatComposerHandle): { ok: boolean; error?: string } => {
    const cur = currentAttempt(handle);
    if (!cur) return { ok: false, error: 'attempt 不存在或已结束' };
    // 已有队列记录 / 已入队成功后任何阶段都不得释放，避免误解锁后换 ID 重发。
    if (cur.record.attempt.pendingId) return { ok: false, error: '已有队列记录，不允许释放编辑' };
    if (cur.record.attempt.phase !== 'not-sent') {
      return { ok: false, error: '仅确定未入队（not-sent）可释放编辑' };
    }
    endAttempt(cur.targetKey);
    return { ok: true };
  }, []);

  return {
    key: activeEditor.sessionKey,
    text: activeEditor.text,
    bodyParts: activeEditor.bodyParts,
    files: activeEditor.files,
    attachments: activeEditor.attachments,
    busy,
    attempt,
    editText,
    editBodyParts,
    addFile,
    removeFile,
    addAttachment,
    removeAttachment,
    mergeRecalled,
    beginSend,
    setPending,
    finishSend,
    markNotSent,
    markUnconfirmed,
    reconcile,
    releaseIfNotSent,
  };
}
