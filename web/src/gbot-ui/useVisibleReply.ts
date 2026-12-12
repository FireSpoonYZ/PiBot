import { useEffect, useRef, type RefObject } from 'react';
import type { ReadPoint, ReplyCursor } from './readingState';

interface Exposure {
  enabled: boolean;
  root: RefObject<HTMLElement | null>;
  point?: ReadPoint;
  cursor?: ReplyCursor | null;
  historyLineage?: string;
  cutoff: number;
  /** For old Hosts only: a successful history fetch that started after this directory snapshot. */
  loadedAt?: string | null;
  boardId?: string;
  onRead?: (point: ReadPoint) => void;
  onBoardRead?: (id: string) => void;
}

/** A selected list row or a mounted transcript is not a read receipt. */
export function useVisibleReply(exposure: Exposure) {
  const current = useRef(exposure);
  current.current = exposure;
  const { enabled, root, point, cursor, cutoff, historyLineage, loadedAt, boardId } = exposure;
  const replyId = cursor && cursor.lineage === historyLineage && cursor.clearedThroughEntryId === cutoff
    ? String(cursor.entryId) : undefined;
  const legacy = !cursor && point && !point.stream && point.position > 0 && Date.parse(loadedAt ?? '') === point.time;
  useEffect(() => {
    const viewport = root.current;
    if (!viewport || !enabled || (!boardId && !replyId && !legacy)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let read = false;
    let boardRead = false;
    const visible = () => {
      if (document.hidden || !viewport.isConnected || viewport.clientHeight <= 0 ||
          viewport.closest('[inert], [aria-hidden="true"]')) return false;
      const overlay = document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"], [data-ui-dialog="open"]');
      return !overlay || overlay.contains(viewport);
    };
    const inspect = () => {
      timer = undefined;
      if (!visible()) return;
      const frame = viewport.getBoundingClientRect();
      const bottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 24;
      const blocks = viewport.querySelectorAll<HTMLElement>('[data-assistant-entry-id]');
      for (const block of blocks) {
        const id = block.dataset.assistantEntryId;
        if (!id || (id !== replyId && id !== boardId && !(legacy && block === blocks[blocks.length - 1]))) continue;
        if (block.closest('[aria-hidden="true"], details:not([open])')) continue;
        const box = block.getBoundingClientRect();
        const top = Math.max(frame.top, box.top, 0);
        const edge = Math.min(frame.bottom, box.bottom, window.innerHeight);
        if (edge <= top || box.width <= 0) continue;
        const hit = document.elementFromPoint((box.left + box.right) / 2, (top + edge) / 2);
        if (!hit || !block.contains(hit)) continue;
        if (!boardRead && id === boardId) {
          boardRead = true;
          current.current.onBoardRead?.(id);
        }
        if (!read && point && bottom && (id === replyId || (legacy && block === blocks[blocks.length - 1]))) {
          read = true;
          current.current.onRead?.(point);
        }
      }
    };
    const schedule = () => {
      if (timer === undefined && visible()) timer = setTimeout(inspect, 180);
    };
    const observe = new MutationObserver(schedule);
    observe.observe(viewport, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-assistant-entry-id', 'open'] });
    viewport.addEventListener('scroll', schedule, { passive: true });
    document.addEventListener('visibilitychange', schedule);
    window.addEventListener('focus', schedule);
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      clearTimeout(timer);
      observe.disconnect();
      viewport.removeEventListener('scroll', schedule);
      document.removeEventListener('visibilitychange', schedule);
      window.removeEventListener('focus', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [root, enabled, point?.key, point?.stream, point?.position, replyId, legacy, boardId]);
}
