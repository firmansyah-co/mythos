import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeCenter,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeCenter,
  ClipboardPaste,
  Copy,
  CopyPlus,
  Eye,
  Redo2,
  RotateCcw,
  Save,
  Scissors,
  Send,
  Trash2,
  Undo2,
} from 'lucide-react';
import { GRID, type Alignment, type Box, type KnownElement } from './screenModel';
import { anyScreenDirty, isScreenDirty, RELEASE_WORDS, releaseState, useScreens } from './screens';
import { editorId, useWorkbench } from './bridge';
import { ScreenCompiler } from './ScreenCompiler';
import { ElementBody } from './ScreenElements';


/** Edits one HMI screen: a canvas of elements, saved as a draft and released to operators. */
export function ScreenEditor({ screenId }: { screenId: string }) {
  const doc = useScreens((state) => state.screens.find((screen) => screen.id === screenId));
  const projectId = useScreens((state) => state.projectId);
  const phase = useScreens((state) => state.phase);
  const loadError = useScreens((state) => state.loadError);
  const released = useScreens((state) => state.released);
  const busy = useScreens((state) => state.busy);
  const error = useScreens((state) => state.error);
  const othersDirty = useScreens(anyScreenDirty);
  const save = useScreens((state) => state.save);
  const discard = useScreens((state) => state.discard);
  const release = useScreens((state) => state.release);
  const remove = useScreens((state) => state.remove);
  const clipboard = useScreens((state) => state.clipboard);
  const selection = useWorkbench((state) => state.selection);
  const select = useWorkbench((state) => state.select);
  const closeEditor = useWorkbench((state) => state.closeEditor);
  const startPreview = useWorkbench((state) => state.startPreview);

  const viewport = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const drag = useRef<Drag | null>(null);

  // An undo, a redo or a removal can take away a selected element. The selection then names
  // only what is still on the screen, and the inspector does not show an element that is gone.
  useEffect(() => {
    if (selection?.kind !== 'element' || selection.screenId !== screenId || !doc) return;
    const present = new Set(doc.canvas.elements.filter((e) => e.type !== 'unknown').map((e) => e.id));
    const ids = [selection.elementId, ...(selection.others ?? [])];
    const kept = ids.filter((id) => present.has(id));
    if (kept.length !== ids.length) select(selectionOf(screenId, kept));
  }, [doc, selection, screenId, select]);

  const canvasWidth = doc?.canvas.width;
  useEffect(() => {
    const element = viewport.current;
    if (!element || canvasWidth === undefined) return;
    const fit = () => {
      const available = element.clientWidth - 32;
      // Shrink to fit, never enlarge: one canvas unit is at most one pixel.
      setScale(available > 0 ? Math.min(1, available / canvasWidth) : 1);
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [canvasWidth]);

  if (phase === 'idle' || phase === 'loading') {
    return <p className="editor__loading muted">Reading the project's screens…</p>;
  }
  if (phase === 'unreadable') {
    return (
      <div className="notice notice--bad" role="alert" data-testid="screens-unreadable">
        <div>
          <h3>The screens could not be read</h3>
          <p>{loadError}</p>
        </div>
      </div>
    );
  }
  if (!doc) {
    return (
      <div className="notice">
        <div>
          <h3>This screen is no longer in the project</h3>
          <p>It was removed.</p>
        </div>
      </div>
    );
  }

  const dirty = isScreenDirty(doc);
  const state = releaseState(doc, released);
  const words = RELEASE_WORDS[state];
  const known = doc.canvas.elements.filter((element): element is KnownElement => element.type !== 'unknown');
  const present = new Set(known.map((element) => element.id));
  const selectedIds =
    selection?.kind === 'element' && selection.screenId === screenId
      ? [selection.elementId, ...(selection.others ?? [])].filter((id) => present.has(id))
      : [];
  const primaryId = selectedIds[0] ?? null;
  const selected = known.filter((element) => selectedIds.includes(element.id));
  const unknown = doc.canvas.elements.filter((element) => element.type === 'unknown');
  const editing = useScreens.getState();
  const choose = (ids: string[]) => select(selectionOf(screenId, ids));

  const startDrag = (event: ReactPointerEvent<HTMLElement>, next: Drag) => {
    event.currentTarget.setPointerCapture?.(event.pointerId);
    editing.beginGesture(screenId);
    drag.current = next;
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>, element: KnownElement) => {
    event.stopPropagation();
    const adding = event.shiftKey || event.ctrlKey || event.metaKey;
    let ids: string[];
    if (adding) {
      ids = selectedIds.includes(element.id)
        ? selectedIds.filter((id) => id !== element.id)
        : [...selectedIds, element.id];
      choose(ids);
      if (!ids.includes(element.id)) return;
    } else if (selectedIds.includes(element.id)) {
      // Pressed on a selected element: the whole selection moves. A press that does not move
      // selects this element alone when it is released.
      ids = selectedIds;
    } else {
      ids = [element.id];
      choose(ids);
    }
    startDrag(event, {
      kind: 'move',
      startX: event.clientX,
      startY: event.clientY,
      from: known.filter((candidate) => ids.includes(candidate.id)),
      pressed: adding || ids.length === 1 ? null : element.id,
      moved: false,
    });
  };
  // The handle captures the pointer; its moves and release bubble to the element's handlers.
  const onResizeDown = (event: ReactPointerEvent<HTMLSpanElement>, element: KnownElement) => {
    event.stopPropagation();
    startDrag(event, { kind: 'resize', startX: event.clientX, startY: event.clientY, from: [element], pressed: null, moved: false });
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const active = drag.current;
    if (!active) return;
    const dx = (event.clientX - active.startX) / scale;
    const dy = (event.clientY - active.startY) / scale;
    if (Math.abs(dx) >= GRID / 2 || Math.abs(dy) >= GRID / 2) active.moved = true;
    if (active.kind === 'move') {
      editing.moveElements(screenId, active.from, dx, dy);
    } else {
      const box = active.from[0]!;
      editing.resizeElement(screenId, box.id, box.width + dx, box.height + dy);
    }
  };
  const onPointerUp = () => {
    const active = drag.current;
    drag.current = null;
    editing.endGesture();
    if (active?.pressed && !active.moved) choose([active.pressed]);
  };

  const run = (action: Action) => {
    switch (action) {
      case 'undo':
        return editing.undo(screenId);
      case 'redo':
        return editing.redo(screenId);
      case 'duplicate':
        return choose(editing.duplicateElements(screenId, selectedIds));
      case 'copy':
        return void editing.copyElements(screenId, selectedIds);
      case 'cut':
        editing.cutElements(screenId, selectedIds);
        return choose([]);
      case 'paste': {
        const pasted = editing.pasteElements(screenId);
        return pasted.length ? choose(pasted) : undefined;
      }
      case 'delete':
        editing.removeElements(screenId, selectedIds);
        return choose([]);
      case 'distribute-horizontal':
        return editing.distributeElements(screenId, selectedIds, 'horizontal');
      case 'distribute-vertical':
        return editing.distributeElements(screenId, selectedIds, 'vertical');
      default:
        return editing.alignElements(screenId, selectedIds, action);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const command = event.ctrlKey || event.metaKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const act = (action: Action | (() => void)) => {
      event.preventDefault();
      if (typeof action === 'function') action();
      else run(action);
    };
    if (command && key === 'z') return act(event.shiftKey ? 'redo' : 'undo');
    if (command && key === 'y') return act('redo');
    if (command && key === 'a') return act(() => choose(known.map((element) => element.id)));
    if (command && key === 'v') return act('paste');
    if (key === 'Escape' && selectedIds.length) return act(() => choose([]));
    if (!selectedIds.length) return;
    if (command && key === 'c') return act('copy');
    if (command && key === 'x') return act('cut');
    if (command && key === 'd') return act('duplicate');
    if (key === 'Delete' || key === 'Backspace') return act('delete');
    const step = ARROWS[key];
    if (!step || command) return;
    if (event.shiftKey) return act(() => editing.resizeElements(screenId, selectedIds, step[0], step[1]));
    return act(() => editing.moveElements(screenId, selected, step[0], step[1]));
  };

  // A pointer press on a tool keeps the keyboard focus on the canvas, so the shortcuts keep
  // working after the tool is used. Keyboard users still reach every tool with Tab.
  const keepFocus = (event: ReactMouseEvent) => event.preventDefault();
  const tool = (action: Action, label: string, icon: ReactNode, enabled: boolean, shortcut?: string) => (
    <button
      type="button"
      className="icon-btn"
      aria-label={label}
      title={shortcut ? `${label} (${shortcut})` : label}
      disabled={!enabled || busy !== null}
      data-action={action}
      onMouseDown={keepFocus}
      onClick={() => run(action)}
    >
      {icon}
    </button>
  );
  const many = selectedIds.length >= 2;

  return (
    <div className="editor__column" data-testid="screen-editor">
      <div className="editor__tools editor__tools--screen">
        <button
          type="button"
          className="btn btn--primary"
          disabled={!dirty || busy !== null}
          onClick={() => void save(screenId)}
        >
          <Save size={13} aria-hidden /> {busy === 'saving' ? 'Saving…' : 'Save screen'}
        </button>
        <button type="button" className="btn" disabled={!dirty || busy !== null} onClick={() => discard(screenId)}>
          <RotateCcw size={13} aria-hidden /> Discard changes
        </button>
        <span className="toolbar__sep" aria-hidden />
        <button
          type="button"
          className="btn"
          data-testid="preview-screens"
          title="See the draft as operators would, with live values. Nothing can be written from it."
          onClick={() => startPreview(screenId)}
        >
          <Eye size={13} aria-hidden /> Preview
        </button>
        {projectId && <ScreenCompiler key={JSON.stringify([projectId, screenId])} project={projectId}
          screen={screenId} name={doc.name} dirty={dirty} released={state} busy={busy !== null} />}
        <button
          type="button"
          className="btn"
          disabled={othersDirty || busy !== null}
          title={
            othersDirty
              ? 'Save or discard the unsaved screens first: a release publishes what is saved'
              : 'Make the saved screens what operators see'
          }
          onClick={() => void release()}
        >
          <Send size={13} aria-hidden /> {busy === 'releasing' ? 'Releasing…' : 'Release screens'}
        </button>
        {dirty && (
          <span className="badge badge--warn" data-testid="screen-unsaved">
            UNSAVED CHANGES
          </span>
        )}
        <span className={`badge badge--${words.tone}`} data-testid="release-state">
          {words.label}
        </span>
        <span className="editor__tools-end">
          <button
            type="button"
            className="btn btn--flat"
            aria-label="Remove screen"
            title="Remove this screen from the project"
            data-testid="remove-screen"
            disabled={busy !== null}
            onClick={() => {
              if (!window.confirm(`Remove the screen “${doc.name}” from the project?`)) return;
              void remove(screenId).then((removed) => {
                if (removed) closeEditor(editorId('screen', screenId));
              });
            }}
          >
            <Trash2 size={15} aria-hidden />
          </button>
        </span>
      </div>

      <div className="editor__tools editor__tools--arrange" role="toolbar" aria-label="Arrange elements" data-testid="arrange-tools">
        {tool('undo', 'Undo', <Undo2 size={15} aria-hidden />, doc.past.length > 0, 'Ctrl+Z')}
        {tool('redo', 'Redo', <Redo2 size={15} aria-hidden />, doc.future.length > 0, 'Ctrl+Shift+Z')}
        <span className="toolbar__sep" aria-hidden />
        {tool('duplicate', 'Duplicate', <CopyPlus size={15} aria-hidden />, selectedIds.length > 0, 'Ctrl+D')}
        {tool('cut', 'Cut', <Scissors size={15} aria-hidden />, selectedIds.length > 0, 'Ctrl+X')}
        {tool('copy', 'Copy', <Copy size={15} aria-hidden />, selectedIds.length > 0, 'Ctrl+C')}
        {tool('paste', 'Paste', <ClipboardPaste size={15} aria-hidden />, clipboard !== null, 'Ctrl+V')}
        {tool('delete', 'Delete selected', <Trash2 size={15} aria-hidden />, selectedIds.length > 0, 'Delete')}
        <span className="toolbar__sep" aria-hidden />
        {tool('left', 'Align left edges', <AlignStartVertical size={15} aria-hidden />, many)}
        {tool('center', 'Align horizontal centres', <AlignCenterVertical size={15} aria-hidden />, many)}
        {tool('right', 'Align right edges', <AlignEndVertical size={15} aria-hidden />, many)}
        {tool('top', 'Align top edges', <AlignStartHorizontal size={15} aria-hidden />, many)}
        {tool('middle', 'Align vertical centres', <AlignCenterHorizontal size={15} aria-hidden />, many)}
        {tool('bottom', 'Align bottom edges', <AlignEndHorizontal size={15} aria-hidden />, many)}
        {tool('distribute-horizontal', 'Distribute horizontally', <AlignHorizontalDistributeCenter size={15} aria-hidden />, selectedIds.length >= 3)}
        {tool('distribute-vertical', 'Distribute vertically', <AlignVerticalDistributeCenter size={15} aria-hidden />, selectedIds.length >= 3)}
        <span className="editor__selection muted" role="status" data-testid="selection-count">
          {selectedIds.length === 0 ? 'Nothing selected' : `${selectedIds.length} selected`}
        </span>
      </div>

      {error && (
        <div className="notice notice--bad" role="alert" data-testid="screen-error">
          <div>
            <h3>That did not happen</h3>
            <p>{error}</p>
          </div>
        </div>
      )}

      {unknown.length > 0 && (
        <div className="notice notice--warn" data-testid="unknown-elements">
          <div>
            <h3>
              {unknown.length} element{unknown.length === 1 ? '' : 's'} on this screen cannot be shown
            </h3>
            <p>
              {unknown.length === 1 ? 'It was' : 'They were'} not made by this workbench (
              {[...new Set(unknown.map((element) => (element.type === 'unknown' ? element.declaredType : '')))].join(
                ', '
              )}
              ). {unknown.length === 1 ? 'It is' : 'They are'} kept as stored and saved back unchanged.
            </p>
          </div>
        </div>
      )}

      <div className="screen__viewport" ref={viewport} onPointerDown={() => select(null)}>
        <div
          className="screen__sizer"
          style={{ width: doc.canvas.width * scale, height: doc.canvas.height * scale }}
        >
          <div
            className="screen__canvas"
            role="application"
            aria-label={`Screen ${doc.name}`}
            tabIndex={0}
            data-testid="screen-canvas"
            style={{
              width: doc.canvas.width,
              height: doc.canvas.height,
              transform: `scale(${scale})`,
              backgroundSize: `${GRID * 2}px ${GRID * 2}px`,
            }}
            onKeyDown={onKeyDown}
          >
            {doc.canvas.elements.map((element) =>
              element.type === 'unknown' ? null : (
                <div
                  key={element.id}
                  className={`screen__element${selectedIds.includes(element.id) ? ' is-selected' : ''}${
                    element.id === primaryId && selectedIds.length > 1 ? ' is-primary' : ''
                  }`}
                  data-testid="screen-element"
                  data-element-id={element.id}
                  data-element-type={element.type}
                  data-selected={selectedIds.includes(element.id) || undefined}
                  style={{ left: element.x, top: element.y, width: element.width, height: element.height }}
                  onPointerDown={(event) => onPointerDown(event, element)}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={onPointerUp}
                >
                  <ElementBody element={element} />
                  {element.id === primaryId && selectedIds.length === 1 && (
                    <span
                      className="screen__resize"
                      data-testid="resize-handle"
                      aria-hidden
                      onPointerDown={(event) => onResizeDown(event, element)}
                    />
                  )}
                </div>
              )
            )}
          </div>
        </div>
      </div>
      <p className="editor__footnote muted">
        {doc.canvas.width} × {doc.canvas.height} · shown at {Math.round(scale * 100)} % · drag to move,
        Shift-click to select more, arrow keys to nudge, Shift+arrow keys to resize, Ctrl+Z to undo,
        Ctrl+D to duplicate, Ctrl+C, Ctrl+X and Ctrl+V to copy, cut and paste, Delete to remove
      </p>
    </div>
  );
}

type Action =
  | Alignment
  | 'undo'
  | 'redo'
  | 'duplicate'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'delete'
  | 'distribute-horizontal'
  | 'distribute-vertical';

interface Drag {
  kind: 'move' | 'resize';
  startX: number;
  startY: number;
  /** The elements as they were when the press began. */
  from: Box[];
  /** A selected element pressed without a modifier: it becomes the only selection if the press does not move. */
  pressed: string | null;
  moved: boolean;
}

const ARROWS: Record<string, [number, number] | undefined> = {
  ArrowLeft: [-GRID, 0],
  ArrowRight: [GRID, 0],
  ArrowUp: [0, -GRID],
  ArrowDown: [0, GRID],
};

/** The selection of `ids` on a screen, the first one shown in the inspector. */
function selectionOf(screenId: string, ids: string[]) {
  const [elementId, ...others] = ids;
  if (elementId === undefined) return null;
  return others.length
    ? { kind: 'element' as const, screenId, elementId, others }
    : { kind: 'element' as const, screenId, elementId };
}
