export function isMessageWriteRejectionCode(kind: 'primary' | 'room', code: unknown): boolean;
export function isMessageWriteRejection(kind: 'primary' | 'room', error: { code?: unknown; outcome?: unknown }): boolean;
