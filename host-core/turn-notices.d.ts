export type TurnNoticeCode =
  | 'MEMORY_UNAVAILABLE'
  | 'MEMORY_STORE_FAILED'
  | 'MEMORY_NOT_READY'
  | 'MEMORY_RECALL_UNAVAILABLE';

export type TurnNoticeImpact = 'recall_and_retain' | 'recall_only' | 'retain_only';

export interface TurnNotice {
  capability: 'hindsight';
  code: TurnNoticeCode;
  impact: TurnNoticeImpact;
}

export const TURN_NOTICE_CODES: ReadonlySet<TurnNoticeCode>;
export const TURN_NOTICE_IMPACTS: ReadonlySet<TurnNoticeImpact>;
export function mergeTurnNotices(...sources: readonly unknown[]): TurnNotice[];
