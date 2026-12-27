import { defineExtension, defineTool, section } from '@earendil-works/pi-durable';
import { operationCatalog, operationEnabled } from '../center-contract/operations/index.js';
import { taxiGuidance } from '../center-contract/operations/amap.js';
import { resolveBotIdentity } from './bot-identity.js';

// Durable resolves stored extension names against the current registry, including existing conversations.
export function createOperationInstaller(registry, options) {
  let current;
  return flags => {
    const next = { amap: flags?.amap === true, taxi: flags?.taxi === true, mijia: flags?.mijia === true };
    if (current && Object.keys(next).every(key => current[key] === next[key])) return;
    current = next;
    const extension = defineExtension({
      name: 'host.operations',
      tools: createOperationTools({ ...options, getConnectorTools: () => current }),
      sections: next.taxi ? [section('amap-taxi', () => current.taxi ? taxiGuidance : '')] : [],
    });
    registry.install(extension);
    return extension;
  };
}

export function createOperationTools({ host, getHarness, getCenterClient, dataPrivacy, getConnectorTools, isForegroundUserTurn }) {
  const flags = getConnectorTools?.();
  return operationCatalog
    .filter(({ audiences, domain }) => audiences.includes('bot') && operationEnabled(domain, flags))
    .map(({ name, domain, description, inputSchema, readOnly }) => defineTool({
    name, description, parameters: inputSchema,
    deferred: true,
    replay: readOnly ? 'safe' : 'unsafe',
    outputLimits: { maxBytes: 256 * 1024 },
    async execute(args, api, context) {
      try {
        context.abortSignal?.throwIfAborted();
        if (!operationEnabled(domain, getConnectorTools?.())) throw Object.assign(new Error('Connector disabled'), { code: 'FORBIDDEN' });
        const identity = await resolveBotIdentity(host, getHarness(), api.conversationId, context);
        const { botId } = identity;
        let taxiConversationId;
        if (domain === 'taxi') {
          // Only a verified foreground user primary turn (with a real task owner chain) may carry
          // taxiConversationId or request taxi writes; background/work reads stay isolated without it.
          const foreground = identity.kind === 'primary' &&
            identity.scopeId === null &&
            api?.taskId !== undefined &&
            api?.taskId !== null &&
            typeof identity.conversationId === 'string' &&
            identity.conversationId.trim() !== '' &&
            typeof isForegroundUserTurn === 'function' &&
            await isForegroundUserTurn(api, context) === true;
          if (foreground) {
            taxiConversationId = identity.conversationId;
          } else if (!readOnly) {
            throw Object.assign(new Error('Taxi order and cancel requests require an active foreground user primary chat'), { code: 'FORBIDDEN' });
          }
        }
        const center = getCenterClient();
        if (!center) throw Object.assign(new Error('Center is offline'), { code: 'CENTER_OFFLINE' });
        if (!readOnly) await dataPrivacy?.assertExportAllowed(api.conversationId, { operation: name, callContext: context });
        const payload = taxiConversationId !== undefined
          ? { botId, name, args, taxiConversationId }
          : { botId, name, args };
        const result = await center.callOperation(payload, context.abortSignal);
        return { output: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        context.abortSignal?.throwIfAborted();
        const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
          ? error.code : 'OPERATION_FAILED';
        return { isError: true, output: [{ type: 'text', text: JSON.stringify({ code }) }] };
      }
    },
  }));
}
