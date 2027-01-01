import { useId, useRef } from 'react';
import { Grid2x2, Hand, Keyboard, Maximize, Minus, MousePointer2, Plus, Scan, X } from 'lucide-react';
import type { CanvasView } from './useCanvasView';
import { GRID, type ScreenCanvas } from './screenModel';
import { ELEMENT_KINDS } from './elementKinds';
import { insertElement } from './Toolbox';

export function PointerTools({ view, screenId }: { view: CanvasView; screenId: string }) {
  const tool = (hand: boolean) => {
    view.setHand(hand);
    view.paper.current?.focus({ preventScroll: true });
  };
  return <>
    <div className="canvas-modes" role="group" aria-label="Pointer tool">
      <button className="icon-btn" type="button" aria-label="Select and move" title="Select and move (V)"
        aria-pressed={!view.hand} onClick={() => tool(false)}><MousePointer2 size={16} aria-hidden /></button>
      <button className="icon-btn" type="button" aria-label="Pan canvas" title="Pan canvas (H) or drag with the middle button"
        aria-pressed={view.hand} onClick={() => tool(true)}><Hand size={16} aria-hidden /></button>
    </div>
    <label className="canvas-insert">
      <Plus size={15} aria-hidden /> Insert
      <select aria-label="Insert element" value="" onChange={e => {
        insertElement(screenId, e.target.value);
        tool(false);
      }}>
        <option disabled value="">Insert element</option>
        {ELEMENT_KINDS.map(kind => <option key={kind.type} value={kind.type}>{kind.label}</option>)}
      </select>
    </label>
  </>;
}

const shortcuts = [
  ['Select and move', 'V'], ['Pan the canvas', 'H or middle drag'], ['Fit canvas', '0'], ['Actual size', '1'],
  ['Zoom in / out', '+ / −'], ['Extend selection', 'Shift + click'], ['Select all', 'Ctrl + A'],
  ['Return to Select or clear selection', 'Esc'], ['Move by one grid step', 'Arrow keys'],
  ['Resize', 'Shift + arrows'], ['Undo / redo', 'Ctrl + Z / Ctrl + Y'], ['Duplicate', 'Ctrl + D'],
  ['Copy / cut / paste', 'Ctrl + C / X / V'], ['Remove selection', 'Delete'],
];

function Shortcuts() {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button type="button" className="icon-btn" aria-label="Canvas shortcuts" title="Canvas shortcuts"
      aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}><Keyboard size={16} aria-hidden /></button>
    <dialog className="dialog canvas-keys" aria-labelledby={title} ref={dialog}>
      <header>
        <h2 id={title}>Canvas shortcuts</h2>
        <button type="button" className="icon-btn" aria-label="Close shortcuts" onClick={() => dialog.current?.close()}>
          <X size={16} aria-hidden />
        </button>
      </header>
      <p className="muted">With focus on the canvas. On macOS, use ⌘ in place of Ctrl.</p>
      <dl>{shortcuts.map(([action, keys]) => <div key={action}><dt>{action}</dt><dd><kbd>{keys}</kbd></dd></div>)}</dl>
    </dialog>
  </>;
}

export function CanvasFooter({ view, canvas }: { view: CanvasView; canvas: ScreenCanvas }) {
  const percent = view.scale < 0.01 ? '<1' : Math.round(view.scale * 100);
  return <div className="canvas-footer">
    <span className="canvas-size"><Scan size={14} aria-hidden /> {canvas.width} × {canvas.height} px</span>
    <button type="button" className="btn btn--flat" title="Toggle grid dots. Snapping stays on."
      aria-label={`Show grid · ${GRID} px`} aria-pressed={view.grid} onClick={() => view.setGrid(!view.grid)}>
      <Grid2x2 size={14} aria-hidden /> <span>Grid · {GRID} px</span>
    </button>
    <div className="canvas-zoom" role="group" aria-label="Canvas zoom">
      <button className="icon-btn" type="button" title="Zoom out (−)" aria-label="Zoom out"
        disabled={!view.zoomOut} onClick={view.zoomOut}><Minus size={15} aria-hidden /></button>
      <button type="button" className="btn btn--flat mono" title="Actual size (1)" aria-label={`Actual size, currently ${percent}%`}
        onClick={view.actual}>{percent}%</button>
      <button className="icon-btn" type="button" title="Zoom in (+)" aria-label="Zoom in"
        disabled={!view.zoomIn} onClick={view.zoomIn}><Plus size={15} aria-hidden /></button>
    </div>
    <button type="button" className="btn btn--flat" aria-pressed={view.fitting} title="Fit canvas (0)" aria-label="Fit canvas"
      onClick={view.fit}><Maximize size={14} aria-hidden /> Fit</button>
    <Shortcuts />
  </div>;
}
