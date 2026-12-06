import { copyJson } from '@earendil-works/chord/json';
import { calculateCost } from '@earendil-works/pi-ai/models';
import {
  defineDoc,
  InboxDoc,
  LiveDoc,
  ToolResultEntry,
  ToolTask,
  UserEntry,
} from '@earendil-works/pi-durable';
import { AGY_ACCOUNT_DISABLED_FAILURE } from '../center-contract/antigravity.js';
import { GenerationFailureState } from './generation-failure.js';

const DEFAULT_PROGRESS_COMMIT = { persistence: { kind: 'deferred' } };
const TERMINATE_TOOL_HINT =
  "End this turn now without further tool calls; the user's answer will arrive in the next turn.";

export const EPHEMERAL_HINDSIGHT_SECTIONS = new Set(['hindsight-memory', 'hindsight-mental-models']);
const EPHEMERAL_HINDSIGHT_BLOCK_RE = /^\s*<(?:hindsight-memory|hindsight-mental-models)(?:\s|>)/i;
const EPHEMERAL_HINDSIGHT_ANY_TAG_RE = /<(?:hindsight-memory|hindsight-mental-models)(?:\s|>)/i;

export const AntigravityCursorDoc = defineDoc({
  kind: 'host.antigravity-cursor',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ sessionId: null, dispatchedThrough: null }),
  checkpointWhen: () => true,
});

export function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasEphemeralHindsightTag(text) {
  return typeof text === 'string' && EPHEMERAL_HINDSIGHT_ANY_TAG_RE.test(text);
}

export function isEphemeralHindsightMessage(msg) {
  if (!isPlainRecord(msg)) return false;
  if (msg.hindsightRecall === true) return true;
  if (typeof msg.content === 'string') return EPHEMERAL_HINDSIGHT_BLOCK_RE.test(msg.content);
  if (!Array.isArray(msg.content)) return false;
  return msg.content.some(
    (part) => isPlainRecord(part) && part.type === 'text' && typeof part.text === 'string' && EPHEMERAL_HINDSIGHT_BLOCK_RE.test(part.text),
  );
}

export function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function nonNegFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toAssistantUsage(model, raw) {
  const usage = zeroUsage();
  if (!isPlainRecord(raw)) return usage;
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    const val = nonNegFinite(raw[field]);
    if (val !== undefined) usage[field] = val;
  }
  usage.totalTokens = nonNegFinite(raw.totalTokens) ?? usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  if (model?.cost) calculateCost(model, usage);
  return usage;
}

export function makeAssistantMessage({ model, thinkingLevel, timestamp, content = [], usage = zeroUsage(), stopReason = 'stop', errorMessage }) {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason,
    timestamp,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  };
}

export function formatCodedError(code, message) {
  const cleanMsg = typeof message === 'string' && message.trim() !== '' ? message : 'Antigravity run failed';
  if (typeof code === 'string' && code.trim() !== '') {
    const cleanCode = code.trim();
    return cleanMsg.startsWith(`${cleanCode}:`) ? cleanMsg : `${cleanCode}: ${cleanMsg}`;
  }
  return cleanMsg;
}

export function deriveInputSource(entry) {
  const data = entry?.data;
  if (!isPlainRecord(data)) return undefined;
  const attr = data.attribution;
  if (isPlainRecord(attr)) {
    if (attr.kind === 'host' && typeof attr.sourceType === 'string' && attr.sourceType.trim() !== '') {
      return attr.sourceType.trim();
    }
    if (attr.channel === 'dm' || attr.channel === 'room') return attr.channel;
  }
  if (data.scopeKind === 'dm' || data.scopeKind === 'room') return data.scopeKind;
  return undefined;
}

function extractContentParts(rawContent) {
  if (typeof rawContent === 'string') {
    const parts = rawContent.length > 0 ? [{ type: 'text', text: rawContent }] : [];
    return { text: rawContent, images: [], parts };
  }
  if (!Array.isArray(rawContent)) return { text: '', images: [], parts: [] };
  const texts = [];
  const images = [];
  const parts = [];
  for (const part of rawContent) {
    if (!isPlainRecord(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text);
      parts.push({ type: 'text', text: part.text });
    } else if (
      part.type === 'image' &&
      typeof part.data === 'string' &&
      part.data.length > 0 &&
      typeof part.mimeType === 'string' &&
      part.mimeType.trim() !== ''
    ) {
      const img = { data: part.data, mimeType: part.mimeType };
      images.push(img);
      parts.push({ type: 'image', ...img });
    }
  }
  return { text: texts.join('\n'), images, parts };
}

export function extractUserMessageInput(message, source) {
  const { text, images } = extractContentParts(message?.content);
  return {
    text,
    ...(images.length > 0 ? { images } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

function removeToolSlot(live, predicate) {
  if (!Array.isArray(live.tools)) return;
  const idx = live.tools.findIndex(predicate);
  if (idx >= 0) live.tools.splice(idx, 1);
  if (live.tools.length === 0) delete live.tools;
}

function hasQueuedReset(items) {
  return Array.isArray(items) && items.some((item) => item?.mode === 'write' && item.entry?.head === 'self');
}

function isSteerRejectedState(err) {
  return err?.statusCode === 409 || err?.code === 'INVALID_STATE';
}

function appendInboxInput(tx, conversationId, content, entry, now) {
  const message = { role: 'user', content, timestamp: now };
  if (entry === undefined) return tx.appendEntry(UserEntry, conversationId, { model: [message] });
  const picked = entry.data === undefined ? { kind: entry.kind } : { kind: entry.kind, data: entry.data };
  return tx.appendEntry(conversationId, { ...copyJson(picked, { omitUndefinedProperties: true }), model: [message] });
}

async function resolveSettledToolTask(runtime, context, taskId, name) {
  const settled = await runtime.waitForTask(taskId, context);
  const outcome = settled?.state?.outcome;
  const resultEntryId = outcome?.result?.entryId;
  let content = [];
  let isError = outcome?.status !== 'completed';
  const control =
    outcome?.status === 'completed' && outcome.result?.kind !== 'nested'
      ? outcome.result?.control
      : undefined;

  if (resultEntryId !== undefined) {
    const entry = await runtime.entry(ToolResultEntry, resultEntryId, context);
    const message = entry?.model?.[0];
    if (message?.role === 'toolResult') {
      content = extractContentParts(message.content).parts;
      if (outcome?.status === 'completed') isError = message.isError === true;
    }
  }
  if (outcome?.status !== 'completed' && content.length === 0) {
    const errText =
      outcome?.status === 'failed' || outcome?.status === 'faulted'
        ? (outcome.error?.message || `Tool ${name} failed`)
        : outcome?.status === 'orphaned'
          ? `Tool ${name} orphaned: ${outcome.reason}`
          : outcome?.status === 'aborted'
            ? `Tool ${name} was aborted`
            : `Tool ${name} ended without a result`;
    content = [{ type: 'text', text: errText }];
  }
  return { outcome, resultEntryId, content, isError, control };
}

async function placeAcceptedSteerBatch(tx, { runtime, LiveDocRef, providerSessionId, candidateIds }) {
  const conversationId = runtime.conversationId;
  let head = (await tx.latestHeadMarker(conversationId))?.head;
  const inboxDoc = await tx.doc(InboxDoc, conversationId);
  const live = await tx.doc(LiveDocRef, conversationId);
  if (live.run?.taskId !== runtime.taskId || hasQueuedReset(inboxDoc.items)) return undefined;

  const cursorDoc = await tx.doc(AntigravityCursorDoc, conversationId);
  const prevCursor = cursorDoc.sessionId === providerSessionId ? cursorDoc.dispatchedThrough : null;
  const now = runtime.now();
  const acceptedSet = new Set(candidateIds);
  const removeIndices = [];
  let lastPlacedEntryId = null;

  for (let i = 0; i < inboxDoc.items.length; i++) {
    const item = inboxDoc.items[i];
    if (item.mode !== 'write') continue;
    const draft = item.entry;
    if (typeof draft?.head === 'number' && head !== undefined && draft.head < head) {
      tx.settleSubmission(item.id, { status: 'unanswered', reason: 'stale' });
    } else {
      const entry = await tx.appendEntry(conversationId, draft);
      if (draft.head !== undefined) head = draft.head === 'self' ? entry.id : draft.head;
      tx.placeSubmission(item.id, entry.id);
      live.run.first ??= entry.id;
      lastPlacedEntryId = entry.id;
    }
    removeIndices.push(i);
  }

  for (let i = 0; i < inboxDoc.items.length; i++) {
    const item = inboxDoc.items[i];
    if (item.mode !== 'steer' || !acceptedSet.has(item.id)) continue;
    const entry = await appendInboxInput(tx, conversationId, item.content, item.entry, now);
    tx.placeSubmission(item.id, entry.id);
    live.run.inputs.push(item.id);
    live.run.first ??= entry.id;
    lastPlacedEntryId = entry.id;
    removeIndices.push(i);
  }

  removeIndices.sort((a, b) => b - a);
  for (const idx of removeIndices) inboxDoc.items.splice(idx, 1);

  cursorDoc.sessionId = providerSessionId;
  if (lastPlacedEntryId !== null) {
    cursorDoc.dispatchedThrough = Math.max(prevCursor ?? 0, lastPlacedEntryId);
  }
  return undefined;
}

/**
 * Projects an active Antigravity turn into Pi Durable (streaming display + native tools +
 * owned ToolTask execution + custody-first steer + single unified turn settlement).
 */
export function createExternalTurnSink({
  runtime,
  context,
  model,
  thinkingLevel,
  attempt,
  providerSessionId,
  offeredToolNames,
  runAbort,
  helpers,
}) {
  const conversationId = runtime.conversationId;
  const LiveDocRef = helpers?.LiveDoc ?? LiveDoc;
  const progressCommit = helpers?.PROGRESS_COMMIT ?? DEFAULT_PROGRESS_COMMIT;
  const partialIntervalMs = runtime.settings?.progress?.partialIntervalMs ?? 100;

  let closed = false;
  let terminatedState = null;
  let latestUsage = null;
  const nativeToolArgs = new Map();
  const inFlightTools = new Set();
  const activeToolTaskIds = new Set();

  let commitQueue = Promise.resolve();
  const enqueueCommit = (fn) => {
    const next = commitQueue.then(fn, fn);
    commitQueue = next.then(() => undefined, () => undefined);
    return next;
  };

  const newSegmentPartial = () =>
    makeAssistantMessage({ model, thinkingLevel, timestamp: runtime.now() });

  let partial = newSegmentPartial();
  let changes = new helpers.PartialChanges();
  let pendingPartial;
  let partialTimer;
  let partialInFlight;
  let partialStopped = false;

  const flushPartial = () => {
    partialTimer = undefined;
    const snapshot = pendingPartial;
    const activeChanges = changes;
    pendingPartial = undefined;
    if (snapshot === undefined || partialStopped || runAbort.signal.aborted) return;
    const message = copyJson(snapshot, { omitUndefinedProperties: true });
    const taken = activeChanges.take(message);
    partialInFlight = (async () => {
      try {
        await runtime.commit(async (tx) => {
          const live = await tx.doc(LiveDocRef, conversationId);
          live.generation ??= { attempt };
          activeChanges.commit(live.generation, message, taken);
          return undefined;
        }, context, progressCommit);
      } catch (error) {
        activeChanges.restore(taken);
        throw error;
      }
    })()
      .catch((error) => {
        if (!runtime.signal.aborted && !runAbort.signal.aborted) runtime.report(error);
      })
      .finally(() => {
        partialInFlight = undefined;
        if (pendingPartial !== undefined && !partialStopped && !runAbort.signal.aborted) {
          partialTimer = runtime.setTimer(flushPartial, partialIntervalMs);
        }
      });
  };

  const flushAndStopPartial = async () => {
    partialStopped = true;
    partialTimer?.();
    partialTimer = undefined;
    pendingPartial = undefined;
    if (partialInFlight !== undefined) await partialInFlight;
  };

  const closeSegmentWithToolCall = async (id, name, args) => {
    await flushAndStopPartial();
    const call = { type: 'toolCall', id, name, arguments: copyJson(args, { omitUndefinedProperties: true }) };
    const assistantMsg = makeAssistantMessage({
      model,
      thinkingLevel,
      timestamp: runtime.now(),
      content: [...copyJson(partial.content, { omitUndefinedProperties: true }), call],
      stopReason: 'toolUse',
    });
    partial = newSegmentPartial();
    changes = new helpers.PartialChanges();
    pendingPartial = undefined;
    partialStopped = false;
    return { call, assistantMsg };
  };

  // 1. Streaming display projection ('thinking' | 'text').
  const delta = (kind, text) => {
    if (closed || terminatedState || runAbort.signal.aborted || typeof text !== 'string' || text.length === 0) return;
    const last = partial.content.at(-1);
    if (kind === 'thinking') {
      if (last?.type === 'thinking') last.thinking += text;
      else partial.content.push({ type: 'thinking', thinking: text });
      changes.observe({ type: 'thinking_delta', contentIndex: partial.content.length - 1, delta: text });
    } else {
      if (last?.type === 'text') last.text += text;
      else partial.content.push({ type: 'text', text });
      changes.observe({ type: 'text_delta', contentIndex: partial.content.length - 1, delta: text });
    }
    pendingPartial = partial;
    if (partialTimer === undefined && partialInFlight === undefined) {
      partialTimer = runtime.setTimer(flushPartial, partialIntervalMs);
    }
  };

  const recordUsage = (usage) => {
    if (isPlainRecord(usage)) latestUsage = { ...(latestUsage ?? {}), ...usage };
  };

  // 2. Native non-bridge tool display projection.
  const nativeToolStart = async ({ toolCallId, name, args }) => {
    const rawId = String(toolCallId ?? '');
    const slotCallId = `agy-native:${rawId}`;
    const toolName = typeof name === 'string' && name ? name : 'tool';
    nativeToolArgs.set(rawId, isPlainRecord(args) ? args : {});
    if (closed || terminatedState || runAbort.signal.aborted) return;
    await enqueueCommit(async () => {
      if (closed || terminatedState || runtime.signal.aborted) return;
      await runtime.commit(async (tx) => {
        const live = await tx.doc(LiveDocRef, conversationId);
        live.tools ??= [];
        if (!live.tools.some((slot) => slot.callId === slotCallId)) {
          live.tools.push({ callId: slotCallId, name: toolName, status: 'running' });
        }
        return undefined;
      }, context, progressCommit);
    });
  };

  const nativeToolEnd = async ({ toolCallId, name, args, output, isError }) => {
    const rawId = String(toolCallId ?? '');
    const slotCallId = `agy-native:${rawId}`;
    const toolName = typeof name === 'string' && name ? name : 'tool';
    const resolvedArgs = isPlainRecord(args) ? args : (nativeToolArgs.get(rawId) ?? {});
    nativeToolArgs.delete(rawId);
    await enqueueCommit(async () => {
      if (runtime.signal.aborted) return;
      if (terminatedState) {
        await runtime.commit(async (tx) => {
          removeToolSlot(await tx.doc(LiveDocRef, conversationId), (slot) => slot.callId === slotCallId);
          return undefined;
        }, context, progressCommit);
        return;
      }
      const { call, assistantMsg } = await closeSegmentWithToolCall(slotCallId, toolName, resolvedArgs);
      const resultOutput = typeof output === 'string' && output.length > 0 ? [{ type: 'text', text: output }] : [];
      await runtime.commit(async (tx) => {
        const live = await tx.doc(LiveDocRef, conversationId);
        const entry = await helpers.appendAssistant(tx, conversationId, assistantMsg);
        await helpers.appendToolResult(
          tx,
          conversationId,
          call,
          { output: resultOutput, isError: isError === true },
          { timestamp: runtime.now() },
        );
        delete live.generation;
        removeToolSlot(live, (slot) => slot.callId === slotCallId);
        if (live.run?.taskId === runtime.taskId) live.run.first ??= entry.id;
        return undefined;
      }, context);
    });
  };

  // 3. Remote tool executor (owned ToolTask + slot cleanup + terminate/addTools control).
  const startToolExecution = async ({ callId, name, args }, deliverResult) => {
    const cleanArgs = isPlainRecord(args) ? args : {};
    const rejectTurnEnding = () => {
      if (typeof deliverResult === 'function') {
        void Promise.resolve(
          deliverResult({ content: [{ type: 'text', text: 'Turn is ending.' }], isError: true }),
        ).catch(() => {});
      }
    };
    if (closed || terminatedState || runAbort.signal.aborted || runtime.signal.aborted) {
      rejectTurnEnding();
      return;
    }

    const created = await enqueueCommit(async () => {
      if (closed || terminatedState || runAbort.signal.aborted || runtime.signal.aborted) return null;
      const { assistantMsg } = await closeSegmentWithToolCall(callId, name, cleanArgs);
      const unoffered = !offeredToolNames.has(name);
      let assistantEntryId;
      let taskId;
      await runtime.commit(async (tx) => {
        const live = await tx.doc(LiveDocRef, conversationId);
        const entry = await helpers.appendAssistant(tx, conversationId, assistantMsg);
        assistantEntryId = entry.id;
        taskId = await tx.createTask(
          ToolTask,
          { kind: 'model', assistant: entry.id, callId, ...(unoffered ? { unoffered: true } : {}) },
          { ownership: { kind: 'task', taskId: runtime.taskId }, abandonOnRestart: true },
        );
        delete live.generation;
        live.tools ??= [];
        live.tools.push({ callId, name, taskId, status: 'pending', ...(unoffered ? { unoffered: true } : {}) });
        if (live.run?.taskId === runtime.taskId) {
          live.run.turns += 1;
          live.run.first ??= entry.id;
        }
        return undefined;
      }, context);
      return { assistantEntryId, taskId };
    });

    if (!created) {
      rejectTurnEnding();
      return;
    }

    const { assistantEntryId, taskId } = created;
    activeToolTaskIds.add(taskId);
    const tracked = (async () => {
      try {
        const resolved = await resolveSettledToolTask(runtime, context, taskId, name);
        activeToolTaskIds.delete(taskId);
        let { content } = resolved;
        const { outcome, resultEntryId, isError, control } = resolved;
        const resultEntryIds = resultEntryId !== undefined ? [resultEntryId] : [];

        if (control?.terminate === true) {
          for (const toolName of control.addTools ?? []) offeredToolNames.add(toolName);
          if (!terminatedState) {
            terminatedState = { assistantId: assistantEntryId, resultEntryIds: [...resultEntryIds], controls: [control] };
          } else {
            terminatedState.assistantId = assistantEntryId;
            terminatedState.resultEntryIds.push(...resultEntryIds);
            terminatedState.controls.push(control);
          }
          if (!content.some((part) => part.type === 'text' && part.text.includes(TERMINATE_TOOL_HINT))) {
            content = [...content, { type: 'text', text: TERMINATE_TOOL_HINT }];
          }
        } else if (outcome?.status === 'completed' && !runAbort.signal.aborted && !runtime.signal.aborted) {
          await runtime.hooks.each('afterTools', (hook) => hook(assistantEntryId, resultEntryIds, runtime, context));
          if (control?.addTools?.length > 0) {
            for (const toolName of control.addTools) offeredToolNames.add(toolName);
            await enqueueCommit(async () => {
              if (runtime.signal.aborted) return;
              await runtime.commit(async (tx) => {
                await helpers.addTools(tx, conversationId, control.addTools);
                return undefined;
              }, context);
            });
          }
        }

        if (!runAbort.signal.aborted && !runtime.signal.aborted) {
          await enqueueCommit(async () => {
            if (runtime.signal.aborted) return;
            await runtime.commit(async (tx) => {
              removeToolSlot(await tx.doc(LiveDocRef, conversationId), (s) => s.taskId === taskId || s.callId === callId);
              return undefined;
            }, context, progressCommit);
          }).catch(() => {});
        }

        if (!runAbort.signal.aborted && !runtime.signal.aborted && typeof deliverResult === 'function') {
          await deliverResult({ content, isError });
        }
      } catch (err) {
        if (!runAbort.signal.aborted && !runtime.signal.aborted && !closed) runtime.report(err);
      } finally {
        activeToolTaskIds.delete(taskId);
        inFlightTools.delete(tracked);
      }
    })();
    inFlightTools.add(tracked);
  };

  // 4. Orca Custody-First Steer: keep steer items in InboxDoc until Center accepts them.
  let inboxWatch;
  let steerRequested = false;
  let steerRunning = null;
  const rejectedSteerIds = new Set();

  const hasEligibleSteer = (inbox) => {
    const items = inbox?.items;
    return (
      Array.isArray(items) &&
      items.length > 0 &&
      !hasQueuedReset(items) &&
      items.some((item) => item?.mode === 'steer' && !rejectedSteerIds.has(item.id))
    );
  };

  const pumpSteers = (sendToCenter, inboxHint) => {
    if (
      typeof sendToCenter !== 'function' ||
      closed ||
      terminatedState ||
      runAbort.signal.aborted ||
      runtime.signal.aborted ||
      (inboxHint !== undefined && !hasEligibleSteer(inboxHint))
    ) {
      return steerRunning ?? Promise.resolve();
    }
    steerRequested = true;
    if (steerRunning !== null) return steerRunning;

    steerRunning = (async () => {
      while (steerRequested && !closed && !terminatedState && !runAbort.signal.aborted && !runtime.signal.aborted) {
        steerRequested = false;
        const inbox = await runtime.snapshot(InboxDoc, conversationId, context);
        if (!hasEligibleSteer(inbox)) break;

        const candidates = inbox.items.filter((item) => item?.mode === 'steer' && !rejectedSteerIds.has(item.id));
        if (candidates.length === 0) break;

        const selected = runtime.settings?.steeringMode === 'all' ? candidates : candidates.slice(0, 1);
        const candidateIds = selected.map((item) => item.id);
        const steerInputs = [];
        for (const item of selected) {
          const msg = { role: 'user', content: item.content };
          if (!isEphemeralHindsightMessage(msg)) {
            steerInputs.push(extractUserMessageInput(msg, deriveInputSource(item.entry)));
          }
        }
        if (steerInputs.length === 0) {
          for (const id of candidateIds) rejectedSteerIds.add(id);
          continue;
        }
        if (closed || terminatedState || runAbort.signal.aborted || runtime.signal.aborted) break;

        try {
          await sendToCenter(steerInputs);
        } catch (err) {
          for (const id of candidateIds) rejectedSteerIds.add(id);
          if (!isSteerRejectedState(err) && !runAbort.signal.aborted && !runtime.signal.aborted) {
            runtime.report(err);
          }
          break;
        }

        await enqueueCommit(async () => {
          if (runtime.signal.aborted) return;
          await runtime.commit(
            (tx) => placeAcceptedSteerBatch(tx, { runtime, LiveDocRef, providerSessionId, candidateIds }),
            context,
          );
        });
        steerRequested = true;
      }
    })()
      .catch((err) => {
        if (!runAbort.signal.aborted && !runtime.signal.aborted) runtime.report(err);
      })
      .finally(() => {
        steerRunning = null;
      });

    return steerRunning;
  };

  const startSteerWatch = async (sendToCenter) => {
    if (typeof sendToCenter !== 'function' || typeof runtime.watchDoc !== 'function') return;
    inboxWatch = await runtime.watchDoc(InboxDoc, conversationId, context);
    if (inboxWatch) {
      inboxWatch.start(async (call) => {
        if (call.kind === 'value') pumpSteers(sendToCenter, call.value);
      });
      pumpSteers(sendToCenter, inboxWatch.value);
    }
  };

  const stopSteerWatch = async () => {
    const watch = inboxWatch;
    inboxWatch = undefined;
    if (watch) {
      try {
        await watch.stop();
      } catch { /* ignore watch shutdown errors */ }
    }
    if (steerRunning !== null) await steerRunning;
  };

  const waitForInFlightTools = async () => {
    while (inFlightTools.size > 0) await Promise.allSettled([...inFlightTools]);
  };

  const abortInFlightTools = async () => {
    if (!runAbort.signal.aborted) runAbort.abort();
    if (typeof runtime.abortOwned === 'function' && !runtime.signal.aborted) {
      await Promise.allSettled([...activeToolTaskIds].map((id) => runtime.abortOwned(id, context)));
    }
    await waitForInFlightTools();
  };

  // 5. Single unified settlement path ('answer' | 'terminate' | 'error').
  const finishTurn = async (outcome) => {
    closed = true;
    if (outcome.kind === 'error') {
      if (!runAbort.signal.aborted) runAbort.abort();
      await stopSteerWatch().catch(() => {});
      await abortInFlightTools().catch(() => {});
      await commitQueue.catch(() => {});
      await flushAndStopPartial().catch(() => {});
      runtime.signal.throwIfAborted();

      if (!outcome.aborted && outcome.code === AGY_ACCOUNT_DISABLED_FAILURE.code) {
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(GenerationFailureState, conversationId, String(runtime.taskId), null);
          doc.failure = { ...AGY_ACCOUNT_DISABLED_FAILURE };
        }, context);
      }

      await helpers.classify(
        makeAssistantMessage({
          model,
          thinkingLevel,
          timestamp: runtime.now(),
          content: copyJson(partial.content, { omitUndefinedProperties: true }),
          stopReason: outcome.aborted === true ? 'aborted' : 'error',
          errorMessage: formatCodedError(outcome.code, outcome.message),
        }),
      );
      return;
    }

    await stopSteerWatch();
    await waitForInFlightTools();
    await commitQueue;
    await flushAndStopPartial();
    runtime.signal.throwIfAborted();

    if (outcome.kind === 'terminate' || terminatedState) {
      await helpers.finishExternalTerminate(
        terminatedState.assistantId,
        terminatedState.resultEntryIds,
        terminatedState.controls,
      );
      return;
    }

    await helpers.classify(
      makeAssistantMessage({
        model,
        thinkingLevel,
        timestamp: runtime.now(),
        content: copyJson(partial.content, { omitUndefinedProperties: true }),
        usage: toAssistantUsage(model, outcome.usage ?? latestUsage),
        stopReason: 'stop',
      }),
    );
  };

  const close = async () => {
    closed = true;
    await stopSteerWatch().catch(() => {});
    await flushAndStopPartial().catch(() => {});
  };

  return {
    delta,
    recordUsage,
    nativeToolStart,
    nativeToolEnd,
    startToolExecution,
    pumpSteers,
    startSteerWatch,
    finishTurn,
    close,
    get hasTerminatedTool() {
      return terminatedState !== null;
    },
  };
}
