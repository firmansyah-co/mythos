// What an HMI screen is made of, and the conversion to and from what the controller stores.
//
// The stored canvas is an object with a `components` array. The kinds of component this
// workbench knows are listed in `elementKinds`. Anything else in the array — a component written by another tool, or by an earlier
// workbench — is carried through untouched: it is neither dropped nor reinterpreted, and the
// editor says that it is there.

import { elementKind } from './elementKinds';

export const DEFAULT_CANVAS_WIDTH = 1280;
export const DEFAULT_CANVAS_HEIGHT = 720;
export const GRID = 8;

export interface Box {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextElement extends Box {
  type: 'text';
  text: string;
}

/** Shows one tag's value. `tag` is empty until the engineer binds it. */
export interface IoFieldElement extends Box {
  type: 'io_field';
  tag: string;
  label: string;
  unit: string;
}

/** The views of a faceplate that a screen places. */
export type PlacedView = 'SUMMARY_CARD' | 'PID_SYMBOL';

/** An instance from the faceplate library, drawn as one view of the version it draws. */
export interface FaceplateElement extends Box {
  type: 'faceplate';
  /** The instance's id. Empty until the engineer chooses one. */
  instance: string;
  view: PlacedView;
}

/** A stored component this workbench cannot draw. `raw` is exactly what was stored. */
export interface UnknownElement {
  type: 'unknown';
  id: string;
  raw: unknown;
  /** What the component says it is, for the editor to name it. */
  declaredType: string;
}

export type KnownElement = TextElement | IoFieldElement | FaceplateElement;
export type ScreenElement = KnownElement | UnknownElement;

export interface ScreenCanvas {
  width: number;
  height: number;
  elements: ScreenElement[];
  /** Every other top-level key of the stored canvas, kept as stored. */
  extra: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function box(raw: Record<string, unknown>): Box | null {
  const { id, x, y, width, height } = raw;
  if (typeof id !== 'string' || id === '') return null;
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { id, x, y, width, height };
}

let unknownSeq = 1;

function parseElement(raw: unknown): ScreenElement {
  if (isRecord(raw)) {
    const geometry = box(raw);
    const kind = elementKind(raw.type);
    const element = geometry && kind ? kind.parse(raw, geometry) : null;
    if (element) return element;
  }
  // Not one of ours, or one of ours with a field missing. Either way it is not drawn from a
  // guess: it is kept as it is.
  const declaredType = isRecord(raw) && typeof raw.type === 'string' ? raw.type : 'untyped';
  const id = isRecord(raw) && typeof raw.id === 'string' && raw.id !== '' ? raw.id : `unknown-${unknownSeq++}`;
  return { type: 'unknown', id, raw, declaredType };
}

/** Read a stored canvas. A value that is not a canvas at all reads as an empty one. */
export function parseCanvas(raw: unknown): ScreenCanvas {
  const record = isRecord(raw) ? raw : {};
  const { components, width, height, ...extra } = record;
  return {
    // A canvas that does not state its size gets the standard one, which is then saved with it.
    width: finite(width) && width > 0 ? width : DEFAULT_CANVAS_WIDTH,
    height: finite(height) && height > 0 ? height : DEFAULT_CANVAS_HEIGHT,
    elements: Array.isArray(components) ? components.map(parseElement) : [],
    extra,
  };
}

/** The canvas as it is stored. */
export function serializeCanvas(canvas: ScreenCanvas): Record<string, unknown> {
  return {
    ...canvas.extra,
    width: canvas.width,
    height: canvas.height,
    components: canvas.elements.map((element) => (element.type === 'unknown' ? element.raw : element)),
  };
}

const snap = (value: number) => Math.round(value / GRID) * GRID;

/** Keep a box on the grid and inside the canvas. */
export function place<T extends Box>(element: T, canvas: Pick<ScreenCanvas, 'width' | 'height'>): T {
  const width = Math.max(GRID, Math.min(snap(element.width), canvas.width));
  const height = Math.max(GRID, Math.min(snap(element.height), canvas.height));
  return {
    ...element,
    width,
    height,
    x: Math.max(0, Math.min(snap(element.x), canvas.width - width)),
    y: Math.max(0, Math.min(snap(element.y), canvas.height - height)),
  };
}

/** The smallest box that holds every one of `boxes`, or `null` for none. */
export function bounds(boxes: readonly Box[]): { left: number; top: number; right: number; bottom: number } | null {
  if (boxes.length === 0) return null;
  return {
    left: Math.min(...boxes.map((b) => b.x)),
    top: Math.min(...boxes.map((b) => b.y)),
    right: Math.max(...boxes.map((b) => b.x + b.width)),
    bottom: Math.max(...boxes.map((b) => b.y + b.height)),
  };
}

/**
 * Move several elements by one offset, as a group.
 *
 * The offset is snapped to the grid and limited so that the whole group stays on the canvas.
 * At an edge the group stops: it is never squeezed, and the elements keep their spacing.
 */
export function moveGroup<T extends Box>(
  elements: readonly T[],
  dx: number,
  dy: number,
  canvas: Pick<ScreenCanvas, 'width' | 'height'>
): T[] {
  const around = bounds(elements);
  if (!around) return [];
  const clamp = (offset: number, low: number, high: number) => Math.max(low, Math.min(snap(offset), high));
  const x = clamp(dx, -around.left, canvas.width - around.right);
  const y = clamp(dy, -around.top, canvas.height - around.bottom);
  return elements.map((element) => place({ ...element, x: element.x + x, y: element.y + y }, canvas));
}

/**
 * Change one element's size from its top left corner, which stays where it is.
 *
 * The size is snapped to the grid, at least one grid step, and no larger than the room between
 * the corner and the canvas edge. `place` alone would move the element to make room instead.
 */
export function resizeBox<T extends Box>(
  element: T,
  width: number,
  height: number,
  canvas: Pick<ScreenCanvas, 'width' | 'height'>
): T {
  const fit = (size: number, room: number) => Math.max(GRID, Math.min(snap(size), Math.max(GRID, room)));
  return place(
    { ...element, width: fit(width, canvas.width - element.x), height: fit(height, canvas.height - element.y) },
    canvas
  );
}

export type Alignment = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';

/** Line elements up on one edge or centre of the box around them. Fewer than two stay put. */
export function align<T extends Box>(
  elements: readonly T[],
  how: Alignment,
  canvas: Pick<ScreenCanvas, 'width' | 'height'>
): T[] {
  const around = bounds(elements);
  if (!around || elements.length < 2) return [...elements];
  return elements.map((element) => {
    const x =
      how === 'left'
        ? around.left
        : how === 'right'
          ? around.right - element.width
          : how === 'center'
            ? (around.left + around.right - element.width) / 2
            : element.x;
    const y =
      how === 'top'
        ? around.top
        : how === 'bottom'
          ? around.bottom - element.height
          : how === 'middle'
            ? (around.top + around.bottom - element.height) / 2
            : element.y;
    return place({ ...element, x, y }, canvas);
  });
}

/**
 * Space elements evenly along one axis: the first and the last stay where they are and the
 * gaps between neighbours become equal, to the grid. Fewer than three stay put.
 */
export function distribute<T extends Box>(
  elements: readonly T[],
  axis: 'horizontal' | 'vertical',
  canvas: Pick<ScreenCanvas, 'width' | 'height'>
): T[] {
  if (elements.length < 3) return [...elements];
  const start = (b: Box) => (axis === 'horizontal' ? b.x : b.y);
  const size = (b: Box) => (axis === 'horizontal' ? b.width : b.height);
  const order = [...elements].sort((a, b) => start(a) - start(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const first = order[0]!;
  const last = order[order.length - 1]!;
  const used = order.reduce((sum, element) => sum + size(element), 0);
  const gap = (start(last) + size(last) - start(first) - used) / (order.length - 1);
  const moved = new Map<string, T>();
  let cursor = start(first);
  for (const element of order) {
    const at = element === first ? start(first) : element === last ? start(last) : cursor;
    moved.set(element.id, place(axis === 'horizontal' ? { ...element, x: at } : { ...element, y: at }, canvas));
    cursor = at + size(element) + gap;
  }
  return elements.map((element) => moved.get(element.id)!);
}

/**
 * Copies of `elements` for `canvas`: each gets an id that no element of the canvas has, and the
 * group is offset from the originals so that a copy is never drawn exactly over its source.
 */
export function cloneElements<T extends KnownElement>(
  canvas: ScreenCanvas,
  elements: readonly T[],
  offset: number
): T[] {
  const taken: ScreenElement[] = [...canvas.elements];
  const copies = elements.map((element) => {
    const copy = { ...element, id: newId(taken) };
    taken.push(copy);
    return copy;
  });
  const forward = moveGroup(copies, offset, offset, canvas);
  const stuck = forward.every((copy, i) => copy.x === elements[i]!.x && copy.y === elements[i]!.y);
  return stuck ? moveGroup(copies, -offset, -offset, canvas) : forward;
}

let elementSeq = 1;

function newId(existing: ScreenElement[]): string {
  const taken = new Set(existing.map((element) => element.id));
  let id: string;
  do {
    id = `el-${Date.now().toString(36)}-${elementSeq++}`;
  } while (taken.has(id));
  return id;
}

/** Where a new element goes: stepped down the canvas so new ones do not stack exactly. */
function slot(existing: ScreenElement[]): { x: number; y: number } {
  const step = existing.length % 12;
  return { x: 40 + step * 24, y: 40 + step * 24 };
}

/** A new element of the kind named `type`, or `null` when there is no such kind. */
export function newElement(canvas: ScreenCanvas, type: string, position?: { x: number; y: number }): KnownElement | null {
  const kind = elementKind(type);
  if (!kind) return null;
  const box = { id: newId(canvas.elements), ...(position ?? slot(canvas.elements)), width: kind.width, height: kind.height };
  return place(kind.create(box), canvas);
}

export function newTextElement(canvas: ScreenCanvas): TextElement {
  return newElement(canvas, 'text') as TextElement;
}

export function newIoField(canvas: ScreenCanvas): IoFieldElement {
  return newElement(canvas, 'io_field') as IoFieldElement;
}
