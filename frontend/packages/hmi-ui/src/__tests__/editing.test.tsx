// The screen editor's editing tools: undo and redo, selecting several elements, moving them as a
// group, duplicate, copy, cut and paste, alignment, distribution and resizing. Every geometry
// below is on the 8-unit grid, the editor's invariant.

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useModuleUi } from '../../../ui-shell/src/modules/registry';
import { useWorkbench } from '../bridge';
import { ScreenEditor } from '../ScreenEditor';
import { GRID, serializeCanvas } from '../screenModel';
import { HISTORY_LIMIT, isScreenDirty, useScreens } from '../screens';
import {
  connection,
  ioStatus,
  loadedIoConfig,
  modbusConnection,
  project,
  render,
  resetStores,
  unmountAll,
  useController,
  useShell,
} from './harness';

const TAG = 'BoilerHouse.Unit1.steam_temp';
const A = { id: 'a', type: 'text', x: 16, y: 16, width: 80, height: 32, text: 'A' };
const B = { id: 'b', type: 'text', x: 200, y: 96, width: 120, height: 48, text: 'B' };
const C = { id: 'c', type: 'text', x: 480, y: 40, width: 64, height: 24, text: 'C' };
const FIELD = { id: 'f', type: 'io_field', x: 640, y: 400, width: 200, height: 56, tag: TAG, label: 'Steam', unit: '°C' };
const MOTOR = { id: 'm1', type: 'motor', props: { speed: 1450 } };
const canvasOf = (...components: unknown[]) => ({ width: 1280, height: 720, components });
const screenOf = (id: string, name: string, canvasData: unknown) => ({ id, name, is_root: false, canvasData });

function server(draft: unknown[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if ((init?.method ?? 'GET') !== 'GET') return new Response(null, { status: 204 });
      if (path.endsWith('view=draft')) return Response.json(draft);
      if (path.endsWith('view=active')) return Response.json([]);
      return new Response('{}', { status: 404 });
    })
  );
}

const state = () => useScreens.getState();
const doc = (id = 's1') => {
  const found = state().screens.find((screen) => screen.id === id);
  if (!found) throw new Error(`no screen ${id}`);
  return found;
};
const at = (id: string, screen = 's1') => {
  const found = doc(screen).canvas.elements.find((element) => element.id === id);
  if (!found || found.type === 'unknown') throw new Error(`no drawn element ${id}`);
  return found;
};
const box = (id: string, screen = 's1') => {
  const { x, y, width, height } = at(id, screen);
  return { x, y, width, height };
};
const selected = () => {
  const selection = useWorkbench.getState().selection;
  return selection ? [selection.elementId, ...(selection.others ?? [])] : [];
};
const drawnIds = (screen = 's1') =>
  doc(screen).canvas.elements.filter((element) => element.type !== 'unknown').map((element) => element.id);

const canvasIn = (container: HTMLElement) => container.querySelector('[data-testid="screen-canvas"]')!;
const elementIn = (container: HTMLElement, id: string) => container.querySelector(`[data-element-id="${id}"]`)!;
const toolIn = (container: HTMLElement, action: string) =>
  container.querySelector(`[data-action="${action}"]`) as HTMLButtonElement;

function key(target: Element, name: string, modifiers: KeyboardEventInit = {}) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...modifiers }));
  });
}

function pointer(target: Element, type: string, x: number, y: number, modifiers: PointerEventInit = {}) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, ...modifiers })
    );
  });
}

/** Press at `from`, move through `path`, release at the last point. */
function drag(target: Element, from: [number, number], ...path: Array<[number, number]>) {
  pointer(target, 'pointerdown', ...from);
  for (const point of path) pointer(target, 'pointermove', ...point);
  const end = path[path.length - 1] ?? from;
  pointer(target, 'pointerup', ...end);
}

function click(target: Element, modifiers: PointerEventInit = {}) {
  pointer(target, 'pointerdown', 10, 10, modifiers);
  pointer(target, 'pointerup', 10, 10, modifiers);
}

async function open(...components: unknown[]) {
  server([screenOf('s1', 'Overview', canvasOf(...components)), screenOf('s2', 'Detail', canvasOf())]);
  await state().load('plant');
  return render(<ScreenEditor screenId="s1" />);
}

beforeEach(() => {
  resetStores();
  useShell.setState({ project: project('plant'), view: 'project' });
  useController.setState({ activeProjectId: 'plant', io: ioStatus([connection('plc1', [TAG])]) });
  loadedIoConfig('plant', { connections: [modbusConnection('plc1', [TAG])] });
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('undo and redo', () => {
  it('takes back each edit in turn, to the screen as saved, and makes each again', async () => {
    const container = await open(A);
    expect(toolIn(container, 'undo').disabled).toBe(true);

    let added = '';
    act(() => {
      added = state().addElement('s1', 'text')!;
      state().updateElement('s1', 'a', { x: 160 });
    });
    expect(toolIn(container, 'undo').disabled).toBe(false);
    expect(toolIn(container, 'redo').disabled).toBe(true);

    act(() => toolIn(container, 'undo').click());
    expect(at('a').x).toBe(16);
    expect(drawnIds()).toContain(added);
    act(() => toolIn(container, 'undo').click());
    expect(drawnIds()).toEqual(['a']);
    expect(isScreenDirty(doc())).toBe(false);
    expect(toolIn(container, 'undo').disabled).toBe(true);

    key(canvasIn(container), 'Z', { ctrlKey: true, shiftKey: true });
    expect(drawnIds()).toEqual(['a', added]);
    key(canvasIn(container), 'y', { ctrlKey: true });
    expect(at('a').x).toBe(160);
    expect(toolIn(container, 'redo').disabled).toBe(true);
  });

  it('forgets what could have been redone once the screen is edited again', async () => {
    await open(A);
    act(() => state().updateElement('s1', 'a', { x: 160 }));
    act(() => state().undo('s1'));
    expect(doc().future).toHaveLength(1);
    act(() => state().updateElement('s1', 'a', { y: 160 }));
    expect(doc().future).toHaveLength(0);
    act(() => state().redo('s1'));
    expect(box('a')).toMatchObject({ x: 16, y: 160 });
  });

  it('records a drag as one step, and a press that does not move as none', async () => {
    const container = await open(A);
    drag(elementIn(container, 'a'), [100, 100], [120, 100], [140, 124], [164, 140]);
    expect(box('a')).toMatchObject({ x: 80, y: 56 });
    expect(doc().past).toHaveLength(1);

    click(elementIn(container, 'a'));
    expect(doc().past).toHaveLength(1);

    key(canvasIn(container), 'z', { ctrlKey: true });
    expect(box('a')).toMatchObject({ x: 16, y: 16 });
    expect(isScreenDirty(doc())).toBe(false);
  });

  it('records nothing for an edit that changes nothing, such as a nudge against the edge', async () => {
    const container = await open({ ...A, x: 0 });
    click(elementIn(container, 'a'));
    key(canvasIn(container), 'ArrowLeft');
    expect(doc().past).toHaveLength(0);
  });

  it(`keeps the last ${HISTORY_LIMIT} edits`, async () => {
    await open(A);
    act(() => {
      // Every edit differs from the one before it and stays on the canvas.
      for (let i = 1; i <= HISTORY_LIMIT + 5; i++) {
        state().updateElement('s1', 'a', { x: 16 + GRID * (i % 50), y: 16 + GRID * Math.floor(i / 50) });
      }
    });
    expect(doc().past).toHaveLength(HISTORY_LIMIT);
    act(() => {
      for (let i = 0; i < HISTORY_LIMIT + 5; i++) state().undo('s1');
    });
    expect(doc().past).toHaveLength(0);
    // The five oldest edits are gone: the screen cannot be taken back to its loaded state.
    expect(isScreenDirty(doc())).toBe(true);
  });

  it('can take back a discard pressed by mistake', async () => {
    await open(A);
    act(() => state().updateElement('s1', 'a', { x: 160 }));
    act(() => state().discard('s1'));
    expect(isScreenDirty(doc())).toBe(false);
    act(() => state().undo('s1'));
    expect(at('a').x).toBe(160);
  });

  it('keeps no selection of an element an undo took away', async () => {
    const container = await open(A);
    let added = '';
    act(() => {
      added = state().addElement('s1', 'text')!;
      useWorkbench.getState().select({ kind: 'element', screenId: 's1', elementId: added, others: ['a'] });
    });
    key(canvasIn(container), 'z', { ctrlKey: true });
    expect(selected()).toEqual(['a']);
  });
});

describe('selecting several elements', () => {
  it('adds and removes elements with Shift-click, the first one shown in the inspector', async () => {
    const container = await open(A, B, C);
    click(elementIn(container, 'b'));
    click(elementIn(container, 'a'), { shiftKey: true });
    click(elementIn(container, 'c'), { ctrlKey: true });
    expect(selected()).toEqual(['b', 'a', 'c']);
    expect(container.querySelector('[data-testid="selection-count"]')?.textContent).toBe('3 selected');
    expect(elementIn(container, 'b').classList.contains('is-primary')).toBe(true);

    click(elementIn(container, 'b'), { shiftKey: true });
    expect(selected()).toEqual(['a', 'c']);
  });

  it('selects every drawn element with Ctrl+A, never one it cannot draw, and nothing after Escape', async () => {
    const container = await open(A, MOTOR, B);
    key(canvasIn(container), 'a', { ctrlKey: true });
    expect(selected()).toEqual(['a', 'b']);
    key(canvasIn(container), 'Escape');
    expect(selected()).toEqual([]);
    expect(container.querySelector('[data-testid="selection-count"]')?.textContent).toBe('Nothing selected');
  });

  it('drags the whole selection by one offset, and stops it whole at the canvas edge', async () => {
    const container = await open(A, B);
    click(elementIn(container, 'a'));
    click(elementIn(container, 'b'), { shiftKey: true });

    drag(elementIn(container, 'a'), [300, 300], [340, 316]);
    expect(box('a')).toMatchObject({ x: 56, y: 32 });
    expect(box('b')).toMatchObject({ x: 240, y: 112 });

    // A thousand units left would put A far outside. The group stops with A at the edge, and
    // B keeps its distance from A.
    drag(elementIn(container, 'b'), [300, 300], [-700, 300]);
    expect(box('a').x).toBe(0);
    expect(box('b').x).toBe(184);
    expect(doc().past).toHaveLength(2);
  });

  it('selects the pressed element alone when a press on a selection does not move', async () => {
    const container = await open(A, B);
    click(elementIn(container, 'a'));
    click(elementIn(container, 'b'), { shiftKey: true });
    click(elementIn(container, 'b'));
    expect(selected()).toEqual(['b']);
  });

  it('nudges every selected element with the arrow keys, and resizes each with Shift', async () => {
    const container = await open(A, B);
    key(canvasIn(container), 'a', { ctrlKey: true });
    key(canvasIn(container), 'ArrowRight');
    key(canvasIn(container), 'ArrowDown');
    expect(box('a')).toMatchObject({ x: 24, y: 24 });
    expect(box('b')).toMatchObject({ x: 208, y: 104 });

    key(canvasIn(container), 'ArrowRight', { shiftKey: true });
    key(canvasIn(container), 'ArrowUp', { shiftKey: true });
    expect(box('a')).toEqual({ x: 24, y: 24, width: 88, height: 24 });
    expect(box('b')).toEqual({ x: 208, y: 104, width: 128, height: 40 });
  });

  it('removes every selected element with Delete, and leaves what it cannot draw', async () => {
    const container = await open(A, MOTOR, B, C);
    click(elementIn(container, 'a'));
    click(elementIn(container, 'c'), { shiftKey: true });
    key(canvasIn(container), 'Delete');
    expect(drawnIds()).toEqual(['b']);
    expect(serializeCanvas(doc().canvas).components).toEqual([MOTOR, B]);
    expect(selected()).toEqual([]);
  });
});

describe('duplicate, copy, cut and paste', () => {
  it('duplicates the selection two grid steps away with new ids, selects the copies, and undoes at once', async () => {
    const container = await open(A, FIELD);
    key(canvasIn(container), 'a', { ctrlKey: true });
    key(canvasIn(container), 'd', { ctrlKey: true });

    const copies = selected();
    expect(copies).toHaveLength(2);
    expect(copies).not.toContain('a');
    expect(copies).not.toContain('f');
    const [copyOfA, copyOfField] = copies.map((id) => at(id));
    expect(copyOfA).toMatchObject({ type: 'text', text: 'A', x: A.x + 2 * GRID, y: A.y + 2 * GRID });
    expect(copyOfField).toMatchObject({ type: 'io_field', tag: TAG, label: 'Steam', x: FIELD.x + 2 * GRID });

    key(canvasIn(container), 'z', { ctrlKey: true });
    expect(drawnIds()).toEqual(['a', 'f']);
  });

  it('places a duplicate the other way when the first way is off the canvas', async () => {
    const corner = { ...A, x: 1280 - 80, y: 720 - 32 };
    const container = await open(corner);
    click(elementIn(container, 'a'));
    key(canvasIn(container), 'd', { ctrlKey: true });
    expect(at(selected()[0]!)).toMatchObject({ x: corner.x - 2 * GRID, y: corner.y - 2 * GRID });
  });

  it('pastes a copy on another screen, a step further each time, with nothing to paste before a copy', async () => {
    const container = await open(FIELD);
    expect(toolIn(container, 'paste').disabled).toBe(true);
    click(elementIn(container, 'f'));
    key(canvasIn(container), 'c', { ctrlKey: true });
    expect(toolIn(container, 'paste').disabled).toBe(false);
    expect(doc().past).toHaveLength(0);

    let first: string[] = [];
    let second: string[] = [];
    act(() => {
      first = state().pasteElements('s2');
      second = state().pasteElements('s2');
    });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]).not.toBe(second[0]);
    expect(at(first[0]!, 's2')).toMatchObject({ tag: TAG, x: FIELD.x + 2 * GRID, y: FIELD.y + 2 * GRID });
    expect(at(second[0]!, 's2')).toMatchObject({ x: FIELD.x + 4 * GRID, y: FIELD.y + 4 * GRID });
    expect(drawnIds()).toEqual(['f']);
  });

  it('cuts the selection in one undoable step and pastes it back as a new element', async () => {
    const container = await open(A, B);
    click(elementIn(container, 'b'));
    key(canvasIn(container), 'x', { ctrlKey: true });
    expect(drawnIds()).toEqual(['a']);
    expect(selected()).toEqual([]);

    key(canvasIn(container), 'v', { ctrlKey: true });
    const [pasted] = selected();
    expect(pasted).toBeDefined();
    expect(at(pasted!)).toMatchObject({ text: 'B', x: B.x + 2 * GRID, y: B.y + 2 * GRID });

    key(canvasIn(container), 'z', { ctrlKey: true });
    key(canvasIn(container), 'z', { ctrlKey: true });
    expect(drawnIds()).toEqual(['a', 'b']);
  });

  it('forgets the clipboard when another project is opened', async () => {
    await open(FIELD);
    act(() => void state().copyElements('s1', ['f']));
    expect(state().clipboard).not.toBeNull();
    server([screenOf('s9', 'Other', canvasOf())]);
    await act(async () => state().load('other'));
    expect(state().clipboard).toBeNull();
    expect(state().pasteElements('s9')).toEqual([]);
  });
});

describe('align and distribute', () => {
  const cases: Array<[string, Record<string, { x: number; y: number }>]> = [
    ['left', { a: { x: 16, y: 16 }, b: { x: 16, y: 96 }, c: { x: 16, y: 40 } }],
    ['right', { a: { x: 464, y: 16 }, b: { x: 424, y: 96 }, c: { x: 480, y: 40 } }],
    ['center', { a: { x: 240, y: 16 }, b: { x: 224, y: 96 }, c: { x: 248, y: 40 } }],
    ['top', { a: { x: 16, y: 16 }, b: { x: 200, y: 16 }, c: { x: 480, y: 16 } }],
    ['bottom', { a: { x: 16, y: 112 }, b: { x: 200, y: 96 }, c: { x: 480, y: 120 } }],
    ['middle', { a: { x: 16, y: 64 }, b: { x: 200, y: 56 }, c: { x: 480, y: 72 } }],
  ];

  it.each(cases)('aligns the selection: %s, to the grid, in one step', async (action, expected) => {
    const container = await open(A, B, C);
    key(canvasIn(container), 'a', { ctrlKey: true });
    act(() => toolIn(container, action).click());
    for (const [id, position] of Object.entries(expected)) expect(box(id)).toMatchObject(position);
    expect(doc().past).toHaveLength(1);
  });

  it('spaces three or more elements evenly, the outer ones staying where they are', async () => {
    const container = await open(A, B, C);
    key(canvasIn(container), 'a', { ctrlKey: true });
    act(() => toolIn(container, 'distribute-horizontal').click());
    // Widths 80 + 120 + 64 over 528 units leave two gaps of 132: B goes to 228, on the grid 232.
    expect([box('a').x, box('b').x, box('c').x]).toEqual([16, 232, 480]);

    act(() => toolIn(container, 'distribute-vertical').click());
    // In y the order is A, C, B: heights 32 + 24 + 48 over 128 units leave gaps of 12.
    expect([box('a').y, box('c').y, box('b').y]).toEqual([16, 64, 96]);
  });

  it('offers alignment for two elements or more and distribution for three or more', async () => {
    const container = await open(A, B, C);
    expect(toolIn(container, 'left').disabled).toBe(true);
    click(elementIn(container, 'a'));
    expect(toolIn(container, 'left').disabled).toBe(true);
    click(elementIn(container, 'b'), { shiftKey: true });
    expect(toolIn(container, 'left').disabled).toBe(false);
    expect(toolIn(container, 'distribute-horizontal').disabled).toBe(true);
    click(elementIn(container, 'c'), { shiftKey: true });
    expect(toolIn(container, 'distribute-horizontal').disabled).toBe(false);
  });
});

describe('resizing with the handle', () => {
  it('resizes from the top left corner and stops at the canvas edge instead of moving the element', async () => {
    const container = await open(FIELD);
    click(elementIn(container, 'f'));
    const handle = container.querySelector('[data-testid="resize-handle"]')!;
    expect(handle).not.toBeNull();

    drag(handle, [0, 0], [21, 3], [1000, 1000]);
    expect(box('f')).toEqual({ x: 640, y: 400, width: 640, height: 320 });
    expect(doc().past).toHaveLength(1);
    key(canvasIn(container), 'z', { ctrlKey: true });
    expect(box('f')).toEqual({ x: 640, y: 400, width: 200, height: 56 });
  });

  it('shows the handle on a single selection only', async () => {
    const container = await open(A, B);
    click(elementIn(container, 'a'));
    expect(container.querySelectorAll('[data-testid="resize-handle"]')).toHaveLength(1);
    click(elementIn(container, 'b'), { shiftKey: true });
    expect(container.querySelectorAll('[data-testid="resize-handle"]')).toHaveLength(0);
  });
});

describe('canvas navigation', () => {
  it('notifies the project-close guard about draft edits but not navigation', async () => {
    const container = await open(A);
    const dirty = () => Object.hasOwn(useModuleUi.getState().unsaved, 'hmi-screens');
    const canvas = canvasIn(container);
    key(canvas, '+');
    click(elementIn(container, 'a'));
    expect(dirty()).toBe(false);
    key(canvas, 'ArrowDown');
    expect(dirty()).toBe(true);
    key(canvas, 'z', { ctrlKey: true });
    expect(dirty()).toBe(false);
  });

  it('fits both axes, switches to actual size and follows resizes again on Fit', async () => {
    let resize!: () => void;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    const container = await open();
    const canvas = canvasIn(container) as HTMLElement;
    const viewport = container.querySelector('.screen__viewport')!;
    Object.defineProperties(viewport, { clientWidth: { value: 1312 }, clientHeight: { value: 392, configurable: true } });
    act(() => resize());
    expect(canvas.style.transform).toBe('scale(0.5)');
    key(canvas, '1');
    Object.defineProperty(viewport, 'clientHeight', { value: 212 });
    act(() => resize());
    expect(canvas.style.transform).toBe('scale(1)');
    key(canvas, '0');
    expect(canvas.style.transform).toBe('scale(0.25)');
    expect(isScreenDirty(doc())).toBe(false);
  });

  it('keeps the view out of the draft and maps drag distances back to canvas units', async () => {
    const container = await open(A);
    const canvas = canvasIn(container) as HTMLElement;
    key(canvas, '-');
    key(canvas, '-');
    expect(canvas.style.transform).toBe('scale(0.5)');
    act(() => container.querySelector<HTMLButtonElement>('[aria-label^="Show grid"]')!.click());
    expect(canvas.hasAttribute('data-grid')).toBe(false);
    expect(doc().past).toHaveLength(0);
    drag(elementIn(container, 'a'), [120, 120], [144, 128]);
    expect(box('a')).toMatchObject({ x: 64, y: 32 });
    key(canvas, 'z', { ctrlKey: true });
    expect(box('a')).toMatchObject({ x: 16, y: 16 });
    expect(isScreenDirty(doc())).toBe(false);
  });

  it('pans over a selected object without moving or deselecting it, including after cancellation', async () => {
    const container = await open(A);
    const canvas = canvasIn(container);
    const item = elementIn(container, 'a');
    const viewport = container.querySelector('.screen__viewport')!;
    click(item);
    key(canvas, 'h');
    pointer(item, 'pointerdown', 110, 120, { button: 0 });
    pointer(viewport, 'pointermove', 60, 80);
    expect([viewport.scrollLeft, viewport.scrollTop]).toEqual([50, 40]);
    pointer(viewport, 'pointercancel', 60, 80);
    pointer(viewport, 'pointermove', 0, 0);
    expect(viewport.scrollLeft).toBe(50);
    key(canvas, 'Escape');
    expect(viewport.hasAttribute('data-hand')).toBe(false);
    pointer(item, 'pointerdown', 100, 100, { button: 1 });
    pointer(viewport, 'pointermove', 80, 100);
    pointer(viewport, 'pointerup', 80, 100);
    expect(viewport.scrollLeft).toBe(70);
    expect(selected()).toEqual(['a']);
    expect(doc().past).toHaveLength(0);
  });

  it('accepts a toolbox drop once at the scaled, snapped position and ignores other drops', async () => {
    const container = await open();
    const canvas = canvasIn(container);
    key(canvas, '-');
    key(canvas, '-');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 100, 640, 360));
    const drop = (type: string, value: string) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData(type, value);
      act(() => {
        // happy-dom does not implement DragEvent's dataTransfer initializer.
        const event = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 282, clientY: 128 });
        canvas.dispatchEvent(Object.assign(event, { dataTransfer }));
      });
    };
    drop('text/plain', 'text');
    drop('application/x-mythos-hmi-element', 'unknown');
    expect(doc().past).toHaveLength(0);
    drop('application/x-mythos-hmi-element', 'text');
    expect(box(selected()[0]!)).toMatchObject({ x: 88, y: 40 });
    expect(doc().past).toHaveLength(1);
    key(canvas, 'z', { ctrlKey: true });
    expect(drawnIds()).toEqual([]);
  });
});
