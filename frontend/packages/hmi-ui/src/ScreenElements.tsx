// How screen elements are drawn. Shared by the editor and the operator runtime, so an element
// looks and behaves the same in both. Each kind's drawing is in `elementViews`.

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ScreenElement } from './screenModel';
import { viewOf } from './elementViews';

export function ElementBody({ element }: { element: ScreenElement }) {
  if (element.type === 'unknown') return null;
  const { Body } = viewOf(element);
  return (
    <Fitted>
      <Body element={element} />
    </Fitted>
  );
}

/** How far a box draws what it holds, and how much of that it shows, in CSS pixels. */
export interface Extent {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
}

/**
 * Whether a box that clips what it holds cuts some of it off. The browser gives both sizes in
 * whole pixels, rounded, so one pixel past the edge is rounding: nothing that pixel would hold is
 * lost.
 */
export function cutsOff(box: Extent): boolean {
  return box.scrollWidth - box.clientWidth > 1 || box.scrollHeight - box.clientHeight > 1;
}

/**
 * Whether an element's box cuts off part of what the element draws (`drawn`, the element's own
 * box), or a cell in it that clips itself does, as an I/O field's value does (`data-must-fit`).
 * A label is not such a cell: it gives way to its value, with an ellipsis.
 */
export function drawnCutOff(drawn: Element): boolean {
  return cutsOff(drawn) || [...drawn.querySelectorAll('[data-must-fit]')].some(cutsOff);
}

export const CUT_OFF_WHY =
  'The box of this element is too small for what it draws, so part of it is not shown. ' +
  'Make the box larger in the screen editor.';

/**
 * An element's box holds all the element draws, or says it does not (HIG §6.4). Past the box, a
 * row, a value or a control would be lost without a word, and a value cut short reads as another
 * value. What the element draws is measured as the browser lays it out, again whenever it changes
 * or its box does, once a frame at most.
 */
function Fitted({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    let live = true;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (!live) return;
      const drawn = element.firstElementChild;
      setCut(drawn !== null && !drawn.classList.contains('element-fit__cut') && drawnCutOff(drawn));
    };
    const later = () => {
      if (frame === 0) frame = requestAnimationFrame(measure);
    };
    measure();
    const changes = new MutationObserver(later);
    changes.observe(element, { subtree: true, childList: true, characterData: true, attributes: true });
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(later);
    sizes?.observe(element);
    // A font that arrives late draws the same words wider.
    void document.fonts?.ready?.then(later);
    return () => {
      live = false;
      changes.disconnect();
      sizes?.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <div ref={box} className="element-fit" data-cut-off={cut || undefined}>
      {children}
      {cut && (
        <span className="element-fit__cut" data-testid="element-cut-off" title={CUT_OFF_WHY}>
          CUT OFF
        </span>
      )}
    </div>
  );
}
