import type { ContextStatus, WorkContextStatus } from '../../../host-core/index.js';

export type ContextUsageTone = 'normal' | 'attention' | 'danger' | 'unavailable';

export const CONTEXT_USAGE_ATTENTION_RATIO = 0.7;
export const CONTEXT_USAGE_DANGER_RATIO = 0.85;

export interface ContextUsageBreakdownEntry {
  key: string;
  tokens: number;
  sharePercent: number;
}

export interface DerivedContextMetrics {
  available: boolean;
  used: number | null;
  limit: number | null;
  ratio: number | null;
  percent: number | null;
  tone: ContextUsageTone;
  breakdown: ContextUsageBreakdownEntry[];
  activeBlocks: number;
  totalBlocks: number;
  tokensCompressed: number;
  hasCompression: boolean;
}

/** Formats token counts compactly (`512`, `84.2k`, `200k`, `1.2M`). */
export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  const rounded = Math.round(tokens);
  if (rounded < 1000) return String(rounded);
  if (rounded < 1_000_000) {
    const k = rounded / 1000;
    const formatted = k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
    return `${formatted}k`;
  }
  const m = rounded / 1_000_000;
  const formatted = m >= 100 ? String(Math.round(m)) : m.toFixed(2).replace(/\.?0+$/, '');
  return `${formatted}M`;
}

export function fallbackBreakdownLabel(rawKey: string): string {
  const spaced = rawKey
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!spaced) return rawKey;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function resolveContextUsageTone(ratio: number | null): ContextUsageTone {
  if (ratio === null || !Number.isFinite(ratio) || ratio < 0) return 'unavailable';
  if (ratio >= CONTEXT_USAGE_DANGER_RATIO) return 'danger';
  if (ratio >= CONTEXT_USAGE_ATTENTION_RATIO) return 'attention';
  return 'normal';
}

export function deriveContextMetrics(
  status: ContextStatus | WorkContextStatus | null | undefined,
): DerivedContextMetrics {
  const report = status?.status ?? null;
  const prepared = status?.prepared ?? null;

  const used =
    report && Number.isFinite(report.tokenCount)
      ? Math.max(0, report.tokenCount)
      : prepared && Number.isFinite(prepared.tokenCount)
        ? Math.max(0, prepared.tokenCount)
        : null;

  const limit =
    report && Number.isFinite(report.modelContextLimit) && report.modelContextLimit > 0
      ? report.modelContextLimit
      : prepared && Number.isFinite(prepared.contextWindow) && prepared.contextWindow > 0
        ? prepared.contextWindow
        : null;

  let ratio: number | null = null;
  if (used !== null && limit !== null && limit > 0) {
    ratio = Math.max(0, used / limit);
  } else if (report && Number.isFinite(report.contextUsage) && report.contextUsage >= 0) {
    ratio = report.contextUsage > 1 ? report.contextUsage / 100 : report.contextUsage;
  }

  const available = ratio !== null || (used !== null && limit !== null);
  const percent = ratio !== null ? Math.round(ratio * 100) : null;
  const tone = resolveContextUsageTone(ratio);

  const rawBreakdown = report?.breakdown && typeof report.breakdown === 'object' ? report.breakdown : null;
  const rawEntries: Array<[string, number]> = [];
  let breakdownSum = 0;
  if (rawBreakdown) {
    for (const [key, val] of Object.entries(rawBreakdown)) {
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        rawEntries.push([key, val]);
        breakdownSum += val;
      }
    }
  }
  rawEntries.sort((a, b) => b[1] - a[1]);
  const denom = used && used > 0 ? used : breakdownSum > 0 ? breakdownSum : 1;
  const breakdown = rawEntries.map(([key, tokens]) => ({
    key,
    tokens,
    sharePercent: Math.max(1, Math.min(100, Math.round((tokens / denom) * 100))),
  }));

  const fallbackBlocks = Array.isArray(status?.blocks) ? status.blocks : [];
  const activeBlocks =
    report && Number.isFinite(report.activeBlocks)
      ? Math.max(0, report.activeBlocks)
      : fallbackBlocks.filter((block) => block.active).length;
  const totalBlocks =
    report && Number.isFinite(report.totalBlocks)
      ? Math.max(0, report.totalBlocks)
      : fallbackBlocks.length;
  const tokensCompressed =
    report && Number.isFinite(report.tokensCompressed)
      ? Math.max(0, report.tokensCompressed)
      : 0;
  const hasCompression = totalBlocks > 0 || activeBlocks > 0 || tokensCompressed > 0;

  return {
    available,
    used,
    limit,
    ratio,
    percent,
    tone,
    breakdown,
    activeBlocks,
    totalBlocks,
    tokensCompressed,
    hasCompression,
  };
}
