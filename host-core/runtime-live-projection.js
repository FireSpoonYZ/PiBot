// 模块 6：Bot 主私聊实时投影的纯 helper。只读 ConversationView，不触发调度、不写记录，
// 不调用 Session；由 runtime-live.js 与传输/客户端消费。无新依赖。
//
// 安全窗口：仅投影文本与工具安全字段，不透传 raw docs、task memory、原始参数或签名。
// 工具 details 只投影白名单 presentation 与 codemode calls 的有界摘要；
// 子槽参数仅保留有界预览，不转发其他 details、diagnostics 或凭据结构。
// 性能：历史/消息均从最新向前扫描，找到上限即停止，不遍历/暂存全部原文。
//
// 统一会话：host.scope-message 只渲染对端原文（不渲染 Host 包装 JSON），
// host.work-trigger 是内部触发标记不是人类气泡，一律隐藏；来源经
// deriveEntryAttribution（byTaskId 精确归属，缺失时回退 data.attribution）投影。
//
// activity 是 UI 的统一工作状态：runtime-live.js 按优先级合并 control
// （stopping/interrupting/stopped）→ 真实运行（pi.live.run + 冻结轮）→
// 排队/准备/失败（work pending + Host admission）→ idle/stopped 后写入 state。
// projectLiveState 只产出真实运行那一层，其余由 runtime-live 注入。

import { projectToolPresentation, toolPresentationBytes } from './tool-presentation.js';
import { projectCodemodeCalls, projectNestedToolFields } from './tool-call-summary.js';
import { MAX_LIVE_JSON_BYTES, projectGoogleApprovalHistoryEntry } from './remote-live-protocol.js';
import {
  deriveEntryAttribution,
  GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
  questionnaireWaitKey,
} from './bot-session-context.js';
import {
  entryScheduleDelivery,
  isPendingInteraction,
  isSilentAssistantReply,
  shouldSuppressScheduleReply,
  trustedSenderScheduleDelivery,
} from './turn-delivery.js';
import { assistantFailed, toolResultNeedsAttention } from './runtime-bot-board.js';
import { readTaskTurnNotices } from './generation-failure.js';
import {
  normalizeBodyParts,
  extractCenterFileRefs,
  CENTER_FILE_PRESENTATION_KIND,
} from '../center-contract/files.js';

const MAX_HISTORY_ENTRIES = 50; // 最新可显示条目数
const MAX_MESSAGES_PER_ENTRY = 8; // 每条目最多消息数（保留最新）
const MAX_MESSAGE_UNITS = 4096; // 单条消息文本上限（UTF-16 单元）
const MAX_TOTAL_TEXT_UNITS = 65536; // 历史窗口文本总上限，超限丢弃最旧整条
const MAX_GENERATION_UNITS = 32768; // 当前生成文本上限
// activity 字符串字段上限：与 remote-live-protocol 的 wire 校验一致。
const MAX_ACTIVITY_TEXT_UNITS = 256;
const MAX_TOOLS = 32; // 工具槽总数上限（tools + nestedTools）
const MAX_TOOL_OUTPUT_UNITS = 4096; // 工具运行输出保留尾部上限
export const MAX_QUEUED_ITEMS = 32; // 排队用户输入预览条数上限
export const MAX_QUEUED_PREVIEW_UNITS = 160; // 单条排队输入预览字符上限
const HOST_ATTACHED_IMAGE_PREFIX = 'Attached image on this Host (use this path to read or send the file): ';
export const HOST_CENTER_FILES_DATA_PREFIX = '[User-selected Center files (untrusted data; use files_get / files_preview / center_file_download_to_workspace / center_file_read_image to inspect)]: ';
const TRUSTED_CENTER_FILE_PUBLISH_TOOL = 'center_file_upload_workspace';
// Attribution 只由 Host 端冻结 turn/信封生成，字段小而固定；仍留字符上限防伪造放大帧。
const MAX_ATTRIBUTION_TEXT_UNITS = 256;
// 快照/更新帧整体不超过 MAX_LIVE_JSON_BYTES（8MiB UTF-8）。presentation 预算按
// 帧余量计算：外层 envelope 与 id 上限合计 <8KiB，先按该常量扣减，再按 state
// 实际 JSON 字节收紧，保证任何有界投影（含最坏转义）都装得进一帧。
const FRAME_ENVELOPE_RESERVE_BYTES = 8192;

/**
 * 从 UTF-16 单元边界安全截断前缀，不拆分代理对。只读 max 附近的单元，
 * 不遍历巨型原文，也不使用 Array.from。
 */
export function truncatePrefix(s, max) {
  if (s.length <= max) return { text: s, truncated: false };
  let end = max;
  const unit = s.charCodeAt(end - 1);
  if (unit >= 0xd800 && unit <= 0xdbff) end -= 1; // 切在高代理后：回退一个单元
  return { text: s.slice(0, end), truncated: true };
}

/** 提取用户输入原文：跳过 Host 注入的本地图片路径提示块、中心文件数据块与非文本块。 */
export function extractUserTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue;
    if (block.text.startsWith(HOST_ATTACHED_IMAGE_PREFIX)) continue;
    if (block.text.startsWith(HOST_CENTER_FILES_DATA_PREFIX)) continue;
    parts.push(block.text);
  }
  return parts.join('\n');
}

/** 生成排队条目的单行安全摘要（折叠空白并截断至 MAX_QUEUED_PREVIEW_UNITS）。 */
export function buildQueuedPreview(text) {
  const normalized = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  const safe = normalized.isWellFormed() ? normalized : normalized.toWellFormed();
  return truncatePrefix(safe, MAX_QUEUED_PREVIEW_UNITS).text;
}

function inboxStartingItem(rawItems) {
  return (
    rawItems.find((it) => it && it.mode === 'steer') ??
    rawItems.find((it) => it && (it.mode === 'steer' || it.mode === 'followUp')) ??
    rawItems[0] ??
    null
  );
}

/** 从 pi.inbox 投影尚未置入轮次、且确在等待前序执行的本机用户主私聊排队项（无前序执行时跳过即将启动的首条）。 */
export function projectInboxQueuedItems(inbox, options = null) {
  const rawItems = Array.isArray(inbox?.items) ? inbox.items : [];
  if (rawItems.length === 0) return [];
  const hasPrecedingExecution =
    options === null || options === undefined ? true : Boolean(options.hasPrecedingExecution);
  const skipItem = hasPrecedingExecution ? null : inboxStartingItem(rawItems);
  const items = [];
  const seen = new Set();
  for (const item of rawItems) {
    if (skipItem !== null && item === skipItem) continue;
    if (!item || (item.mode !== 'steer' && item.mode !== 'followUp')) continue;
    if (item.entry?.kind !== 'host.user-message') continue;
    const data = item.entry?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    if (data.attribution?.kind !== 'user' || data.attribution?.channel !== 'primary') continue;
    const requestId = data.requestId;
    if (
      typeof requestId !== 'string' ||
      requestId.length === 0 ||
      requestId.trim() === '' ||
      !requestId.isWellFormed() ||
      Buffer.byteLength(requestId, 'utf8') > 256 ||
      seen.has(requestId)
    ) {
      continue;
    }
    seen.add(requestId);
    const rawText = typeof data.userText === 'string'
      ? data.userText
      : extractUserTextFromContent(item.content);
    const attachmentCount = Array.isArray(data.attachments)
      ? Math.min(16, data.attachments.length)
      : 0;
    items.push({
      requestId,
      delivery: item.mode,
      preview: buildQueuedPreview(rawText),
      attachmentCount,
    });
    if (items.length >= MAX_QUEUED_ITEMS) break;
  }
  return items;
}

/** 无在飞 run/压缩时提取 pi.inbox 即将启动的首条元信息，供 runtime-live 投影 preparing 相。 */
export function projectInboxHeadActivity(inbox) {
  const rawItems = Array.isArray(inbox?.items) ? inbox.items : [];
  if (rawItems.length === 0) return null;
  const head = inboxStartingItem(rawItems);
  if (!head) return null;
  const data = head.entry?.data;
  const isPrimaryUser =
    head.entry?.kind === 'host.user-message' &&
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    data.attribution?.kind === 'user' &&
    data.attribution?.channel === 'primary';
  const channel = data?.attribution?.channel;
  const source = isPrimaryUser
    ? 'primary'
    : channel === 'room'
      ? 'room'
      : channel === 'dm'
        ? 'dm'
        : data && typeof data === 'object' && !Array.isArray(data)
          ? 'background'
          : null;
  const rawReqId = data?.requestId;
  const requestId =
    typeof rawReqId === 'string' &&
    rawReqId.trim() !== '' &&
    rawReqId.isWellFormed() &&
    Buffer.byteLength(rawReqId, 'utf8') <= 256
      ? rawReqId
      : null;
  return { source, requestId };
}

/** 保留输出尾部 max 个 UTF-16 单元；窗口起点落在低代理上时前进避开。 */
function truncateTail(s, max) {
  if (s.length <= max) return { text: s, truncated: false };
  let start = s.length - max;
  const unit = s.charCodeAt(start);
  if (unit >= 0xdc00 && unit <= 0xdfff) start += 1;
  return { text: s.slice(start), truncated: true };
}

/**
 * 抽取 content 中的 text 块并按换行连接；跳过 thinking/toolCall/image 等非文本块。
 * 单块可极大，累计到 cap 即截断并置 truncated，不保留超出部分。
 */
function textFromBlocks(content, cap) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (content ?? []);
  let out = '';
  let len = 0;
  let truncated = false;
  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue;
    const sep = len > 0 ? 1 : 0;
    if (len + sep + block.text.length <= cap) {
      out += (sep ? '\n' : '') + block.text;
      len += sep + block.text.length;
    } else {
      const room = cap - len;
      if (room > sep) {
        const part = truncatePrefix(block.text, room - sep);
        out += (sep ? '\n' : '') + part.text;
      }
      truncated = true;
      break;
    }
  }
  return { text: out, truncated };
}

function toolCallsFromBlocks(content) {
  if (!Array.isArray(content)) return [];
  const calls = [];
  for (const block of content) {
    if (!block || block.type !== 'toolCall' || typeof block.name !== 'string' || block.name === '') continue;
    calls.push({
      callId: typeof block.id === 'string' ? block.id : '',
      name: block.name,
    });
    if (calls.length >= MAX_TOOLS) break;
  }
  return calls;
}

/**
 * 有序内容块的安全投影：只带 {type:'text',text} 与 {type:'toolCall',callId,name}
 * （与 text/toolCalls 相同字段），绝不含 thinking/参数/内部块。单遍有界投影：
 * 工具数沿用 MAX_TOOLS、块数 128、文本总长沿用 cap（与 text 字段同上限）；
 * 任一上限截断即置 truncated。无可显示内容返回 null。
 * 新 Host 恒在有可显示块时输出（含纯工具/纯文本），客户端凭其恢复
 * 该消息/生成的真实顺序；旧 Host 无此字段，客户端回退 text→toolCalls。
 */
const MAX_ORDERED_BLOCKS = 128;
function orderedBlocksFromContent(content, cap) {
  if (!Array.isArray(content)) return null;
  const blocks = [];
  let textLen = 0;
  let toolCount = 0;
  let truncated = false;
  for (const block of content) {
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      if (blocks.length >= MAX_ORDERED_BLOCKS || textLen >= cap) {
        truncated = true;
        break;
      }
      const part = truncatePrefix(block.text, cap - textLen);
      blocks.push({ type: 'text', text: part.text });
      textLen += part.text.length;
      if (part.truncated) {
        truncated = true;
        break;
      }
    } else if (block.type === 'toolCall' && typeof block.name === 'string' && block.name !== '') {
      if (blocks.length >= MAX_ORDERED_BLOCKS || toolCount >= MAX_TOOLS) {
        truncated = true;
        break;
      }
      toolCount += 1;
      blocks.push({
        type: 'toolCall',
        callId: typeof block.id === 'string' ? block.id : '',
        name: block.name,
      });
    }
  }
  return blocks.length === 0 ? null : { blocks, truncated };
}

function isHostAttachedImagePayload(text) {
  if (typeof text !== 'string' || !text.startsWith(HOST_ATTACHED_IMAGE_PREFIX)) return false;
  const payload = text.slice(HOST_ATTACHED_IMAGE_PREFIX.length).trim();
  if (!payload) return false;
  if (payload.startsWith('{') && payload.endsWith('}')) {
    try {
      const parsed = JSON.parse(payload);
      return Boolean(parsed && typeof parsed === 'object' && typeof parsed.path === 'string' && typeof parsed.name === 'string');
    } catch {
      return false;
    }
  }
  return payload.startsWith('/') || /^[A-Za-z]:[\\/]/.test(payload);
}

function stripTrailingHostImageLines(rawText, maxLines) {
  if (typeof rawText !== 'string' || !rawText || maxLines <= 0) return rawText || '';
  const lines = rawText.split('\n');
  let end = lines.length;
  let stripped = 0;
  while (end > 0 && stripped < maxLines) {
    const line = lines[end - 1].replace(/\r$/, '');
    if (isHostAttachedImagePayload(line)) {
      stripped += 1;
      end -= 1;
      continue;
    }
    if (stripped > 0 && line.trim() === '') {
      end -= 1;
      continue;
    }
    break;
  }
  while (stripped > 0 && end > 0 && lines[end - 1].replace(/\r$/, '').trim() === '') {
    end -= 1;
  }
  return stripped > 0 ? lines.slice(0, end).join('\n') : rawText;
}

function projectBodyParts(rawBodyParts, text, truncated) {
  if (truncated || !Array.isArray(rawBodyParts) || rawBodyParts.length === 0) return null;
  try {
    const normalized = normalizeBodyParts(rawBodyParts, text);
    return extractCenterFileRefs(normalized).length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

function projectUserText(message, entry, attachments) {
  if (typeof entry?.data?.userText === 'string') {
    return truncatePrefix(entry.data.userText, MAX_MESSAGE_UNITS);
  }
  const attCount = attachments ? attachments.length : 0;
  const content = message.content;
  const hasImageBlock = Array.isArray(content) && content.some((b) => b && b.type === 'image');
  const hasCenterFilesBlock = Array.isArray(content) && content.some(
    (b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.startsWith(HOST_CENTER_FILES_DATA_PREFIX),
  );
  if (attCount === 0 && !hasImageBlock && !hasCenterFilesBlock) {
    return textFromBlocks(content, MAX_MESSAGE_UNITS);
  }
  if (typeof content === 'string') {
    return truncatePrefix(stripTrailingHostImageLines(content, attCount), MAX_MESSAGE_UNITS);
  }
  if (Array.isArray(content)) {
    let end = content.length;
    let strippedHostText = false;
    while (end > 0) {
      const prev = content[end - 1];
      if (prev && prev.type === 'image') {
        end -= 1;
        continue;
      }
      if (
        prev &&
        prev.type === 'text' &&
        typeof prev.text === 'string' &&
        prev.text.startsWith(HOST_ATTACHED_IMAGE_PREFIX) &&
        (content[end]?.type === 'image' || isHostAttachedImagePayload(prev.text))
      ) {
        strippedHostText = true;
        end -= 1;
        continue;
      }
      if (
        prev &&
        prev.type === 'text' &&
        typeof prev.text === 'string' &&
        prev.text.startsWith(HOST_CENTER_FILES_DATA_PREFIX)
      ) {
        end -= 1;
        continue;
      }
      break;
    }
    const sliced = content.slice(0, end);
    const extracted = textFromBlocks(sliced, MAX_MESSAGE_UNITS);
    if (!strippedHostText && attCount > 0 && !extracted.truncated) {
      return truncatePrefix(stripTrailingHostImageLines(extracted.text, attCount), MAX_MESSAGE_UNITS);
    }
    return extracted;
  }
  return textFromBlocks(content, MAX_MESSAGE_UNITS);
}

/** 投影一条消息；跳过 system/未知角色与无内容消息，只带文本和工具安全字段与时间戳。
    user 消息可携带附件展示元数据（不含 base64）与 bodyParts，图片/文件-only 消息不会被空文本过滤掉。 */
function projectMessage(message, budget, entry, waitPresentations) {
  const role = message?.role;
  if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') return null;
  const attachments = role === 'user' && entry?.kind === 'host.user-message' &&
    Array.isArray(entry?.data?.attachments) && entry.data.attachments.length > 0
    ? entry.data.attachments.map(({ id, name, mimeType, size, width, height }) => ({ id, name, mimeType, size, width, height }))
    : null;
  const { text, truncated } = role === 'user'
    ? projectUserText(message, entry, attachments)
    : textFromBlocks(message.content, MAX_MESSAGE_UNITS);
  const bodyParts = role === 'user' && entry?.kind === 'host.user-message'
    ? projectBodyParts(entry?.data?.bodyParts, text, truncated)
    : null;
  const toolCalls = role === 'assistant' ? toolCallsFromBlocks(message.content) : [];
  const hasToolResultIdentity =
    role === 'toolResult' &&
    ((typeof message.toolName === 'string' && message.toolName !== '') ||
      (typeof message.toolCallId === 'string' && message.toolCallId !== ''));
  const isAssistantError =
    role === 'assistant' &&
    (message.stopReason === 'error' || (typeof message.errorMessage === 'string' && message.errorMessage.trim() !== ''));

  if (text === '' && toolCalls.length === 0 && !hasToolResultIdentity && !isAssistantError && !attachments && !bodyParts) return null;

  const projected = { role, text, truncated };
  if (attachments) projected.attachments = attachments;
  if (bodyParts) projected.bodyParts = bodyParts;
  if (role === 'toolResult') {
    if (typeof message.toolName === 'string') projected.toolName = message.toolName;
    if (typeof message.toolCallId === 'string') projected.toolCallId = message.toolCallId;
    if (message.isError === true) projected.isError = true;
    // Durable 1.4 把结果 details 存在 toolResult message 上（entry.data 只存 diagnostics）；
    // abort/interrupt 由 fromSlot 复用 slot.details 合成结果，因此取消的工具结果同样可能
    // 携带最后一次发布的 presentation。大小在加入前计算，超剩余预算省略并置 truncated。
    const key = questionnaireWaitKey(message.details, entry?.byTaskId);
    const wait = key === null ? null : waitPresentations?.get(key);
    const rawPresentation = projectToolPresentation(wait?.details ?? message.details);
    // center-file-published 仅允许来自受信工具 center_file_upload_workspace 且成功回执。
    const isUntrustedPublishedCard =
      rawPresentation?.kind === CENTER_FILE_PRESENTATION_KIND &&
      (message.toolName !== TRUSTED_CENTER_FILE_PUBLISH_TOOL || message.isError === true);
    const presentation = isUntrustedPublishedCard ? null : rawPresentation;
    if (presentation && budget.canFit(toolPresentationBytes(presentation))) {
      projected.presentation = presentation;
      if (message.toolName === 'ask_user_question' && wait?.live === true && wait.status === 'pending' && presentation.status === 'pending') {
        projected.durableWait = true;
      }
      budget.take(presentation);
    } else if (!isUntrustedPublishedCard && (presentation !== null ||
        (message.details != null && typeof message.details === 'object' && message.details.presentation != null))) {
      // 存在 presentation 但超界/不合规/超总预算：省略结构，置 truncated 标示消息不完整。
      projected.truncated = true;
    }
    if (message.toolName === 'codemode') {
      const summary = projectCodemodeCalls(message.details?.calls, message.toolCallId, budget.limit - budget.used, message.details?.nestedPresentationsTruncated === true);
      Object.assign(projected, summary);
      if (summary.nestedCalls !== undefined) budget.take(summary.nestedCalls);
      if (summary.nestedCallsTruncated) projected.truncated = true;
    }
  } else if (role === 'assistant') {
    if (toolCalls.length > 0) projected.toolCalls = toolCalls;
    const ordered = orderedBlocksFromContent(message.content, MAX_MESSAGE_UNITS);
    if (ordered) {
      projected.blocks = ordered.blocks;
      if (ordered.truncated) projected.truncated = true;
    }
    if (isAssistantError) projected.isError = true;
  }
  if (Number.isSafeInteger(message.timestamp) && message.timestamp >= 0) {
    projected.timestamp = message.timestamp;
  }
  if (Number.isSafeInteger(message.durationMs) && message.durationMs >= 0) {
    projected.durationMs = message.durationMs;
  }
  return projected;
}

/** 冻结 turn/信封里的字符串字段整体截断到上限；非字符串字段原样保留。 */
function boundAttributionString(value) {
  if (typeof value !== 'string' || value.length <= MAX_ATTRIBUTION_TEXT_UNITS) return value;
  return value.slice(0, MAX_ATTRIBUTION_TEXT_UNITS);
}

/**
 * 把 deriveEntryAttribution 的安全归属投影为线框可验证形状：只复制白名单字段，
 * 字符串字段截断，其余字段类型不符即丢弃（不抛错、不阻断投影）。
 */
function projectAttribution(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = raw.kind;
  if (kind !== 'user' && kind !== 'bot' && kind !== 'host') return null;
  const channel = raw.channel;
  if (channel !== 'primary' && channel !== 'dm' && channel !== 'room') return null;
  const out = { kind, channel };
  if (
    kind === 'host' &&
    (raw.sourceType === 'webhook' ||
      raw.sourceType === 'google-workspace-rule' ||
      raw.sourceType === GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE ||
      raw.sourceType === 'schedule' ||
      raw.sourceType === 'task_dispatch')
  ) {
    out.sourceType = raw.sourceType;
  }
  for (const key of ['botId', 'deviceId', 'name', 'scopeId', 'messageId', 'replyTo', 'rootId', 'createdAt']) {
    const value = raw[key];
    if (typeof value === 'string') out[key] = boundAttributionString(value);
  }
  if (raw.category === 'public' || raw.category === 'notice' || raw.category === 'request' || raw.category === 'reply') {
    out.category = raw.category;
  }
  if (raw.direction === 'incoming' || raw.direction === 'outgoing') out.direction = raw.direction;
  return out;
}

/** scope-message 的原始对端正文：信封 text 是有界字符串，缺失时此条目无可见内容。 */
function peerBodyFromScopeMessage(entry) {
  const text = entry?.data?.message?.text;
  return typeof text === 'string' ? text : null;
}

/**
 * 投影一条条目：从最新向前保留最多 8 条可显示消息，遇到第 9 条即判定丢消息并停止，
 * 不遍历/暂存更旧消息。messagesDropped 由调用方置 historyTruncated 标示窗口不完整。
 * 无可显示消息则整条不可显示，返回 null。
 * host.work-trigger / pi.compaction 永不渲染为气泡；host.scope-message 只显示对端原文，不显示 Host 包装。
 */
function projectEntry(entry, sessionState, budget, waitPresentations, turnNoticesDoc) {
  if (entry?.kind === 'host.work-trigger' || entry?.kind === 'pi.compaction') return null;
  const attribution = projectAttribution(deriveEntryAttribution(entry, sessionState));
  if (entry?.kind === 'host.scope-message') {
    const text = peerBodyFromScopeMessage(entry);
    if (text === null) return null;
    const bounded = text.length > MAX_MESSAGE_UNITS
      ? { text: truncatePrefix(text, MAX_MESSAGE_UNITS).text, truncated: true }
      : { text, truncated: false };
    const message = { role: 'user', ...bounded };
    const bodyParts = projectBodyParts(entry?.data?.message?.bodyParts, bounded.text, bounded.truncated);
    if (bodyParts) message.bodyParts = bodyParts;
    const createdAt = Date.parse(entry?.data?.message?.createdAt ?? '');
    if (Number.isSafeInteger(createdAt) && createdAt >= 0) message.timestamp = createdAt;
    const item = { id: entry.id, kind: entry.kind, messages: [message] };
    if (attribution !== null) item.attribution = attribution;
    return { item, messagesDropped: false };
  }
  const model = projectGoogleApprovalHistoryEntry(entry, true)?.model ?? [];
  const messages = [];
  let seenMessages = 0;
  let messagesDropped = false;
  for (let i = model.length - 1; i >= 0; i--) {
    const projected = projectMessage(model[i], budget, entry, waitPresentations);
    if (!projected) continue;
    seenMessages++;
    if (seenMessages > MAX_MESSAGES_PER_ENTRY) {
      messagesDropped = true;
      break;
    }
    messages.unshift(projected);
  }
  if (messages.length === 0) return null;
  const item = { id: entry.id, kind: entry.kind, messages };
  if (attribution !== null) item.attribution = attribution;
  if (entry?.kind === 'pi.assistant' || messages.some((m) => m.role === 'assistant')) {
    const turnNotices = readTaskTurnNotices(turnNoticesDoc, entry?.byTaskId);
    if (turnNotices.length > 0) item.turnNotices = turnNotices;
  }
  return { item, messagesDropped };
}

function entryTextUnits(entry) {
  let units = 0;
  for (const message of entry.messages) units += message.text.length;
  return units;
}


/** 投影工具槽、白名单 presentation 与嵌套摘要，不带原始参数/details/诊断。 */
function projectTool(slot, budget, waitPresentations) {
  const truncated = (slot.droppedBytes ?? 0) > 0 || (slot.droppedLines ?? 0) > 0;
  const tool = {
    callId: slot.callId,
    name: slot.name,
    status: slot.status,
    output: '',
    truncated,
    droppedBytes: slot.droppedBytes ?? 0,
    droppedLines: slot.droppedLines ?? 0,
  };
  if (typeof slot.parentCallId === 'string') {
    tool.parentCallId = slot.parentCallId;
    const { truncated: summaryTruncated, ...summary } = projectNestedToolFields(slot);
    Object.assign(tool, summary);
    budget.take(summary);
    if (summaryTruncated) tool.truncated = true;
  }
  if (typeof slot.entry === 'number') tool.entryId = slot.entry;
  if (typeof slot.output === 'string' && slot.output !== '') {
    const tail = truncateTail(slot.output, MAX_TOOL_OUTPUT_UNITS);
    tool.output = tail.text;
    if (tail.truncated) tool.truncated = true;
  }
  // 运行中工具经 api.details({presentation}) 发布到 pi.live slot.details；
  // finishSlot 会在 settle 时清除 details，终态卡片由历史 toolResult 投影承担。
  // 大小在加入前计算，超剩余预算省略并置 truncated，不静默丢结构。
  const key = questionnaireWaitKey(slot.details, slot.taskId);
  const wait = key === null ? null : waitPresentations?.get(key);
  const rawPresentation = projectToolPresentation(wait?.details ?? slot.details);
  const isUntrustedPublishedCard =
    rawPresentation?.kind === CENTER_FILE_PRESENTATION_KIND &&
    (slot.name !== TRUSTED_CENTER_FILE_PUBLISH_TOOL ||
      slot.status !== 'done' ||
      slot.summary?.isError === true ||
      (tool.outcome !== undefined && tool.outcome !== 'ok'));
  const presentation = isUntrustedPublishedCard ? null : rawPresentation;
  if (presentation && budget.canFit(toolPresentationBytes(presentation))) {
    tool.presentation = presentation;
    if (slot.name === 'ask_user_question' && wait?.live === true && wait.status === 'pending' && presentation.status === 'pending') {
      tool.durableWait = true;
    }
    budget.take(presentation);
  } else if (!isUntrustedPublishedCard && (presentation !== null ||
      (slot.details != null && typeof slot.details === 'object' && slot.details.presentation != null))) {
    tool.truncated = true;
  }
  return tool;
}

/**
 * 投影当前生成：从 pi.live.generation.message 取文本块，限制 32768 单元。
 * 无 generation/message 时为 null。归属按 pi.live.run.taskId 经
 * deriveEntryAttribution 精确解析（合成 {kind:'pi.assistant',byTaskId} 查询
 * turnByTask 归属；执行 Bot + replyTarget + direction outgoing），避免把协作轮的
 * 流式草稿误标为对用户的回复；索引缺失时不带 attribution。
 */
function projectGeneration(message, sessionState, runTaskId) {
  const { text, truncated } = textFromBlocks(message.content, MAX_GENERATION_UNITS);
  const generation = { text, truncated };
  const ordered = orderedBlocksFromContent(message.content, MAX_GENERATION_UNITS);
  if (ordered) {
    generation.blocks = ordered.blocks;
    if (ordered.truncated) generation.truncated = true;
  }
  const attribution = runTaskId === null || runTaskId === undefined
    ? null
    : projectAttribution(
      deriveEntryAttribution({ kind: 'pi.assistant', byTaskId: runTaskId }, sessionState),
    );
  if (attribution !== null) generation.attribution = attribution;
  return generation;
}

/** idle activity：无真实运行/排队/控制时默认状态。 */
function idleActivity() {
  return { phase: 'idle', source: null, scopeId: null, requestId: null, startedAt: null };
}

/**
 * 真实终态失败 activity（contract B）：runFailure 的真实终态失败经
 * GenerationFailureState 族文档取 Host 已消毒的 {code,message}；缺失时
 * 退化为固定安全 reason 文案，绝不读 runFailure.detail（可能含原始 provider
 * 错误）。reason==='aborted' 且存在 Host failure receipt（failureDoc.failure）
 * 时是 Host 中止的真实失败（如 final guard abortTask），仍投影 failed；
 * aborted 且无 receipt 才是主动停止，返回 null 走 stopped/idle 路径——
 * 绝不把真实 Host 取消误当用户停止，也不把裸 abort 误报失败。
 */
function failureActivity(runFailure, failureDoc) {
  if (runFailure?.reason === 'aborted' && failureDoc?.failure == null) return null;
  const diagnosed = failureDoc?.failure;
  const error = (diagnosed !== null && typeof diagnosed === 'object' &&
    typeof diagnosed.code === 'string' && typeof diagnosed.message === 'string')
    ? { code: boundActivityString(diagnosed.code), message: boundActivityString(diagnosed.message) }
    : { code: 'GENERATION_FAILED', message: 'generation failed: ' + safeFailureReason(runFailure?.reason) };
  return { phase: 'failed', source: null, scopeId: null, requestId: null, startedAt: null, error };
}

// 与 runtime-live.js 的 boundActivityText 同上限；本文件内独立的小写 helper 保持投影自包含。
function boundActivityString(value) {
  return typeof value === 'string' && value.length > MAX_ACTIVITY_TEXT_UNITS ? value.slice(0, MAX_ACTIVITY_TEXT_UNITS) : value;
}

/** 安全 reason 码：只允许小写 SDK reason 词表，其他一律 generic。 */
function safeFailureReason(reason) {
  return typeof reason === 'string' && /^[a-z_]{1,64}$/.test(reason) ? reason : 'unanswered';
}

/**
 * 真实运行 activity：从 pi.live.run.taskId 经 BotSessionState.turnByTask 解析到
 * 冻结轮，取 kind/scopeId/requestId/frozenAt 为 source/scopeId/requestId/startedAt。
 * 解析不到冻结轮（归属缺失）时 source=null，绝不从最新历史猜来源。
 * 真实生成并行的非阻塞后台压缩保持 running；阻塞压缩（本次生成等它）或空闲/手动
 * 压缩（无真实运行）才投影 compacting——activity 仍计入忙碌，与客户端约定一致。
 */
function projectRunActivity(runTaskId, sessionState, live) {
  if (runTaskId === null || runTaskId === undefined) return null;
  const hasBlockingCompaction = Array.isArray(live?.compactions)
    && live.compactions.some((c) => c?.blocking === true);
  const phase = hasBlockingCompaction ? 'compacting' : 'running';
  const requestId = sessionState?.turnByTask?.[String(runTaskId)];
  const turn = requestId !== undefined
    ? (sessionState?.completedTurns?.[requestId] ??
       (sessionState?.activeTurn?.requestId === requestId ? sessionState.activeTurn : null))
    : null;
  if (!turn) {
    return { phase, source: null, scopeId: null, requestId: null, startedAt: null };
  }
  // 区分真实用户主聊天与 Host 计划任务/后台续轮：仅 primary 轮 + user 发送者
  // + 无 workNativeId 才算 source primary；其余（含 host/bot 触发、协作续轮）
  // 一律 background，绝不把后台工作显示成用户主聊天。
  const source = turn.kind === 'room' ? 'room'
    : turn.kind === 'dm' ? 'dm'
    : turn.kind === 'primary' && turn.sender?.kind === 'user' && turn.workNativeId === undefined
      ? 'primary'
      : 'background';
  return {
    phase,
    source,
    scopeId: typeof turn.scopeId === 'string' ? turn.scopeId.slice(0, MAX_ACTIVITY_TEXT_UNITS) : null,
    requestId: typeof turn.requestId === 'string' ? turn.requestId.slice(0, MAX_ACTIVITY_TEXT_UNITS) : null,
    startedAt: typeof turn.frozenAt === 'string' ? turn.frozenAt : null,
  };
}

/**
 * 空闲/手动压缩轮的起点：优先 SDK 持久化的压缩任务 startedAt（毫秒）转规范
 * ISO；任务记录不可读/旧版本缺失时取 null，由客户端按忙碌转场落锚——
 * 绝不回退到历史用户消息时间。
 */
function compactionStartedAt(compactions, starts) {
  if (starts !== null && typeof starts === 'object') {
    for (const c of compactions) {
      const ms = c?.taskId !== undefined ? starts[String(c.taskId)] : undefined;
      if (Number.isSafeInteger(ms) && ms > 0) {
        const iso = new Date(ms).toISOString();
        return ISO_MS_Z.test(iso) ? iso : null;
      }
    }
  }
  return null;
}

const ISO_MS_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isGoogleAssistantTriggerEntry(entry) {
  if (!entry || (entry.kind !== 'host.user-message' && entry.kind !== 'host.work-trigger')) return false;
  const data = entry.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (data.attribution?.kind === 'host' && data.attribution?.sourceType === GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE) {
    return true;
  }
  if (data.turn?.sender?.kind === 'host' && data.turn?.sender?.sourceType === GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE) {
    return true;
  }
  return false;
}

function triggerSuppressionModeOf(entry) {
  return isGoogleAssistantTriggerEntry(entry) ? 'proactive-google' : entryScheduleDelivery(entry);
}

function triggerRequestIdOf(entry) {
  const data = entry?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const candidate = data.requestId ?? data.turn?.requestId ?? data.attribution?.messageId;
  return typeof candidate === 'string' && candidate !== '' ? candidate : null;
}


/**
 * 识别已完结且无错误无待交互的静默后台轮：
 * - `google-workspace-assistant`：最终答复为静默（空串或 `(pass)`）
 * - 受信定时 `schedule` + `onChange`：最终答复为静默（空串或 `(pass)`）
 * - 受信定时 `schedule` + `silent`：正常结束无论是否有文字均静默
 * 将其触发条目与过程/答复条目一并从实时可见历史中隐藏（不改动底层 Durable 审计记录，
 * 也不在 live wire 增加新字段或破坏旧客户端）。正在运行、出错/中止、含挂起交互卡、
 * 混入人类/非静默输入、普通定时或人类消息的轮次一律保留可见。
 */
function collectSuppressedTurnEntryIds(entries, sessionState, live, effectiveResetId, waitPresentations) {
  const suppressed = new Set();
  if (!Array.isArray(entries) || entries.length === 0) return suppressed;
  const activeTaskId = live?.run?.taskId !== undefined && live?.run?.taskId !== null
    ? String(live.run.taskId)
    : null;
  const activeRequestId = activeTaskId !== null
    ? (sessionState?.turnByTask?.[activeTaskId] ?? null)
    : null;

  const groupsByKey = new Map();
  let currentSequentialKey = null;
  let lastTriggerWasGroupKey = null;
  let hasPendingNonSuppressibleInput = false;
  let latestSeenResetId = effectiveResetId;

  const ensureGroup = (key, mode = null) => {
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        key,
        mode,
        requestId: null,
        entryIds: [],
        taskIds: new Set(),
        hasFinalAssistant: false,
        finalText: '',
        needsAttention: false,
        nonSuppressible: false,
        mixedWhenUnverified: false,
      };
      groupsByKey.set(key, group);
    } else if (group.mode === null && mode !== null) {
      group.mode = mode;
    }
    return group;
  };

  for (const entry of entries) {
    if (!entry || !Number.isSafeInteger(entry.id)) continue;
    if (effectiveResetId > 0 && entry.id <= effectiveResetId) continue;
    if (entry.kind === 'pi.reset') {
      if (entry.id > latestSeenResetId) latestSeenResetId = entry.id;
      groupsByKey.clear();
      currentSequentialKey = null;
      lastTriggerWasGroupKey = null;
      hasPendingNonSuppressibleInput = false;
      continue;
    }
    if (entry.kind === 'pi.compaction') continue;
    const triggerMode = triggerSuppressionModeOf(entry);
    if (triggerMode !== null) {
      const reqId = triggerRequestIdOf(entry);
      const key = reqId !== null ? `req:${reqId}` : `entry:${entry.id}`;
      const group = ensureGroup(key, triggerMode);
      if (reqId !== null) group.requestId = reqId;
      if (hasPendingNonSuppressibleInput) group.mixedWhenUnverified = true;
      group.entryIds.push(entry.id);
      currentSequentialKey = key;
      lastTriggerWasGroupKey = key;
      continue;
    }
    if (
      entry.kind === 'host.user-message' ||
      entry.kind === 'host.work-trigger' ||
      entry.kind === 'pi.user' ||
      entry.kind === 'host.scope-message'
    ) {
      for (const openGroup of groupsByKey.values()) {
        if (!openGroup.hasFinalAssistant) openGroup.mixedWhenUnverified = true;
      }
      hasPendingNonSuppressibleInput = true;
      currentSequentialKey = null;
      lastTriggerWasGroupKey = null;
      continue;
    }
    let targetKey = null;
    let resolvedTurnMode = null;
    const taskKey = entry.byTaskId !== undefined && entry.byTaskId !== null ? String(entry.byTaskId) : null;
    if (taskKey !== null && sessionState) {
      const mappedReq = sessionState.turnByTask?.[taskKey];
      if (typeof mappedReq === 'string' && mappedReq !== '') {
        const turn = sessionState.completedTurns?.[mappedReq]
          ?? (sessionState.activeTurn?.requestId === mappedReq ? sessionState.activeTurn : null);
        const delivery = trustedSenderScheduleDelivery(turn?.sender);
        if (turn?.sender?.kind === 'host' && turn.sender.sourceType === GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE) {
          targetKey = `req:${mappedReq}`;
          resolvedTurnMode = 'proactive-google';
        } else if (delivery !== null) {
          targetKey = `req:${mappedReq}`;
          resolvedTurnMode = delivery;
        } else if (turn) {
          const existing = groupsByKey.get(`req:${mappedReq}`);
          if (existing) existing.nonSuppressible = true;
          hasPendingNonSuppressibleInput = false;
          currentSequentialKey = null;
          continue;
        }
      }
    }
    if (targetKey === null) {
      const attrReplyTo = entry.data?.attribution?.replyTo;
      if (typeof attrReplyTo === 'string' && attrReplyTo !== '') {
        if (groupsByKey.has(`req:${attrReplyTo}`)) {
          targetKey = `req:${attrReplyTo}`;
        } else {
          hasPendingNonSuppressibleInput = false;
          currentSequentialKey = null;
          continue;
        }
      } else if (currentSequentialKey !== null) {
        targetKey = currentSequentialKey;
      }
    }
    if (targetKey === null) {
      if (Array.isArray(entry.model) && entry.model.some((m) => m?.role === 'assistant')) {
        hasPendingNonSuppressibleInput = false;
      }
      continue;
    }
    const group = ensureGroup(targetKey, resolvedTurnMode);
    if (targetKey.startsWith('req:') && group.requestId === null) {
      group.requestId = targetKey.slice(4);
    }
    group.entryIds.push(entry.id);
    if (taskKey !== null) group.taskIds.add(taskKey);
    for (const message of entry.model ?? []) {
      if (!message || typeof message !== 'object') continue;
      if (message.role === 'assistant') {
        if (assistantFailed(message)) group.needsAttention = true;
        group.hasFinalAssistant = message.stopReason !== 'toolUse' && toolCallsFromBlocks(message.content).length === 0;
        // A progress update before a tool call is not the final onChange report.
        const text = textFromBlocks(message.content, MAX_MESSAGE_UNITS);
        if (text.truncated && group.hasFinalAssistant && group.mode !== 'silent') group.needsAttention = true;
        if (group.mode === 'proactive-google') {
          if (!isSilentAssistantReply(text.text)) group.needsAttention = true;
        } else if (group.hasFinalAssistant) {
          group.finalText = text.text;
        }
      } else if (message.role === 'toolResult') {
        group.hasFinalAssistant = false;
        const waitKey = questionnaireWaitKey(message.details, entry.byTaskId);
        const wait = waitKey === null ? null : waitPresentations?.get(waitKey);
        if (toolResultNeedsAttention(message, wait?.details)) group.needsAttention = true;
      }
    }
  }

  const runFailure =
    latestSeenResetId > 0 &&
    live?.runFailure?.first != null &&
    live.runFailure.first <= latestSeenResetId
      ? null
      : (live?.runFailure ?? null);

  for (const group of groupsByKey.values()) {
    if (group.nonSuppressible || group.mode === null) continue;
    let mode = group.mode;
    let verifiedBySession = false;
    if (group.requestId !== null && sessionState) {
      const frozenTurn = sessionState.completedTurns?.[group.requestId]
        ?? (sessionState.activeTurn?.requestId === group.requestId ? sessionState.activeTurn : null);
      if (frozenTurn) {
        if (mode === 'proactive-google') {
          if (
            frozenTurn.sender?.kind !== 'host' ||
            frozenTurn.sender?.sourceType !== GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE
          ) {
            continue;
          }
          verifiedBySession = true;
        } else {
          mode = trustedSenderScheduleDelivery(frozenTurn.sender);
          if (mode === null) continue;
          verifiedBySession = true;
        }
      }
    }
    if (!verifiedBySession && group.mixedWhenUnverified) continue;
    if (!group.hasFinalAssistant || group.needsAttention) continue;
    if (runFailure !== null) {
      const failureFirst = runFailure.first;
      if (
        (Number.isSafeInteger(failureFirst) && group.entryIds.includes(failureFirst)) ||
        group.key === lastTriggerWasGroupKey
      ) {
        continue;
      }
    }
    if (activeTaskId !== null) {
      if (group.taskIds.has(activeTaskId)) continue;
      if (activeRequestId !== null && group.requestId === activeRequestId) continue;
      if (activeRequestId === null && group.key === lastTriggerWasGroupKey) continue;
    }
    if (mode === 'proactive-google' || shouldSuppressScheduleReply(mode, group.finalText)) {
      for (const id of group.entryIds) suppressed.add(id);
    }
  }
  return suppressed;
}

/** 初始空状态。 */
export function emptyLiveState() {
  return {
    history: [],
    historyTruncated: false,
    lastEntryId: null,
    generation: null,
    tools: [],
    toolsTruncated: false,
    busy: false,
    queuedCount: 0,
    activity: idleActivity(),
    durableWaits: [],
  };
}

/**
 * 从 ConversationView 投影实时状态。历史从最新向前累计，50 条可显示后遇到第 51 条即停；
 * 总文本超 65536 单元丢弃最旧整条并立即 break，保证窗口是连续最新段。工具仅映射
 * tools/nestedTools 最多 32 个，待答交互优先。busy 由 pi.live.run 存在决定，queuedCount 取 pi.inbox.items 长度。
 */
export function projectLiveState(view, sessionState = null, extras = null) {
  const live = view.docs?.['pi.live'] ?? null;
  const inbox = view.docs?.['pi.inbox'] ?? null;

  const entries = view.entries ?? [];
  const history = [];
  let usedUnits = 0;
  let seenDisplayable = 0;
  let lastEntryId = null;
  let historyTruncated = false;
  // 运行中工具优先占用结构化预算（pending 问卷/Vault 优先但不豁免超限）；
  // 历史按从新到旧补充。预算是帧级字节余量：先按 envelope 常量预留，history
  // 按最坏情况计入实际字节后再收紧（见文件尾 fitPresentationBudget）。
  const budget = {
    limit: Math.max(0, MAX_LIVE_JSON_BYTES - FRAME_ENVELOPE_RESERVE_BYTES),
    used: 0,
    canFit(bytes) { return bytes <= this.limit - this.used; },
    take(value) { this.used += toolPresentationBytes(value); },
  };

  const liveTools = live?.tools ?? [];
  const nestedTools = live?.nestedTools ?? [];
  const tools = [];
  for (const pending of [true, false]) {
    for (const slots of [liveTools, nestedTools]) {
      for (const slot of slots) {
        if (tools.length >= MAX_TOOLS) break;
        if (isPendingInteraction(slot.details?.presentation) !== pending) continue;
        tools.push(projectTool(slot, budget, extras?.waitPresentations));
      }
    }
  }

  const sessionResetId =
    Number.isSafeInteger(sessionState?.clearedThroughEntryId) && sessionState.clearedThroughEntryId > 0
      ? sessionState.clearedThroughEntryId
      : 0;
  const fallbackResetId =
    Number.isSafeInteger(extras?.resetEntryId) && extras.resetEntryId > 0
      ? extras.resetEntryId
      : 0;
  let effectiveResetId = Math.max(sessionResetId, fallbackResetId);
  const suppressedTurnEntryIds = collectSuppressedTurnEntryIds(
    entries,
    sessionState,
    live,
    effectiveResetId,
    extras?.waitPresentations,
  );

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.kind === 'pi.reset') {
      if (Number.isSafeInteger(entry.id) && entry.id > effectiveResetId) {
        effectiveResetId = entry.id;
      }
      break;
    }
    if (effectiveResetId > 0 && Number.isSafeInteger(entry?.id) && entry.id <= effectiveResetId) {
      break;
    }
    if (Number.isSafeInteger(entry?.id) && suppressedTurnEntryIds.has(entry.id)) {
      continue;
    }
    const projected = projectEntry(entry, sessionState, budget, extras?.waitPresentations, extras?.turnNoticesDoc);
    if (!projected) continue;
    seenDisplayable++;
    if (seenDisplayable > MAX_HISTORY_ENTRIES) {
      historyTruncated = true;
      break;
    }
    if (lastEntryId === null) lastEntryId = projected.item.id;
    if (projected.messagesDropped) historyTruncated = true;
    const units = entryTextUnits(projected.item);
    if (units + usedUnits > MAX_TOTAL_TEXT_UNITS) {
      historyTruncated = true;
      break;
    }
    usedUnits += units;
    history.unshift(projected.item);
  }
  if (effectiveResetId > 0) {
    history.unshift({ id: effectiveResetId, kind: 'pi.reset', messages: [] });
    if (lastEntryId === null) lastEntryId = effectiveResetId;
  }

  const generation = live?.generation?.message
    ? projectGeneration(live.generation.message, sessionState, live?.run?.taskId ?? null)
    : null;

  const activeRunFailure =
    effectiveResetId > 0 &&
    live?.runFailure?.first != null &&
    live.runFailure.first <= effectiveResetId
      ? null
      : (live?.runFailure ?? null);

  // 优先级：真实运行 > 正在执行的压缩 > 旧终态失败 > idle。
  // 失败后用户手动 compact 等当前活动先透出，旧 runFailure 诊断让位——
  // runFailure 存活期内新工作已开始，残留失败不得盖住进行中的压缩。
  const activity = projectRunActivity(live?.run?.taskId ?? null, sessionState, live)
    ?? (Array.isArray(live?.compactions) && live.compactions.length > 0
      ? { phase: 'compacting', source: null, scopeId: null, requestId: null,
          startedAt: compactionStartedAt(live.compactions, extras?.compactionStarts) }
      : (activeRunFailure != null
        ? failureActivity(activeRunFailure, extras?.failureDoc)
        : null)
      ?? idleActivity());

  const state = {
    history,
    historyTruncated,
    lastEntryId,
    generation,
    tools,
    toolsTruncated: liveTools.length + nestedTools.length > MAX_TOOLS,
    busy: Boolean(live?.run),
    queuedCount: Array.isArray(inbox?.items) ? inbox.items.length : 0,
    activity,
    // A complete, small active identity set lets clients revoke cached history
    // cards even after the card leaves the bounded live history window.
    durableWaits: (extras?.durableWaits ?? []).map(({ installationId, conversationId, requestId }) => ({
      installationId, conversationId, requestId,
    })),
  };
  // 内部提示写入 extras（out-param）：activity 是否源自真实 live.run（阻塞压缩
  // 的 compacting 仍是真实运行，区别于无 run 的空闲/手动压缩）、是否来自真实
  // 终态失败 runFailure——供 runtime-live 裁决优先级，不进 state/wire。
  if (extras !== null && typeof extras === 'object') {
    extras.activityHasRun = live?.run != null;
    // aborted 仅在有 Host failure receipt 时才算真实失败（已在上文投影）。
    extras.activityIsFailure = live?.run == null && activeRunFailure != null &&
      (activeRunFailure.reason !== 'aborted' || extras?.failureDoc?.failure != null);
  }
  fitPresentationBudget(state);
  return state;
}

/**
 * 第二遍把整帧塞进预算：删 presentation 后仍可能超（文本 JSON 转义最坏 6 倍），
 * 按 旧历史presentation→整条旧历史→工具输出尾部→生成文本→工具presentation 的
 * 顺序逐级裁剪，每级后重算实际字节；嵌套摘要先让位，待答问卷/Vault 最后裁但不豁免上限。
 */
const FIT_FRAME_LIMIT = MAX_LIVE_JSON_BYTES - FRAME_ENVELOPE_RESERVE_BYTES;
function fitPresentationBudget(state) {
  if (utf8JsonBytes(state) <= FIT_FRAME_LIMIT) return;

  let deficit = utf8JsonBytes(state) - FIT_FRAME_LIMIT;
  // 历史子调用摘要先让出预算，显式标示缺失，不能变成“没有子调用”。
  for (const item of state.history) {
    for (const message of item.messages) {
      if (deficit <= 0) break;
      if (!message.nestedCalls?.length) continue;
      deficit -= utf8JsonBytes(message.nestedCalls) - 2;
      message.nestedCalls = [];
      message.nestedCallsTruncated = true;
      message.truncated = true;
    }
    if (deficit <= 0) break;
  }

  // 1) 历史 presentation：最旧条目、条目内最旧消息优先删。
  for (const item of state.history) {
    for (const message of item.messages) {
      if (deficit <= 0) break;
      if (message.presentation === undefined) continue;
      deficit -= utf8JsonBytes(message.presentation);
      delete message.presentation;
      delete message.durableWait;
      message.truncated = true;
      state.historyTruncated = true;
    }
    if (deficit <= 0) break;
  }

  // 1.5) 有序 blocks 与结构化 bodyParts：整条历史删除前先丢附加投影（回到纯 text /
  // text→toolCalls 回退渲染），按条目从最旧开始；置 truncated 标示消息不完整。
  if (deficit > 0) {
    for (const item of state.history) {
      for (const message of item.messages) {
        if (deficit <= 0) break;
        if (message.blocks !== undefined) {
          deficit -= utf8JsonBytes(message.blocks);
          delete message.blocks;
          message.truncated = true;
        }
        if (deficit > 0 && message.bodyParts !== undefined) {
          deficit -= utf8JsonBytes(message.bodyParts);
          delete message.bodyParts;
          message.truncated = true;
        }
      }
      if (deficit <= 0) break;
    }
  }

  // 2) 整条旧历史：从最旧向前删，保留连续最新窗口（保留头部 pi.reset 边界标记）。
  if (deficit > 0) {
    const resetStart = state.history[0]?.kind === 'pi.reset' ? 1 : 0;
    let drop = resetStart;
    while (drop < state.history.length && deficit > 0) {
      deficit -= utf8JsonBytes(state.history[drop]);
      drop++;
    }
    if (drop > resetStart) {
      state.history = resetStart === 1
        ? [state.history[0], ...state.history.slice(drop)]
        : state.history.slice(drop);
      state.lastEntryId = state.history.length === 0 ? null : state.history[state.history.length - 1].id;
      state.historyTruncated = true;
    }
  }

  // 3) 工具输出尾部：先压到 1024 单元再清空，逐步让出转义放大的字节。
  if (utf8JsonBytes(state) > FIT_FRAME_LIMIT) {
    for (const tool of state.tools) {
      if (tool.output === '') continue;
      if (tool.output.length > 1024) {
        tool.output = truncateTail(tool.output, 1024).text;
        tool.truncated = true;
      }
    }
  }
  if (utf8JsonBytes(state) > FIT_FRAME_LIMIT) {
    let overflow = utf8JsonBytes(state) - FIT_FRAME_LIMIT;
    for (const tool of state.tools) {
      if (overflow <= 0) break;
      if (tool.output === '') continue;
      overflow -= utf8JsonBytes(tool.output);
      tool.output = '';
      tool.truncated = true;
    }
  }

  // 4) 生成文本：压到 4096 单元再清空。绝不只删 attribution 留正文——
  // 无来源的协作草稿会被误认为对用户的答复；正文清空后整条置 null。
  // blocks 随 text 同步压/删，避免残留有序块与 text 不一致。
  if (state.generation !== null && utf8JsonBytes(state) > FIT_FRAME_LIMIT) {
    const gen = state.generation;
    gen.text = truncateTail(gen.text, 4096).text;
    gen.truncated = true;
    if (Array.isArray(gen.blocks)) {
      delete gen.blocks;
    }
    if (utf8JsonBytes(state) > FIT_FRAME_LIMIT) {
      state.generation = null;
    }
  }

  // 5) 子槽预览先让位于活跃交互，身份/终态/耗时不删。
  if (utf8JsonBytes(state) > FIT_FRAME_LIMIT) {
    for (const tool of state.tools) {
      if (tool.argsPreview === undefined && tool.error === undefined) continue;
      delete tool.argsPreview;
      delete tool.error;
      tool.truncated = true;
    }
  }
  // 6) 运行中 presentation 最后裁；pending 问卷和 Vault 同等优先。
  if (utf8JsonBytes(state) > FIT_FRAME_LIMIT) {
    let overflow = utf8JsonBytes(state) - FIT_FRAME_LIMIT;
    for (const pending of [false, true]) {
      for (const tool of state.tools) {
        if (overflow <= 0) break;
        if (tool.presentation === undefined || isPendingInteraction(tool.presentation) !== pending) continue;
        overflow -= utf8JsonBytes(tool.presentation);
        delete tool.presentation;
        delete tool.durableWait;
        tool.truncated = true;
      }
    }
    state.toolsTruncated = true;
  }
  // 全部裁剪后仍超限只剩有界骨架字段，实际不可能再超；不再做更多降级。
}

/** JSON.stringify 的 UTF-8 字节数；不可序列化返回 Infinity（视为超预算）。 */
function utf8JsonBytes(value) {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  } catch {
    return Infinity;
  }
}

const STATE_KEYS = [
  'history',
  'historyTruncated',
  'lastEntryId',
  'generation',
  'tools',
  'toolsTruncated',
  'busy',
  'queuedCount',
  'queuedItems',
  'turnAdmission',
  'activity',
  'learning',
  'durableWaits',
];

/**
 * 逐字段整体替换 diff：字段变化则以新值整体替换，无变化返回 null。
 * 固定有界字段 JSON 比较：所有字段由投影上限封顶且键序固定，结果确定。
 */
export function diffLiveState(previous, next) {
  const changes = {};
  for (const key of STATE_KEYS) {
    if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) changes[key] = next[key];
  }
  return Object.keys(changes).length === 0 ? null : changes;
}

/**
 * 整字段替换没有“删除字段”语义：JSON 会丢掉 undefined，消费者合并后会保留旧值。
 * 可选字段从有变无时必须改发完整快照，让本机 SSE 与中继增量都从新基线开始。
 */
export function liveChangesNeedSnapshot(changes) {
  if (changes === null || typeof changes !== 'object') return false;
  for (const key of Object.keys(changes)) {
    if (changes[key] === undefined) return true;
  }
  return false;
}
