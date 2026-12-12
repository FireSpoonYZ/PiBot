import { useMemo } from 'react';
import { Bot } from 'lucide-react';
import type { BotAvatar } from '../../../center-contract/index.js';
import { renderStaticGrokAvatarMarkup } from '../grokMascotEngine';

// Render as an image, not inline markup. The full client avatar also requires Host types.
export function BotAvatarImage({ avatar }: { avatar?: BotAvatar | null }) {
  const src = useMemo(() => {
    if (!avatar) return null;
    const { shape, color, eyeStyle, mouthStyle } = avatar;
    const svg = renderStaticGrokAvatarMarkup({ shape, color, eyeStyle, mouthStyle, size: 36, idPrefix: 'avatar' });
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }, [avatar]);
  return (
    <span className="ca-bot-avatar" aria-hidden="true">
      {src ? <img src={src} width="36" height="36" alt="" /> : <Bot size={20} />}
    </span>
  );
}
