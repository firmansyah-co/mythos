// The open project's HMI screens: what the controller has stored, the engineer's draft of each,
// and what was last released to operators.

import { refusalText } from '@mythos/workbench-sdk';
import { create } from 'zustand';
import { api } from './bridge';
import { log } from './bridge';
import {
  GRID,
  align,
  cloneElements,
  distribute,
  moveGroup,
  newElement,
  parseCanvas,
  place,
  resizeBox,
  serializeCanvas,
  type Alignment,
  type Box,
  type KnownElement,
  type ScreenCanvas,
} from './screenModel';

export interface ScreenDoc {
  id: string;
  name: string;
  /** The draft being edited. */
  canvas: ScreenCanvas;
  /** The draft as the controller has it, serialized, to tell whether it has changed. */
  baseline: string;
  /** Earlier versions of the draft, oldest first, for Undo. Kept in this session only. */
  past: ScreenCanvas[];
  /** Versions taken back by Undo, the most recent last, for Redo. */
  future: ScreenCanvas[];
}

/** How many edits of one screen can be undone. */
export const HISTORY_LIMIT = 100;

export type ScreensPhase = 'idle' | 'loading' | 'ready' | 'unreadable';
export type ReleaseState = 'never' | 'current' | 'differs' | 'unknown';

/** What the editor and the preview call each release state, and its tone. */
export const RELEASE_WORDS: Record<ReleaseState, { label: string; tone: string }> = {
  never: { label: 'NOT RELEASED', tone: 'neutral' },
  current: { label: 'RELEASED', tone: 'good' },
  differs: { label: 'RELEASED VERSION DIFFERS', tone: 'warn' },
  unknown: { label: 'RELEASE STATE UNKNOWN', tone: 'neutral' },
};

export interface ScreensState {
  projectId: string | null;
  phase: ScreensPhase;
  loadError: string | null;
  screens: ScreenDoc[];
  /** Each released screen's canvas, serialized, by id. `null` when it could not be read. */
  released: Map<string, string> | null;
  /** The request in flight, if any. */
  busy: 'saving' | 'releasing' | 'creating' | 'removing' | null;
  /** Why the last request failed. */
  error: string | null;
  /**
   * Elements taken by Copy or Cut, as they were then, for Paste. It belongs to the open
   * project: another project's tags mean nothing here, so loading a project clears it.
   */
  clipboard: { elements: KnownElement[]; pastes: number } | null;

  load: (projectId: string) => Promise<void>;
  reset: () => void;
  create: (name: string) => Promise<string | null>;
  remove: (screenId: string) => Promise<boolean>;
  /** Place a new element of the kind named `type` (see `elementKinds`). */
  addElement: (screenId: string, type: string, position?: { x: number; y: number }) => string | null;
  updateElement: (screenId: string, elementId: string, change: Partial<KnownElement>) => void;
  removeElement: (screenId: string, elementId: string) => void;
  /** Take back the screen's last edit. */
  undo: (screenId: string) => void;
  /** Make again the edit Undo last took back. */
  redo: (screenId: string) => void;
  /**
   * Start a pointer gesture on a screen. Every edit until `endGesture` is one step of the
   * history, so a drag is undone at once and not one pixel at a time.
   */
  beginGesture: (screenId: string) => void;
  endGesture: () => void;
  /** Place `from` (the elements as they were when the move began) offset by `dx`, `dy`. */
  moveElements: (screenId: string, from: readonly Box[], dx: number, dy: number) => void;
  /** Make one element `width` × `height`, its top left corner fixed. */
  resizeElement: (screenId: string, elementId: string, width: number, height: number) => void;
  /** Grow or shrink each element by `dw`, `dh`, its top left corner fixed. */
  resizeElements: (screenId: string, ids: readonly string[], dw: number, dh: number) => void;
  removeElements: (screenId: string, ids: readonly string[]) => void;
  /** Copies of the elements beside the originals. Answers the copies' ids. */
  duplicateElements: (screenId: string, ids: readonly string[]) => string[];
  /** Put the elements on the clipboard. Answers how many were taken. */
  copyElements: (screenId: string, ids: readonly string[]) => number;
  /** Copy the elements, then remove them. Answers how many were taken. */
  cutElements: (screenId: string, ids: readonly string[]) => number;
  /** Place the clipboard's elements on the screen. Answers the new elements' ids. */
  pasteElements: (screenId: string) => string[];
  alignElements: (screenId: string, ids: readonly string[], how: Alignment) => void;
  distributeElements: (screenId: string, ids: readonly string[], axis: 'horizontal' | 'vertical') => void;
  discard: (screenId: string) => void;
  save: (screenId: string) => Promise<boolean>;
  release: () => Promise<boolean>;
}

/**
 * A value as text with every object's keys in one fixed order.
 *
 * Two canvases are compared by content. The controller stores JSON objects with their keys
 * sorted, so the same canvas comes back in a different key order than it was sent in, and a
 * plain `JSON.stringify` comparison would call an identical screen different.
 */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        )
      : inner
  );
}

const fingerprint = (canvas: ScreenCanvas) => canonical(serializeCanvas(canvas));

export function isScreenDirty(doc: ScreenDoc): boolean {
  return fingerprint(doc.canvas) !== doc.baseline;
}

export function anyScreenDirty(state: Pick<ScreensState, 'screens'>): boolean {
  return state.screens.some(isScreenDirty);
}

/**
 * How a screen's saved draft compares with what operators have.
 *
 * Compared against the saved draft, not the one being edited: a release publishes what is
 * saved, so unsaved edits are not part of the answer.
 */
export function releaseState(doc: ScreenDoc, released: Map<string, string> | null): ReleaseState {
  if (released === null) return 'unknown';
  const live = released.get(doc.id);
  if (live === undefined) return 'never';
  return live === doc.baseline ? 'current' : 'differs';
}

const EMPTY = {
  projectId: null,
  phase: 'idle' as ScreensPhase,
  loadError: null,
  screens: [] as ScreenDoc[],
  released: null as Map<string, string> | null,
  busy: null,
  error: null,
  clipboard: null as ScreensState['clipboard'],
};

/** A stored canvas in the form this workbench saves it, so that an unedited screen is clean. */
const normalized = (raw: unknown) => fingerprint(parseCanvas(raw));

export const useScreens = create<ScreensState>((set, get) => {
  // The gesture in progress, if any, and whether it has changed the screen yet. A click with
  // no movement leaves no step in the history.
  let gesture: { screenId: string; recorded: boolean } | null = null;

  /** Every change of a draft goes through here, and becomes one step of its history. */
  const edit = (screenId: string, change: (canvas: ScreenCanvas) => ScreenCanvas) =>
    set((state) => ({
      screens: state.screens.map((doc) => {
        if (doc.id !== screenId) return doc;
        const canvas = change(doc.canvas);
        // An edit that changes nothing, such as a nudge against the canvas edge, is no step.
        if (canvas === doc.canvas || fingerprint(canvas) === fingerprint(doc.canvas)) return doc;
        const open = gesture?.screenId === screenId ? gesture : null;
        const past = open?.recorded ? doc.past : [...doc.past, doc.canvas].slice(-HISTORY_LIMIT);
        if (open) open.recorded = true;
        return { ...doc, canvas, past, future: [] };
      }),
    }));

  const elementsOf = (screenId: string, ids: readonly string[]): KnownElement[] => {
    const doc = get().screens.find((candidate) => candidate.id === screenId);
    if (!doc) return [];
    const wanted = new Set(ids);
    return doc.canvas.elements.filter(
      (element): element is KnownElement => element.type !== 'unknown' && wanted.has(element.id)
    );
  };

  /** Put changed copies of some elements back in their places in the stacking order. */
  const replace = (canvas: ScreenCanvas, changed: readonly KnownElement[]): ScreenCanvas => {
    const byId = new Map(changed.map((element) => [element.id, element]));
    return { ...canvas, elements: canvas.elements.map((element) => byId.get(element.id) ?? element) };
  };

  const insert = (screenId: string, make: (canvas: ScreenCanvas) => KnownElement[]): string[] => {
    let ids: string[] = [];
    edit(screenId, (canvas) => {
      const added = make(canvas);
      ids = added.map((element) => element.id);
      return added.length ? { ...canvas, elements: [...canvas.elements, ...added] } : canvas;
    });
    return ids;
  };

  return {
    ...EMPTY,

    load: async (projectId) => {
      set({ ...EMPTY, projectId, phase: 'loading' });
      try {
        const [draft, active] = await Promise.all([
          api.listScreens(projectId, 'draft'),
          // What is released is a separate question from what is drafted. If it cannot be read,
          // the drafts are still shown and the release state is reported as unknown.
          api.listScreens(projectId, 'active').catch(() => null),
        ]);
        if (get().projectId !== projectId) return;
        set({
          phase: 'ready',
          screens: draft.map((screen) => {
            const canvas = parseCanvas(screen.canvasData);
            return { id: screen.id, name: screen.name, canvas, baseline: fingerprint(canvas), past: [], future: [] };
          }),
          released: active && new Map(active.map((s) => [s.id, normalized(s.canvasData)])),
        });
      } catch (cause) {
        if (get().projectId !== projectId) return;
        set({ phase: 'unreadable', loadError: refusalText(cause) });
      }
    },

    reset: () => set({ ...EMPTY }),

    create: async (name) => {
      const { projectId } = get();
      if (projectId === null) return null;
      set({ busy: 'creating', error: null });
      try {
        const screen = await api.createScreen(projectId, name);
        if (get().projectId !== projectId) return null;
        const canvas = parseCanvas(screen.canvasData);
        set((state) => ({
          busy: null,
          screens: [
            ...state.screens,
            { id: screen.id, name: screen.name, canvas, baseline: fingerprint(canvas), past: [], future: [] },
          ],
        }));
        log.info(`Screen “${screen.name}” created.`);
        return screen.id;
      } catch (cause) {
        set({ busy: null, error: refusalText(cause) });
        log.error(`Creating the screen failed: ${refusalText(cause)}`);
        return null;
      }
    },

    remove: async (screenId) => {
      const { projectId, screens } = get();
      const doc = screens.find((candidate) => candidate.id === screenId);
      if (projectId === null || !doc) return false;
      set({ busy: 'removing', error: null });
      try {
        await api.deleteScreen(projectId, screenId);
        if (get().projectId !== projectId) return false;
        set((state) => ({
          busy: null,
          screens: state.screens.filter((candidate) => candidate.id !== screenId),
        }));
        log.info(`Screen “${doc.name}” removed from the draft. It stays released until the next release.`);
        return true;
      } catch (cause) {
        set({ busy: null, error: refusalText(cause) });
        log.error(`Removing the screen failed: ${refusalText(cause)}`);
        return false;
      }
    },

    addElement: (screenId, type, position) => {
      const doc = get().screens.find((candidate) => candidate.id === screenId);
      if (!doc) return null;
      const element = newElement(doc.canvas, type, position);
      if (!element) return null;
      edit(screenId, (canvas) => ({ ...canvas, elements: [...canvas.elements, element] }));
      return element.id;
    },

    updateElement: (screenId, elementId, change) =>
      edit(screenId, (canvas) => ({
        ...canvas,
        elements: canvas.elements.map((element) =>
          element.id === elementId && element.type !== 'unknown'
            ? place({ ...element, ...change } as KnownElement, canvas)
            : element
        ),
      })),

    removeElement: (screenId, elementId) =>
      edit(screenId, (canvas) => ({
        ...canvas,
        elements: canvas.elements.filter((element) => element.id !== elementId),
      })),

    undo: (screenId) => {
      gesture = null;
      set((state) => ({
        screens: state.screens.map((doc) =>
          doc.id === screenId && doc.past.length > 0
            ? {
                ...doc,
                canvas: doc.past[doc.past.length - 1]!,
                past: doc.past.slice(0, -1),
                future: [...doc.future, doc.canvas].slice(-HISTORY_LIMIT),
              }
            : doc
        ),
      }));
    },

    redo: (screenId) => {
      gesture = null;
      set((state) => ({
        screens: state.screens.map((doc) =>
          doc.id === screenId && doc.future.length > 0
            ? {
                ...doc,
                canvas: doc.future[doc.future.length - 1]!,
                past: [...doc.past, doc.canvas].slice(-HISTORY_LIMIT),
                future: doc.future.slice(0, -1),
              }
            : doc
        ),
      }));
    },

    beginGesture: (screenId) => {
      gesture = { screenId, recorded: false };
    },

    endGesture: () => {
      gesture = null;
    },

    moveElements: (screenId, from, dx, dy) =>
      edit(screenId, (canvas) => {
        const moved = new Map(moveGroup(from, dx, dy, canvas).map((box) => [box.id, box]));
        return {
          ...canvas,
          elements: canvas.elements.map((element) => {
            const to = element.type === 'unknown' ? undefined : moved.get(element.id);
            return to && element.type !== 'unknown' ? place({ ...element, x: to.x, y: to.y }, canvas) : element;
          }),
        };
      }),

    resizeElement: (screenId, elementId, width, height) =>
      edit(screenId, (canvas) =>
        replace(
          canvas,
          canvas.elements
            .filter((element): element is KnownElement => element.type !== 'unknown' && element.id === elementId)
            .map((element) => resizeBox(element, width, height, canvas))
        )
      ),

    resizeElements: (screenId, ids, dw, dh) =>
      edit(screenId, (canvas) =>
        replace(
          canvas,
          elementsOf(screenId, ids).map((element) =>
            resizeBox(element, element.width + dw, element.height + dh, canvas)
          )
        )
      ),

    removeElements: (screenId, ids) => {
      const gone = new Set(ids);
      edit(screenId, (canvas) => ({
        ...canvas,
        elements: canvas.elements.filter((element) => element.type === 'unknown' || !gone.has(element.id)),
      }));
    },

    duplicateElements: (screenId, ids) =>
      insert(screenId, (canvas) => cloneElements(canvas, elementsOf(screenId, ids), GRID * 2)),

    copyElements: (screenId, ids) => {
      const elements = elementsOf(screenId, ids);
      if (elements.length) set({ clipboard: { elements, pastes: 0 } });
      return elements.length;
    },

    cutElements: (screenId, ids) => {
      const taken = get().copyElements(screenId, ids);
      if (taken) get().removeElements(screenId, ids);
      return taken;
    },

    pasteElements: (screenId) => {
      const clipboard = get().clipboard;
      if (!clipboard) return [];
      const pastes = clipboard.pastes + 1;
      const ids = insert(screenId, (canvas) => cloneElements(canvas, clipboard.elements, GRID * 2 * pastes));
      if (ids.length) set({ clipboard: { ...clipboard, pastes } });
      return ids;
    },

    alignElements: (screenId, ids, how) =>
      edit(screenId, (canvas) => replace(canvas, align(elementsOf(screenId, ids), how, canvas))),

    distributeElements: (screenId, ids, axis) =>
      edit(screenId, (canvas) => replace(canvas, distribute(elementsOf(screenId, ids), axis, canvas))),

    // Undoable, like every other change of the draft: a discard pressed by mistake can be
    // taken back.
    discard: (screenId) => {
      const doc = get().screens.find((candidate) => candidate.id === screenId);
      if (doc) edit(screenId, () => parseCanvas(JSON.parse(doc.baseline)));
    },

    save: async (screenId) => {
      const { projectId, screens } = get();
      const doc = screens.find((candidate) => candidate.id === screenId);
      if (projectId === null || !doc) return false;
      const stored = serializeCanvas(doc.canvas);
      set({ busy: 'saving', error: null });
      try {
        await api.saveScreenDraft(projectId, screenId, stored);
        if (get().projectId !== projectId) return false;
        set((state) => ({
          busy: null,
          screens: state.screens.map((candidate) =>
            candidate.id === screenId ? { ...candidate, baseline: canonical(stored) } : candidate
          ),
        }));
        log.info(`Screen “${doc.name}” saved. It is not released until the screens are released.`);
        return true;
      } catch (cause) {
        set({ busy: null, error: refusalText(cause) });
        log.error(`Saving screen “${doc.name}” failed: ${refusalText(cause)}`);
        return false;
      }
    },

    release: async () => {
      const { projectId, screens } = get();
      if (projectId === null) return false;
      // A release publishes what the controller has saved. With unsaved edits on screen, what
      // would be released is not what the engineer is looking at.
      if (screens.some(isScreenDirty)) {
        set({ error: 'Save or discard the unsaved screens before releasing.' });
        return false;
      }
      set({ busy: 'releasing', error: null });
      try {
        const released = await api.releaseScreens(projectId);
        if (get().projectId !== projectId) return false;
        set({
          busy: null,
          released: new Map(Object.entries(released).map(([id, canvas]) => [id, normalized(canvas)])),
        });
        log.info(`${Object.keys(released).length} screen(s) released.`);
        return true;
      } catch (cause) {
        set({ busy: null, error: refusalText(cause) });
        log.error(`Releasing the screens failed: ${refusalText(cause)}`);
        return false;
      }
    },
  };
});
