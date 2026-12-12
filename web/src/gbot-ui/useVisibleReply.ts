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

/** Check the clipped message itself: a mounted transcript may sit under a sheet or a modal. */
export function isMessageExposed(viewport: HTMLElement, block: HTMLElement): boolean {
  if (document.hidden || !viewport.isConnected || !viewport.clientHeight ||
      block.closest('[inert], [aria-hidden="true"], details:not([open])')) return false;
  const modal = document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"], [data-ui-dialog="open"]');
  if (modal && !modal.contains(viewport)) return false;
  const frame = viewport.getBoundingClientRect();
  const box = block.getBoundingClientRect();
  const top = Math.max(frame.top, box.top, 0);
  const bottom = Math.min(frame.bottom, box.bottom, window.innerHeight);
  const left = Math.max(frame.left, box.left, 0);
  const right = Math.min(frame.right, box.right, window.innerWidth);
  if (bottom <= top || right <= left) return false;
  return block.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
}

/** Jump forward to the first new answer in a long burst, never back over text already in view. */
export function jumpToUnread(viewport: HTMLElement | null, after?: number): boolean {
  if (!viewport || !after) return false;
  const frame = viewport.getBoundingClientRect();
  const blocks = viewport.querySelectorAll<HTMLElement>('[data-assistant-entry-id]');
  for (const block of blocks) {
    if (Number(block.dataset.assistantEntryId) <= after || !block.clientHeight) continue;
    const turn = block.closest('[data-turn-id]') ?? block;
    const top = turn.getBoundingClientRect().top;
    if (top < frame.bottom || turn === blocks[blocks.length - 1]?.closest('[data-turn-id]')) return false;
    viewport.scrollTop += top - frame.top - 16;
    return true;
  }
  return false;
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
    if (!viewport || !enabled || (!boardId && !(point && (replyId || legacy)))) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let read = false;
    let boardRead = false;
    const inspect = () => {
      timer = undefined;
      if (document.hidden) return;
      const bottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 24;
      const blocks = viewport.querySelectorAll<HTMLElement>('[data-assistant-entry-id]');
      for (const block of blocks) {
        const id = block.dataset.assistantEntryId;
        if (!id || (id !== replyId && id !== boardId && !(legacy && block === blocks[blocks.length - 1]))) continue;
        if (!isMessageExposed(viewport, block)) continue;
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
      if (timer === undefined && !document.hidden) timer = setTimeout(inspect, 180);
    };
    const observe = new MutationObserver(schedule);
    observe.observe(viewport, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-assistant-entry-id', 'open'] });
    viewport.addEventListener('scroll', schedule, { passive: true });
    document.addEventListener('visibilitychange', schedule);
    document.addEventListener('focusin', schedule);
    document.addEventListener('click', schedule, true);
    document.addEventListener('keyup', schedule);
    window.addEventListener('focus', schedule);
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      clearTimeout(timer);
      observe.disconnect();
      viewport.removeEventListener('scroll', schedule);
      document.removeEventListener('visibilitychange', schedule);
      document.removeEventListener('focusin', schedule);
      document.removeEventListener('click', schedule, true);
      document.removeEventListener('keyup', schedule);
      window.removeEventListener('focus', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [root, enabled, point?.key, point?.stream, point?.position, replyId, legacy, boardId]);
}
