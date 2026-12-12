export const WEBHOOK_NAME_MAX = 80;
export const WEBHOOK_INSTRUCTION_MAX = 8000;

export function validWebhookText(value, max) {
  // In Unicode mode a valid surrogate pair matches as one code point outside this range.
  return typeof value === 'string' && value.length <= max && value.trim() !== '' && !/[\uD800-\uDFFF]/u.test(value);
}
