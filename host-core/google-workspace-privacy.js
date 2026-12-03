// Google-derived context stays private from the first dirty turn through the next reset.
import { defineDoc, LiveDoc, ResetEntry } from '@earendil-works/pi-durable';
import { messageError } from './message-protocol.js';
import {
  GOOGLE_WORKSPACE_INSTALLATION_ID as GOOGLE_WORKSPACE_MCP_INSTALLATION_ID,
  GOOGLE_WORKSPACE_DATA_BOUNDARY,
  GOOGLE_WORKSPACE_RULE_SOURCE_TYPE,
  GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
} from '../center-contract/google-workspace.js';

export {
  GOOGLE_WORKSPACE_MCP_INSTALLATION_ID,
  GOOGLE_WORKSPACE_DATA_BOUNDARY,
  GOOGLE_WORKSPACE_RULE_SOURCE_TYPE,
  GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
};
export const GOOGLE_WORKSPACE_PRIVACY_DOC_KIND = 'host.google-workspace-privacy';
export const GOOGLE_WORKSPACE_PRIVACY_BLOCKED_CODE = 'GOOGLE_WORKSPACE_PRIVACY_BLOCKED';
export const GOOGLE_WORKSPACE_PRIVACY_UNAVAILABLE_CODE = 'GOOGLE_WORKSPACE_PRIVACY_UNAVAILABLE';
export const TRUSTED_HOST_SOURCE_TYPES = Object.freeze([
  'webhook', GOOGLE_WORKSPACE_RULE_SOURCE_TYPE, GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
]);

export const GoogleWorkspacePrivacyState = defineDoc({
  kind: GOOGLE_WORKSPACE_PRIVACY_DOC_KIND,
  // Keep the Durable definition version so existing documents still hydrate.
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ schema: 2, boundary: GOOGLE_WORKSPACE_DATA_BOUNDARY, dirtyByReset: {}, updatedAt: null }),
  checkpointWhen: () => false,
});

const INPUT_KINDS = new Set(['host.user-message', 'pi.user', 'host.work-trigger', 'host.scope-message']);
const isEntryId = (value) => Number.isSafeInteger(value) && value >= 0;
const firstAfterReset = (resetId) => resetId === 0 ? 0 : resetId + 1;
const unavailable = (message, cause) => Object.assign(messageError(GOOGLE_WORKSPACE_PRIVACY_UNAVAILABLE_CODE, message), { cause });

export function isGoogleWorkspaceCapability(capability) {
  return capability?.target === 'center' && capability.installationId === GOOGLE_WORKSPACE_MCP_INSTALLATION_ID;
}

export function isTrustedHostSourceType(value) {
  return TRUSTED_HOST_SOURCE_TYPES.includes(value);
}

export function isTrustedDataBoundary(value) {
  return value === GOOGLE_WORKSPACE_DATA_BOUNDARY;
}

export function isTrustedGoogleWorkspaceRuleEntry(entry) {
  if (entry?.kind !== 'host.user-message' && entry?.kind !== 'host.work-trigger') return false;
  const data = entry.data;
  const hostAuthor = [data?.attribution, data?.turn?.sender].filter((author) => author?.kind === 'host');
  return (isTrustedDataBoundary(data?.dataBoundary) && (data.source === 'host' || hostAuthor.length > 0)) ||
    hostAuthor.some(({ sourceType }) => sourceType === GOOGLE_WORKSPACE_RULE_SOURCE_TYPE || sourceType === GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE);
}

function foldDirty(dirty, resetId, startId) {
  const current = dirty[resetId];
  if (current !== undefined && current <= startId) return false;
  dirty[resetId] = startId;
  return true;
}

function legacyMarks(state) {
  return [
    ...Object.entries(state?.earliestByReset ?? {}).map(([reset, mark]) => ({ ...mark, resetEntryId: Number(reset) })),
    ...(Array.isArray(state?.marks) ? state.marks : []),
  ];
}

function dirtyByReset(state, resets = [], legacy = legacyMarks(state)) {
  const dirty = {};
  for (const [key, start] of Object.entries(state?.dirtyByReset ?? {})) {
    const reset = Number(key);
    if (isEntryId(reset) && isEntryId(start)) foldDirty(dirty, reset, start);
  }
  for (const mark of legacy) {
    const reset = isEntryId(mark?.resetEntryId) ? mark.resetEntryId : 0;
    const start = isEntryId(mark?.turnStartEntryId) ? mark.turnStartEntryId : firstAfterReset(reset);
    foldDirty(dirty, reset, start);
    // Schema 1 could record a call anchored across a reset. Preserve that legacy isolation too.
    for (const next of resets) {
      if (reset < next && mark?.anchorEntryId > next) foldDirty(dirty, next, Math.max(start, next + 1));
    }
  }
  return dirty;
}

async function* entriesDescending(read, maxEntryId, minEntryId = 0) {
  let cursor;
  do {
    const page = await read({ order: 'descending', ...(minEntryId > 0 ? { minEntryId } : {}),
      ...(isEntryId(maxEntryId) ? { maxEntryId } : {}) }, 100, cursor);
    yield* page.items;
    cursor = page.next;
  } while (cursor);
}

function txEntries(tx, conversationId) {
  return (query, limit, cursor) => tx.scanEntries({ ...query, conversationId }, limit, cursor);
}

async function scanEpoch(read, throughEntryId, minEntryId = 0) {
  let turnStart = null;
  let firstRule = null;
  let latest = 0;
  for await (const entry of entriesDescending(read, throughEntryId, minEntryId)) {
    if (minEntryId > 0 && entry.id < minEntryId) break;
    latest ||= entry.id;
    if (entry.kind === ResetEntry.kind) return { resetId: entry.id, foundReset: true, turnStart, firstRule, latest };
    if (turnStart === null && INPUT_KINDS.has(entry.kind)) turnStart = entry.id;
    if (isTrustedGoogleWorkspaceRuleEntry(entry)) firstRule = entry.id;
  }
  return { resetId: 0, foundReset: false, turnStart, firstRule, latest };
}

async function dirtyForWrite(tx, id, doc, throughEntryId) {
  const legacy = legacyMarks(doc);
  const resets = [];
  let first = Infinity;
  let last = 0;
  for (const mark of legacy) {
    const reset = isEntryId(mark?.resetEntryId) ? mark.resetEntryId : 0;
    if (isEntryId(mark?.anchorEntryId) && mark.anchorEntryId > reset) {
      first = Math.min(first, reset + 1);
      last = Math.max(last, mark.anchorEntryId);
    }
  }
  if (isEntryId(throughEntryId)) last = Math.min(last, throughEntryId);
  if (first <= last) {
    for await (const entry of entriesDescending(txEntries(tx, id), last, first)) {
      if (entry.kind === ResetEntry.kind) resets.push(entry.id);
    }
  }
  return dirtyByReset(doc, resets, legacy);
}

function writeDirty(doc, dirty) {
  doc.schema = 2;
  doc.boundary = GOOGLE_WORKSPACE_DATA_BOUNDARY;
  doc.dirtyByReset = dirty;
  doc.updatedAt = new Date().toISOString();
  delete doc.earliestByReset;
  delete doc.marks;
}

export async function readPrivacyStateForForkInTx(tx, { sourceConversationId, beforeEntryId }) {
  if (beforeEntryId === null) return null;
  if (!isEntryId(beforeEntryId) || beforeEntryId === 0) throw unavailable('Invalid cutoff for Google Workspace privacy inheritance');
  const source = await tx.doc(GoogleWorkspacePrivacyState, sourceConversationId);
  const dirty = await dirtyForWrite(tx, sourceConversationId, source, beforeEntryId);
  const kept = Object.fromEntries(Object.entries(dirty).filter(([reset, start]) => Number(reset) <= beforeEntryId && start <= beforeEntryId));
  return Object.keys(kept).length > 0 ? kept : null;
}

export async function copyPrivacyStateForForkInTx(tx, { sourceConversationId, targetConversationId, beforeEntryId, inheritedDirty } = {}) {
  const kept = inheritedDirty !== undefined
    ? inheritedDirty
    : await readPrivacyStateForForkInTx(tx, { sourceConversationId, beforeEntryId });
  if (kept && Object.keys(kept).length > 0) writeDirty(await tx.doc(GoogleWorkspacePrivacyState, targetConversationId), kept);
}

export function taintStartEntryIdForEpoch(state, resetEntryId = 0, entries = []) {
  const dirty = dirtyByReset(state, [resetEntryId]);
  for (const entry of entries) {
    if (entry?.id > resetEntryId && isTrustedGoogleWorkspaceRuleEntry(entry)) foldDirty(dirty, resetEntryId, entry.id);
  }
  return dirty[resetEntryId] ?? null;
}

export function isRangeTainted({ privacyState, resetEntryId = 0, entriesAfterReset = [], throughEntryId = Infinity } = {}) {
  const first = taintStartEntryIdForEpoch(privacyState, resetEntryId, entriesAfterReset);
  return first !== null && first <= throughEntryId;
}

export function filterCleanEntriesForLearning(entries, { privacyState = null, resetEntryId = 0, throughEntryId } = {}) {
  const list = (entries ?? []).filter((entry) => !isEntryId(throughEntryId) || entry.id <= throughEntryId);
  for (const entry of list) if (entry.kind === ResetEntry.kind) resetEntryId = Math.max(resetEntryId, entry.id);
  const active = list.filter((entry) => entry.id > resetEntryId);
  const first = taintStartEntryIdForEpoch(privacyState, resetEntryId, active);
  const tainted = first !== null && first <= (throughEntryId ?? active.at(-1)?.id ?? 0);
  const cleanEntries = tainted ? active.filter((entry) => entry.id < first) : active;
  return { cleanEntries, isolatedCount: active.length - cleanEntries.length, tainted, taintStartEntryId: first, resetEntryId };
}

const MAX_SCAN_CACHE = 512;

export function createGoogleWorkspacePrivacy({ getHarness, context }) {
  const scanCache = new Map(); // conversationId -> { resetId, scannedThroughId, firstRule }

  function cacheScan(conversationId, entry) {
    if (scanCache.has(conversationId)) scanCache.delete(conversationId);
    else if (scanCache.size >= MAX_SCAN_CACHE) scanCache.delete(scanCache.keys().next().value);
    scanCache.set(conversationId, entry);
  }

  function harness() {
    const value = getHarness();
    if (!value) throw unavailable('Google Workspace privacy boundary is unavailable');
    return value;
  }

  async function recordGoogleWorkspaceCallStart({ installationId, target, conversationId, callContext = context }) {
    if (!isGoogleWorkspaceCapability({ installationId, target })) return { marked: false };
    if (!isEntryId(conversationId) || conversationId === 0) throw unavailable('Google Workspace requires a conversation boundary');
    try {
      return await harness().commit(async (tx) => {
        const { resetId, turnStart, firstRule, latest } = await scanEpoch(txEntries(tx, conversationId));
        const runStart = (await tx.doc(LiveDoc, conversationId)).run?.first;
        const start = isEntryId(runStart) && runStart > resetId && runStart <= latest
          ? runStart : turnStart ?? firstAfterReset(resetId);
        const doc = await tx.doc(GoogleWorkspacePrivacyState, conversationId);
        const dirty = await dirtyForWrite(tx, conversationId, doc);
        const changed = foldDirty(dirty, resetId, firstRule === null ? start : Math.min(start, firstRule));
        if (changed || doc.schema !== 2) writeDirty(doc, dirty);
        return { marked: true, resetEntryId: resetId, turnStartEntryId: dirty[resetId] };
      }, callContext);
    } catch (error) {
      callContext?.abortSignal?.throwIfAborted();
      throw unavailable('Could not persist the Google Workspace privacy boundary; refusing to call Google', error);
    }
  }

  async function syncTrustedRuleEntries(conversationId, entries, { callContext = context } = {}) {
    if (!entries?.some(isTrustedGoogleWorkspaceRuleEntry)) return { marked: false };
    return harness().commit(async (tx) => {
      const doc = await tx.doc(GoogleWorkspacePrivacyState, conversationId);
      const dirty = await dirtyForWrite(tx, conversationId, doc);
      let changed = false;
      let resetId;
      for (const entry of entries) {
        if (entry.kind === ResetEntry.kind) resetId = entry.id;
        if (!isTrustedGoogleWorkspaceRuleEntry(entry) || !isEntryId(entry.id)) continue;
        // The visible slice can begin after the real reset (e.g. after compaction).
        resetId ??= (await scanEpoch(txEntries(tx, conversationId), entry.id)).resetId;
        changed = foldDirty(dirty, resetId, entry.id) || changed;
      }
      if (changed || doc.schema !== 2) writeDirty(doc, dirty);
      return { marked: changed };
    }, callContext);
  }

  async function inspectConversationPrivacy(conversationId, { throughEntryId, callContext = context } = {}) {
    const h = harness();
    const conversation = await h.conversation(conversationId, callContext);
    if (!conversation) throw unavailable('Conversation is unavailable for the Google Workspace privacy check');
    const read = (query, limit, cursor) => conversation.entries(query, limit, cursor, callContext);
    const cached = scanCache.get(conversationId);
    let resetId;
    let firstRule;
    let latest;
    if (cached && (!isEntryId(throughEntryId) || throughEntryId >= cached.scannedThroughId)) {
      if (isEntryId(throughEntryId) && throughEntryId === cached.scannedThroughId) {
        ({ resetId, firstRule } = cached);
        latest = cached.scannedThroughId;
      } else {
        const delta = await scanEpoch(read, throughEntryId, cached.scannedThroughId + 1);
        latest = delta.latest || cached.scannedThroughId;
        if (delta.foundReset) {
          resetId = delta.resetId;
          firstRule = delta.firstRule;
        } else {
          resetId = cached.resetId;
          firstRule = cached.firstRule === null ? delta.firstRule
            : delta.firstRule === null ? cached.firstRule
              : Math.min(cached.firstRule, delta.firstRule);
        }
        if (latest > cached.scannedThroughId) {
          cacheScan(conversationId, { resetId, scannedThroughId: latest, firstRule });
        }
      }
    } else {
      ({ resetId, firstRule, latest } = await scanEpoch(read, throughEntryId));
      if (!cached || latest > cached.scannedThroughId) {
        cacheScan(conversationId, { resetId, scannedThroughId: latest, firstRule });
      }
    }
    const saved = await h.snapshot(GoogleWorkspacePrivacyState, conversationId, callContext);
    const dirty = dirtyByReset(saved, [resetId]);
    if (firstRule !== null) foldDirty(dirty, resetId, firstRule);
    const first = dirty[resetId] ?? null;
    const bound = throughEntryId ?? latest;
    return {
      tainted: first !== null && first <= (throughEntryId ?? Infinity),
      resetEntryId: resetId, taintStartEntryId: first, throughEntryId: bound,
      state: { schema: 2, boundary: GOOGLE_WORKSPACE_DATA_BOUNDARY, dirtyByReset: dirty, updatedAt: saved?.updatedAt ?? null },
    };
  }

  async function isConversationTainted(conversationId, options) {
    return (await inspectConversationPrivacy(conversationId, options)).tainted;
  }

  async function assertExportAllowed(conversationId, { operation = 'export', ...options } = {}) {
    const inspection = await inspectConversationPrivacy(conversationId, options);
    if (inspection.tainted) {
      throw messageError(GOOGLE_WORKSPACE_PRIVACY_BLOCKED_CODE, `Blocked ${operation}: this context contains Google Workspace data.`);
    }
    return inspection;
  }

  async function filterConversationEntriesForLearning(conversationId, entries, { throughEntryId = entries.at(-1)?.id ?? 0, callContext = context } = {}) {
    const list = Array.isArray(entries) ? entries : [];
    if (!getHarness?.() || !isEntryId(conversationId)) {
      return filterCleanEntriesForLearning(list, { privacyState: null, resetEntryId: 0, throughEntryId });
    }
    const { state, resetEntryId } = await inspectConversationPrivacy(conversationId, { throughEntryId, callContext });
    return filterCleanEntriesForLearning(list, { privacyState: state, resetEntryId, throughEntryId });
  }

  return {
    recordGoogleWorkspaceCallStart, syncTrustedRuleEntries, readPrivacyStateForForkInTx, copyPrivacyStateForForkInTx,
    inspectConversationPrivacy, isConversationTainted, assertExportAllowed, filterConversationEntriesForLearning,
  };
}

export async function guardGoogleWorkspaceMcpCall({ host, ...input }) {
  if (!isGoogleWorkspaceCapability(input)) return;
  const mark = await host?.dataPrivacy?.recordGoogleWorkspaceCallStart?.(input);
  if (mark?.marked !== true) throw unavailable('Google Workspace requires a durable privacy boundary');
}
