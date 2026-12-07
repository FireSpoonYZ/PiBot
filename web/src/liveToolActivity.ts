export type LiveToolLike = {
  name?: unknown;
  status?: unknown;
  callId?: unknown;
  parentCallId?: unknown;
};

export type ActiveLiveToolSource = 'nested' | 'top' | 'codemode' | 'linger' | 'nested-recent';

export interface ActiveLiveTool {
  readonly name: string;
  readonly callId: string | null;
  readonly parentCallId: string | null;
  readonly parentName: string | null;
  readonly source: ActiveLiveToolSource;
}

export interface SelectActiveLiveToolOptions {
  busy?: boolean;
  generatingText?: string | null;
  includePending?: boolean;
  lingerLastSettled?: boolean;
  nestedPriority?: boolean;
}

interface ParsedToolSlot {
  readonly name: string;
  readonly callId: string | null;
  readonly parentCallId: string | null;
  readonly active: boolean;
  readonly isCodemode: boolean;
}

function isCodemodeToolName(name: string): boolean {
  return name.toLowerCase() === 'codemode';
}

function isActiveToolStatus(status: unknown, includePending: boolean): boolean {
  const raw = typeof status === 'string' ? status.trim() : '';
  if (!includePending) {
    return raw === 'running';
  }
  return raw !== 'done';
}

function cleanOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function selectActiveLiveTool(
  tools: readonly LiveToolLike[] | null | undefined,
  opts?: SelectActiveLiveToolOptions,
): ActiveLiveTool | null {
  if (!Array.isArray(tools) || tools.length === 0) return null;

  const busy = opts?.busy ?? true;
  const includePending = opts?.includePending ?? true;
  const lingerLastSettled = opts?.lingerLastSettled ?? false;
  const nestedPriority = opts?.nestedPriority ?? true;

  const byCallId = new Map<string, string>();
  const parsed: Array<ParsedToolSlot | null> = new Array(tools.length);

  for (let i = 0; i < tools.length; i += 1) {
    const item = tools[i];
    if (!item || typeof item !== 'object') {
      parsed[i] = null;
      continue;
    }
    const name = cleanOptionalString(item.name);
    if (!name) {
      parsed[i] = null;
      continue;
    }
    const callId = cleanOptionalString(item.callId);
    const parentCallId = cleanOptionalString(item.parentCallId);
    if (callId) {
      byCallId.set(callId, name);
    }
    parsed[i] = {
      name,
      callId,
      parentCallId,
      active: isActiveToolStatus(item.status, includePending),
      isCodemode: isCodemodeToolName(name),
    };
  }

  const toActiveTool = (slot: ParsedToolSlot, source: ActiveLiveToolSource): ActiveLiveTool => ({
    name: slot.name,
    callId: slot.callId,
    parentCallId: slot.parentCallId,
    parentName: slot.parentCallId ? (byCallId.get(slot.parentCallId) ?? null) : null,
    source,
  });

  if (!nestedPriority) {
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const slot = parsed[i];
      if (!slot || !slot.active) continue;
      const source: ActiveLiveToolSource = slot.parentCallId
        ? 'nested'
        : slot.isCodemode
          ? 'codemode'
          : 'top';
      return toActiveTool(slot, source);
    }
  } else {
    // 1. Active nested child calls inside codemode (or orphaned nested calls)
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const slot = parsed[i];
      if (!slot || !slot.active || !slot.parentCallId) continue;
      return toActiveTool(slot, 'nested');
    }
    // 2. Active top-level non-codemode tools
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const slot = parsed[i];
      if (!slot || !slot.active || slot.parentCallId || slot.isCodemode) continue;
      return toActiveTool(slot, 'top');
    }
    // 3. Active codemode with no active nested call (pure JS sandbox execution)
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const slot = parsed[i];
      if (!slot || !slot.active || !slot.isCodemode) continue;
      return toActiveTool(slot, 'codemode');
    }
  }

  if (lingerLastSettled && busy) {
    const hasGeneratingText =
      typeof opts?.generatingText === 'string' && opts.generatingText.trim().length > 0;
    if (!hasGeneratingText) {
      const last = parsed[parsed.length - 1];
      if (last) {
        return toActiveTool(last, 'linger');
      }
    }
  }

  return null;
}

export function activeLiveToolName(
  tools: readonly LiveToolLike[] | null | undefined,
  opts?: SelectActiveLiveToolOptions,
): string | null {
  return selectActiveLiveTool(tools, opts)?.name ?? null;
}
