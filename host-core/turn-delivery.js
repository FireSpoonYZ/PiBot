// Shared by the Host projections and raw history in the WebView. No SDK imports.
import { GOOGLE_APPROVAL_PRESENTATION_KIND, GOOGLE_SETUP_PRESENTATION_KIND } from '../center-contract/google-workspace.js';

export function isAllowedScheduleDelivery(value) {
  return value === 'onChange' || value === 'silent';
}

export function trustedSenderScheduleDelivery(sender) {
  return !Array.isArray(sender) && sender?.kind === 'host' && sender.sourceType === 'schedule' &&
    isAllowedScheduleDelivery(sender.scheduleDelivery)
    ? sender.scheduleDelivery : null;
}

// A prompt or attribution alone cannot opt a message into suppression.
export function entryScheduleDelivery(entry) {
  if (entry?.kind !== 'host.user-message' && entry?.kind !== 'host.work-trigger') return null;
  if (Array.isArray(entry.data)) return null;
  const attr = entry.data?.attribution ?? entry.attribution;
  if (attr != null && (Array.isArray(attr) || attr.kind !== 'host' || attr.sourceType !== 'schedule')) return null;
  return trustedSenderScheduleDelivery(entry.data?.turn?.sender);
}

export function isSilentAssistantReply(text) {
  return typeof text !== 'string' || text.trim() === '' || /^\(?\s*pass\s*\)?\.?$/i.test(text.trim());
}

// Google sweeps accept legacy variants. Scheduled tasks reserve only the exact
// marker, so a meaningful status such as "PASS" still reaches the user.
export function shouldSuppressScheduleReply(delivery, text) {
  return delivery === 'silent' ||
    (delivery === 'onChange' && typeof text === 'string' && (text.trim() === '' || text.trim() === '(pass)'));
}

export function isActiveGoogleSetupPresentation(presentation) {
  return presentation?.kind === GOOGLE_SETUP_PRESENTATION_KIND && presentation.state === 'running' &&
    typeof presentation.runId === 'string' && presentation.runId.trim() !== '';
}

export function isPendingInteraction(presentation) {
  if (presentation?.kind === GOOGLE_APPROVAL_PRESENTATION_KIND) {
    return presentation.status === 'pending' || presentation.status === 'submitting';
  }
  if (presentation?.kind === 'google-browser-takeover') return presentation.phase !== 'bot';
  if (presentation?.kind === 'task') return presentation.pendingPrompt != null;
  return presentation?.status === 'pending' &&
    (presentation.kind === 'questionnaire' || presentation.kind === 'vault-unlock' || presentation.kind === 'google-account-select');
}

export function toolNeedsAttention(status, presentation) {
  return status === 'error' || status === 'cancelled' || status === 'interrupted' ||
    isPendingInteraction(presentation) || isActiveGoogleSetupPresentation(presentation) ||
    presentation?.status === 'error' || presentation?.state === 'failed';
}
