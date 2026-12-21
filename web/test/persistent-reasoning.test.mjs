import assert from 'node:assert/strict';
import test from 'node:test';
import { setPersistentReasoningTurnStart } from '../../host-core/persistent-reasoning.js';
import { setBillionContextOutputBudget, withBillionContextOutputRepair } from '../../host-core/request-context.js';
import { openAIResponsesApi } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/api/openai-responses.lazy.js';

const astra = {
  id: 'gpt-6.3-astra', api: 'openai-responses', provider: 'openai', baseUrl: 'https://cpa.example.test/v1',
  reasoning: true, input: ['text'], contextWindow: 500_000, maxTokens: 1_024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh', max: 'max' },
};
const user = () => ({ role: 'user', content: 'Check the file', timestamp: Date.now() });

async function send({ model = astra, messages = [user()], reasoning = 'persistent', output = [], onPayload } = {}) {
  let body;
  const provider = withBillionContextOutputRepair(openAIResponsesApi());
  const result = await provider.streamSimple(model, { messages }, {
    apiKey: 'sk-fixture', reasoning, onPayload, maxRetries: 0,
    async fetch(_url, request) {
      body = JSON.parse(request.body);
      const events = output.flatMap((item, output_index) => [
        { type: 'response.output_item.added', output_index, item },
        { type: 'response.output_item.done', output_index, item },
      ]);
      events.push({ type: 'response.completed', response: { status: 'completed', output } });
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
        { headers: { 'content-type': 'text/event-stream' } });
    },
  }).result();
  return { body, result };
}

test('CPA sets disabled only on the active update, preserving the turn deadline and output budget', async () => {
  const model = { ...astra, compat: { supportsMidConvoEffort: true } };
  const messages = [user(), {
    role: 'assistant', content: [{ type: 'text', text: 'Previous reply' }], stopReason: 'stop', timestamp: Date.now(),
    api: model.api, provider: model.provider, model: model.id, providerThinkingLevel: 'high',
    usage: { input: 499_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 499_000 },
  }, user()];
  const started = Date.now() - 3_600_000;
  setPersistentReasoningTurnStart(messages, new Date(started).toISOString());
  setBillionContextOutputBudget(messages, 494_900, model.contextWindow);
  const { body, result } = await send({ model, messages });
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.equal(result.providerThinkingLevel, 'disabled');
  assert.equal(body.reasoning.effort, 'disabled');
  assert.equal(body.max_output_tokens, 1_004);
  assert.deepEqual(body.input.filter(i => i.type === 'configuration_update').map(i => i.reasoning.effort), ['high', 'disabled']);
  assert.ok(body.input.at(-2).content.includes(new Date(started + 86_400_000).toISOString()));
  assert.match(body.input.at(-2).content, /<current_time_reminder>/);
  setPersistentReasoningTurnStart(messages, new Date(started - 86_400_000).toISOString());
  const expired = await send({ model, messages });
  assert.equal(expired.body, undefined);
  assert.match(expired.result.errorMessage, /deadline/i);
});

test('public Responses replays hosted timing items in order only in persistent mode', async () => {
  const model = { ...astra, baseUrl: 'https://api.openai.com/v1', compat: { supportsMidConvoEffort: true } };
  const output = [
    { type: 'reasoning_deadline', id: 'rd_1', deadline: '2026-12-22T09:00:00Z' },
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'encrypted' },
    { type: 'clock_call', id: 'cc_1', call_id: 'clock_1' },
    { type: 'clock_call_output', call_id: 'clock_1', output: '2026-12-21T10:00:00Z' },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{}' },
    { type: 'current_time_reminder', id: 'ctr_1', current_time: '2026-12-21T10:00:01Z' },
  ];
  const tool = { type: 'function', name: 'read', parameters: { type: 'object', properties: {} } };
  const { body, result } = await send({ model, output, onPayload: p => ({ ...p, tools: [tool], truncation: 'auto' }) });
  assert.equal(result.stopReason, 'toolUse', result.errorMessage);
  assert.deepEqual(result.content.map(b => b.type), ['thinking', 'toolCall']);
  assert.equal(body.reasoning.experimental.persistent.deadline, '24h');
  assert.ok(!('effort' in body.reasoning) && !('truncation' in body));
  assert.ok(body.include.includes('reasoning.encrypted_content'));
  assert.deepEqual(body.tools, [tool, { type: 'clock' }]);
  assert.ok(!body.input.some(i => i.type === 'configuration_update'));
  const messages = [user(), result, {
    role: 'toolResult', toolCallId: result.content[1].id, toolName: 'read',
    content: [{ type: 'text', text: 'file contents' }], isError: false, timestamp: Date.now(),
  }];
  const next = await send({ model, messages });
  assert.deepEqual(next.body.input.slice(1, -1).map(i => i.type), output.map(i => i.type));
  const ordinary = await send({ model, messages, reasoning: 'high' });
  assert.ok(!ordinary.body.input.some(i => i.type === 'reasoning_deadline'));
  assert.equal(ordinary.body.reasoning.experimental, undefined);
});

test('persistent does not replace off or max, and falls back on other models', async () => {
  const off = { ...astra, thinkingLevelMap: { off: 'none' } };
  assert.equal((await send({ model: off, reasoning: 'off' })).body.reasoning.effort, 'none');
  assert.equal((await send({ reasoning: 'max' })).body.reasoning.effort, 'max');
  const model = { ...astra, id: 'gpt-6.2-astra', thinkingLevelMap: { xhigh: 'xhigh' } };
  assert.equal((await send({ model })).body.reasoning.effort, 'xhigh');
});
