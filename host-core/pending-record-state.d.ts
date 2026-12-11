import type { PendingRecord } from './index.js';
export function terminalPendingRejection(record: PendingRecord): 'cancelled' | 'conflict' | 'unverified-cancel' | null;
