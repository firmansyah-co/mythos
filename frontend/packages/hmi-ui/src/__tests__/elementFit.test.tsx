import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CUT_OFF_WHY, cutsOff, ElementBody, type Extent } from '../ScreenElements';
import type { ScreenElement } from '../screenModel';
import { render, resetStores, unmountAll } from './harness';

// The browser lays out what an element draws; happy-dom does not, and gives every size as 0. Here
// each box is given the sizes a browser would, by its class, so what is measured is the element's
// real drawing in a box too small for it.
const SIZES = ['scrollWidth', 'clientWidth', 'scrollHeight', 'clientHeight'] as const;
let laidOut = new Map<string, Extent>();
const kept = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
  resetStores();
  laidOut = new Map();
  for (const size of SIZES) {
    kept.set(size, Object.getOwnPropertyDescriptor(HTMLElement.prototype, size));
    Object.defineProperty(HTMLElement.prototype, size, {
      configurable: true,
      get(this: HTMLElement) {
        const box = [...this.classList].map((name) => laidOut.get(name)).find((found) => found !== undefined);
        return box?.[size] ?? 0;
      },
    });
  }
});

afterEach(() => {
  unmountAll();
  for (const size of SIZES) {
    const was = kept.get(size);
    if (was) Object.defineProperty(HTMLElement.prototype, size, was);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[size];
  }
});

const fits = (width: number, height: number): Extent => ({ scrollWidth: width, clientWidth: width, scrollHeight: height, clientHeight: height });
const holding = (shown: Extent, drawn: { width?: number; height?: number }): Extent => ({
  ...shown,
  scrollWidth: drawn.width ?? shown.scrollWidth,
  scrollHeight: drawn.height ?? shown.scrollHeight,
});

const TEXT = { id: 't1', type: 'text', x: 8, y: 16, width: 160, height: 32, text: 'Boiler 1' } as ScreenElement;
const FIELD = {
  id: 'f1', type: 'io_field', x: 40, y: 80, width: 200, height: 56,
  tag: 'external.BoilerHouse.Unit1.steam_temp', label: 'Steam', unit: '°C',
} as ScreenElement;
const FACEPLATE = { id: 'p1', type: 'faceplate', x: 40, y: 160, width: 240, height: 144, instance: '', view: 'SUMMARY_CARD' } as ScreenElement;

const cutOff = (container: HTMLElement) => container.querySelector('[data-testid="element-cut-off"]');
/** Two frames: the one a change is measured in, and one after it. */
const frames = () =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });

describe('an element whose box is too small for what it draws', () => {
  it('is told apart from rounding: a pixel past the edge cuts nothing off, two do, either way', () => {
    expect(cutsOff(fits(160, 32))).toBe(false);
    expect(cutsOff(holding(fits(160, 32), { width: 161, height: 33 }))).toBe(false);
    expect(cutsOff(holding(fits(160, 32), { width: 162 }))).toBe(true);
    expect(cutsOff(holding(fits(160, 32), { height: 34 }))).toBe(true);
  });

  it('says nothing while its box holds what it draws', () => {
    laidOut.set('textfield', fits(160, 32));
    const container = render(<ElementBody element={TEXT} />);
    expect(container.querySelector('.textfield')?.textContent).toBe('Boiler 1');
    expect(cutOff(container)).toBeNull();
    expect(container.querySelector('.element-fit')?.hasAttribute('data-cut-off')).toBe(false);
  });

  it('says CUT OFF, and why, when its box cuts off part of a text', () => {
    laidOut.set('textfield', holding(fits(160, 32), { width: 230 }));
    const container = render(<ElementBody element={TEXT} />);
    expect(cutOff(container)?.textContent).toBe('CUT OFF');
    expect(cutOff(container)?.getAttribute('title')).toBe(CUT_OFF_WHY);
    expect(container.querySelector('.element-fit')?.hasAttribute('data-cut-off')).toBe(true);
    // What it draws is still drawn: the word is added to it, never put in its place.
    expect(container.querySelector('.textfield')?.textContent).toBe('Boiler 1');
  });

  it('says CUT OFF when a faceplate runs past the foot of its box', () => {
    laidOut.set('faceplate', holding(fits(240, 144), { height: 190 }));
    const container = render(<ElementBody element={FACEPLATE} />);
    expect(container.querySelector('[data-testid="faceplate"]')).not.toBeNull();
    expect(cutOff(container)?.textContent).toBe('CUT OFF');
  });

  it('says CUT OFF when an I/O field cuts its value short, though its box holds the rest, but not for a label', () => {
    laidOut.set('iofield', fits(200, 56));
    laidOut.set('iofield__label', holding(fits(120, 14), { width: 180 }));
    const container = render(<ElementBody element={FIELD} />);
    expect(container.querySelector('[data-testid="io-field"]')).not.toBeNull();
    // A label gives way to its value, with an ellipsis: that is not cut off.
    expect(cutOff(container)).toBeNull();
    unmountAll();

    laidOut.set('iofield__value', holding(fits(80, 22), { width: 120 }));
    const cut = render(<ElementBody element={FIELD} />);
    expect(cutOff(cut)?.textContent).toBe('CUT OFF');
  });

  it('is measured again when what it draws changes, and says nothing once it fits again', async () => {
    laidOut.set('textfield', fits(160, 32));
    const container = render(<ElementBody element={TEXT} />);
    expect(cutOff(container)).toBeNull();
    const text = container.querySelector('.textfield')!;

    laidOut.set('textfield', holding(fits(160, 32), { width: 400 }));
    act(() => {
      text.textContent = 'Boiler 1, feed water pump 2, discharge';
    });
    await frames();
    expect(cutOff(container)?.textContent).toBe('CUT OFF');

    laidOut.set('textfield', fits(160, 32));
    act(() => {
      text.textContent = 'Boiler 1';
    });
    await frames();
    expect(cutOff(container)).toBeNull();
  });
});
