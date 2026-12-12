import type { BotLearningSettings, BotLearningSettingsPatch } from '../../../center-contract/index.js';

export type LearningValues = {
  memoryEvery: string;
  skillEvery: string;
  intervalHours: string;
  minIdleHours: string;
  staleAfterDays: string;
  archiveAfterDays: string;
  reviewModelRef: string;
  curatorModelRef: string;
  consolidate: boolean;
};

export type LearningDraft = { base: BotLearningSettings; values: LearningValues };

export const learningLimits = {
  memoryEvery: { min: 1, max: 10_000, step: 1 },
  skillEvery: { min: 1, max: 10_000, step: 1 },
  intervalHours: { min: 1, max: 100_000, step: 1 },
  minIdleHours: { min: 0, max: 10_000, step: 'any' },
  staleAfterDays: { min: 1, max: 100_000, step: 1 },
  archiveAfterDays: { min: 1, max: 100_000, step: 1 },
} as const;

const numericFields = Object.keys(learningLimits) as (keyof typeof learningLimits)[];
const modelFields = ['reviewModelRef', 'curatorModelRef'] as const;

export function learningValues(settings: BotLearningSettings): LearningValues {
  const { review, curator } = settings;
  return {
    memoryEvery: String(review.memoryEvery),
    skillEvery: String(review.skillEvery),
    intervalHours: String(curator.intervalHours),
    minIdleHours: String(curator.minIdleHours),
    staleAfterDays: String(curator.staleAfterDays),
    archiveAfterDays: String(curator.archiveAfterDays),
    reviewModelRef: settings.reviewModelRef ?? '',
    curatorModelRef: settings.curatorModelRef ?? '',
    consolidate: curator.consolidate,
  };
}

export function editLearningDraft(
  settings: BotLearningSettings,
  draft: LearningDraft | null,
  change: Partial<LearningValues>,
): LearningDraft | null {
  const base = draft?.base ?? settings;
  const original = learningValues(base);
  const values = { ...(draft?.values ?? original), ...change };
  const fields = Object.keys(original) as (keyof LearningValues)[];
  if (!fields.some(key => values[key] !== original[key])) return null;
  // Center responses are immutable snapshots. A refresh replaces status, never this baseline.
  return { base, values };
}

export function invalidLearningField(values: LearningValues): keyof LearningValues | null {
  for (const key of numericFields) {
    const { min, max, step } = learningLimits[key];
    const value = Number(values[key]);
    if (!values[key].trim() || !Number.isFinite(value) || value < min || value > max ||
        (step === 1 && !Number.isInteger(value))) return key;
  }
  for (const key of modelFields) {
    const ref = values[key].trim();
    if (ref && (ref.length > 512 || !/^[^/\s]+\/.+/.test(ref))) return key;
  }
  return null;
}

export function learningPatch({ base, values }: LearningDraft): BotLearningSettingsPatch | null {
  if (invalidLearningField(values)) return null;
  const patch: BotLearningSettingsPatch = {};
  for (const key of numericFields) {
    const value = Number(values[key]);
    if (key === 'memoryEvery' || key === 'skillEvery') {
      if (value !== base.review[key]) patch.review = { ...patch.review, [key]: value };
    } else if (value !== base.curator[key]) {
      patch.curator = { ...patch.curator, [key]: value };
    }
  }
  if (values.consolidate !== base.curator.consolidate) {
    patch.curator = { ...patch.curator, consolidate: values.consolidate };
  }
  for (const key of modelFields) {
    const ref = values[key].trim() || null;
    if (ref !== (base[key]?.trim() || null)) patch[key] = ref;
  }
  return Object.keys(patch).length ? patch : null;
}

// Only a successful local toggle can advance the draft's CAS revision, never a status refresh.
export function rebaseAfterToggle(
  draft: LearningDraft | null,
  expectedRevision: number,
  saved: BotLearningSettings,
): LearningDraft | null {
  if (!draft || draft.base.revision !== expectedRevision || saved.revision !== expectedRevision + 1) return draft;
  const original = learningValues(draft.base);
  const edits: Partial<LearningValues> = { ...draft.values };
  for (const key of Object.keys(original) as (keyof LearningValues)[]) {
    if (edits[key] === original[key]) delete edits[key];
  }
  return editLearningDraft(saved, null, edits);
}
