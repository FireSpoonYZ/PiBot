import { useEffect, useState } from 'react';

interface NavigatorWithUaData extends Navigator {
  userAgentData?: {
    platform?: string;
  };
}

/**
 * Detects macOS / Apple platforms safely across WebView2, WKWebView (macOS 13.5+),
 * WebKitGTK 4.1, and Android WebView without assuming Chromium-only APIs.
 */
export function isAppleModifierPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const uaPlatform = (navigator as NavigatorWithUaData).userAgentData?.platform;
  if (typeof uaPlatform === 'string' && uaPlatform.length > 0) {
    return /mac|ios|iphone|ipad|ipod/i.test(uaPlatform);
  }
  const platform = typeof navigator.platform === 'string' ? navigator.platform : '';
  if (platform) {
    return /mac|iphone|ipad|ipod/i.test(platform);
  }
  const ua = typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  return /macintosh|mac os x/i.test(ua);
}

/** Localized-neutral modifier keycap label for steer hints (`⌘` on macOS, `Ctrl` elsewhere). */
export function getSteerModifierLabel(): string {
  return isAppleModifierPlatform() ? '⌘' : 'Ctrl';
}

function isSteerModifierKey(event: KeyboardEvent, apple: boolean): boolean {
  return apple ? event.key === 'Meta' : event.key === 'Control';
}

function hasSteerModifierActive(event: KeyboardEvent, apple: boolean): boolean {
  return apple ? event.metaKey : event.ctrlKey;
}

/**
 * Tracks whether the platform steer modifier (`Meta` on macOS, `Ctrl` on Windows/Linux)
 * is currently held while `active` is true (e.g. bot is running and draft is non-empty).
 * Automatically resets on keyup, window blur, tab hide, or when `active` becomes false.
 */
export function useModifierSteerPreview(active: boolean): boolean {
  const [holding, setHolding] = useState(false);

  useEffect(() => {
    if (!active || typeof window === 'undefined') {
      setHolding(false);
      return;
    }

    const apple = isAppleModifierPlatform();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) {
        setHolding(false);
        return;
      }
      // Do not flash Steer preview during multi-modifier chords (e.g. Ctrl+Shift+C, Cmd+Alt+I).
      if (event.altKey || event.shiftKey) {
        setHolding(false);
        return;
      }
      if (isSteerModifierKey(event, apple) || hasSteerModifierActive(event, apple)) {
        setHolding(true);
      }
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (isSteerModifierKey(event, apple) || !hasSteerModifierActive(event, apple)) {
        setHolding(false);
      }
    };

    const reset = () => {
      setHolding(false);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        setHolding(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', reset);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', reset);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      setHolding(false);
    };
  }, [active]);

  return active && holding;
}
