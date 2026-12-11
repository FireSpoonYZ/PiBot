import type { BotModelConfig, CenterBotRef } from './types';

/** Only observations refreshed since the editor read may supersede its display values. */
export function currentBotModelRefs(cfg: BotModelConfig, bot?: CenterBotRef, pickerDefault?: string | null) {
  const resolved = bot?.resolvedModel;
  let global = pickerDefault === undefined ? cfg.global.modelRef : pickerDefault;
  if (resolved?.source === 'center_default') global = resolved.effectiveModelRef;

  let effective = cfg.effective.modelRef;
  if (resolved) effective = resolved.effectiveModelRef;
  else if (bot?.modelRef !== undefined) effective = bot.modelRef;
  else if (cfg.overrides.modelRef === undefined && pickerDefault !== undefined) effective = pickerDefault;
  return { effective, global };
}
