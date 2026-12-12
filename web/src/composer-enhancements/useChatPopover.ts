import { useCallback, useState } from 'react';

export type ChatPopover = 'more' | 'attach' | 'model' | 'context';

export function useChatPopover() {
  const [popover, setPopover] = useState<ChatPopover | null>(null);
  const change = useCallback((name: ChatPopover | null, open = true) => {
    // A delayed close (e.g. hover leave) belongs only to the popover that requested it.
    setPopover(current => open ? name : current === name ? null : current);
  }, []);
  return [popover, change] as const;
}
