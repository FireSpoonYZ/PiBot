import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BodyPart,
  DesktopDraftEntry,
  DesktopDraftFileRef,
  DesktopIdentity,
  DesktopViewApi,
} from './types';
import type { ImageAttachment } from '../../../host-core/index.js';
import type {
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
  extractCenterFileRefs,
  flattenBodyParts,
} from '../../../web/src/center-files';

export interface DraftSnapshot {
  text: string;
  files: DesktopDraftFileRef[];
  attachments?: ImageAttachment[];
  bodyParts?: BodyPart[];
}

export type DraftAttemptPhase =
  | 'locked'
  | 'enqueued'
  | 'cleared'
  | 'not-sent'
  | 'failed'
  | 'unconfirmed';

/** 一次发送 attempt：冻结完整 input/owner、已知 pending.id、阶段与错误（跨挂载保留）。 */
export interface DraftAttempt {
  /** attemptId（本会话本地锁标识，非业务 ID）。 */
  id: string;
  /** 冻结身份副本：对账/队列查询使用，避免断开或切换后丢失原请求定位。 */
  owner: DesktopIdentity;
  kind: 'primary' | 'room';
  phase: DraftAttemptPhase;
  /** 冻结完整 PendingEnqueueInput：target/bot 或 scope/replyTo/实际发送文本。 */
  input: PendingEnqueueInput;
  pendingId: string | null;
  error: string | null;
  /** 只在本地空草稿保存成功时置 true，后续错误不得抹去；只读对账据此结束 attempt。 */
  cleared: boolean;
  /** 发送前 client 已知的持久草稿基线：clearDraft 的 expected 之一，避免误清别人更新的草稿。 */
  baseDraft: DesktopDraftEntry;
  /** 发送时冻结的当前编辑（files 已复制）：clearDraft 的 expected 之一。 */
  draft: DesktopDraftEntry;
}

/** 固定 handle：后续所有操作按 handle 定位并核对 attemptId。 */
export interface DraftHandle {
  key: string;
  attemptId: string;
}

export type ReconcileAction = 'finished' | 'kept' | 'ready-clear-retry' | 'unconfirmed';

export interface ReconcileOutcome {
  action: ReconcileAction;
  found: boolean;
  recordId: string | null;
  recordState: string | null;
  /** 非空表示查询未完成/需回到原连接/未遍历完等，可直接展示。 */
  note: string | null;
}

export interface DraftWidgetState {
  key: string | null;
  text: string;
  bodyParts: BodyPart[];
  files: DesktopDraftFileRef[];
  attachments: ImageAttachment[];
  dirty: boolean;
  busy: boolean;
  error: string | null;
  /** 自动保存因草稿冲突已暂停（含卸载 force）：只由显式保存/采用新版解除。 */
  savePaused: boolean;
  /** 冲突后读到的新版持久草稿（供查看/采用）；无则 null。 */
  conflict: DraftSnapshot | null;
  attempt: DraftAttempt | null;
  editText(v: string): void;
  editBodyParts(parts: readonly BodyPart[]): void;
  addFile(ref: DesktopDraftFileRef): void;
  removeFile(index: number): void;
  /** 仅已成功上传到目标 Host 的附件才允许进入草稿（按 id 元数据排序保留）。
   *  expectedKey 提供原子归属校验：当前 keyRef 不匹配/同 id 已存在/超限（16 张）均拒绝并返回 false。 */
  addAttachment(att: ImageAttachment, expectedKey?: string): boolean;
  removeAttachment(index: number): void;
  /** 将撤回的排队消息文本、内联中心文件引用与已上传图片原子合并至当前草稿最前（不覆盖未发草稿）。 */
  mergeRecalled(
    recalledTexts: readonly string[],
    recalledAttachments?: readonly ImageAttachment[],
    expectedKey?: string,
    recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
  ): boolean;
  retrySave(): void;
  /** 同步取得唯一发送锁并冻结完整输入（首 await 前调用），返回实际冻结副本。 */
  beginSend(input: PendingEnqueueInput): { key: string; handle: DraftHandle; attempt: DraftAttempt } | null;
  /** join 在途保存（attempt 已锁定，队列 autosave 检查冻结代次后跳过）。 */
  waitQuiet(handle: DraftHandle): Promise<void>;
  /** enqueue 成功后记录已知 pending.id，phase -> enqueued。 */
  setPending(handle: DraftHandle, pendingId: string): void;
  /** 用 shared.clearDraft(key,[baseDraft,draft]) 取得持久化 CAS：成功才清内存/标 clean 并 phase -> cleared。 */
  confirmCleared(handle: DraftHandle): Promise<'cleared' | 'conflict' | 'failed'>;
  /** 确定回执后结束 attempt（清锁）。 */
  finishSend(handle: DraftHandle): void;
  /** enqueue 未产生记录（not-sent）：保留原编辑，可显式释放。 */
  markNotSent(handle: DraftHandle, error: string): void;
  /** 失败（已入队但本地清空失败或结果异常）：保留冻结内容与原 ID。 */
  markFailed(handle: DraftHandle, error: string): void;
  /** 未确认：保留原记录信息，phase -> unconfirmed（忙碌结束）。 */
  markUnconfirmed(handle: DraftHandle): void;
  /**
   * 只读对账：有 pending.id 用 pending_get（必要时显式 pending_reconcile）；
   * 无 id 用 pending_list 分页按冻结 kind/target/bot 或 scope/业务 ID 匹配。
   * 查询到确定受理/终态且草稿已清空才结束本地 attempt；其余保持锁。
   */
  reconcile(handle: DraftHandle, options?: { silent?: boolean }): Promise<ReconcileOutcome>;
  /** 仅限 not-sent（确定未入队）释放编辑；其余拒绝并返回错误。 */
  releaseIfNotSent(handle: DraftHandle): { ok: boolean; error?: string };
  /** 清稿失败且已核实原记录后，显式重试本地清空（同样走 clearDraft CAS，不触发远程 send）。 */
  retryClearAfterVerify(handle: DraftHandle): Promise<'cleared' | 'conflict' | 'failed'>;
  /** 冲突且原记录已读核实：采用读到的新版草稿为本地编辑并结束旧 attempt，不清磁盘、不发送。 */
  adoptNewerDraftAndFinish(handle: DraftHandle): { ok: boolean; error?: string };
  /** 结束确定未派发的尝试后，仅从当前持久快照更新内存，不写磁盘。 */
  adoptPersistedDraft(key: string): Promise<{ ok: boolean; error?: string }>;
}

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

const MAX_DRAFT_ATTACHMENTS = 16;
const MAX_DRAFT_CENTER_FILE_REFS = 16;

function cloneBodyParts(parts?: readonly BodyPart[]): BodyPart[] {
  if (!parts || parts.length === 0) return [];
  return parts.map((p) =>
    p.type === 'text'
      ? { type: 'text', text: p.text }
      : { type: 'centerFile', libraryId: p.libraryId, fileId: p.fileId, nameAtInsert: p.nameAtInsert },
  );
}

/** 轻量安全规范化：合并相邻文本、去除空文本、超 16 个芯片时将多余项降级为纯文本，绝不抛异常。 */
function safeNormalizeDraftParts(parts?: readonly BodyPart[]): BodyPart[] {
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
      if (refCount < MAX_DRAFT_CENTER_FILE_REFS) {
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

function partsFromDraftTextOrParts(text: string, bodyParts?: readonly BodyPart[]): BodyPart[] {
  if (bodyParts && bodyParts.length > 0) {
    return safeNormalizeDraftParts(bodyParts);
  }
  return text ? [{ type: 'text', text }] : [];
}

/** 仅当包含 centerFile 芯片时返回持久化 bodyParts，纯文本草稿省略以保持字节兼容。 */
function persistableBodyParts(parts?: readonly BodyPart[]): BodyPart[] | undefined {
  if (!parts || parts.length === 0) return undefined;
  const normalized = safeNormalizeDraftParts(parts);
  return extractCenterFileRefs(normalized).length > 0 ? normalized : undefined;
}

function sameBodyParts(a?: readonly BodyPart[], b?: readonly BodyPart[]): boolean {
  const x = a ?? [];
  const y = b ?? [];
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i += 1) {
    const p = x[i];
    const q = y[i];
    if (p.type !== q.type) return false;
    if (p.type === 'text' && q.type === 'text') {
      if (p.text !== q.text) return false;
    } else if (p.type === 'centerFile' && q.type === 'centerFile') {
      if (p.libraryId !== q.libraryId || p.fileId !== q.fileId || p.nameAtInsert !== q.nameAtInsert) {
        return false;
      }
    }
  }
  return true;
}

function mergeRecalledDraftParts(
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
      const norm = safeNormalizeDraftParts(bp);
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
    return { text: nextText, bodyParts: nextText ? [{ type: 'text', text: nextText }] : [] };
  }
  if (chunks.length === 0) {
    const normExisting = safeNormalizeDraftParts(existingParts);
    return { text: flattenBodyParts(normExisting), bodyParts: normExisting };
  }
  const existingNorm = safeNormalizeDraftParts(existingParts);
  const hasExisting =
    extractCenterFileRefs(existingNorm).length > 0 || flattenBodyParts(existingNorm).trim().length > 0;
  const ordered = hasExisting ? [...chunks, existingNorm] : chunks;
  const combined: BodyPart[] = [];
  ordered.forEach((chunk, idx) => {
    if (idx > 0) combined.push({ type: 'text', text: '\n' });
    combined.push(...chunk);
  });
  const merged = safeNormalizeDraftParts(combined);
  return { text: flattenBodyParts(merged), bodyParts: merged };
}

interface RecalledDraftBuffer {
  texts: string[];
  bodyPartsList: (BodyPart[] | undefined)[];
  attachments: ImageAttachment[];
}

interface MemoryDraft {
  text: string;
  bodyParts: BodyPart[];
  files: DesktopDraftFileRef[];
  attachments: ImageAttachment[];
  dirty: boolean;
  version: number;
  savedVersion: number;
  lastError: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  chain: Promise<void> | null;
  attempt: DraftAttempt | null;
  /** 发送锁期间收到的排队撤回暂存区；attempt 结算置 null 时前置合入草稿。 */
  recalledBuffer: RecalledDraftBuffer | null;
  /** 普通保存遇 CAS 冲突：暂停自动写（含卸载 force），直到显式保存或采用新版。 */
  savePaused: boolean;
  /** 冲突后读到的新版持久草稿。 */
  conflict: DraftSnapshot | null;
}

const memory = new Map<string, MemoryDraft>();
const listeners = new Map<string, Set<() => void>>();
const resolvedDraftKeys = new Map<string, string>();

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/** 与 DesktopViewApiImpl.draftKey 完全一致的 UTF-8 SHA-256 十六进制摘要（同步计算）。 */
function sha256HexUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

function draftKeyRawInput(
  identity: DesktopIdentity,
  target: { kind: 'primary' | 'room'; id: string },
): string {
  return `${identity.profileId}\u0000${identity.targetDeviceId}\u0000${target.kind}\u0000${target.id}`;
}

function resolveTargetDraftKeySync(
  identity: DesktopIdentity,
  target: { kind: 'primary' | 'room'; id: string },
): string {
  const raw = draftKeyRawInput(identity, target);
  return resolvedDraftKeys.get(raw) ?? sha256HexUtf8(raw);
}

function getMem(key: string): MemoryDraft {
  let m = memory.get(key);
  if (!m) {
    m = {
      text: '',
      bodyParts: [],
      files: [],
      attachments: [],
      dirty: false,
      version: 0,
      savedVersion: 0,
      lastError: null,
      timer: null,
      chain: null,
      attempt: null,
      recalledBuffer: null,
      savePaused: false,
      conflict: null,
    };
    memory.set(key, m);
  }
  return m;
}

function subscribe(key: string, fn: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(fn);
  return () => {
    const s = listeners.get(key);
    if (s) {
      s.delete(fn);
      if (s.size === 0) listeners.delete(key);
    }
  };
}

function notify(key: string) {
  const set = listeners.get(key);
  if (set) {
    for (const fn of [...set]) fn();
  }
}

function isMidFlight(m: MemoryDraft): boolean {
  return !!m.attempt && (m.attempt.phase === 'locked' || m.attempt.phase === 'enqueued' || m.attempt.phase === 'cleared');
}

/** 拷贝草稿（files/attachments/bodyParts 逐项复制，保持原字段与顺序）。 */
function copyDraft(entry: DesktopDraftEntry): DesktopDraftEntry {
  const bp = persistableBodyParts(entry.bodyParts);
  return {
    text: entry.text,
    files: entry.files.map((f) => ({ ...f })),
    ...(entry.attachments?.length ? { attachments: entry.attachments.map((a) => ({ ...a })) } : {}),
    ...(bp ? { bodyParts: bp } : {}),
  };
}

/** client 已知的持久草稿副本（冲突后用于查看/采用；core 写失败会 ui_get 回读刷新）。 */
function latestPersistedDraft(api: DesktopViewApi, key: string): DraftSnapshot | null {
  const saved = api.snapshot?.state.drafts[key];
  if (!saved) return null;
  const bp = persistableBodyParts(saved.bodyParts);
  return {
    text: saved.text,
    files: saved.files.map((f) => ({ ...f })),
    ...(saved.attachments?.length ? { attachments: saved.attachments.map((a) => ({ ...a })) } : {}),
    ...(bp ? { bodyParts: bp } : {}),
  };
}

/** core 的已知版本冲突：clearDraft 直接抛 DRAFT_CONFLICT，saveDraft→ui_set CAS 抛 REQUEST_CONFLICT。 */
function isDraftConflict(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const code = (e as { code?: unknown }).code;
  return code === 'DRAFT_CONFLICT' || code === 'REQUEST_CONFLICT';
}

interface AttemptRef {
  mem: MemoryDraft;
  attempt: DraftAttempt;
}

/** 核对 handle 仍指向同一 attempt 并拿到收窄后的 attempt；异步结果应用前必须重查。 */
function currentAttempt(handle: DraftHandle): AttemptRef | null {
  const mem = getMem(handle.key);
  const attempt = mem.attempt;
  if (!attempt || attempt.id !== handle.attemptId) return null;
  return { mem, attempt };
}

/** 按冻结输入匹配待发送记录（kind/target/bot 或 scope/业务 ID，并核对文本、bodyParts 与 room replyTo）。 */
function matchesInput(item: PendingRecord, input: PendingEnqueueInput): boolean {
  if (item.targetDeviceId !== input.targetDeviceId) return false;
  if (item.text !== input.text) return false;
  if (!sameBodyParts(item.bodyParts, input.bodyParts)) return false;
  if (input.kind === 'primary') {
    return item.kind === 'primary' && item.botId === input.botId && item.requestId === input.requestId;
  }
  return (
    item.kind === 'room' &&
    item.scopeId === input.scopeId &&
    item.messageId === input.messageId &&
    item.replyTo === (input.replyTo ?? null)
  );
}

/** 本轮只读对账确认到的原记录（attemptId → record）：只有登记过的才允许重试本地清空。 */
const verifiedRecords = new Map<string, { recordId: string; definite: boolean }>();

function recordStateOf(item: PendingRecord): string {
  return item.state;
}

function hydrateMemFromSnapshotIfClean(api: DesktopViewApi, key: string, mem: MemoryDraft): void {
  if (!mem.attempt && mem.text === '' && mem.bodyParts.length === 0 && mem.files.length === 0 && mem.attachments.length === 0 && !mem.dirty) {
    const saved = api.snapshot?.state.drafts[key];
    if (saved) {
      mem.text = saved.text;
      mem.bodyParts = partsFromDraftTextOrParts(saved.text, saved.bodyParts);
      mem.files = saved.files.map((f) => ({ ...f }));
      mem.attachments = saved.attachments ? saved.attachments.map((a) => ({ ...a })) : [];
      mem.savedVersion = mem.version;
    }
  }
}

function stashRecalledBuffer(
  mem: MemoryDraft,
  recalledTexts: readonly string[],
  recalledAttachments: readonly ImageAttachment[],
  recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
): boolean {
  const count = Math.max(recalledTexts.length, recalledBodyParts?.length ?? 0);
  const validTexts: string[] = [];
  const validParts: (BodyPart[] | undefined)[] = [];
  for (let i = 0; i < count; i += 1) {
    const bp = recalledBodyParts?.[i];
    const normBp = bp && bp.length > 0 ? safeNormalizeDraftParts(bp) : undefined;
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
    MAX_DRAFT_ATTACHMENTS,
  );
  if (validTexts.length === 0 && validAtts.length === 0) return false;
  const prev = mem.recalledBuffer;
  mem.recalledBuffer = {
    texts: prev ? [...validTexts, ...prev.texts] : validTexts,
    bodyPartsList: prev ? [...validParts, ...prev.bodyPartsList] : validParts,
    attachments: dedupeAttachmentMetas(prev ? prev.attachments : [], validAtts, MAX_DRAFT_ATTACHMENTS),
  };
  return true;
}

/** 保存具体 capture 的 key/内容/版本；attempt 存在时跳过（不写回冻结/旧内容）；savePaused 时一律跳过（含 force）。 */
function persistMemDraft(
  api: DesktopViewApi,
  k: string,
  content: DraftSnapshot,
  versionAtSchedule: number,
  force: boolean,
): Promise<void> {
  if (!k) return Promise.resolve();
  const mem = getMem(k);
  if (!mem.chain) mem.chain = Promise.resolve();
  const run = mem.chain.then(async () => {
    // 排队期间前一次保存可能已置暂停：已入队的普通/卸载 force 保存也必须遵守，
    // 否则会用读回的新 revision 覆盖更新的磁盘草稿。
    if (mem.savePaused) return;
    if (mem.attempt && !force) return; // 发送 attempt 冻结中：不让迟到 autosave 写回旧草稿
    const bp = persistableBodyParts(content.bodyParts);
    await api.saveDraft(k, {
      text: content.text,
      files: [...content.files],
      ...(content.attachments?.length ? { attachments: content.attachments.map((a) => ({ ...a })) } : {}),
      ...(bp ? { bodyParts: bp } : {}),
    } satisfies DesktopDraftEntry);
    mem.savedVersion = Math.max(mem.savedVersion, versionAtSchedule);
    if (mem.version <= mem.savedVersion) {
      mem.dirty = false;
      mem.lastError = null;
      notify(k);
    }
  }).catch((e) => {
    mem.dirty = true;
    if (isDraftConflict(e)) {
      // 冲突：暂停自动写（含 unmount force），保留本地编辑与新版草稿供显式选择。
      mem.savePaused = true;
      mem.conflict = latestPersistedDraft(api, k);
      mem.lastError = '草稿冲突：磁盘草稿已被更新，自动保存已暂停（本地输入保留）。';
    } else {
      mem.lastError = '草稿保存失败，已保留本地编辑。' + errText(e);
    }
    notify(k);
    api.reportError(e);
  });
  mem.chain = run.then(() => undefined, () => undefined);
  return run;
}

function scheduleExternalDraftSave(api: DesktopViewApi, key: string, mem: MemoryDraft): void {
  if (mem.timer !== null) {
    clearTimeout(mem.timer);
    mem.timer = null;
  }
  const v = ++mem.version;
  mem.dirty = true;
  if (mem.savePaused) return;
  const content: DraftSnapshot = {
    text: mem.text,
    files: [...mem.files],
    attachments: [...mem.attachments],
    bodyParts: persistableBodyParts(mem.bodyParts),
  };
  void persistMemDraft(api, key, content, v, false);
}

function flushRecalledBuffer(api: DesktopViewApi, key: string, mem: MemoryDraft): boolean {
  const buf = mem.recalledBuffer;
  if (!buf) return false;
  mem.recalledBuffer = null;
  const merged = mergeRecalledDraftParts(mem.text, mem.bodyParts, buf.texts, buf.bodyPartsList);
  const nextAtts = dedupeAttachmentMetas(mem.attachments, buf.attachments, MAX_DRAFT_ATTACHMENTS);
  const changed =
    merged.text !== mem.text ||
    !sameBodyParts(merged.bodyParts, mem.bodyParts) ||
    nextAtts.length !== mem.attachments.length ||
    !nextAtts.every((a, i) => a.id === mem.attachments[i]?.id);
  if (!changed) return false;
  mem.text = merged.text;
  mem.bodyParts = merged.bodyParts;
  mem.attachments = nextAtts;
  scheduleExternalDraftSave(api, key, mem);
  return true;
}

export function mergeRecalledByTarget(
  api: DesktopViewApi,
  identity: DesktopIdentity,
  target: { kind: 'primary'; id: string } | { kind: 'room'; id: string },
  recalledTexts: readonly string[],
  recalledAttachments: readonly ImageAttachment[] = [],
  recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
): boolean {
  const key = resolveTargetDraftKeySync(identity, target);
  if (!key) return false;
  const mem = getMem(key);
  if (mem.attempt) {
    const buffered = stashRecalledBuffer(mem, recalledTexts, recalledAttachments, recalledBodyParts);
    if (buffered) notify(key);
    return buffered;
  }
  hydrateMemFromSnapshotIfClean(api, key, mem);
  const incomingAtts = recalledAttachments.map((a) => ({ ...a }));
  const merged = mergeRecalledDraftParts(mem.text, mem.bodyParts, recalledTexts, recalledBodyParts);
  const nextAtts = dedupeAttachmentMetas(mem.attachments, incomingAtts, MAX_DRAFT_ATTACHMENTS);
  if (
    merged.text === mem.text &&
    sameBodyParts(merged.bodyParts, mem.bodyParts) &&
    nextAtts.length === mem.attachments.length &&
    nextAtts.every((a, i) => a.id === mem.attachments[i]?.id)
  ) {
    return false;
  }
  mem.text = merged.text;
  mem.bodyParts = merged.bodyParts;
  mem.attachments = nextAtts;
  scheduleExternalDraftSave(api, key, mem);
  notify(key);
  return true;
}

/**
 * 共享草稿 + 发送 attempt 管理（conversations 组件使用）。
 * - 模块内存按 draftKey 保留编辑与 attempt，切换视图/Bot 回来仍恢复原 ID 与锁。
 * - 保存串行 + 版本锁：较早保存完成不会把较新编辑标 clean；失败保留输入并可见可重试。
 * - beginSend 同步加锁冻结完整 input 与清稿 expected（baseDraft+draft）。（清稿只走 shared.clearDraft CAS）
 * - confirmCleared/retryClearAfterVerify 用 clearDraft(key,[baseDraft,draft]) 取得持久化确认：
 *   冲突时保留新版磁盘草稿与原锁（供查看/采用），绝不擦掉别人更新的草稿。
 * - 所有 attempt 操作以 handle（key+attemptId）定位并核对，避免旧结果污染新草稿。
 * - cleared 只在本地空草稿保存成功时置 true，后续错误不清除；只读对账据 cleared+确定终态结束 attempt。
 * - 内部最小订阅集合：旧异步结束后通知新挂载视图。
 */
export function useDrafts(opts: {
  api: DesktopViewApi;
  identity: DesktopIdentity | null;
  target: { kind: 'primary' | 'room'; id: string };
}): DraftWidgetState {
  const { api, identity, target } = opts;
  const [key, setKey] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [bodyParts, setBodyParts] = useState<BodyPart[]>([]);
  const [files, setFiles] = useState<DesktopDraftFileRef[]>([]);
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<DraftAttempt | null>(null);
  const [savePaused, setSavePaused] = useState(false);
  const [conflict, setConflict] = useState<DraftSnapshot | null>(null);
  const keyRef = useRef<string | null>(null);
  keyRef.current = key;
  const pendingBuf = useRef<DraftSnapshot | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!identity) {
      setKey(null);
      setError(null);
      return;
    }
    api.draftKey(identity, target).then((k) => {
      resolvedDraftKeys.set(draftKeyRawInput(identity, target), k);
      if (!cancelled) setKey(k);
    }).catch((e) => {
      if (!cancelled) {
        setKey(null);
        setError('草稿键获取失败：' + errText(e));
      }
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, identity, target.kind, target.id]);

  useEffect(() => {
    if (!key) return;
    const mem = getMem(key);
    if (pendingBuf.current) {
      const bufParts = partsFromDraftTextOrParts(pendingBuf.current.text, pendingBuf.current.bodyParts);
      const merged = mem.text || mem.bodyParts.length > 0
        ? mergeRecalledDraftParts(pendingBuf.current.text, bufParts, [mem.text], [mem.bodyParts])
        : { text: pendingBuf.current.text, bodyParts: bufParts };
      mem.text = merged.text;
      mem.bodyParts = merged.bodyParts;
      mem.files = [...mem.files, ...pendingBuf.current.files];
      mem.attachments = dedupeAttachmentMetas(
        pendingBuf.current.attachments ?? [],
        mem.attachments,
        MAX_DRAFT_ATTACHMENTS,
      );
      mem.dirty = true;
      pendingBuf.current = null;
      setDirty(true);
    } else {
      hydrateMemFromSnapshotIfClean(api, key, mem);
    }
    setText(mem.text);
    setBodyParts(cloneBodyParts(mem.bodyParts));
    setFiles([...mem.files]);
    setAttachments([...mem.attachments]);
    setDirty(mem.dirty);
    setError(mem.lastError);
    setAttempt(mem.attempt ? { ...mem.attempt, input: { ...mem.attempt.input } } : null);
    setBusy(isMidFlight(mem));
    setSavePaused(mem.savePaused);
    setConflict(mem.conflict);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (!key) return;
    return subscribe(key, () => {
      const mem = getMem(key);
      setText(mem.text);
      setBodyParts(cloneBodyParts(mem.bodyParts));
      setFiles([...mem.files]);
      setAttachments([...mem.attachments]);
      setDirty(mem.dirty);
      setError(mem.lastError);
      setAttempt(mem.attempt ? { ...mem.attempt, input: { ...mem.attempt.input } } : null);
      setBusy(isMidFlight(mem));
      setSavePaused(mem.savePaused);
      setConflict(mem.conflict);
    });
  }, [key]);

  /** 排队在途保存；调用方已同步加锁，这里只等待链排空。 */
  const waitQuiet = useCallback(async (handle: DraftHandle): Promise<void> => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    try {
      if (cur.mem.chain) await cur.mem.chain;
    } catch { /* chain 已吞错，不泄漏 */ }
  }, []);

  /** 保存具体 capture 的 key/内容/版本；attempt 存在时跳过（不写回冻结/旧内容）；savePaused 时一律跳过（含 force）。 */
  const persist = useCallback((k: string, content: DraftSnapshot, versionAtSchedule: number, force: boolean): Promise<void> => {
    return persistMemDraft(api, k, content, versionAtSchedule, force);
  }, [api]);

  const persistRef = useRef(persist);
  persistRef.current = persist;

  const scheduleAutoSave = useCallback(() => {
    const k = keyRef.current;
    if (!k) return;
    const mem = getMem(k);
    if (mem.savePaused) {
      // 冲突未解决：不能带新 revision 自动重写别人的草稿；等显式动作。
      mem.dirty = true;
      setDirty(true);
      notify(k);
      return;
    }
    if (mem.timer !== null) clearTimeout(mem.timer);
    const v = ++mem.version;
    mem.dirty = true;
    setDirty(true);
    const content: DraftSnapshot = {
      text: mem.text,
      files: [...mem.files],
      attachments: [...mem.attachments],
      bodyParts: persistableBodyParts(mem.bodyParts),
    };
    mem.timer = setTimeout(() => {
      mem.timer = null;
      void persist(k, content, v, false);
    }, 700);
  }, [persist]);

  const editText = useCallback((v: string) => {
    const k = keyRef.current;
    const mem = k ? getMem(k) : null;
    if (mem && mem.attempt) return; // attempt 未结束：不可修改/生成新 ID
    const nextParts: BodyPart[] = v ? [{ type: 'text', text: v }] : [];
    setText(v);
    setBodyParts(nextParts);
    if (mem) {
      mem.text = v;
      mem.bodyParts = nextParts;
    } else {
      const prev = pendingBuf.current ?? { text: '', files: [], attachments: [], bodyParts: [] };
      pendingBuf.current = { text: v, files: prev.files, attachments: prev.attachments, bodyParts: nextParts };
    }
    scheduleAutoSave();
  }, [scheduleAutoSave]);

  const editBodyParts = useCallback((parts: readonly BodyPart[]) => {
    const k = keyRef.current;
    const mem = k ? getMem(k) : null;
    if (mem && mem.attempt) return;
    const normalized = safeNormalizeDraftParts(parts);
    const nextText = flattenBodyParts(normalized);
    setBodyParts(cloneBodyParts(normalized));
    setText(nextText);
    if (mem) {
      mem.bodyParts = normalized;
      mem.text = nextText;
    } else {
      const prev = pendingBuf.current ?? { text: '', files: [], attachments: [], bodyParts: [] };
      pendingBuf.current = {
        text: nextText,
        files: prev.files,
        attachments: prev.attachments,
        bodyParts: normalized,
      };
    }
    scheduleAutoSave();
  }, [scheduleAutoSave]);

  const addFile = useCallback((ref: DesktopDraftFileRef) => {
    const k = keyRef.current;
    const mem = k ? getMem(k) : null;
    if (mem && mem.attempt) return;
    if (mem) {
      mem.files = [...mem.files, ref];
      setFiles(mem.files);
    } else {
      const prev = pendingBuf.current ?? { text: '', files: [], attachments: [], bodyParts: [] };
      pendingBuf.current = { text: prev.text, files: [...prev.files, ref], attachments: prev.attachments, bodyParts: prev.bodyParts };
      setFiles(pendingBuf.current.files);
    }
    scheduleAutoSave();
  }, [scheduleAutoSave]);

  const removeFile = useCallback((index: number) => {
    const k = keyRef.current;
    const mem = k ? getMem(k) : null;
    if (mem && mem.attempt) return;
    if (mem) {
      mem.files = mem.files.filter((_, i) => i !== index);
      setFiles(mem.files);
    } else {
      const prev = pendingBuf.current ?? { text: '', files: [], attachments: [], bodyParts: [] };
      pendingBuf.current = { text: prev.text, files: prev.files.filter((_, i) => i !== index), attachments: prev.attachments, bodyParts: prev.bodyParts };
      setFiles(pendingBuf.current.files);
    }
    scheduleAutoSave();
  }, [scheduleAutoSave]);

  const addAttachment = useCallback((att: ImageAttachment, expectedKey?: string): boolean => {
    const k = keyRef.current;
    // 原子归属校验：发起时冻结的 key 与当前 keyRef 必须一致，否则结果写入新 Bot 的草稿。
    if (expectedKey !== undefined && k !== expectedKey) return false;
    const mem = k ? getMem(k) : null;
    if (mem && mem.attempt) return false;
    const copy = { ...att };
    if (mem) {
      if (mem.attachments.some((a) => a.id === att.id)) return false;
      if (mem.attachments.length >= MAX_DRAFT_ATTACHMENTS) return false;
      mem.attachments = [...mem.attachments, copy];
      setAttachments(mem.attachments);
    } else {
      const prev = pendingBuf.current ?? { text: '', files: [], attachments: [], bodyParts: [] };
      const prevAtt = prev.attachments ?? [];
      if (prevAtt.some((a) => a.id === att.id)) return false;
      if (prevAtt.length >= MAX_DRAFT_ATTACHMENTS) return false;
      pendingBuf.current = { text: prev.text, files: prev.files, attachments: [...prevAtt, copy], bodyParts: prev.bodyParts };
      setAttachments(pendingBuf.current.attachments ?? []);
    }
    scheduleAutoSave();
    return true;
  }, [scheduleAutoSave]);

  const removeAttachment = useCallback((index: number) => {
    const k = keyRef.current;
    const mem = k ? getMem(k) : null;
    if (mem && mem.attempt) return;
    if (mem) {
      mem.attachments = mem.attachments.filter((_, i) => i !== index);
      setAttachments(mem.attachments);
    } else {
      const prev = pendingBuf.current ?? { text: '', files: [], attachments: [], bodyParts: [] };
      pendingBuf.current = { text: prev.text, files: prev.files, attachments: (prev.attachments ?? []).filter((_, i) => i !== index), bodyParts: prev.bodyParts };
      setAttachments(pendingBuf.current.attachments ?? []);
    }
    scheduleAutoSave();
  }, [scheduleAutoSave]);

  const mergeRecalled = useCallback((
    recalledTexts: readonly string[],
    recalledAttachments: readonly ImageAttachment[] = [],
    expectedKey?: string,
    recalledBodyParts?: readonly (readonly BodyPart[] | undefined)[],
  ): boolean => {
    const k = keyRef.current;
    if (expectedKey !== undefined && k !== expectedKey) return false;
    const mem = k ? getMem(k) : null;
    if (mem && mem.attempt) {
      const buffered = stashRecalledBuffer(mem, recalledTexts, recalledAttachments, recalledBodyParts);
      if (buffered && k) notify(k);
      return buffered;
    }
    const incomingAtts = recalledAttachments.map((a) => ({ ...a }));
    if (mem && k) {
      const merged = mergeRecalledDraftParts(mem.text, mem.bodyParts, recalledTexts, recalledBodyParts);
      const nextAtts = dedupeAttachmentMetas(mem.attachments, incomingAtts, MAX_DRAFT_ATTACHMENTS);
      if (
        merged.text === mem.text &&
        sameBodyParts(merged.bodyParts, mem.bodyParts) &&
        nextAtts.length === mem.attachments.length &&
        nextAtts.every((a, i) => a.id === mem.attachments[i]?.id)
      ) {
        return false;
      }
      mem.text = merged.text;
      mem.bodyParts = merged.bodyParts;
      mem.attachments = nextAtts;
      setText(merged.text);
      setBodyParts(cloneBodyParts(merged.bodyParts));
      setAttachments(nextAtts);
      scheduleAutoSave();
      notify(k);
      return true;
    }
    const prev = pendingBuf.current ?? { text: '', files: [], attachments: [], bodyParts: [] };
    const prevParts = partsFromDraftTextOrParts(prev.text, prev.bodyParts);
    const merged = mergeRecalledDraftParts(prev.text, prevParts, recalledTexts, recalledBodyParts);
    const nextAtts = dedupeAttachmentMetas(prev.attachments ?? [], incomingAtts, MAX_DRAFT_ATTACHMENTS);
    const prevAtts = prev.attachments ?? [];
    if (
      merged.text === prev.text &&
      sameBodyParts(merged.bodyParts, prevParts) &&
      nextAtts.length === prevAtts.length &&
      nextAtts.every((a, i) => a.id === prevAtts[i]?.id)
    ) {
      return false;
    }
    pendingBuf.current = { text: merged.text, files: prev.files, attachments: nextAtts, bodyParts: merged.bodyParts };
    setText(merged.text);
    setBodyParts(cloneBodyParts(merged.bodyParts));
    setAttachments(nextAtts);
    scheduleAutoSave();
    return true;
  }, [scheduleAutoSave]);

  const retrySave = useCallback(() => {
    const k = keyRef.current;
    if (!k) return;
    const mem = getMem(k);
    if (mem.attempt) return;
    // 显式"保存当前编辑"是解除暂停的唯一普通草稿途径；再冲突则重新暂停。
    mem.savePaused = false;
    mem.conflict = null;
    setSavePaused(false);
    setConflict(null);
    void persist(
      k,
      {
        text: mem.text,
        files: [...mem.files],
        attachments: [...mem.attachments],
        bodyParts: persistableBodyParts(mem.bodyParts),
      },
      mem.version,
      true,
    );
  }, [persist]);

  /** 同步加锁 + 冻结完整输入与清稿 expected（首 await 前）。 */
  const beginSend = useCallback((input: PendingEnqueueInput): { key: string; handle: DraftHandle; attempt: DraftAttempt } | null => {
    const k = keyRef.current;
    if (!k) return null;
    if (!identity) return null;
    if (input.kind === 'primary' ? !input.requestId : !input.messageId) return null;
    // 图片-only 或中心文件芯片-only 提交允许纯文本为空；仍要求 kind 对应业务 ID。
    const primaryInput = input.kind === 'primary' ? input : null;
    const hasAttachments = primaryInput ? (primaryInput.attachments?.length ?? 0) > 0 : false;
    const hasFileRefs = Boolean(input.bodyParts && extractCenterFileRefs(input.bodyParts).length > 0);
    if (!input.text.trim() && !hasAttachments && !hasFileRefs) return null;
    const mem = getMem(k);
    if (mem.attempt) return null;
    // 未解决的草稿冲突下不允许发送：否则清稿 expected 会包含别人更新的版本。
    if (mem.savePaused) return null;
    if (mem.timer !== null) {
      clearTimeout(mem.timer);
      mem.timer = null;
    }
    const attemptId = crypto.randomUUID();
    const persisted = latestPersistedDraft(api, k);
    const frozenDraftParts = persistableBodyParts(mem.bodyParts);
    const frozenInput: PendingEnqueueInput = input.bodyParts
      ? { ...input, bodyParts: cloneBodyParts(input.bodyParts) }
      : { ...input };
    const attemptRecord: DraftAttempt = {
      id: attemptId,
      owner: { ...identity },
      kind: input.kind,
      phase: 'locked',
      input: frozenInput,
      pendingId: null,
      error: null,
      cleared: false,
      baseDraft: persisted ? copyDraft(persisted) : { text: '', files: [] },
      draft: {
        text: mem.text,
        files: mem.files.map((f) => ({ ...f })),
        ...(mem.attachments.length ? { attachments: mem.attachments.map((a) => ({ ...a })) } : {}),
        ...(frozenDraftParts ? { bodyParts: frozenDraftParts } : {}),
      },
    };
    mem.attempt = attemptRecord;
    mem.conflict = null;
    setConflict(null);
    setAttempt({ ...attemptRecord, input: { ...attemptRecord.input } });
    setBusy(true);
    notify(k);
    // 返回实际冻结副本：composer 只发送这份 input，await 后不重组身份/replyTo。
    return { key: k, handle: { key: k, attemptId }, attempt: { ...attemptRecord, input: { ...attemptRecord.input } } };
  }, [api, identity]);

  const setPending = useCallback((handle: DraftHandle, pendingId: string) => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    cur.mem.attempt = { ...cur.attempt, phase: 'enqueued', pendingId };
    setAttempt(cur.mem.attempt);
    notify(handle.key);
  }, []);

  /**
   * 用 shared.clearDraft(key,[baseDraft,draft]) 做持久化 CAS：只有匹配空草稿或冻结版本才允许清空；
   * 冲突时保留新版磁盘草稿与原锁（供展示/采用），非冲突失败保留原内容与锁。
   */
  const confirmCleared = useCallback(async (handle: DraftHandle): Promise<'cleared' | 'conflict' | 'failed'> => {
    const started = currentAttempt(handle);
    if (!started) return 'failed';
    const expected: readonly DesktopDraftEntry[] = [
      copyDraft(started.attempt.baseDraft),
      copyDraft(started.attempt.draft),
    ];
    try {
      await api.clearDraft(handle.key, expected);
    } catch (e) {
      const failed = currentAttempt(handle);
      const conflictWith = isDraftConflict(e) ? latestPersistedDraft(api, handle.key) : null;
      if (failed) {
        failed.mem.conflict = conflictWith;
        failed.mem.attempt = { ...failed.attempt, phase: 'failed', error: '草稿尚未清空（草稿冲突）。' };
        setAttempt(failed.mem.attempt);
        setConflict(conflictWith);
        setBusy(false);
        notify(handle.key);
      }
      api.reportError(e);
      return isDraftConflict(e) ? 'conflict' : 'failed';
    }
    // 写入成功才清内存/标 clean；保存期间不得被新 attempt 覆盖
    const cur = currentAttempt(handle);
    if (!cur) return 'cleared';
    const mem = cur.mem;
    mem.text = '';
    mem.bodyParts = [];
    mem.files = [];
    mem.attachments = [];
    mem.dirty = false;
    mem.lastError = null;
    mem.conflict = null;
    mem.version += 1;
    mem.savedVersion = mem.version;
    mem.attempt = { ...cur.attempt, phase: 'cleared', cleared: true };
    setText('');
    setBodyParts([]);
    setFiles([]);
    setAttachments([]);
    setDirty(false);
    setError(null);
    setConflict(null);
    setAttempt(mem.attempt);
    setBusy(true);
    notify(handle.key);
    return 'cleared';
  }, [api]);

  const finishSend = useCallback((handle: DraftHandle) => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    verifiedRecords.delete(cur.attempt.id);
    cur.mem.attempt = null;
    const flushed = flushRecalledBuffer(api, handle.key, cur.mem);
    setAttempt(null);
    setBusy(false);
    if (flushed) {
      setText(cur.mem.text);
      setBodyParts(cloneBodyParts(cur.mem.bodyParts));
      setAttachments([...cur.mem.attachments]);
      setDirty(cur.mem.dirty);
    }
    notify(handle.key);
  }, [api]);

  const markNotSent = useCallback((handle: DraftHandle, errorText: string) => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    // 已有队列记录时不得声称未入队：降级为 unconfirmed 并保留原 ID。
    cur.mem.attempt = cur.attempt.pendingId
      ? { ...cur.attempt, phase: 'unconfirmed', error: errorText }
      : { ...cur.attempt, phase: 'not-sent', error: errorText };
    setAttempt(cur.mem.attempt);
    setBusy(false);
    notify(handle.key);
  }, []);

  const markFailed = useCallback((handle: DraftHandle, errorText: string) => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    cur.mem.attempt = { ...cur.attempt, phase: 'failed', error: errorText };
    setAttempt(cur.mem.attempt);
    setBusy(false);
    notify(handle.key);
  }, []);

  const markUnconfirmed = useCallback((handle: DraftHandle) => {
    const cur = currentAttempt(handle);
    if (!cur) return;
    // cleared/input/owner/pendingId 原样保留，只改阶段。
    cur.mem.attempt = { ...cur.attempt, phase: 'unconfirmed' };
    setAttempt(cur.mem.attempt);
    setBusy(false);
    notify(handle.key);
  }, []);

  /**
   * 只读对账。返回 ReconcileOutcome：
   * - finished：查到确定受理/终态且草稿已清空 → 已结束本地 attempt。
   * - kept：查到记录但状态未知/未终态 → 保持锁。
   * - ready-clear-retry：查到记录且本地清空失败 → 允许显式重试本地清空。
   * - unconfirmed：查不到 → 保持未确认与锁（绝不重新 enqueue/换 ID）。
   */
  const reconcile = useCallback(async (handle: DraftHandle, options?: { silent?: boolean }): Promise<ReconcileOutcome> => {
    const started = currentAttempt(handle);
    if (!started) {
      return {
        action: 'kept', found: false, recordId: null, recordState: null,
        note: '本地 attempt 已结束或被新发送替换，未查询。',
      };
    }
    const owner = started.attempt.owner;
    const input = started.attempt.input;
    const current = api.identity;
    if (
      !current ||
      current.profileId !== owner.profileId ||
      (current.kind === 'local' && current.targetDeviceId !== owner.targetDeviceId) ||
      current.kind !== owner.kind
    ) {
      // 冻结 owner 的 generation 在断开/重连后必然过期；先核对同 profile/target/kind，不匹配保持锁。
      return {
        action: 'kept', found: false, recordId: null, recordState: null,
        note: '当前连接与冻结 attempt 不同（profile/target/kind）；请回到原连接后对账，保持锁与冻结 ID。',
      };
    }
    // 只读查询用当前 generation，冻结 owner/input 不变。
    const queryIdentity: DesktopIdentity = api.identityForTarget(owner.targetDeviceId);
    const pendingId = started.attempt.pendingId;
    let found: PendingRecord | null = null;
    let queryError: string | null = null;

    if (pendingId) {
      try {
        found = await api.pending(queryIdentity, 'pending_get', { id: pendingId });
      } catch (e) {
        if (!options?.silent) api.reportError(e);
        queryError = errText(e);
      }
      // sending/unconfirmed 或本地未命中：显式只读 reconcile（需 transport），绝不 send。
      if ((!found || found.state === 'sending' || found.state === 'unconfirmed') && api.transportConnected) {
        try {
          found = await api.pending(queryIdentity, 'pending_reconcile', { id: pendingId });
        } catch (e) {
          if (!options?.silent) api.reportError(e);
          queryError = errText(e);
        }
      }
    }

    let exhausted = true;
    if (!found) {
      // 未知 pending.id：pending_list 分页按冻结业务 ID + 文本/replyTo 匹配，不 enqueue/不换 ID。
      let cursor: PendingCursor | null = null;
      exhausted = false;
      for (let pageNo = 0; pageNo < 20; pageNo += 1) {
        let page: PendingListPage;
        try {
          page = await api.pending(queryIdentity, 'pending_list', { options: { limit: 50, cursor } });
        } catch (e) {
          if (!options?.silent) api.reportError(e);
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
        action: 'kept', found: found !== null, recordId: found ? found.id : null,
        recordState: found ? found.state : null,
        note: '查询结果返回时本地 attempt 已变化，未应用；保持原记录信息。',
      };
    }

    if (!found) {
      return {
        action: 'unconfirmed', found: false, recordId: null, recordState: null,
        note: queryError
          ? `查询失败（${queryError}）；保持未确认与锁，绝不自动补发。`
          : exhausted
            ? '队列全部分页中未命中原记录；保持未确认与锁，绝不自动补发。'
            : '已检索 20 页仍未命中（队列可能更长，未遍历完）；保持未确认与锁，绝不自动补发。',
      };
    }

    const state = recordStateOf(found);
    const definite = state === 'accepted' || state === 'rejected';
    verifiedRecords.set(cur.attempt.id, { recordId: found.id, definite });
    // 采纳发现的原记录 id（只在缺省或不同时更新，input/owner 不变）。
    if (cur.attempt.pendingId !== found.id) {
      cur.mem.attempt = { ...cur.attempt, pendingId: found.id };
      setAttempt(cur.mem.attempt);
      notify(handle.key);
    }
    if (cur.attempt.cleared && definite) {
      // 已确认本地清空且原记录确定受理/终态：只结束本地 attempt，不自动发送。
      finishSend(handle);
      return { action: 'finished', found: true, recordId: found.id, recordState: state, note: null };
    }
    if (!cur.attempt.cleared) {
      if (cur.mem.conflict) {
        // 磁盘上有更新版本：不能重试清空（会擦掉新版），改为显式“采用新版并结束旧尝试”。
        return {
          action: 'kept', found: true, recordId: found.id, recordState: state,
          note: `对账：已核实原记录 ${found.id}（${state}）；草稿冲突尚未解决，请选“保留新版草稿，结束旧尝试”，不会清磁盘也不会发送。`,
        };
      }
      // 清稿失败/未清：显示原记录，允许显式重试本地清空。
      return { action: 'ready-clear-retry', found: true, recordId: found.id, recordState: state, note: null };
    }
    return { action: 'kept', found: true, recordId: found.id, recordState: state, note: null };
  }, [api, finishSend]);

  const releaseIfNotSent = useCallback((handle: DraftHandle): { ok: boolean; error?: string } => {
    const cur = currentAttempt(handle);
    if (!cur) return { ok: false, error: 'attempt 不存在或已结束' };
    // 已有队列记录 / 已入队成功后任何阶段都不得释放，避免误解锁后换 ID 重发。
    if (cur.attempt.pendingId) return { ok: false, error: '已有队列记录，不允许释放编辑' };
    if (cur.attempt.phase !== 'not-sent') {
      return { ok: false, error: '仅确定未入队（not-sent）可释放编辑' };
    }
    verifiedRecords.delete(cur.attempt.id);
    cur.mem.attempt = null;
    const flushed = flushRecalledBuffer(api, handle.key, cur.mem);
    setAttempt(null);
    setBusy(false);
    if (flushed) {
      setText(cur.mem.text);
      setBodyParts(cloneBodyParts(cur.mem.bodyParts));
      setAttachments([...cur.mem.attachments]);
      setDirty(cur.mem.dirty);
    }
    notify(handle.key);
    return { ok: true };
  }, [api]);

  const retryClearAfterVerify = useCallback(async (handle: DraftHandle): Promise<'cleared' | 'conflict' | 'failed'> => {
    const cur = currentAttempt(handle);
    if (!cur) return 'failed';
    // 必须有本轮只读对账确认过的原记录依据，不能仅凭 pendingId 非空。
    const verified = verifiedRecords.get(cur.attempt.id);
    if (!verified || verified.recordId !== cur.attempt.pendingId) return 'failed';
    // 同样走 clearDraft CAS：磁盘出现更新版本时再次冲突，绝不清除新版。
    const expected: readonly DesktopDraftEntry[] = [
      copyDraft(cur.attempt.baseDraft),
      copyDraft(cur.attempt.draft),
    ];
    try {
      await api.clearDraft(handle.key, expected);
    } catch (e) {
      const conflictWith = isDraftConflict(e) ? latestPersistedDraft(api, handle.key) : null;
      const failed = currentAttempt(handle);
      if (failed) {
        failed.mem.conflict = conflictWith;
        failed.mem.attempt = { ...failed.attempt, error: '草稿尚未清空。' };
        setAttempt(failed.mem.attempt);
        setConflict(conflictWith);
      }
      api.reportError(e);
      return isDraftConflict(e) ? 'conflict' : 'failed';
    }
    // 保存后重检同一 handle 再更新共享草稿，不覆盖新 attempt。
    const again = currentAttempt(handle);
    if (!again) return 'failed';
    again.mem.text = '';
    again.mem.bodyParts = [];
    again.mem.files = [];
    again.mem.attachments = [];
    again.mem.dirty = false;
    again.mem.lastError = null;
    again.mem.conflict = null;
    again.mem.version += 1;
    again.mem.savedVersion = again.mem.version;
    again.mem.attempt = { ...again.attempt, phase: 'cleared', cleared: true };
    setText('');
    setBodyParts([]);
    setFiles([]);
    setAttachments([]);
    setDirty(false);
    setError(null);
    setConflict(null);
    setAttempt(again.mem.attempt);
    setBusy(true);
    notify(handle.key);
    if (verified.definite) {
      // 原记录已确定受理/终态：结束本地 attempt（只做本地清空，不触发远程 send）。
      finishSend(handle);
    }
    return 'cleared';
  }, [api, finishSend]);

  /**
   * 草稿冲突 + 原记录已只读核实后的明确动作：
   * 只把本地编辑改成本轮读到的新版草稿并结束旧 attempt；不清磁盘、不发送，原队列记录保留。
   */
  const adoptNewerDraftAndFinish = useCallback((handle: DraftHandle): { ok: boolean; error?: string } => {
    const cur = currentAttempt(handle);
    if (!cur) return { ok: false, error: 'attempt 不存在或已结束' };
    const newer = cur.mem.conflict;
    if (!newer) return { ok: false, error: '尚未读到新版持久草稿，请先查询原记录' };
    const verified = verifiedRecords.get(cur.attempt.id);
    if (!verified || !cur.attempt.pendingId || verified.recordId !== cur.attempt.pendingId) {
      return { ok: false, error: '请先只读核实原队列记录，未知记录不能释放' };
    }
    cur.mem.text = newer.text;
    cur.mem.bodyParts = partsFromDraftTextOrParts(newer.text, newer.bodyParts);
    cur.mem.files = newer.files.map((f) => ({ ...f }));
    cur.mem.attachments = (newer.attachments ?? []).map((a) => ({ ...a }));
    cur.mem.dirty = false;
    cur.mem.lastError = null;
    cur.mem.conflict = null;
    cur.mem.savePaused = false;
    cur.mem.version += 1;
    cur.mem.savedVersion = cur.mem.version;
    cur.mem.attempt = null;
    verifiedRecords.delete(cur.attempt.id);
    flushRecalledBuffer(api, handle.key, cur.mem);
    setText(cur.mem.text);
    setBodyParts(cloneBodyParts(cur.mem.bodyParts));
    setFiles(cur.mem.files);
    setAttachments([...cur.mem.attachments]);
    setDirty(cur.mem.dirty);
    setError(cur.mem.lastError);
    setConflict(null);
    setSavePaused(false);
    setAttempt(null);
    setBusy(false);
    notify(handle.key);
    return { ok: true };
  }, [api]);

  const adoptPersistedDraft = useCallback(async (key: string): Promise<{ ok: boolean; error?: string }> => {
    const mem = getMem(key);
    if (mem.chain) await mem.chain;
    if (keyRef.current !== key) return { ok: false, error: '当前聊天已切换' };
    if (mem.attempt) return { ok: false, error: '发送尝试仍被锁定' };
    const snapshot = api.snapshot;
    if (!snapshot) return { ok: false, error: '持久草稿尚未加载' };
    const saved = snapshot.state.drafts[key] ?? { text: '', files: [] };
    if (mem.timer !== null) { clearTimeout(mem.timer); mem.timer = null; }
    mem.text = saved.text;
    mem.bodyParts = partsFromDraftTextOrParts(saved.text, saved.bodyParts);
    mem.files = saved.files.map(file => ({ ...file }));
    mem.attachments = (saved.attachments ?? []).map(a => ({ ...a }));
    mem.dirty = false;
    mem.lastError = null;
    mem.conflict = null;
    mem.savePaused = false;
    mem.version += 1;
    mem.savedVersion = mem.version;
    flushRecalledBuffer(api, key, mem);
    setText(mem.text);
    setBodyParts(cloneBodyParts(mem.bodyParts));
    setFiles([...mem.files]);
    setAttachments([...mem.attachments]);
    setDirty(mem.dirty);
    setError(mem.lastError);
    setConflict(null);
    setSavePaused(false);
    notify(key);
    return { ok: true };
  }, [api]);

  useEffect(() => {
    return () => {
      const k = keyRef.current;
      if (!k) return;
      const mem = getMem(k);
      if (mem.timer !== null) {
        clearTimeout(mem.timer);
        mem.timer = null;
      }
      if (mem.attempt) return; // 发送 attempt 冻结中：不写回旧内容
      if (mem.savePaused) return; // 冲突未解决：即使卸载也不自动覆盖别人更新的草稿
      if (mem.dirty) {
        void persistRef.current(
          k,
          {
            text: mem.text,
            files: [...mem.files],
            attachments: [...mem.attachments],
            bodyParts: persistableBodyParts(mem.bodyParts),
          },
          mem.version,
          true,
        );
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    key,
    text,
    bodyParts,
    files,
    attachments,
    dirty,
    busy,
    error,
    savePaused,
    conflict,
    attempt,
    editText,
    editBodyParts,
    addFile,
    removeFile,
    addAttachment,
    removeAttachment,
    mergeRecalled,
    retrySave,
    beginSend,
    waitQuiet,
    setPending,
    confirmCleared,
    finishSend,
    markNotSent,
    markFailed,
    markUnconfirmed,
    reconcile,
    releaseIfNotSent,
    retryClearAfterVerify,
    adoptNewerDraftAndFinish,
    adoptPersistedDraft,
  };
}
