import { useMemo } from 'react';
import { botAvatarKey, getDefaultBotAvatarPreset } from '../botAvatarPresets';
import { renderStaticGrokAvatarMarkup } from '../grokMascotEngine';
import type { CenterBotRef } from './types';

// Render as an image, not inline markup. The full client avatar also requires Host types.
export function BotAvatarImage({ bot }: { bot: CenterBotRef }) {
  const avatar = bot.avatar ?? getDefaultBotAvatarPreset(botAvatarKey(bot), bot.name, bot.isPrimary);
  const src = useMemo(() => {
    const { shape, color, eyeStyle, mouthStyle } = avatar;
    const svg = renderStaticGrokAvatarMarkup({ shape, color, eyeStyle, mouthStyle, size: 36, idPrefix: 'avatar' });
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }, [avatar]);
  return (
    <span className="ca-bot-avatar" aria-hidden="true">
      <img src={src} width="36" height="36" alt="" />
    </span>
  );
}
