import type { DesktopPetResult } from './protocol.ts';

export interface PetComposerFlight {
  id: string;
  key: string;
  text: string;
  source: 'composer' | 'voice';
  inputRevision: number | null;
}

export interface PetActiveComposerState {
  open: boolean;
  key: string;
  text: string;
  revision: number;
  composing: boolean;
}

export interface PetSendResultEffect {
  matched: boolean;
  shouldClearInput: boolean;
  shouldReadReply: boolean;
}

export interface PetVoiceRecordingState {
  key: string;
  fromComposer: boolean;
  inputRevision: number;
}

export interface PetVoiceCommitContext extends PetActiveComposerState {
  windowVisible: boolean;
  stillActive: boolean;
}

export type PetVoiceTranscriptDecision =
  | { kind: 'drop' }
  | { kind: 'send'; text: string; updateComposer: boolean };

export function matchesActivePetComposer(
  flight: PetComposerFlight | null,
  active: PetActiveComposerState,
): boolean {
  return Boolean(
    flight &&
      flight.source === 'composer' &&
      flight.inputRevision !== null &&
      active.open &&
      active.key === flight.key &&
      !active.composing &&
      active.revision === flight.inputRevision &&
      active.text === flight.text,
  );
}

/** Clear active composer input only for a matching composer send whose enqueue is confirmed. */
export function consumePetSendResult(
  flight: PetComposerFlight | null,
  result: Pick<DesktopPetResult, 'id' | 'ok' | 'pendingId'>,
  active: PetActiveComposerState,
): PetSendResultEffect {
  if (!flight || flight.id !== result.id) {
    return { matched: false, shouldClearInput: false, shouldReadReply: false };
  }
  const clearable = result.ok || Boolean(result.pendingId);
  return {
    matched: true,
    shouldClearInput: clearable && matchesActivePetComposer(flight, active),
    shouldReadReply: result.ok,
  };
}

/** Drop cross-bot or post-close transcripts and never overwrite newer edits or active IME composition. */
export function resolvePetVoiceTranscript(
  recording: PetVoiceRecordingState,
  transcript: string,
  context: PetVoiceCommitContext,
): PetVoiceTranscriptDecision {
  const clean = transcript.trim();
  if (
    !clean ||
    !context.stillActive ||
    !context.windowVisible ||
    recording.key !== context.key ||
    (recording.fromComposer && !context.open)
  ) {
    return { kind: 'drop' };
  }
  if (
    recording.fromComposer &&
    context.open &&
    !context.composing &&
    context.revision === recording.inputRevision
  ) {
    const combined = context.text.trim() ? context.text + '\n' + clean : clean;
    return { kind: 'send', text: combined, updateComposer: true };
  }
  return { kind: 'send', text: clean, updateComposer: false };
}
