import { randomUUID } from 'node:crypto';
import { clampThinkingLevel } from '@earendil-works/pi-ai/models';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { SystemEntry } from '@earendil-works/pi-durable';
import { AGY_HISTORY_CHANGED } from '../center-contract/antigravity.js';
import {
  AntigravityCursorDoc,
  createExternalTurnSink,
  deriveInputSource,
  EPHEMERAL_HINDSIGHT_SECTIONS,
  extractUserMessageInput,
  hasEphemeralHindsightTag,
  isEphemeralHindsightMessage,
  isPlainRecord,
  makeAssistantMessage,
  zeroUsage,
} from './antigravity-turn-sink.js';

export { AntigravityCursorDoc };

const TURN_ROUTING_SECTION = 'host-turn-routing';
const CAPABILITY_STATUS_SECTION = 'host-capability-status';

function replaySectionsUpTo(entries, maxId) {
  const shown = new Map();
  if (maxId === null || maxId === undefined || !Array.isArray(entries)) return shown;
  for (const entry of entries) {
    if (!entry || entry.kind !== SystemEntry.kind || entry.id > maxId) continue;
    const sections = entry.model?.[0]?.sections;
    if (!isPlainRecord(sections)) continue;
    for (const [key, value] of Object.entries(sections)) {
      if (
        key === TURN_ROUTING_SECTION ||
        key === CAPABILITY_STATUS_SECTION ||
        EPHEMERAL_HINDSIGHT_SECTIONS.has(key)
      ) {
        continue;
      }
      if (value === null) shown.delete(key);
      else if (typeof value === 'string' && !hasEphemeralHindsightTag(value)) shown.set(key, value);
    }
  }
  return shown;
}

export function collectSectionDiff(entries, prevCutoff, cutoff) {
  const after = replaySectionsUpTo(entries, cutoff);
  if (prevCutoff === null || prevCutoff === undefined) {
    const initialSystemPrompt = after.get('instructions') ?? '';
    const sections = [];
    for (const [key, value] of after.entries()) {
      if (key === 'instructions') continue;
      sections.push({ key, value });
    }
    return { initialSystemPrompt, sections };
  }
  const before = replaySectionsUpTo(entries, prevCutoff);
  const sections = [];
  for (const [key, value] of after.entries()) {
    if (before.get(key) !== value) {
      sections.push({ key, value });
    }
  }
  for (const key of before.keys()) {
    if (!after.has(key)) {
      sections.push({ key, value: null });
    }
  }
  return { initialSystemPrompt: undefined, sections };
}

function extractInputsFromEntries(entries, contributions, minExclusive, maxInclusive) {
  const inputs = [];
  if (!Array.isArray(entries)) return inputs;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.id <= minExclusive || entry.id > maxInclusive) continue;
    const msgs = Array.isArray(contributions?.[i]) ? contributions[i] : (entry.model ?? []);
    const source = deriveInputSource(entry);
    for (const msg of msgs) {
      if (msg?.role !== 'user' || isEphemeralHindsightMessage(msg)) continue;
      inputs.push(extractUserMessageInput(msg, source));
    }
  }
  return inputs;
}

function extractTransientSection(messages, key) {
  if (!Array.isArray(messages)) return undefined;
  let note;
  for (const msg of messages) {
    if (msg?.role !== 'system' || isEphemeralHindsightMessage(msg)) continue;
    const value = msg.sections?.[key];
    if (typeof value === 'string' && value.trim() !== '' && !hasEphemeralHindsightTag(value)) {
      note = value;
    }
  }
  return note;
}

export function createAntigravityRunner({ antigravityClient }) {
  return async function runExternalTurn({
    runtime,
    context,
    model,
    thinkingLevel,
    cutoff,
    attempt,
    view,
    messages,
    options,
    helpers,
  }) {
    const conversationId = runtime.conversationId;
    const failEarly = async (errorMessage) => {
      await helpers.classify(
        makeAssistantMessage({
          model,
          thinkingLevel,
          timestamp: runtime.now(),
          content: [],
          usage: zeroUsage(),
          stopReason: 'error',
          errorMessage,
        }),
      );
    };

    // 1. Validate client and providerSessionId.
    if (typeof antigravityClient?.run !== 'function') {
      await failEarly('Antigravity center client is unavailable');
      return;
    }
    const providerSessionId = typeof options?.sessionId === 'string' ? options.sessionId.trim() : '';
    if (!providerSessionId) {
      await failEarly('Antigravity session requires a non-empty options.sessionId');
      return;
    }

    // 2. Read cursor and guard legacy AGY bindings that lack the cursor.
    const cursor = await runtime.snapshot(AntigravityCursorDoc, conversationId, context);
    const sameSession = cursor?.sessionId === providerSessionId;
    if (!sameSession) {
      const hasLegacyHistory = (view?.entries ?? []).some(
        (entry) =>
          Array.isArray(entry?.model) &&
          entry.model.some((msg) => msg?.role === 'assistant' || msg?.role === 'toolResult'),
      );
      if (hasLegacyHistory) {
        await failEarly(`${AGY_HISTORY_CHANGED}: Legacy Antigravity session requires /clear before continuing.`);
        return;
      }
    }
    const prevCutoff = sameSession ? cursor.dispatchedThrough : null;

    // 3. Extract new user inputs in (prevCutoff, cutoff], excluding ephemeral Hindsight messages.
    const inputs = extractInputsFromEntries(
      view?.entries,
      view?.contributions,
      prevCutoff ?? -1,
      cutoff,
    );
    if (inputs.length === 0) {
      await failEarly('No new user input to send to Antigravity.');
      return;
    }

    // 4. Collect registered section deltas plus transient routing/capability notes.
    const routeNote = extractTransientSection(messages, TURN_ROUTING_SECTION);
    const capabilityStatusNote = extractTransientSection(messages, CAPABILITY_STATUS_SECTION);
    const { initialSystemPrompt, sections } = collectSectionDiff(view?.entries, prevCutoff, cutoff);
    if (capabilityStatusNote !== undefined) {
      sections.push({ key: CAPABILITY_STATUS_SECTION, value: capabilityStatusNote });
    }

    // 5. Build tool declarations and offered tool set.
    const resolveCurrentTools = helpers?.getCurrentTools ?? getCurrentTools;
    const tools = resolveCurrentTools(view?.messages ?? []).map((tool) => ({
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      parameters: tool.parameters,
    }));
    const offeredToolNames = new Set(tools.map((tool) => tool.name));

    // 6. Durably advance cursor BEFORE dispatching /run.
    await runtime.commit(async (tx) => {
      const doc = await tx.doc(AntigravityCursorDoc, conversationId);
      doc.sessionId = providerSessionId;
      doc.dispatchedThrough = cutoff;
      return undefined;
    }, context);

    // 7. Create run coordinator, cancellation hook, and ExternalTurnSink.
    const runId = randomUUID();
    const runAbort = new AbortController();
    let streamDone = false;

    const onRuntimeAbort = () => {
      if (runAbort.signal.aborted) return;
      runAbort.abort();
      if (!streamDone && typeof antigravityClient.cancel === 'function') {
        void Promise.resolve(antigravityClient.cancel({ sessionId: providerSessionId, runId })).catch(() => {});
      }
    };
    if (runtime.signal.aborted) {
      onRuntimeAbort();
      runtime.signal.throwIfAborted();
    }
    runtime.signal.addEventListener('abort', onRuntimeAbort, { once: true });

    const sink = createExternalTurnSink({
      runtime,
      context,
      model,
      thinkingLevel,
      attempt,
      providerSessionId,
      offeredToolNames,
      runAbort,
      helpers,
    });

    // 8. Open steer watch + /run stream, project events to sink, and settle once.
    try {
      if (typeof antigravityClient.steer === 'function') {
        await sink.startSteerWatch((steerInputs) =>
          antigravityClient.steer(
            { sessionId: providerSessionId, runId, inputs: steerInputs },
            { signal: runAbort.signal },
          ),
        );
      }

      const requestedReasoning = options?.reasoning ?? thinkingLevel;
      const effectiveReasoning = requestedReasoning === 'persistent'
        ? clampThinkingLevel(model, 'max')
        : requestedReasoning;
      const runPayload = {
        sessionId: providerSessionId,
        runId,
        modelId: model.id,
        ...(model.reasoning && typeof effectiveReasoning === 'string'
          ? { reasoning: effectiveReasoning }
          : {}),
        ...(initialSystemPrompt !== undefined ? { initialSystemPrompt } : {}),
        tools,
        ...(sections.length > 0 ? { sections } : {}),
        ...(routeNote !== undefined ? { routeNote } : {}),
        inputs,
      };

      const stream = antigravityClient.run(runPayload, { signal: runAbort.signal });
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
        throw new Error('Antigravity center run stream is unavailable');
      }

      for await (const event of stream) {
        if (!event || typeof event !== 'object') continue;
        switch (event.type) {
          case 'thought_delta':
            sink.delta('thinking', event.delta);
            break;
          case 'text_delta':
            sink.delta('text', event.delta);
            break;
          case 'usage':
            sink.recordUsage(event.usage);
            break;
          case 'native_tool_start':
            await sink.nativeToolStart(event);
            break;
          case 'native_tool_end':
            await sink.nativeToolEnd(event);
            break;
          case 'tool_request':
            await sink.startToolExecution(event, ({ content, isError }) =>
              antigravityClient.toolResult?.(
                { sessionId: providerSessionId, runId, callId: event.callId, content, isError },
                { signal: runAbort.signal },
              ),
            );
            break;
          case 'turn_done':
            streamDone = true;
            await sink.finishTurn({
              kind: sink.hasTerminatedTool ? 'terminate' : 'answer',
              usage: event.usage,
            });
            return;
          case 'error':
            streamDone = true;
            await sink.finishTurn({
              kind: 'error',
              code: event.code,
              message: event.message,
              aborted: event.aborted === true,
            });
            return;
        }
      }

      throw new Error('Antigravity run stream ended without a terminal event');
    } catch (err) {
      streamDone = true;
      const message = err instanceof Error ? err.message : String(err);
      await sink.finishTurn({ kind: 'error', code: err?.code, message, aborted: false });
    } finally {
      streamDone = true;
      await sink.close();
      runtime.signal.removeEventListener('abort', onRuntimeAbort);
    }
  };
}
