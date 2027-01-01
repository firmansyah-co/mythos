// The inspector's Properties for an element selected on a screen being edited.

import { useState } from 'react';
import { Layers, Monitor, Trash2 } from 'lucide-react';
import { useController, useWorkbench } from './bridge';
import { elementKind } from './elementKinds';
import { viewOf } from './elementViews';
import { GRID, type KnownElement } from './screenModel';
import { useScreens } from './screens';

function NumberProperty({
  label,
  value,
  min,
  max,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? String(value);
  const trimmed = shown.trim();
  const parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : null;
  const error =
    text === null
      ? null
      : parsed === null
        ? 'Must be a whole number'
        : parsed < min || parsed > max
          ? `Must be between ${min} and ${max}`
          : null;

  return (
    <>
      <dt>{label}</dt>
      <dd>
        <input
          className="mono prop-input"
          inputMode="numeric"
          aria-label={label}
          aria-invalid={error !== null}
          value={shown}
          onChange={(event) => {
            const next = event.target.value;
            setText(next);
            const candidate = /^-?\d+$/.test(next.trim()) ? Number(next.trim()) : null;
            if (candidate !== null && candidate >= min && candidate <= max) onCommit(candidate);
          }}
          onBlur={() => setText(null)}
        />
        {error && (
          <span className="field__error" role="alert">
            {error}
          </span>
        )}
      </dd>
    </>
  );
}

export function ElementProperties({ screenId, elementId }: { screenId: string; elementId: string }) {
  const doc = useScreens((state) => state.screens.find((screen) => screen.id === screenId));
  const updateElement = useScreens((state) => state.updateElement);
  const removeElement = useScreens((state) => state.removeElement);
  const select = useWorkbench((state) => state.select);
  // Local tags are available while offline. The I/O field also lists live peer tags.
  const configured = useController((state) => state.configuredTags);

  const element = doc?.canvas.elements.find((candidate) => candidate.id === elementId);
  if (!doc || !element || element.type === 'unknown') {
    return <p className="inspector__empty muted">This element is no longer on the screen.</p>;
  }

  const update = (change: Partial<KnownElement>) => updateElement(screenId, elementId, change);
  const { Properties, icon: Icon } = viewOf(element);
  const label = elementKind(element.type)?.label ?? element.type;

  return (
    <div className="screen-properties" data-testid="element-properties">
      <div className="screen-properties__identity">
        <dl>
          <dt>Element</dt>
          <dd><Icon size={17} aria-hidden /> {label}</dd>
        </dl>
        <button type="button" className="btn btn--flat" onClick={() => {
          removeElement(screenId, elementId);
          select(null);
        }}>
          <Trash2 size={14} aria-hidden /> Remove element
        </button>
      </div>
      <dl className="screen-properties__fields">
        <Properties element={element} update={update} configuredTags={configured} />
      </dl>
      <dl className="screen-properties__geometry">
        <NumberProperty label="X" value={element.x} min={0} max={doc.canvas.width} onCommit={(x) => update({ x })} />
        <NumberProperty label="Y" value={element.y} min={0} max={doc.canvas.height} onCommit={(y) => update({ y })} />
        <NumberProperty label="Width" value={element.width} min={GRID} max={doc.canvas.width}
          onCommit={(width) => update({ width })} />
        <NumberProperty label="Height" value={element.height} min={GRID} max={doc.canvas.height}
          onCommit={(height) => update({ height })} />
      </dl>
    </div>
  );
}

/** A keyboard route to objects that may overlap or be off screen at the current zoom. */
export function ScreenContents({ screenId }: { screenId: string }) {
  const doc = useScreens(state => state.screens.find(screen => screen.id === screenId));
  const select = useWorkbench(state => state.select);
  if (!doc) return null;
  const elements = doc.canvas.elements.filter((el): el is KnownElement => el.type !== 'unknown');
  return (
    <div className="screen-contents">
      <div>
        <strong><Monitor size={16} aria-hidden /> {doc.name}</strong>
        <span className="muted">{doc.canvas.width} × {doc.canvas.height} px</span>
      </div>
      <div>
        <strong><Layers size={16} aria-hidden /> Screen elements ({elements.length})</strong>
        {elements.length ? (
          <select className="prop-input" aria-label="Select screen element" value="" onChange={event => {
            select({ kind: 'element', screenId, elementId: event.target.value });
          }}>
            <option value="" disabled>Find and select an element…</option>
            {elements.map((el, i) => {
              const name = el.type === 'text' ? el.text : el.type === 'io_field' ? el.label || el.tag : el.instance;
              return <option key={el.id} value={el.id}>{i + 1}. {elementKind(el.type)?.label} · {name || (el.type === 'text' ? 'Empty' : 'NOT BOUND')}</option>;
            })}
          </select>
        ) : <span className="muted">Use Insert or drag a tool onto the canvas.</span>}
      </div>
    </div>
  );
}
