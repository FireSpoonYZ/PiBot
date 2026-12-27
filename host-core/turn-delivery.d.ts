export type ScheduleDelivery = 'onChange' | 'silent';
export function isAllowedScheduleDelivery(value: unknown): value is ScheduleDelivery;
export function trustedSenderScheduleDelivery(sender: unknown): ScheduleDelivery | null;
export function entryScheduleDelivery(entry: unknown): ScheduleDelivery | null;
export function isSilentAssistantReply(text: unknown): boolean;
export function shouldSuppressScheduleReply(delivery: ScheduleDelivery | null, text: string): boolean;
export function isActiveGoogleSetupPresentation(presentation: unknown): boolean;
export function isPendingInteraction(presentation: unknown): boolean;
export function toolNeedsAttention(status: unknown, presentation: unknown): boolean;
