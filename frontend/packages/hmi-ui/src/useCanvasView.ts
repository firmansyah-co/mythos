import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import type { ScreenCanvas } from './screenModel';

// Fit is continuous, even for screens smaller than the smallest manual zoom step.
const STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
export const GUTTER = 16;

export function useCanvasView(canvas: ScreenCanvas | undefined, primary: string | null) {
  const viewport = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  const [hand, setHand] = useState(false);
  const [grid, setGrid] = useState(true);
  const pan = useRef<{ id: number; x: number; y: number } | null>(null);
  const anchor = useRef<{ x: number; y: number } | null>(null);
  const width = canvas?.width;
  const height = canvas?.height;
  const scale = zoom ?? fit;

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !width || !height) return;
    const resize = () => {
      const w = el.clientWidth - 2 * GUTTER;
      const h = el.clientHeight - 2 * GUTTER;
      if (w > 0 && h > 0) setFit(Math.min(1, w / width, h / height));
    };
    resize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [width, height]);

  // Zoom in on a visible selection, otherwise use the view centre. The margins change on
  // just one axis, so use its actual position before and after the scale changes.
  const changeZoom = (next: number | null) => {
    if (next === zoom) return;
    const el = viewport.current;
    const rect = paper.current?.getBoundingClientRect();
    if (el && rect && next !== null) {
      const area = el.getBoundingClientRect();
      const selected = paper.current?.querySelector('[data-primary]')?.getBoundingClientRect();
      const visible = selected && selected.right > area.left && selected.left < area.right &&
        selected.bottom > area.top && selected.top < area.bottom;
      anchor.current = next > scale && selected && visible ? {
        x: (selected.left + selected.width / 2 - rect.left) / scale,
        y: (selected.top + selected.height / 2 - rect.top) / scale,
      } : {
        x: (area.left + el.clientWidth / 2 - rect.left) / scale,
        y: (area.top + el.clientHeight / 2 - rect.top) / scale,
      };
    }
    setZoom(next);
  };

  useLayoutEffect(() => {
    const el = viewport.current;
    const rect = paper.current?.getBoundingClientRect();
    if (!el || !rect) return;
    if (zoom === null) {
      el.scrollLeft = 0;
      el.scrollTop = 0;
    } else if (anchor.current) {
      const area = el.getBoundingClientRect();
      el.scrollLeft += rect.left - area.left + anchor.current.x * scale - el.clientWidth / 2;
      el.scrollTop += rect.top - area.top + anchor.current.y * scale - el.clientHeight / 2;
    }
    anchor.current = null;
  }, [zoom, scale]);

  // Choosing a layer in the Inspector or inserting from the toolbox can select an
  // off-screen object. Reveal it once, without fighting a drag or subsequent pan.
  useLayoutEffect(() => {
    if (!primary) return;
    const item = paper.current?.querySelector<HTMLElement>('[data-primary]');
    item?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [primary]);

  const startPan = (event: PointerEvent<HTMLDivElement>) => {
    if (!(event.button === 1 || (event.button === 0 && hand))) return;
    event.stopPropagation();
    event.preventDefault();
    if (pan.current) return;
    const el = event.currentTarget;
    paper.current?.focus({ preventScroll: true });
    el.setPointerCapture?.(event.pointerId);
    el.dataset.panning = 'true';
    pan.current = { id: event.pointerId, x: event.clientX + el.scrollLeft, y: event.clientY + el.scrollTop };
  };
  const movePan = (event: PointerEvent<HTMLDivElement>) => {
    const start = pan.current;
    if (start?.id !== event.pointerId) return;
    event.currentTarget.scrollLeft = start.x - event.clientX;
    event.currentTarget.scrollTop = start.y - event.clientY;
  };
  const endPan = (event: PointerEvent<HTMLDivElement>) => {
    if (pan.current?.id !== event.pointerId) return;
    pan.current = null;
    delete event.currentTarget.dataset.panning;
  };

  const bigger = STEPS.find((step) => step > scale);
  const smaller = STEPS.filter((step) => step < scale).pop();
  return {
    viewport, paper, grid, setGrid, scale, hand, setHand, fitting: zoom === null,
    zoomIn: bigger === undefined ? undefined : () => changeZoom(bigger),
    zoomOut: smaller === undefined ? undefined : () => changeZoom(smaller),
    fit: () => changeZoom(null),
    actual: () => changeZoom(1),
    panHandlers: {
      onPointerDownCapture: startPan, onPointerMove: movePan, onPointerUp: endPan,
      onPointerCancel: endPan, onLostPointerCapture: endPan,
    },
  };
}

export type CanvasView = ReturnType<typeof useCanvasView>;
