export const TURN_NOTICE_CODES = Object.freeze(new Set([
  'MEMORY_UNAVAILABLE',
  'MEMORY_STORE_FAILED',
  'MEMORY_NOT_READY',
  'MEMORY_RECALL_UNAVAILABLE',
]));

export const TURN_NOTICE_IMPACTS = Object.freeze(new Set([
  'recall_and_retain',
  'recall_only',
  'retain_only',
]));

/** Normalize and deduplicate non-blocking turn notices by fixed (code, impact). */
export function mergeTurnNotices(...sources) {
  const out = [];
  const indexByCode = new Map();
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const raw of source) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      if (raw.capability !== undefined && raw.capability !== 'hindsight') continue;
      if (typeof raw.code !== 'string' || !TURN_NOTICE_CODES.has(raw.code)) continue;
      const defaultImpact = raw.code === 'MEMORY_RECALL_UNAVAILABLE' ? 'recall_only' : 'recall_and_retain';
      const impact = raw.impact === undefined
        ? defaultImpact
        : (typeof raw.impact === 'string' && TURN_NOTICE_IMPACTS.has(raw.impact) ? raw.impact : null);
      if (impact === null) continue;
      const existing = indexByCode.get(raw.code);
      if (existing !== undefined) {
        if (out[existing].impact !== 'recall_and_retain' && out[existing].impact !== impact) {
          out[existing] = { capability: 'hindsight', code: raw.code, impact: 'recall_and_retain' };
        }
        continue;
      }
      indexByCode.set(raw.code, out.length);
      out.push({ capability: 'hindsight', code: raw.code, impact });
    }
  }
  return out;
}
