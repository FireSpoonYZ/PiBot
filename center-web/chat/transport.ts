import { forgetComposerClient } from '../../web/src/chatComposer.ts';
import { BrokerClient } from '../../web/src/connection/brokerClient.ts';
import { DesktopRemoteError } from '../../web/src/connection/remoteError.ts';
import { createCenterApi, centerText as t } from '../../web/src/center-admin/transport.ts';
import type { CenterTransport } from '../../web/src/center-admin/types.ts';
import type { DesktopTransport, DesktopTransportEvent } from '../../web/src/connection/transport.ts';
import type {
  BrokerOpParams,
  BrokerOpResult,
  DesktopDraftFileRef,
  DesktopUiSnapshot,
  LiveTarget,
  PublicBrokerOperation,
  RemoteControlOutcome,
} from '../../web/src/connection/types.ts';
import type { DesktopLiveFrame } from '../../host-core/desktop-client.js';
import type { ModelSelection } from '../../center-contract/index.js';
import { createMemoryPendingOutbox } from './pending.ts';
import { assertId, invalidArg, isPlainObject, isWellFormedString, rejectUnknownFields } from './validation.ts';

export const MAX_LIVE_OBSERVATIONS = 8;
export const MAX_LIVE_LINE_BYTES = 8 * 1024 * 1024; // 8 MiB, matches host-core MAX_LIVE_JSON_BYTES

const MAX_MODEL_REF_LENGTH = 512;
const MODEL_REF_RE = /^[^/\s]+\/.+$/u;

const EMPTY_KEYS = new Set<string>();
const CALL_KEYS = new Set(['targetDeviceId', 'method', 'params']);
const MODEL_STAR_KEYS = new Set(['modelRef', 'starred']);
const BOT_TARGET_KEYS = new Set(['deviceId', 'botId']);
const BOT_MODEL_SET_KEYS = new Set(['deviceId', 'botId', 'expectedRevision', 'value']);
const MODEL_SELECTION_KEYS = new Set(['modelRef', 'thinkingLevel', 'codemode', 'codemodeOnly']);
const PENDING_ENQUEUE_KEYS = new Set(['input']);
const PENDING_GET_KEYS = new Set(['id', 'key']);
const PENDING_LIST_KEYS = new Set(['options']);
const PENDING_ID_KEYS = new Set(['id']);
const CONNECTION_TARGET_KEYS = new Set(['kind']);
const PRIMARY_TARGET_KEYS = new Set(['kind', 'botId', 'googleApproval']);

type ResponseBodyReader = ReadableStreamDefaultReader<Uint8Array>;

export interface WebChatClient {
  api: BrokerClient;
  dispose(): void;
}

interface ActiveObservation {
  readonly id: string;
  settled: boolean;
  reader: ResponseBodyReader | null;
  release(): void;
}

function assertPathId(value: unknown, name: string): string {
  const id = assertId(value, name);
  if (id === '.' || id === '..') {
    throw invalidArg(`invalid ${name}`);
  }
  return id;
}

function readOutcome(value: unknown): RemoteControlOutcome | null {
  return value === 'not-sent' || value === 'unconfirmed' || value === 'responded' ? value : null;
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

function mapCenterErrorToRemoteError(err: unknown): DesktopRemoteError {
  if (err instanceof DesktopRemoteError) return err;
  if (typeof err === 'object' && err !== null) {
    const rec = err as { code?: unknown; message?: unknown; outcome?: unknown; details?: unknown; status?: unknown };
    if (typeof rec.code === 'string' && rec.code.trim() !== '') {
      const details = isPlainObject(rec.details) ? rec.details : null;
      const explicitOutcome = readOutcome(details?.outcome) ?? readOutcome(rec.outcome);
      let outcome: RemoteControlOutcome = explicitOutcome ?? 'unconfirmed';
      if (explicitOutcome === null) {
        if (rec.status === 401 || rec.code === 'CSRF_INVALID') {
          outcome = 'not-sent';
        } else if (rec.status === 409 && (rec.code === 'REVISION_CONFLICT' || rec.code === 'REQUEST_CONFLICT')) {
          outcome = 'responded';
        }
      }
      return new DesktopRemoteError({
        code: rec.code.trim(),
        message: typeof rec.message === 'string' && rec.message.trim() !== '' ? rec.message : rec.code.trim(),
        outcome,
      });
    }
  }
  return new DesktopRemoteError({
    code: 'INTERNAL',
    message: err instanceof Error ? err.message : String(err),
    outcome: 'unconfirmed',
  });
}

function liveHttpErrorToRemoteError(status: number, payload: unknown): DesktopRemoteError {
  const errObj = isPlainObject(payload) && isPlainObject(payload.error) ? payload.error : null;
  const rawCode = typeof errObj?.code === 'string' && errObj.code.trim() !== '' ? errObj.code.trim() : null;
  const code =
    rawCode ??
    (status === 401
      ? 'UNAUTHORIZED'
      : status === 403
        ? 'FORBIDDEN'
        : status === 404
          ? 'NOT_FOUND'
          : status === 503
            ? 'CENTER_OFFLINE'
            : status === 504
              ? 'TIMEOUT'
              : 'HTTP_ERROR');
  const message =
    typeof errObj?.message === 'string' && errObj.message.trim() !== ''
      ? errObj.message.trim()
      : t(`请求失败 (${status})`, `Request failed (${status})`);
  const details = isPlainObject(errObj?.details) ? errObj.details : null;
  const explicitOutcome = readOutcome(details?.outcome);
  const outcome: RemoteControlOutcome =
    explicitOutcome ??
    (status === 400 || status === 401 || status === 403 || status === 404 || code === 'CSRF_INVALID'
      ? 'not-sent'
      : 'unconfirmed');
  return new DesktopRemoteError({ code, message, outcome });
}

function normalizeModelSelection(raw: unknown): ModelSelection {
  if (!isPlainObject(raw)) {
    throw invalidArg('model selection must be an object');
  }
  rejectUnknownFields(raw, MODEL_SELECTION_KEYS, 'model selection');
  const out: ModelSelection = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (key === 'codemode' || key === 'codemodeOnly') {
      if (value !== null && typeof value !== 'boolean') {
        throw invalidArg('invalid model selection');
      }
      out[key] = value;
    } else if (key === 'modelRef' || key === 'thinkingLevel') {
      if (value !== null && (typeof value !== 'string' || !value.length || !isWellFormedString(value))) {
        throw invalidArg('invalid model selection');
      }
      out[key] = value;
    }
  }
  return out;
}

export function createChatClient(
  transport: CenterTransport,
  getCsrfToken: () => string | null,
  onUnauthorized: (reason: 'anonymous' | 'denied') => void,
): WebChatClient {
  const clientId = crypto.randomUUID();
  const profileOrigin = globalThis.location?.origin || 'same-origin';
  const centerApi = createCenterApi(transport);
  const observations = new Map<string, ActiveObservation>();
  const connectionWatches = new Set<string>();
  let disposed = false;

  function assertActive(outcome: RemoteControlOutcome = 'not-sent'): void {
    if (disposed) {
      throw new DesktopRemoteError({ code: 'NOT_CONNECTED', message: t('聊天会话已结束', 'The chat session has ended'), outcome });
    }
  }

  function safeUnauthorized(reason: 'anonymous' | 'denied' = 'anonymous'): void {
    if (disposed) return;
    try {
      onUnauthorized(reason);
    } catch {
      /* auth callback failure must not mask the transport error */
    }
  }

  function callHostRpc(targetDeviceId: string, method: string, params: object) {
    return callCenter(() => transport.request('POST', '/api/chat/call', { targetDeviceId, method, params }));
  }

  async function callCenter<T>(run: () => Promise<T>): Promise<T> {
    assertActive();
    try {
      const result = await run();
      assertActive('unconfirmed');
      return result;
    } catch (err) {
      throw mapCenterErrorToRemoteError(err);
    }
  }

  const pending = createMemoryPendingOutbox({ clientId, call: callHostRpc });

  function buildUiSnapshot(): DesktopUiSnapshot {
    return {
      clientId,
      revision: 1,
      state: {
        version: 1,
        profiles: [
          {
            id: clientId,
            title: 'Center Web',
            kind: 'relay',
            url: profileOrigin,
            deviceId: clientId,
          },
        ],
        intents: [],
      },
    };
  }

  async function pumpNdjsonStream(
    obs: ActiveObservation,
    reader: ResponseBodyReader,
    botId: string,
    onEvent: (event: DesktopTransportEvent) => void,
  ): Promise<void> {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const observationId = obs.id;
    let receivedSnapshot = false;

    function fail(code: string, message: string, outcome: RemoteControlOutcome = 'unconfirmed'): false {
      if (!obs.settled) {
        obs.release();
        if (code === 'UNAUTHENTICATED') safeUnauthorized();
        onEvent({ type: 'event', observationId, error: { code, message, outcome } });
      }
      return false;
    }

    function badFrame() {
      return fail('BAD_FRAME', t('收到无效的实时消息。', 'Invalid chat stream frame.'));
    }

    function handleLine(bytes: Uint8Array): boolean {
      let parsed: unknown;
      try {
        const text = decoder.decode(bytes);
        if (!text.trim()) return true; // Heartbeat
        parsed = JSON.parse(text);
      } catch {
        return badFrame();
      }
      if (!isPlainObject(parsed)) return badFrame();
      if (parsed.type === 'end') {
        if (typeof parsed.reason !== 'string' || (parsed.code != null && typeof parsed.code !== 'string')) {
          return badFrame();
        }
        const code = typeof parsed.code === 'string' ? parsed.code.trim() : '';
        if (code || parsed.reason === 'error') {
          const message = typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message : code || parsed.reason;
          return fail(code || 'DISCONNECTED', message, readOutcome(parsed.outcome) ?? 'unconfirmed');
        }
        obs.release();
      } else {
        if (parsed.botId !== botId || parsed.scopeId !== undefined) return badFrame();
        if (parsed.type === 'snapshot' && isPlainObject(parsed.state)) {
          receivedSnapshot = true;
        } else if (parsed.type !== 'update' || !receivedSnapshot || !isPlainObject(parsed.changes)) {
          return badFrame();
        }
      }
      onEvent({ type: 'event', observationId, frame: parsed as unknown as DesktopLiveFrame });
      return !obs.settled;
    }

    // Only copy split lines. Grow one bounded buffer instead of retaining a chunk per read.
    let buffer = new Uint8Array(0);
    let used = 0;
    try {
      while (!obs.settled) {
        const { value, done } = await reader.read();
        if (obs.settled) return;
        if (done) {
          // A non-whitespace tail is an incomplete frame, even when it happens to be valid JSON.
          if (buffer.subarray(0, used).some(byte => byte !== 0x20 && byte !== 0x09 && byte !== 0x0d)) {
            badFrame();
          } else {
            fail('DISCONNECTED', t('实时连接意外断开。', 'Chat stream ended unexpectedly.'));
          }
          return;
        }
        let start = 0;
        while (start < value.length) {
          const lf = value.indexOf(0x0a, start);
          const part = value.subarray(start, lf === -1 ? value.length : lf);
          const length = used + part.length;
          const last = part.length ? part[part.length - 1] : buffer[used - 1];
          if (length > MAX_LIVE_LINE_BYTES + (last === 0x0d ? 1 : 0)) {
            fail('RESPONSE_TOO_LARGE', t('实时消息超过大小限制。', 'Chat stream frame exceeds the size limit.'));
            return;
          }
          if (used > 0 || lf === -1) {
            if (buffer.length < length) {
              const capacity = Math.min(MAX_LIVE_LINE_BYTES + 1, Math.max(4096, length, buffer.length * 2));
              const next = new Uint8Array(capacity);
              next.set(buffer.subarray(0, used));
              buffer = next;
            }
            buffer.set(part, used);
            used = length;
          }
          if (lf === -1) break;
          if (!handleLine(used ? buffer.subarray(0, used) : part)) return;
          used = 0;
          start = lf + 1;
        }
      }
    } catch (err) {
      fail('DISCONNECTED', err instanceof Error && err.message ? err.message : t('实时连接已断开。', 'Chat stream disconnected.'));
    } finally {
      obs.release();
    }
  }

  const desktopTransport: DesktopTransport = {
    async request<K extends PublicBrokerOperation>(
      op: K,
      rawParams: BrokerOpParams<K>,
    ): Promise<BrokerOpResult<K>> {
      assertActive();
      const params: unknown = rawParams === undefined ? {} : rawParams;
      if (!isPlainObject(params)) {
        throw invalidArg(`${String(op)} params must be a plain object`);
      }

      switch (op) {
        case 'ui_get': {
          rejectUnknownFields(params, EMPTY_KEYS, 'ui_get params');
          return buildUiSnapshot() as BrokerOpResult<K>;
        }

        case 'call': {
          rejectUnknownFields(params, CALL_KEYS, 'call params');
          const targetDeviceId = assertId(params.targetDeviceId, 'targetDeviceId');
          const method = assertId(params.method, 'method');
          const callParams = params.params === undefined ? {} : params.params;
          if (!isPlainObject(callParams)) {
            throw invalidArg('call.params must be a plain object');
          }
          return (await callHostRpc(targetDeviceId, method, callParams)) as BrokerOpResult<K>;
        }

        case 'center_model_picker_get': {
          rejectUnknownFields(params, EMPTY_KEYS, 'center_model_picker_get params');
          return (await callCenter(() => centerApi.getModelPicker())) as BrokerOpResult<K>;
        }

        case 'center_model_star_set': {
          rejectUnknownFields(params, MODEL_STAR_KEYS, 'center_model_star_set params');
          const modelRef = params.modelRef;
          const starred = params.starred;
          if (
            typeof modelRef !== 'string' ||
            modelRef.length > MAX_MODEL_REF_LENGTH ||
            !isWellFormedString(modelRef) ||
            !MODEL_REF_RE.test(modelRef) ||
            typeof starred !== 'boolean'
          ) {
            throw invalidArg('invalid model star');
          }
          return (await callCenter(() => centerApi.setModelStar(modelRef, starred))) as BrokerOpResult<K>;
        }

        case 'center_bot_model_get': {
          rejectUnknownFields(params, BOT_TARGET_KEYS, 'center_bot_model_get params');
          const deviceId = assertPathId(params.deviceId, 'deviceId');
          const botId = assertPathId(params.botId, 'botId');
          return (await callCenter(() => centerApi.getBotModelConfig(deviceId, botId))) as BrokerOpResult<K>;
        }

        case 'center_bot_model_set': {
          rejectUnknownFields(params, BOT_MODEL_SET_KEYS, 'center_bot_model_set params');
          const deviceId = assertPathId(params.deviceId, 'deviceId');
          const botId = assertPathId(params.botId, 'botId');
          const expectedRevision = params.expectedRevision;
          if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
            throw invalidArg('invalid expectedRevision');
          }
          const value = normalizeModelSelection(params.value);
          return (await callCenter(() =>
            centerApi.putBotModelConfig(deviceId, botId, { expectedRevision, value }),
          )) as BrokerOpResult<K>;
        }

        case 'center_bot_capabilities_get': {
          rejectUnknownFields(params, BOT_TARGET_KEYS, 'center_bot_capabilities_get params');
          const deviceId = assertPathId(params.deviceId, 'deviceId');
          const botId = assertPathId(params.botId, 'botId');
          return (await callCenter(() => centerApi.listBotCapabilities(deviceId, botId))) as BrokerOpResult<K>;
        }

        case 'pending_enqueue': {
          rejectUnknownFields(params, PENDING_ENQUEUE_KEYS, 'pending_enqueue params');
          return (await pending.enqueue(params.input)) as BrokerOpResult<K>;
        }

        case 'pending_get': {
          rejectUnknownFields(params, PENDING_GET_KEYS, 'pending_get params');
          const hasKey = Object.hasOwn(params, 'key');
          const hasId = Object.hasOwn(params, 'id');
          if (hasKey === hasId) {
            throw invalidArg('pending_get requires exactly one of id or key');
          }
          return (await (hasKey ? pending.getByKey(params.key) : pending.get(params.id))) as BrokerOpResult<K>;
        }

        case 'pending_list': {
          rejectUnknownFields(params, PENDING_LIST_KEYS, 'pending_list params');
          return (await pending.list(params.options)) as BrokerOpResult<K>;
        }

        case 'pending_send': {
          rejectUnknownFields(params, PENDING_ID_KEYS, 'pending_send params');
          return (await pending.send(params.id)) as BrokerOpResult<K>;
        }

        case 'pending_reconcile': {
          rejectUnknownFields(params, PENDING_ID_KEYS, 'pending_reconcile params');
          return (await pending.reconcile(params.id)) as BrokerOpResult<K>;
        }

        case 'pending_cancel': {
          rejectUnknownFields(params, PENDING_ID_KEYS, 'pending_cancel params');
          return (await pending.cancel(params.id)) as BrokerOpResult<K>;
        }

        default: {
          throw new DesktopRemoteError({
            code: 'UNSUPPORTED_OPERATION',
            message: t('网页聊天不支持此操作。', 'This action is unavailable in web chat.'),
            outcome: 'not-sent',
          });
        }
      }
    },

    async pickFile(): Promise<DesktopDraftFileRef | null> {
      assertActive();
      throw new DesktopRemoteError({
        code: 'FILE_PICK_UNSUPPORTED',
        message: t('网页端聊天不支持选择本机文件路径', 'Local paths are unavailable in web chat.'),
        outcome: 'not-sent',
      });
    },

    async observe(
      observationId: string,
      targetDeviceId: string,
      target: LiveTarget | { kind: 'connection' },
      onEvent: (event: DesktopTransportEvent) => void,
    ): Promise<void> {
      assertActive();
      const safeObservationId = assertId(observationId, 'observationId');
      const rawTarget: unknown = target;
      if (!isPlainObject(rawTarget)) {
        throw invalidArg('live target must be a plain object');
      }

      // Parent session polling drives connection status; avoid opening an extra transport stream.
      if (rawTarget.kind === 'connection') {
        rejectUnknownFields(rawTarget, CONNECTION_TARGET_KEYS, 'connection observation target');
        if (observations.has(safeObservationId) || connectionWatches.has(safeObservationId)) {
          throw invalidArg(`observationId already active: ${safeObservationId}`);
        }
        connectionWatches.clear();
        connectionWatches.add(safeObservationId);
        return;
      }

      if (rawTarget.kind !== 'primary') {
        throw new DesktopRemoteError({
          code: 'UNSUPPORTED_TARGET',
          message: t('仅支持私聊的实时消息。', 'Live updates are only available for private chats.'),
          outcome: 'not-sent',
        });
      }

      rejectUnknownFields(rawTarget, PRIMARY_TARGET_KEYS, 'live target');
      const safeTargetDeviceId = assertId(targetDeviceId, 'targetDeviceId');
      const botId = assertId(rawTarget.botId, 'target.botId');
      if (rawTarget.googleApproval !== undefined && rawTarget.googleApproval !== true) {
        throw invalidArg('target.googleApproval must be true when present');
      }
      const normalizedTarget: { kind: 'primary'; botId: string; googleApproval?: true } = {
        kind: 'primary',
        botId,
        ...(rawTarget.googleApproval === true ? { googleApproval: true } : {}),
      };

      if (observations.has(safeObservationId) || connectionWatches.has(safeObservationId)) {
        throw invalidArg(`observationId already active: ${safeObservationId}`);
      }
      if (observations.size >= MAX_LIVE_OBSERVATIONS) {
        throw new DesktopRemoteError({
          code: 'RPC_BUSY',
          message: t('实时观察数已达上限', 'Too many active chat streams.'),
          outcome: 'not-sent',
        });
      }

      const csrfToken = getCsrfToken();
      if (typeof csrfToken !== 'string' || csrfToken.trim() === '') {
        throw new DesktopRemoteError({
          code: 'CSRF_INVALID',
          message: t('会话令牌不可用，请重新连接中心', 'Session unavailable. Reconnect to Center.'),
          outcome: 'not-sent',
        });
      }

      const controller = new AbortController();
      const obs: ActiveObservation = {
        id: safeObservationId,
        settled: false,
        reader: null,
        release(): void {
          if (obs.settled) return;
          obs.settled = true;
          if (observations.get(safeObservationId) === obs) observations.delete(safeObservationId);
          const activeReader = obs.reader;
          obs.reader = null;
          if (activeReader) {
            void activeReader
              .cancel()
              .catch(() => {})
              .finally(() => {
                try {
                  activeReader.releaseLock();
                } catch {
                  /* ignore */
                }
              });
          }
          if (!controller.signal.aborted) controller.abort();
        },
      };
      observations.set(safeObservationId, obs);

      const cancelled = (): DesktopRemoteError => {
        obs.release();
        return new DesktopRemoteError({
          code: disposed ? 'NOT_CONNECTED' : 'CANCELLED',
          message: disposed ? t('聊天会话已结束', 'The chat session has ended') : t('已停止接收实时消息。', 'Chat stream cancelled.'),
          outcome: 'not-sent',
        });
      };
      let response: Response;
      try {
        response = await fetch('/api/chat/live', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
            accept: 'application/x-ndjson',
          },
          body: JSON.stringify({ targetDeviceId: safeTargetDeviceId, target: normalizedTarget }),
        });
      } catch (err) {
        if (obs.settled || isAbortError(err)) throw cancelled();
        obs.release();
        throw new DesktopRemoteError({
          code: 'CENTER_OFFLINE',
          message: err instanceof Error && err.message ? err.message : t('无法连接中心实时流。', 'Unable to connect to the chat stream.'),
          outcome: 'unconfirmed',
        });
      }

      if (obs.settled) {
        void response.body?.cancel().catch(() => {});
        throw cancelled();
      }
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        if (obs.settled) throw cancelled();
        obs.release();
        const error = liveHttpErrorToRemoteError(response.status, payload);
        if (response.status === 401) safeUnauthorized();
        if (response.status === 403 && error.code === 'CSRF_INVALID') safeUnauthorized('denied');
        throw error;
      }

      const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
      if (mediaType !== 'application/x-ndjson' || !response.body) {
        void response.body?.cancel().catch(() => {});
        obs.release();
        throw new DesktopRemoteError({
          code: 'BAD_RESPONSE',
          message: !response.body
            ? t('实时流缺少响应体', 'Missing chat stream body.')
            : t('实时流响应类型不是 application/x-ndjson', 'Expected an NDJSON chat stream.'),
          outcome: 'unconfirmed',
        });
      }

      let reader: ResponseBodyReader;
      try {
        reader = response.body.getReader();
      } catch {
        obs.release();
        throw new DesktopRemoteError({
          code: 'BAD_RESPONSE',
          message: t('无法读取实时流响应体', 'Cannot read the chat stream.'),
          outcome: 'unconfirmed',
        });
      }

      obs.reader = reader;
      void pumpNdjsonStream(obs, reader, botId, onEvent);
    },

    async unobserve(observationId: string): Promise<void> {
      connectionWatches.delete(observationId);
      const obs = observations.get(observationId);
      if (obs) obs.release();
    },
  };

  const api = new BrokerClient(desktopTransport);

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    connectionWatches.clear();
    for (const obs of observations.values()) obs.release();
    pending.close();
    forgetComposerClient(clientId);
    api.setTransportConnected(false);
    api.setIdentity(null);
  }

  return { api, dispose };
}
