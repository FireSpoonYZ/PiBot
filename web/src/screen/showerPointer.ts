import { useMemo, useEffect } from 'react';
import type { PointerEvent } from 'react';
import type { ShowerPointerInput } from '../../../host-core/shower-protocol';

type Point = { x: number; y: number };
type CanvasPointer = PointerEvent<HTMLCanvasElement>;

export function sourcePoint(
  element: HTMLCanvasElement, clientX: number, clientY: number, width: number, height: number, clamp = false,
): Point | null {
  const box = element.getBoundingClientRect();
  const scale = Math.min(box.width / element.width, box.height / element.height);
  if (!(scale > 0)) return null;
  const w = element.width * scale;
  const h = element.height * scale;
  const x = clientX - box.left - (box.width - w) / 2;
  const y = clientY - box.top - (box.height - h) / 2;
  if (!clamp && (x < 0 || y < 0 || x >= w || y >= h)) return null;
  return {
    x: Math.max(0, Math.min(width - 1, Math.floor(x * width / w))),
    y: Math.max(0, Math.min(height - 1, Math.floor(y * height / h))),
  };
}

export function useShowerPointer(
  stream: { viewId?: string; width?: number; height?: number; send?: (event: ShowerPointerInput) => void },
  enabled: boolean, hover: boolean,
) {
  const { viewId, width, height, send } = stream;
  const pointer = useMemo(() => {
    if (!enabled || !viewId || !width || !height || !send) return;
    let pressed: { id: number; event: ShowerPointerInput } | undefined;
    const dispatch = send;
    const hoverId = crypto.randomUUID();
    function cancel() {
      if (!pressed) return;
      dispatch({ ...pressed.event, phase: 'cancel' });
      pressed = undefined;
    }
    function update(e: CanvasPointer, phase: 'up' | 'move') {
      if (!pressed || pressed.id !== e.pointerId) return;
      const point = sourcePoint(e.currentTarget, e.clientX, e.clientY, pressed.event.width, pressed.event.height, true);
      if (!point) { cancel(); return; }
      pressed.event = { ...pressed.event, ...point, phase };
      dispatch(pressed.event);
      if (phase === 'up') pressed = undefined;
    }
    return {
      cancel,
      handlers: {
        onPointerDown(e: CanvasPointer) {
          if (pressed || !e.isPrimary || e.button < 0 || e.button > 3) return;
          if (e.button === 3) e.preventDefault();
          const point = sourcePoint(e.currentTarget, e.clientX, e.clientY, width, height);
          if (!point) return;
          e.currentTarget.focus({ preventScroll: true });
          e.currentTarget.setPointerCapture?.(e.pointerId);
          const event: ShowerPointerInput = {
            type: 'pointer', phase: 'down', ...point, width, height, viewId, gestureId: crypto.randomUUID(),
            button: (['left', 'middle', 'right', 'back'] as const)[e.button],
          };
          pressed = { id: e.pointerId, event };
          dispatch(event);
        },
        onPointerMove(e: CanvasPointer) {
          if (pressed) return update(e, 'move');
          if (!hover || e.pointerType !== 'mouse' || e.buttons) return;
          const point = sourcePoint(e.currentTarget, e.clientX, e.clientY, width, height);
          if (!point) return;
          dispatch({ type: 'pointer', phase: 'hover', ...point, width, height, viewId, gestureId: hoverId, button: 'left' });
        },
        onPointerUp: (e: CanvasPointer) => update(e, 'up'),
        onPointerCancel: cancel,
        onLostPointerCapture: cancel,
      },
    };
  }, [enabled, hover, viewId, width, height, send]);
  useEffect(() => {
    if (!pointer) return;
    window.addEventListener('blur', pointer.cancel);
    return () => {
      window.removeEventListener('blur', pointer.cancel);
      pointer.cancel();
    };
  }, [pointer]);
  return pointer?.handlers;
}
