import type { TaxiDecision, TaxiPending, TaxiPendingQuery, TaxiPendingSource } from './center-admin/types';

export type TaxiApprovalTarget =
  | { kind: 'bot'; deviceId: string; botId: string; conversationId: string }
  | { kind: 'proposal'; proposalId: string };

export interface TaxiLiveSignal {
  busy?: boolean;
  lastEntryId?: number | null;
  tools?: readonly { callId: string; name: string; status: string; entryId?: number }[];
}

export type TranslateFn = (zh: string, en: string) => string;
export type OutcomeStatus = 'submitted' | 'rejected' | 'unknown' | 'failed' | 'gone';

export interface OutcomeState {
  status: OutcomeStatus;
  action?: TaxiPending['action'];
}

export interface EntryRow {
  label: string;
  value: string;
}

export interface TaxiNotice {
  tone: 'warning' | 'error';
  text: string;
}

export interface TaxiApprovalSnapshot {
  pending: TaxiPending | null;
  outcome: OutcomeState | null;
  notice: TaxiNotice | null;
  readError: string;
  loaded: boolean;
  reading: boolean;
  submitting: 'approve' | 'reject' | null;
  seenTaxiSignal: boolean;
  expired: boolean;
  armed: boolean;
}

export interface TaxiApprovalApi {
  getPendingTaxi(query: TaxiPendingQuery): Promise<{ pending: TaxiPending | null }>;
  decideTaxi(id: string, approve: boolean): Promise<TaxiDecision>;
}

export interface TaxiApprovalController {
  getSnapshot(): TaxiApprovalSnapshot;
  fetchPending(): Promise<void>;
  decide(item: TaxiPending, approve: boolean): Promise<void>;
  markSeenTaxiSignal(): void;
  markExpired(): void;
  clearOutcome(): void;
  clearReadError(): void;
  dispose(): void;
}

export interface TaxiControllerOptions {
  api: TaxiApprovalApi;
  target: TaxiApprovalTarget;
  getT: () => TranslateFn;
  onChange: (snapshot: TaxiApprovalSnapshot) => void;
  isActive?: () => boolean;
  isDisabled?: () => boolean;
  now?: () => number;
  guardMs?: number;
}

export const ACTIVE_SYNC_MS = 10_000;
export const TRANSITION_GUARD_MS = 500;

export const INITIAL_TAXI_SNAPSHOT: TaxiApprovalSnapshot = Object.freeze({
  pending: null,
  outcome: null,
  notice: null,
  readError: '',
  loaded: false,
  reading: false,
  submitting: null,
  seenTaxiSignal: false,
  expired: false,
  armed: true,
});

const MAX_ROWS = 24;
const MAX_TEXT = 240;

const TAXI_TOOLS = new Set(['taxi_plan', 'taxi_order', 'taxi_cancel']);
const SENSITIVE_KEY_RE =
  /^(?:__proto__|constructor|prototype)$|(?:^|_)(?:business_?data|card_?scene|token|secret|password|credential|signature|cookie|grant_?id|session_?id|session|instruction|prompt|api_?key|access_?key|auth_?token|authorization|order_?id)(?:$|_)|(?:businessData|cardScene|grantId|sessionId|apiKey|accessKey|authToken|orderId)/i;
const UNSAFE_TEXT_RE = /business[_-]?data|https?:\/\/|\bbearer\s+/i;

const isPlain = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

function apiErrorInfo(err: unknown): { code: string; status: number } | null {
  if (!err || typeof err !== 'object') return null;
  const record = err as { name?: unknown; code?: unknown; status?: unknown };
  if (record.name !== 'CenterApiError') return null;
  return {
    code: typeof record.code === 'string' && record.code ? record.code : 'FAILED',
    status: typeof record.status === 'number' && Number.isFinite(record.status) ? record.status : 0,
  };
}

export function errorCodeOf(err: unknown): string {
  return apiErrorInfo(err)?.code ?? 'FAILED';
}

export function isAuthError(code: string): boolean {
  return (
    code === 'UNAUTHORIZED' ||
    code === 'UNAUTHENTICATED' ||
    code === 'FORBIDDEN' ||
    code === 'CONTROL_UNAUTHORIZED' ||
    code === 'CSRF_INVALID'
  );
}

export function isStaleOrConflict(err: unknown): boolean {
  const info = apiErrorInfo(err);
  if (!info) return false;
  return info.status === 409 || info.code === 'STALE_INPUT' || info.code === 'CONFLICT' || info.code === 'REVISION_CONFLICT';
}

export function normalizeTarget(target: TaxiApprovalTarget | null | undefined): TaxiApprovalTarget | null {
  if (!target) return null;
  if (target.kind === 'bot') {
    return nonEmpty(target.deviceId) && nonEmpty(target.botId) && nonEmpty(target.conversationId)
      ? { kind: 'bot', deviceId: target.deviceId, botId: target.botId, conversationId: target.conversationId }
      : null;
  }
  return target.kind === 'proposal' && nonEmpty(target.proposalId)
    ? { kind: 'proposal', proposalId: target.proposalId }
    : null;
}

export function toPendingQuery(target: TaxiApprovalTarget): TaxiPendingQuery {
  return target.kind === 'bot'
    ? { deviceId: target.deviceId, botId: target.botId, conversationId: target.conversationId }
    : { proposalId: target.proposalId };
}

export function targetScopeKey(target: TaxiApprovalTarget | null): string {
  if (!target) return '';
  return target.kind === 'bot'
    ? `bot:${JSON.stringify([target.deviceId, target.botId, target.conversationId])}`
    : `proposal:${JSON.stringify(target.proposalId)}`;
}

/** Accept only scoped protocol records echoing an exact matching source and proposalId. */
export function validatePending(raw: unknown, target: TaxiApprovalTarget): TaxiPending | null {
  if (!isPlain(raw) || !isPlain(raw.source) || !isPlain(raw.details)) return null;
  const id = nonEmpty(raw.id);
  const proposalId = nonEmpty(raw.proposalId);
  const action = raw.action;
  if (!id || !proposalId || (action !== 'create' && action !== 'cancel' && action !== 'confirmCancel')) return null;
  if (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt)) return null;

  let source: TaxiPendingSource;
  if (target.kind === 'bot') {
    if (
      raw.source.kind !== 'bot' ||
      raw.source.deviceId !== target.deviceId ||
      raw.source.botId !== target.botId ||
      raw.source.conversationId !== target.conversationId
    ) return null;
    source = { kind: 'bot', deviceId: target.deviceId, botId: target.botId, conversationId: target.conversationId };
  } else {
    const clientId = nonEmpty(raw.source.clientId);
    if (raw.proposalId !== target.proposalId || raw.source.kind !== 'oauth' || !clientId) return null;
    source = { kind: 'oauth', clientId };
  }

  return {
    id,
    proposalId,
    action,
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : undefined,
    expiresAt: raw.expiresAt,
    source,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    request: isPlain(raw.request) ? raw.request : undefined,
    details: raw.details,
    order: isPlain(raw.order) ? raw.order : undefined,
  };
}

export function taxiToolsSignature(tools: TaxiLiveSignal['tools']): string {
  if (!tools?.length) return '';
  let sig = '';
  for (const tool of tools) {
    if (!tool || !TAXI_TOOLS.has(tool.name)) continue;
    sig += `${sig ? '|' : ''}${tool.callId}:${tool.name}:${tool.status}:${tool.entryId ?? ''}`;
  }
  return sig;
}

export function labelOf(
  key: string,
  t: TranslateFn,
  opts?: { cancelFeeContext?: boolean; booleanValue?: boolean },
): string {
  switch (key) {
    case 'price': return t('报价', 'Price');
    case 'estimatePrice':
    case 'estimatedPrice': return t('预估价', 'Estimated price');
    case 'priceRange': return t('价格区间', 'Price range');
    case 'selected': return opts?.booleanValue ? t('已选', 'Selected') : t('已选车型', 'Selected');
    case 'fee': return opts?.cancelFeeContext ? t('取消费用', 'Cancellation fee') : t('费用', 'Fee');
    case 'cancelFee':
    case 'cancel_fee': return t('取消费用', 'Cancellation fee');
    case 'origin': return t('上车点', 'Origin');
    case 'destination': return t('下车点', 'Destination');
    case 'status': return t('状态', 'Status');
    case 'orderNumber': return t('订单号', 'Order no.');
    case 'departure_time':
    case 'departureTime': return t('出发时间', 'Departure');
    case 'arrival_time':
    case 'arrivalTime': return t('到达时间', 'Arrival');
    case 'driverName': return t('司机', 'Driver');
    case 'plateNumber': return t('车牌', 'Plate');
    default: return key;
  }
}

export function safeScalar(value: unknown, t?: TranslateFn): string | null {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'boolean') return t ? (value ? t('是', 'Yes') : t('否', 'No')) : (value ? 'true' : 'false');
  if (typeof value !== 'string') return null;
  const guide = value.indexOf('【模型引导】'); // i18n-ok: upstream Amap model-guidance sentinel
  const text = (guide >= 0 ? value.slice(0, guide) : value).replace(/\s+/g, ' ').trim();
  if (!text || UNSAFE_TEXT_RE.test(text)) return null;
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

/** Render Center-cleaned vendor payloads verbatim without guessing currency, ranges, or fields. */
export function flattenVendorData(
  obj: Record<string, unknown> | undefined,
  t: TranslateFn,
  opts?: { cancelFeeContext?: boolean },
): { rows: EntryRow[]; hasValue: boolean } {
  if (!obj) return { rows: [], hasValue: false };
  const rows: EntryRow[] = [];
  let hasValue = false;
  const cancelFeeContext = Boolean(opts?.cancelFeeContext);
  const mark = (v: unknown) => {
    if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) hasValue = true;
  };

  const visit = (value: unknown, prefix: string, depth: number) => {
    if (rows.length >= MAX_ROWS || depth > 3 || value == null) return;
    if (Array.isArray(value)) {
      const scalars = value.map(item => safeScalar(item, t)).filter((s): s is string => Boolean(s));
      if (scalars.length > 0 && scalars.length === value.length) {
        value.forEach(mark);
        if (prefix) rows.push({ label: prefix, value: scalars.join(' · ') });
        return;
      }
      value.forEach((item, idx) => {
        if (rows.length >= MAX_ROWS) return;
        const itemLabel = prefix ? `${prefix} #${idx + 1}` : `#${idx + 1}`;
        if (isPlain(item)) {
          if (Object.entries(item).some(([k, v]) => !SENSITIVE_KEY_RE.test(k) && (isPlain(v) || Array.isArray(v)))) {
            visit(item, itemLabel, depth + 1);
            return;
          }
          const parts: string[] = [];
          for (const [k, v] of Object.entries(item)) {
            if (SENSITIVE_KEY_RE.test(k)) continue;
            const s = safeScalar(v, t);
            if (s) {
              mark(v);
              const kLabel = labelOf(k, t, { cancelFeeContext, booleanValue: typeof v === 'boolean' });
              parts.push(`${kLabel}: ${s}`);
            }
          }
          if (parts.length) rows.push({ label: itemLabel, value: parts.join(' · ') });
        } else {
          const s = safeScalar(item, t);
          if (s && prefix) { mark(item); rows.push({ label: itemLabel, value: s }); }
        }
      });
      return;
    }
    if (isPlain(value)) {
      for (const [k, v] of Object.entries(value)) {
        if (rows.length >= MAX_ROWS || SENSITIVE_KEY_RE.test(k)) continue;
        const kLabel = labelOf(k, t, { cancelFeeContext, booleanValue: typeof v === 'boolean' });
        const label = prefix ? `${prefix} / ${kLabel}` : kLabel;
        if (isPlain(v) || Array.isArray(v)) visit(v, label, depth + 1);
        else {
          const s = safeScalar(v, t);
          if (s) { mark(v); rows.push({ label, value: s }); }
        }
      }
    }
  };

  visit(obj, '', 0);
  return { rows, hasValue };
}

/** Format only the known contract request fields from center-contract/operations/amap.js. */
export function formatRequestSection(request: Record<string, unknown> | undefined, t: TranslateFn): { route?: string; rows: EntryRow[] } {
  if (!request) return { rows: [] };
  const withCity = (place: unknown, city: unknown) => {
    const p = safeScalar(place, t);
    const c = safeScalar(city, t);
    return p ? (c && !p.includes(c) ? `${p} (${c})` : p) : null;
  };
  const listVal = (v: unknown) =>
    Array.isArray(v) ? v.map(item => safeScalar(item, t)).filter((x): x is string => Boolean(x)).join(' · ') : (safeScalar(v, t) ?? '');

  const from = withCity(request.origin, request.origin_city);
  const to = withCity(request.destination, request.destination_city);
  const via = Array.isArray(request.waypoints) ? request.waypoints.map(item => safeScalar(item, t)).filter((x): x is string => Boolean(x)) : [];
  const route = from || to ? [from, ...via, to].filter(Boolean).join(' → ') : undefined;

  const depart = safeScalar(request.departure_time, t);
  const arrive = safeScalar(request.arrival_time, t);
  const rows: EntryRow[] = [{
    label: t('用车时间', 'Time'),
    value: depart ? t(`预约出发 ${depart}`, `Depart ${depart}`) : arrive ? t(`预约到达 ${arrive}`, `Arrive ${arrive}`) : t('即时用车', 'Ride now'),
  }];
  const vehicleReq = listVal(request.vehicle_type);
  if (vehicleReq) rows.push({ label: t('车型要求', 'Vehicle request'), value: vehicleReq });
  if (Array.isArray(request.price_range) && request.price_range.length === 2) {
    const [min, max] = [safeScalar(request.price_range[0], t), safeScalar(request.price_range[1], t)];
    if (min && max) rows.push({ label: t('期望预算', 'Requested budget'), value: `${min}–${max} ${t('元', 'CNY')}` });
    else if (min) rows.push({ label: t('期望预算', 'Requested budget'), value: `≥${min} ${t('元', 'CNY')}` });
    else if (max) rows.push({ label: t('期望预算', 'Requested budget'), value: `≤${max} ${t('元', 'CNY')}` });
  }
  const prefs = [
    listVal(request.vehicle_brands), listVal(request.power_source), listVal(request.vehicle_body),
    listVal(request.incar_environment), listVal(request.driver_requirements), listVal(request.route_requirements),
    safeScalar(request.price_reference, t) ?? '',
  ].filter(Boolean);
  if (prefs.length) rows.push({ label: t('偏好条件', 'Preferences'), value: prefs.join(' · ') });
  return { route, rows };
}

export function canApprovePending(pending: TaxiPending | null, t: TranslateFn): boolean {
  if (!pending) return false;
  if (pending.action === 'cancel') return flattenVendorData(pending.order ?? pending.details, t).hasValue;
  return flattenVendorData(pending.details, t, { cancelFeeContext: pending.action === 'confirmCancel' }).hasValue;
}

export function describeError(code: string, t: TranslateFn): string {
  if (code === 'CSRF_INVALID') return t('会话令牌已失效，请刷新或重新连接中心。', 'Session token expired. Refresh or reconnect to Center.');
  if (isAuthError(code)) return t('请用具有中心管理权限的账号或设备重新登录后核对。', 'Reconnect with Center owner access to review.');
  if (code === 'TIMEOUT' || code === 'CENTER_OFFLINE') return t('连接中心超时或中断，请点击刷新核对状态。', 'Center connection timed out or dropped. Refresh to verify.');
  return t('暂时无法读取打车确认状态，请刷新核对。', 'Could not load ride confirmation status. Refresh to check.');
}

/** Single-flight, monotonic-sequence state controller shared by TaxiApproval and unit tests. */
export function createTaxiApprovalController({
  api,
  target,
  getT,
  onChange,
  isActive = () => true,
  isDisabled = () => false,
  now = () => Date.now(),
  guardMs = TRANSITION_GUARD_MS,
}: TaxiControllerOptions): TaxiApprovalController {
  let snapshot: TaxiApprovalSnapshot = { ...INITIAL_TAXI_SNAPSHOT };
  let reqSeq = 0;
  let reading = false;
  let queued = false;
  let submitting = false;
  let disposed = false;
  let guardUntil = 0;
  let guardTimer: ReturnType<typeof setTimeout> | null = null;
  const settledIds = new Set<string>();

  const emit = (patch: Partial<TaxiApprovalSnapshot>) => {
    if (disposed) return;
    snapshot = { ...snapshot, ...patch };
    onChange(snapshot);
  };

  const armTransitionGuard = () => {
    if (guardTimer !== null) {
      clearTimeout(guardTimer);
      guardTimer = null;
    }
    if (guardMs <= 0) {
      guardUntil = 0;
      emit({ armed: true });
      return;
    }
    guardUntil = now() + guardMs;
    emit({ armed: false });
    guardTimer = setTimeout(() => {
      guardTimer = null;
      guardUntil = 0;
      if (!disposed) emit({ armed: true });
    }, guardMs);
  };

  const fetchPending = async (): Promise<void> => {
    if (disposed || submitting) return;
    if (reading) {
      queued = true;
      return;
    }

    const seq = ++reqSeq;
    reading = true;
    emit({ reading: true });

    try {
      const res = await api.getPendingTaxi(toPendingQuery(target));
      if (disposed || reqSeq !== seq || submitting) return;

      const candidate = validatePending(res?.pending, target);
      const validNext =
        candidate && candidate.expiresAt > now() && !settledIds.has(candidate.id)
          ? candidate
          : null;
      const prev = snapshot.pending;

      if (validNext) {
        const t = getT();
        let nextNotice = snapshot.notice;
        let shouldGuard = false;
        if (prev && prev.id !== validNext.id) {
          nextNotice = {
            tone: validNext.action === 'confirmCancel' ? 'error' : 'warning',
            text: validNext.action === 'confirmCancel'
              ? t('高德要求再次确认取消，请核对下方取消说明及可能产生的费用后再决定。', 'Amap requires a second confirmation. Review the cancellation terms and any fee below before confirming.')
              : t('报价或方案已更新，请重新核对后再确认。', 'Quote or ride plan updated. Review the updated details before confirming.'),
          };
          shouldGuard = true;
        }
        emit({
          loaded: true,
          readError: '',
          pending: validNext,
          notice: nextNotice,
          expired: false,
          outcome: null,
          seenTaxiSignal: true,
        });
        if (shouldGuard) armTransitionGuard();
      } else {
        emit({
          loaded: true,
          readError: '',
          pending: null,
          notice: null,
          expired: false,
          outcome: prev && !snapshot.outcome ? { status: 'gone', action: prev.action } : snapshot.outcome,
        });
      }
    } catch (err) {
      if (disposed || reqSeq !== seq || submitting) return;
      emit({ loaded: true, readError: errorCodeOf(err) });
    } finally {
      if (!disposed && reqSeq === seq) {
        reading = false;
        emit({ reading: false });
        const runQueued = queued;
        queued = false;
        if (runQueued && !submitting && isActive() && !isDisabled()) {
          void fetchPending();
        }
      }
    }
  };

  const decide = async (item: TaxiPending, approve: boolean): Promise<void> => {
    if (disposed || submitting || !isActive() || isDisabled()) return;
    if (!snapshot.pending || snapshot.pending.id !== item.id) return;
    if (!validatePending(item, target)) return;
    if (now() >= item.expiresAt) {
      emit({ expired: true });
      return;
    }
    if (now() < guardUntil) return;
    const t = getT();
    if (approve && !canApprovePending(item, t)) return;

    // Immediately invalidate any in-flight GET so a late GET can never resurrect this id or clobber a fee card.
    const seq = ++reqSeq;
    reading = false;
    queued = false;
    submitting = true;
    emit({ reading: false, submitting: approve ? 'approve' : 'reject', readError: '' });

    try {
      const res = await api.decideTaxi(item.id, approve);
      if (disposed || reqSeq !== seq) return;

      if (res?.status === 'confirmCancel') {
        const next = validatePending(res.pending, target);
        const isCancelAction = item.action === 'cancel' || item.action === 'confirmCancel';
        if (
          isCancelAction &&
          next &&
          next.proposalId === item.proposalId &&
          next.id !== item.id &&
          !settledIds.has(next.id) &&
          next.action === 'confirmCancel' &&
          next.expiresAt > now()
        ) {
          settledIds.add(item.id);
          emit({
            pending: next,
            expired: false,
            outcome: null,
            notice: {
              tone: 'error',
              text: t('高德要求再次确认取消，请核对下方取消说明及可能产生的费用后再点击确认。', 'Amap requires a second confirmation. Review the cancellation terms and any fee below before confirming.'),
            },
          });
          armTransitionGuard();
        } else {
          settledIds.add(item.id);
          emit({ pending: null, notice: null, outcome: { status: 'unknown', action: item.action } });
        }
        return;
      }

      const status: OutcomeStatus =
        res?.status === 'submitted' || res?.status === 'rejected' || res?.status === 'failed' || res?.status === 'unknown'
          ? res.status
          : 'unknown';
      settledIds.add(item.id);
      emit({ pending: null, notice: null, outcome: { status, action: item.action } });
    } catch (err) {
      if (disposed || reqSeq !== seq) return;
      if (isStaleOrConflict(err)) {
        submitting = false;
        emit({ submitting: null });
        if (isActive() && !isDisabled()) void fetchPending();
        return;
      }
      const code = errorCodeOf(err);
      if (isAuthError(code) || !approve) {
        emit({ readError: code });
        return;
      }
      settledIds.add(item.id);
      emit({ pending: null, notice: null, outcome: { status: 'unknown', action: item.action } });
    } finally {
      if (!disposed && reqSeq === seq) {
        submitting = false;
        emit({ submitting: null });
      }
    }
  };

  return {
    getSnapshot: () => snapshot,
    fetchPending,
    decide,
    markSeenTaxiSignal: () => { if (!snapshot.seenTaxiSignal) emit({ seenTaxiSignal: true }); },
    markExpired: () => { if (!snapshot.expired) emit({ expired: true }); },
    clearOutcome: () => { if (snapshot.outcome !== null) emit({ outcome: null }); },
    clearReadError: () => { if (snapshot.readError) emit({ readError: '' }); },
    dispose: () => {
      disposed = true;
      reqSeq += 1;
      reading = false;
      queued = false;
      submitting = false;
      if (guardTimer !== null) {
        clearTimeout(guardTimer);
        guardTimer = null;
      }
    },
  };
}
