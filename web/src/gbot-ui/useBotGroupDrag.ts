import { useEffect, useRef, type RefObject } from 'react';
import { mobileHaptic } from '../native/tauri-host';
import { useText } from '../ui';
import { registerTopLayer } from '../components/ui/overlayStack';
import type { BotGroups } from './useBotGroups';

type Drop =
  | { kind: 'group'; to: number }
  | { kind: 'bot'; groupId: string; before?: string };

interface Press {
  row: HTMLElement;
  key?: string;
  group: string;
  pointer?: number;
  touch?: number;
  x: number;
  y: number;
  delayed: boolean;
  moved: boolean;
  ghost?: HTMLElement;
  drop?: Drop;
}

/** One gesture owner for the whole list, including collapsed and empty drop targets. */
export function useBotGroupDrag(ref: RefObject<HTMLElement | null>, groups: BotGroups, enabled: boolean) {
  const t = useText();
  const latest = useRef(groups);
  latest.current = groups;
  useEffect(() => {
    const list = ref.current;
    const scroller = list?.closest<HTMLElement>('.hub-list-scroll, .hub-scroll-area');
    if (!enabled || !list || !scroller) return;
    let press: Press | undefined;
    let timer: number | undefined;
    let frame = 0;
    let marked: HTMLElement | undefined;
    let suppress = false;
    let releaseLayer: (() => void) | undefined;

    function mark(el?: HTMLElement, position?: string) {
      if (marked && marked !== el) delete marked.dataset.dropPosition;
      marked = el;
      if (el && position) el.dataset.dropPosition = position;
    }

    function targetAt(p: Press): Drop | undefined {
      const area = scroller!.getBoundingClientRect();
      if (p.x < area.left || p.x > area.right || p.y < area.top - 12 || p.y > area.bottom + 12) return;
      const sections = Array.from(list!.querySelectorAll<HTMLElement>('[data-sort-group]'));
      // Neither the primary row above nor the group chats below are drop targets.
      const first = sections[0];
      if (!first || p.y < first.getBoundingClientRect().top - 4) return;
      const section = sections.find(item => p.y < item.getBoundingClientRect().bottom + 4);
      const groupId = section?.dataset.sortGroup;
      if (!section || !groupId) return;
      const model = latest.current;
      const to = model.layout.groups.findIndex(group => group.id === groupId);
      if (to < 0) return;
      const name = model.nameOf(model.layout.groups[to]);
      if (!p.key) {
        if (groupId === p.group) return;
        const after = sections.indexOf(p.row) < to;
        mark(section, after ? 'after' : 'before');
        p.ghost!.dataset.hint = after ? t(`放到「${name}」后`, `After “${name}”`) : t(`放到「${name}」前`, `Before “${name}”`);
        return { kind: 'group', to };
      }

      p.ghost!.dataset.hint = p.group === groupId ? t('组内排序', 'Reorder in group') : t(`移入「${name}」`, `Move to “${name}”`);
      const rows = Array.from(section.querySelectorAll<HTMLElement>('[data-sort-key]'));
      const header = section.querySelector<HTMLElement>('[data-sort-head]')!;
      if (!rows.length || p.y < header.getBoundingClientRect().bottom) {
        if (p.group === groupId && rows[0] === p.row) return;
        mark(header, 'inside');
        return { kind: 'bot', groupId, before: p.group === groupId ? rows[0]?.dataset.sortKey : undefined };
      }
      const next = rows.find(row => {
        const rect = row.getBoundingClientRect();
        return p.y < rect.top + rect.height / 2;
      });
      const i = next ? rows.indexOf(next) : rows.length;
      if (rows[i] === p.row || rows[i - 1] === p.row) return;
      mark(next ?? rows.at(-1), next ? 'before' : 'after');
      return { kind: 'bot', groupId, before: next?.dataset.sortKey };
    }

    function position(p: Press) {
      if (!p.ghost) return;
      p.drop = p.moved ? targetAt(p) : undefined;
      if (!p.drop) {
        mark();
        p.ghost.dataset.hint = p.key ? t('拖到组名或两个 Bot 之间', 'Drop on a group or between bots')
          : t('拖到其他分组排序', 'Drag to another group to reorder');
      }
      const bounds = list!.getBoundingClientRect();
      const left = Math.max(bounds.left, Math.min(p.x - 56, bounds.right - p.ghost.offsetWidth));
      const top = p.y < 72 ? p.y + 16 : p.y - p.ghost.offsetHeight - 12;
      p.ghost.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    }

    let lastFrame = 0;
    function autoScroll(now: number) {
      if (!press?.ghost || !scroller) return;
      if (!press.row.isConnected) return finish(false);
      const r = scroller.getBoundingClientRect();
      const dy = press.y < r.top + 44 ? press.y - r.top - 44 : Math.max(0, press.y - r.bottom + 44);
      if (press.moved && dy && press.x >= r.left && press.x <= r.right) {
        const before = scroller.scrollTop;
        scroller.scrollTop += Math.max(-1, Math.min(1, dy / 44)) * Math.min(now - lastFrame, 32) * 0.6;
        if (before !== scroller.scrollTop) position(press);
      }
      lastFrame = now;
      frame = requestAnimationFrame(autoScroll);
    }

    function lift(p: Press) {
      if (p !== press || !p.row.isConnected) return;
      const model = latest.current;
      const group = model.layout.groups.find(group => group.id === p.group);
      const name = p.key ? model.bots.get(p.key)?.role : group && model.nameOf(group);
      if (!name) return finish(false);
      releaseLayer = registerTopLayer({ current: {
        kind: 'floating', getElement: () => p.row, onClose: cancel,
      } });
      p.row.dataset.dragging = 'true';
      p.ghost = document.createElement('div');
      p.ghost.className = 'bot-drag-label';
      p.ghost.setAttribute('aria-hidden', 'true');
      p.ghost.textContent = name;
      p.ghost.style.maxWidth = list!.clientWidth + 'px';
      document.body.append(p.ghost);
      if (p.pointer != null) p.row.setPointerCapture?.(p.pointer);
      mobileHaptic('longPress');
      position(p);
      lastFrame = performance.now();
      frame = requestAnimationFrame(autoScroll);
    }

    function finish(commit: boolean) {
      const p = press;
      press = undefined;
      window.clearTimeout(timer);
      if (!p?.ghost) return;
      releaseLayer?.();
      releaseLayer = undefined;
      cancelAnimationFrame(frame);
      mark();
      delete p.row.dataset.dragging;
      if (p.pointer != null && p.row.hasPointerCapture?.(p.pointer)) p.row.releasePointerCapture(p.pointer);
      p.ghost.remove();
      suppress = true;
      if (!commit || !p.row.isConnected) return;
      const model = latest.current;
      if (!p.moved) {
        if (p.key) model.openMove(p.key);
        else model.setPanel({ kind: 'order', id: p.group });
      } else if (p.drop) {
        if (p.drop.kind === 'group') model.order(p.group, p.drop.to);
        else if (p.key) model.move(p.key, p.drop.groupId, p.drop.before);
        mobileHaptic('tick');
      }
    }

    function begin(target: EventTarget | null, x: number, y: number, pointer?: number, touch?: number) {
      finish(false);
      suppress = false;
      if (!(target instanceof Element) || target.closest('.gbot-conversation-more, [data-no-drag]')) return;
      const section = target.closest<HTMLElement>('[data-sort-group]');
      if (!section || !target.closest('[data-sort-head], [data-sort-key]')) return;
      const row = target.closest<HTMLElement>('[data-sort-key]') ?? section;
      const delayed = touch != null && !target.closest('[data-grip]');
      const p: Press = { row, key: row.dataset.sortKey, group: section.dataset.sortGroup!,
        x, y, pointer, touch, delayed, moved: false };
      press = p;
      if (delayed) timer = window.setTimeout(() => lift(p), 340);
    }

    function track(x: number, y: number) {
      const p = press;
      if (!p) return;
      if (!p.moved && Math.hypot(x - p.x, y - p.y) < 7) return;
      if (!p.ghost && p.delayed) return finish(false);
      if (!p.ghost) lift(p);
      p.x = x;
      p.y = y;
      p.moved = true;
      position(p);
    }

    function cancel() { finish(false); }
    function onPointerDown(e: PointerEvent) {
      if (e.isPrimary && e.button === 0 && e.pointerType !== 'touch') begin(e.target, e.clientX, e.clientY, e.pointerId);
    }
    function onPointerMove(e: PointerEvent) {
      if (press?.pointer === e.pointerId) track(e.clientX, e.clientY);
    }
    function onPointerEnd(e: PointerEvent) {
      if (press?.pointer === e.pointerId) finish(e.type === 'pointerup');
    }
    // Only claim touch movement after the hold. Quick swipes and pull-to-refresh remain native.
    function onTouchStart(e: TouchEvent) {
      if (e.touches.length !== 1) return cancel();
      const t = e.changedTouches[0];
      begin(e.target, t.clientX, t.clientY, undefined, t.identifier);
    }
    function onTouchMove(e: TouchEvent) {
      if (press?.touch == null) return;
      const t = Array.from(e.changedTouches).find(touch => touch.identifier === press?.touch);
      if (!t) return;
      if (!e.cancelable) return cancel();
      track(t.clientX, t.clientY);
      if (press?.ghost) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
    function onTouchEnd(e: TouchEvent) {
      if (press?.touch == null || !Array.from(e.changedTouches).some(t => t.identifier === press?.touch)) return;
      if (press.ghost && e.cancelable) e.preventDefault();
      finish(true);
    }
    function onClick(e: MouseEvent) {
      if (suppress && e.detail) {
        suppress = false;
        e.preventDefault();
        e.stopPropagation();
      }
    }
    function onContextMenu(e: MouseEvent) {
      if (press?.touch != null || press?.ghost) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
    const controller = new AbortController();
    const { signal } = controller;
    list.addEventListener('pointerdown', onPointerDown, { signal });
    window.addEventListener('pointermove', onPointerMove, { signal });
    window.addEventListener('pointerup', onPointerEnd, { signal });
    window.addEventListener('pointercancel', onPointerEnd, { signal });
    list.addEventListener('touchstart', onTouchStart, { signal, passive: true });
    list.addEventListener('touchmove', onTouchMove, { signal, passive: false });
    list.addEventListener('touchend', onTouchEnd, { signal, passive: false });
    list.addEventListener('touchcancel', cancel, { signal });
    list.addEventListener('click', onClick, { signal, capture: true });
    list.addEventListener('contextmenu', onContextMenu, { signal, capture: true });
    window.addEventListener('blur', cancel, { signal });
    return () => { controller.abort(); cancel(); };
  }, [enabled, ref, groups.scope, t]);
}
