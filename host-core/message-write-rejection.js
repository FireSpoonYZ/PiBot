const SUBMIT_REJECTIONS = new Set([
  'INVALID_ARGUMENT', 'REQUEST_CONFLICT', 'BOT_NOT_FOUND', 'BOT_ARCHIVED',
  'MODEL_NO_VISION', 'ATTACHMENT_NOT_FOUND', 'AGY_HISTORY_CHANGED',
  // Retain the synchronous submit contract for older Hosts.
  'INVALID_CWD', 'MODEL_REQUIRED', 'MODEL_NOT_FOUND',
]);
const ROOM_PUBLISH_REJECTIONS = new Set([
  'INVALID_ARGUMENT', 'REQUEST_CONFLICT', 'SCOPE_NOT_FOUND', 'SCOPE_FORBIDDEN',
  'MESSAGE_NOT_FOUND', // publish checked replyTo before inserting the message
]);

export function isMessageWriteRejectionCode(kind, code) {
  return kind === 'primary' ? SUBMIT_REJECTIONS.has(code) : kind === 'room' && ROOM_PUBLISH_REJECTIONS.has(code);
}

/** Only for the failed submit / publishUserMessage call, never a lookup or a receipt's admission.error. */
export function isMessageWriteRejection(kind, { code, outcome }) {
  return outcome === 'responded' && isMessageWriteRejectionCode(kind, code);
}
