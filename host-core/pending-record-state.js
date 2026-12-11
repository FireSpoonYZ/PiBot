/** Repeatable terminal evidence from the local queue, not proof of a Host write. */
export function terminalPendingRejection({ state, receipt, lastError }) {
  if (state !== 'rejected') return null;
  if (lastError?.code === 'REQUEST_CONFLICT') return 'conflict';
  if (lastError?.code !== 'CANCELLED' || lastError.outcome !== 'not-sent') return null;
  // Incomplete or contradictory cancellation evidence must not authorize resend or draft restoration.
  return receipt === null ? 'cancelled' : 'unverified-cancel';
}
