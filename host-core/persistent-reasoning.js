import { lazyStream } from '@earendil-works/pi-ai/api/lazy';
import { clampThinkingLevel } from '@earendil-works/pi-ai/models';
import { supportsPersistentReasoning } from '../center-contract/model-selection.js';

const TURN_BUDGET = 24 * 60 * 60 * 1000;
const DEADLINE_ERROR = 'Persistent reasoning 24h deadline reached';
const deadlines = new WeakMap();
const timingTypes = new Set(['reasoning_deadline', 'current_time_reminder', 'clock_call', 'clock_call_output']);
const contentTypes = new Set(['reasoning', 'message', 'function_call', 'custom_tool_call']);

// Like the output budget, follow the last message across Pi's array copies.
export function setPersistentReasoningTurnStart(messages, frozenAt) {
  const last = messages.at(-1);
  const start = Date.parse(frozenAt);
  if (last && Number.isFinite(start)) deadlines.set(last, start + TURN_BUDGET);
}

function codexPayload(payload, model, deadline) {
  const input = [...payload.input];
  const tail = input.at(-1);
  const reminder = {
    role: model.compat?.supportsDeveloperRole === false ? 'system' : 'developer',
    content: `<persistent_mode>
Work through the current task, investigate setbacks and verify the result. Respect authorization,
cancellation and earlier deadlines. Stop when done or genuinely blocked; do not wait out the budget.
</persistent_mode>
<developer_instructions>The task deadline is ${new Date(deadline).toISOString()}.</developer_instructions>
<current_time_reminder>It is ${new Date().toISOString()}.</current_time_reminder>`,
  };

  // Codex/CPA calls Persistent "disabled". Preserve previous turns' effort updates.
  const effort = 'disabled';
  if (tail?.type === 'configuration_update') {
    input.pop();
    input.push(reminder, { ...tail, reasoning: { ...tail.reasoning, effort } });
  } else {
    input.push(reminder);
    if (input.some(item => item.type === 'configuration_update')) {
      input.push({ type: 'configuration_update', reasoning: { effort } });
    }
  }
  return { ...payload, input, reasoning: { summary: 'auto', ...payload.reasoning, effort } };
}

function officialPayload(payload) {
  const { truncation, tools = [], ...rest } = payload;
  const { effort, experimental, ...reasoning } = payload.reasoning ?? {};
  return {
    ...rest,
    tools: tools.some(tool => tool.type === 'clock') ? tools : [...tools, { type: 'clock' }],
    reasoning: {
      summary: 'auto',
      ...reasoning,
      experimental: { ...experimental, persistent: { deadline: '24h' } },
    },
  };
}

// Pi 1.5 drops hosted clock items. Keep their order alongside, not inside, visible assistant content.
function timingItems(output) {
  const items = [];
  let index = 0;
  for (const item of output) {
    if (timingTypes.has(item.type)) items.push({ index, item });
    else if (!contentTypes.has(item.type)) continue;
    index++;
  }
  return items;
}

function replayTiming(model, context) {
  const messages = context.messages.map(message => {
    if (message.role !== 'assistant' || !message.persistentReasoningItems?.length ||
        message.provider !== model.provider || message.api !== model.api || message.model !== model.id) return message;
    // Pi replays signed blocks verbatim. Only materialize these on a same-model persistent request.
    const content = [...message.content];
    for (const { index, item } of message.persistentReasoningItems) {
      if (!timingTypes.has(item.type)) continue;
      content.splice(index, 0, { type: 'thinking', thinking: '', thinkingSignature: JSON.stringify(item) });
    }
    return { ...message, content };
  });
  return { ...context, messages };
}

export function streamPersistentReasoning(provider, model, context, options, applyBudget) {
  const fixed = clampThinkingLevel(model, 'max');
  const fallback = fixed === 'off' ? undefined : fixed;
  if (!supportsPersistentReasoning(model)) {
    return provider.streamSimple(model, context, applyBudget(context, { ...options, reasoning: fallback }));
  }
  const official = model.api === 'openai-responses' &&
    URL.parse(model.baseUrl)?.hostname.replace(/\.$/, '') === 'api.openai.com';
  const deadline = deadlines.get(context.messages.at(-1)) ?? Date.now() + TURN_BUDGET;

  async function* stream() {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(DEADLINE_ERROR);
    const expiry = AbortSignal.timeout(remaining);
    const signal = options.signal ? AbortSignal.any([options.signal, expiry]) : expiry;
    let items = [];
    const request = official ? replayTiming(model, context) : context;
    // The budget hook must run on the original SDK payload, before we replace it.
    // Omit fixed effort on the public API so Pi doesn't generate a configuration_update.
    const base = applyBudget(request, { ...options, reasoning: official ? undefined : fallback });
    const source = provider.streamSimple(model, request, {
      ...base,
      signal,
      timeoutMs: Math.min(options.timeoutMs ?? remaining, remaining),
      async onPayload(original, requestModel) {
        const payload = await base.onPayload?.(original, requestModel) ?? original;
        const next = official ? officialPayload(payload) : codexPayload(payload, model, deadline);
        next.include = [...new Set([...(next.include ?? []), 'reasoning.encrypted_content'])];
        return next;
      },
      async onProviderStreamEvent(event, requestModel) {
        await options.onProviderStreamEvent?.(event, requestModel);
        if (official && (event.type === 'response.completed' || event.type === 'response.incomplete')) {
          items = timingItems(event.response.output ?? []);
        }
      },
    });
    for await (const event of source) {
      if (event.type === 'error' && expiry.aborted && !options.signal?.aborted) throw new Error(DEADLINE_ERROR);
      if (event.type === 'done' && items.length) {
        yield { ...event, message: { ...event.message, persistentReasoningItems: items } };
      } else if (event.type === 'done' && !official && event.message.providerThinkingLevel !== undefined) {
        yield { ...event, message: { ...event.message, providerThinkingLevel: 'disabled' } };
      } else {
        yield event;
      }
    }
  }
  return lazyStream(model, async () => stream(), undefined, options.signal);
}
