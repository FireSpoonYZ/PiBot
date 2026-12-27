// 模块 2：Pi Durable 本机主私聊的只读 helper。
// 不启动调度、不写记录、不合成回答；由后续运行时集成 worker 调用。
import { createHash } from 'node:crypto';
import { ResetEntry, SessionFailed, StorageRequestError } from '@earendil-works/pi-durable';
import { BotSessionState, augmentSessionTurnByTask, deriveEntryAttribution, questionnaireWaitKey } from './bot-session-context.js';
import { TurnNoticeState, readTaskTurnNotices } from './generation-failure.js';
import { stripLegacyAttachmentPromptBlocks } from './attachments.js';
import { HOST_CENTER_FILES_DATA_PREFIX } from './runtime-live-projection.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const RESET_KIND = ResetEntry.kind;
const RESET_SCAN_LIMIT = 200;
// 给 JSON/IPC 信封留出空间；历史总量和单条记录没有这个大小限制。
const TRANSFER_PAGE_BYTES = 256 * 1024;
const ENTRY_CHUNK_UNITS = 64 * 1024;
const CHUNK_CURSOR_KIND = 'history-entry-chunk';
const TAIL_CURSOR_KIND = 'primary-history-tail';
const TAIL_CURSOR_KEYS = new Set(['kind', 'afterEntryId', 'clearedThroughEntryId', 'lineage', 'waitsDigest']);

function invalidArgument(message) {
  const err = new Error(message);
  err.code = 'INVALID_ARGUMENT';
  return err;
}

/**
 * 不暴露原生数字 conversation.id：按会话 ID 派生不透明谱系指纹，编辑分叉换原生会话
 * （即使公开 primaryConversationId 不变）时必定变化。
 */
export function historyLineage(conversationId, botId) {
  return createHash('sha256')
    .update(`primary-history-v1\u0000${botId ?? ''}\u0000${String(conversationId ?? '')}`)
    .digest('base64url')
    .slice(0, 22);
}

function parseTailCursor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.kind !== TAIL_CURSOR_KIND) {
    return null;
  }
  const keys = Object.keys(value);
  if (keys.length !== TAIL_CURSOR_KEYS.size || keys.some((key) => !TAIL_CURSOR_KEYS.has(key))) {
    throw invalidArgument('invalid history tail cursor');
  }
  if (!Number.isSafeInteger(value.afterEntryId) || value.afterEntryId < 0) {
    throw invalidArgument('invalid history tail cursor');
  }
  if (!Number.isSafeInteger(value.clearedThroughEntryId) || value.clearedThroughEntryId < 0) {
    throw invalidArgument('invalid history tail cursor');
  }
  if (
    typeof value.lineage !== 'string' ||
    !value.lineage.isWellFormed() ||
    value.lineage.length === 0 ||
    value.lineage.length > 64
  ) {
    throw invalidArgument('invalid history tail cursor');
  }
  if (typeof value.waitsDigest !== 'string' || !value.waitsDigest.isWellFormed() || value.waitsDigest.length > 64) {
    throw invalidArgument('invalid history tail cursor');
  }
  return value;
}

async function computeWaitsDigest(waits, botId, conversationId, context) {
  if (!botId || typeof waits?.list !== 'function') return '';
  let records;
  try {
    records = await waits.list(botId, context);
  } catch {
    return null;
  }
  const parts = [];
  for (const record of records ?? []) {
    if (record?.conversationId !== conversationId) continue;
    const pres = typeof waits.getPresentation === 'function'
      ? await waits.getPresentation(botId, record.details, context).catch(() => null)
      : null;
    const status = pres?.status ?? record.status ?? 'unknown';
    const live = pres?.live === true ? '1' : '0';
    parts.push(`${record.waitId ?? ''}:${status}:${live}`);
  }
  if (parts.length === 0) return '';
  parts.sort();
  return createHash('sha256').update(parts.join('\n')).digest('base64url').slice(0, 16);
}

function lastEntryIdOf(items) {
  for (let i = items.length - 1; i >= 0; i--) {
    const id = items[i]?.id;
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return null;
}

/**
 * 校验并规范化分页选项：limit 默认 50，须为 1..200 的整数；cursor 省略/null 或普通非数组对象，
 * 否则 INVALID_ARGUMENT。供运行时 history 与 readPrimaryHistory 共用。
 */
export function normalizeHistoryOptions(options = {}) {
  const { limit = DEFAULT_LIMIT, cursor, chunked } = options;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw invalidArgument('limit must be an integer between 1 and 200');
  }
  const normalizedCursor = cursor ?? undefined;
  if (normalizedCursor !== undefined && (typeof normalizedCursor !== 'object' || Array.isArray(normalizedCursor))) {
    throw invalidArgument('cursor must be null or a plain object');
  }
  if (chunked !== undefined && typeof chunked !== 'boolean') {
    throw invalidArgument('chunked must be a boolean');
  }
  return { limit, cursor: normalizedCursor, ...(chunked ? { chunked: true } : {}) };
}

/**
 * 最近一次 pi.reset 之后的可见历史起点；无 reset 返回 0。清空用 reset 保留原始回执条目，
 * 因此只在读取时按 reset 裁剪，不动存储。倒序沿 cursor 扫到 reset 或历史起点，不设页数上限，
 * 否则更早的 reset 之前的历史会在清空后重新出现。
 */
export async function latestResetEntryId(conversation, context) {
  let cursor;
  for (;;) {
    const result = await conversation.entries({ order: 'descending' }, RESET_SCAN_LIMIT, cursor, context);
    const reset = result.items.find((entry) => entry.kind === RESET_KIND);
    if (reset) return reset.id;
    if (!result.next) return 0;
    cursor = result.next;
  }
}

/**
 * 分页读取主私聊历史（最旧在前）。只读，不触发调度，不修改原文。
 * afterReset 为真时从最近一次 pi.reset 之后开始（主私聊可见历史）；work 历史不传该选项。
 * sessionState 为可选的 BotSessionState 快照；缺省且提供 harness 时自行按 conversation.id
 * 快照该 doc（doc 不存在为 null，归属回退既有 data.attribution；存储错误沿原错误路径上抛）。
 * 提供 sessionState 时每页所有条目的 data.attribution 由同一次 deriveEntryAttribution 冻结
 * （byTaskId 精确归属；有 harness.getTask 时沿 task.owner 链解析 pi.tool-result 等工具任务），
 * 同一会话跨页/续页的归属输出稳定，不逐页重造，也不修改传入 sessionState。
 * 返回的条目是新对象，原始 EntryRecord 不被改写。
 */
export async function readPrimaryHistory(conversation, options = {}, context, { afterReset = false, sessionState, turnNoticesState, harness = null, waits = null, botId = null } = {}) {
  const { limit, cursor, chunked } = normalizeHistoryOptions(options);
  if (sessionState === undefined) {
    sessionState = harness === null
      ? null
      : await harness.snapshot(BotSessionState, conversation.id, context);
  }
  if (turnNoticesState === undefined) {
    turnNoticesState = typeof harness?.snapshot === 'function'
      ? await harness.snapshot(TurnNoticeState, conversation.id, context).catch((err) => {
          if (err instanceof SessionFailed) throw err;
          return null;
        })
      : null;
  }
  const continuation = chunked && cursor?.kind === CHUNK_CURSOR_KIND ? cursor : null;
  if (continuation && (
    !Number.isSafeInteger(continuation.entryId) || continuation.entryId <= 0 ||
    !Number.isSafeInteger(continuation.offset) || continuation.offset < 0 ||
    (continuation.position !== null && (typeof continuation.position !== 'object' || Array.isArray(continuation.position)))
  )) {
    throw invalidArgument('invalid history chunk cursor');
  }
  const position = continuation ? continuation.position ?? undefined : cursor;
  const tailContinuation = parseTailCursor(position);
  if (tailContinuation && !afterReset) {
    throw invalidArgument('history tail cursor is only valid for primary history');
  }
  const storageCursor = tailContinuation ? undefined : position;
  try {
    const resetId = afterReset ? await latestResetEntryId(conversation, context) : 0;
    const lineage = afterReset ? historyLineage(conversation.id, botId) : null;
    const waitsDigest = afterReset ? await computeWaitsDigest(waits, botId, conversation.id, context) : '';
    if (tailContinuation) {
      if (
        waitsDigest === null ||
        tailContinuation.lineage !== lineage ||
        tailContinuation.clearedThroughEntryId !== resetId ||
        tailContinuation.waitsDigest !== waitsDigest ||
        tailContinuation.afterEntryId < resetId
      ) {
        throw invalidArgument('history tail cursor is no longer valid');
      }
    }
    const minEntryId = tailContinuation
      ? Math.max(resetId + 1, tailContinuation.afterEntryId + 1)
      : (resetId > 0 ? resetId + 1 : 0);
    const query = minEntryId > 0 ? { order: 'ascending', minEntryId } : { order: 'ascending' };
    const read = (count) => conversation.entries(query, count, storageCursor, context);
    // 一次投影：host.user-message 先剥掉 image.data 再写冻结归属（含沿 task.owner 链
    // 解析的工具任务 byTaskId），后续预算/序列化/续片都用投影结果；durable 存储原内容不动，
    // 绝不把图片字节放进传输/日志，归属也不因剥字节或分片而丢失。
    const taskOwnerCache = new Map();
    const project = async (items) => {
      if (sessionState === null) {
        return items.map((entry) => withTurnNotices(stripAttachmentData(entry), turnNoticesState));
      }
      const resolvedSessionState = await augmentSessionTurnByTask(items, sessionState, {
        harness,
        context,
        cache: taskOwnerCache,
        conversationId: conversation.id,
      });
      return items.map((entry) =>
        withTurnNotices(withAttribution(stripAttachmentData(entry), resolvedSessionState), turnNoticesState),
      );
    };
    const readPage = async (count) => {
      const result = await read(count);
      const projectedItems = await project(result.items);
      const items = await Promise.all(projectedItems.map(async (entry) => {
        if (!chunked) {
          return overlayHistoryWaits(entry, {
            waits, botId, conversationId: conversation.id, context, allowOverlay: true,
          });
        }
        const base = await overlayHistoryWaits(entry, { allowOverlay: false });
        // Oversized entries use byte-offset continuation. Their serialization
        // must remain immutable across chunks if an answer arrives mid-read.
        if (continuation || Buffer.byteLength(JSON.stringify(base), 'utf8') + 1 > TRANSFER_PAGE_BYTES) {
          return base;
        }
        const projected = await overlayHistoryWaits(entry, {
          waits, botId, conversationId: conversation.id, context, allowOverlay: true,
        });
        return Buffer.byteLength(JSON.stringify(projected), 'utf8') + 1 > TRANSFER_PAGE_BYTES
          ? base : projected;
      }));
      return { items, next: result.next };
    };
    let page = await readPage(continuation ? 1 : limit);
    const resetMeta = afterReset ? { clearedThroughEntryId: resetId, historyLineage: lineage } : {};
    const makeTailMeta = (items, nextCursor) => {
      if (!afterReset || nextCursor !== null || waitsDigest === null) return {};
      const afterEntryId = lastEntryIdOf(items) ?? (tailContinuation ? tailContinuation.afterEntryId : resetId);
      return {
        tailCursor: {
          kind: TAIL_CURSOR_KIND,
          afterEntryId,
          clearedThroughEntryId: resetId,
          lineage,
          waitsDigest,
        },
      };
    };
    if (!chunked) {
      const nextCursor = page.next ?? null;
      return { items: page.items, nextCursor, ...resetMeta, ...makeTailMeta(page.items, nextCursor) };
    }

    if (continuation && page.items[0]?.id !== continuation.entryId) {
      throw invalidArgument('history chunk entry is no longer visible');
    }
    if (!continuation) {
      let count = 0;
      let bytes = 0;
      // 计量已归属副本（返回体），不计量原始条目，避免 attribution 把页面顶出传输预算。
      for (const entry of page.items) {
        bytes += Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
        if (bytes > TRANSFER_PAGE_BYTES) break;
        count++;
      }
      if (count > 0 || page.items.length === 0) {
        // 重读实际返回的前缀，取得 SDK 的精确游标，不跳过放不下的条目。
        if (count < page.items.length) {
          const prefix = await read(count);
          const items = page.items.slice(0, count);
          const nextCursor = prefix.next ?? null;
          return { items, nextCursor, ...resetMeta, ...makeTailMeta(items, nextCursor) };
        }
        const nextCursor = page.next ?? null;
        return { items: page.items, nextCursor, ...resetMeta, ...makeTailMeta(page.items, nextCursor) };
      }
      if (page.items.length > 1) {
        // 只装得下第一条：重读精确前缀并同步 next 游标，否则 complete 分支会拿整页
        // 游标跳过中间历史。continuation position 语义不变（仍是原分页位置）。
        const first = await read(1);
        page.items = page.items.slice(0, 1);
        page.next = first.next;
      }
    }
    const entry = page.items[0];
    const json = JSON.stringify(entry);
    const offset = continuation?.offset ?? 0;
    const firstUnit = json.charCodeAt(offset);
    if (offset >= json.length || (firstUnit >= 0xdc00 && firstUnit <= 0xdfff)) {
      throw invalidArgument('history chunk offset is not a valid character boundary');
    }
    let end = Math.min(offset + ENTRY_CHUNK_UNITS, json.length);
    // 每片都须能独立通过 UTF-8/Rust 桥接，不能把 emoji 的代理对拆开。
    const lastUnit = json.charCodeAt(end - 1);
    if (end < json.length && lastUnit >= 0xd800 && lastUnit <= 0xdbff) end--;
    const complete = end === json.length;
    const nextCursor = complete ? page.next ?? null : {
      kind: CHUNK_CURSOR_KIND, position: position ?? null, entryId: entry.id, offset: end,
    };
    return {
      items: [],
      entryChunk: { entryId: entry.id, offset, json: json.slice(offset, end), complete },
      nextCursor,
      ...resetMeta,
      ...(complete ? makeTailMeta([entry], nextCursor) : {}),
    };
  } catch (err) {
    // SDK 1.3.0 没有细分游标错误码，不能把其余 StorageRequestError 当成参数错误。
    if (err instanceof StorageRequestError && (
      err.message === 'Invalid storage cursor' ||
      err.message === 'The cursor continues a descending scan; the query asks for ascending'
    )) {
      throw invalidArgument(err.message);
    }
    throw err;
  }
}

/** Read-time overlay only. Raw history/details cannot mark an interaction live.
 * The original SDK result stays immutable and is still a completed tool result. */
export async function overlayHistoryWaits(entry, { waits = null, botId = null, conversationId, context, allowOverlay = true } = {}) {
  const { durableWait: _entryFlag, ...safeEntry } = entry;
  if (!Array.isArray(entry.model)) return safeEntry;
  const model = await Promise.all(entry.model.map(async (message) => {
    if (!message || typeof message !== 'object') return message;
    const { durableWait: _messageFlag, ...safe } = message;
    if (message.role !== 'toolResult') return safe;
    if (message.details && typeof message.details === 'object' && !Array.isArray(message.details)) {
      const { durableWait: _detailsFlag, ...details } = message.details;
      safe.details = details;
    }
    const key = questionnaireWaitKey(safe.details, entry.byTaskId, conversationId);
    if (!allowOverlay || key === null || !botId || typeof waits?.getPresentation !== 'function') return safe;
    const projected = await waits.getPresentation(botId, safe.details, context);
    if (!projected) return safe;
    return {
      ...safe,
      details: projected.details,
      durableWait: safe.toolName === 'ask_user_question' && projected.live === true && projected.status === 'pending',
    };
  }));
  return { ...safeEntry, model };
}

/** 在条目副本上写入冻结归属；data.attribution 与 derive 结果一致时不再分配新对象。 */
function withAttribution(entry, sessionState) {
  const attribution = deriveEntryAttribution(entry, sessionState);
  if (entry.data?.attribution === attribution) return entry;
  // 无 data 且无归属的条目（如 pi.reset）不凭空造 data 字段。
  if (attribution === null && entry.data === undefined) return entry;
  return { ...entry, data: { ...(entry.data ?? {}), attribution } };
}

function withTurnNotices(entry, turnNoticesState) {
  if (!turnNoticesState || !entry || typeof entry !== 'object') return entry;
  const isAssistant = entry.kind === 'pi.assistant' ||
    (Array.isArray(entry.model) && entry.model.some((m) => m?.role === 'assistant'));
  const turnNotices = isAssistant ? readTaskTurnNotices(turnNoticesState, entry.byTaskId) : [];
  return turnNotices.length > 0 ? { ...entry, data: { ...(entry.data ?? {}), turnNotices } } : entry;
}

/** A replay may predate a reset or a newer reply, even when the legacy directory has no watermark. */
export async function isLatestPrimaryAnswer(tx, conversationId, answer) {
  let cursor;
  do {
    const page = await tx.scanEntries({ conversationId, minEntryId: answer, order: 'descending' }, 16, cursor);
    for (const entry of page.items) {
      if (entry.id === answer) return entry.kind === 'pi.assistant';
      if (entry.kind === RESET_KIND || entry.kind === 'pi.assistant') return false;
    }
    cursor = page.next;
  } while (cursor);
  return false;
}

/** 把 Durable 提交记录格式化为 PrimarySubmission；conversationId 用公开 UUID。 */
export async function formatPrimarySubmission(harness, bot, record, context) {
  let answerText = null;
  let reason = null;
  if (record.status === 'unanswered') {
    reason = record.reason;
  } else if (record.status === 'done' && record.type === 'input') {
    const entry = await harness.commit((tx) => tx.entry(record.answer), context);
    answerText = assistantText(entry);
  }
  return {
    botId: bot.botId,
    conversationId: bot.primaryConversationId,
    requestId: record.requestId ?? null,
    submissionId: record.id,
    status: record.status,
    ...(record.type === 'input' && record.status === 'done' && Number.isSafeInteger(record.answer) &&
        record.answer > 0 && record.conversationId != null ? {
      answerEntryId: record.answer,
      historyLineage: historyLineage(record.conversationId, bot.botId),
    } : {}),
    answerText,
    reason,
  };
}

/** assistant 消息的 text 块按换行连接；无文字为 ''，忽略 thinking 与 toolCall。 */
function assistantText(entry) {
  const texts = [];
  for (const message of entry?.model ?? []) {
    if (message?.role !== 'assistant') continue;
    for (const block of message.content ?? []) {
      if (block?.type === 'text') texts.push(block.text);
    }
  }
  return texts.join('\n');
}

const MAX_SANITIZE_DEPTH = 16;

function stripNestedImageData(value, depth = 0) {
  if (depth > MAX_SANITIZE_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = stripNestedImageData(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  let changed = false;
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === 'data' && value.type === 'image' && typeof value.data === 'string') {
      changed = true;
      continue;
    }
    const next = stripNestedImageData(value[key], depth + 1);
    if (next !== value[key]) changed = true;
    out[key] = next;
  }
  return changed ? out : value;
}

function stripCenterFilesDataBlocks(entry, content) {
  if (entry?.kind !== 'host.user-message' || !Array.isArray(entry?.data?.bodyParts) || !Array.isArray(content)) {
    return content;
  }
  const userText = typeof entry.data?.userText === 'string' && entry.data.userText.trim() !== ''
    ? entry.data.userText
    : null;
  let stripped = null;
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    const isInjectedDataBlock =
      block?.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.startsWith(HOST_CENTER_FILES_DATA_PREFIX) &&
      !(i === 0 && userText !== null && block.text === userText);
    if (isInjectedDataBlock) {
      if (stripped === null) stripped = content.slice(0, i);
      continue;
    }
    if (stripped !== null) stripped.push(block);
  }
  return stripped ?? content;
}

/**
 * 历史条目投影：
 * 1) host.user-message：剥掉 user 消息 image 块的 base64 data 以及 Host 注入的辅助数据块，
 *    保留 entry.data.attachments / entry.data.bodyParts 展示元数据与用户正文；
 * 2) toolResult：递归剥掉 message.content 与嵌套 details / structuredOutput（含 Code Mode）
 *    中 image 块的 base64 data，避免图像载荷进入 UI 历史、日志或 inspect 传输。
 * durable 存储原内容不动；非 chunked 与 chunked 历史都先经此函数再序列化/返回。
 */
export function stripAttachmentData(entry) {
  if (!Array.isArray(entry?.model)) return entry;
  let changed = false;
  const model = entry.model.map((message) => {
    if (!message || typeof message !== 'object') return message;
    if (entry.kind === 'host.user-message' && message.role === 'user' && Array.isArray(message.content)) {
      let messageChanged = false;
      const withoutLegacy = stripLegacyAttachmentPromptBlocks(entry, message.content);
      if (withoutLegacy !== message.content) messageChanged = true;
      const stripped = stripCenterFilesDataBlocks(entry, withoutLegacy);
      if (stripped !== withoutLegacy) messageChanged = true;
      const content = stripped.map((block) => {
        if (block?.type !== 'image') return block;
        messageChanged = true;
        const { data: _dropped, ...rest } = block;
        return rest;
      });
      if (messageChanged) changed = true;
      return messageChanged ? { ...message, content } : message;
    }
    if (message.role === 'toolResult') {
      let messageChanged = false;
      let nextMessage = message;
      if (Array.isArray(message.content)) {
        const nextContent = stripNestedImageData(message.content);
        if (nextContent !== message.content) {
          messageChanged = true;
          nextMessage = { ...nextMessage, content: nextContent };
        }
      }
      if (message.details && typeof message.details === 'object') {
        const nextDetails = stripNestedImageData(message.details);
        if (nextDetails !== message.details) {
          messageChanged = true;
          nextMessage = { ...nextMessage, details: nextDetails };
        }
      }
      if (message.structuredOutput && typeof message.structuredOutput === 'object') {
        const nextStructured = stripNestedImageData(message.structuredOutput);
        if (nextStructured !== message.structuredOutput) {
          messageChanged = true;
          nextMessage = { ...nextMessage, structuredOutput: nextStructured };
        }
      }
      if (messageChanged) changed = true;
      return nextMessage;
    }
    return message;
  });
  return changed ? { ...entry, model } : entry;
}
