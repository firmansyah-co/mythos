import { GripVertical, Plus } from 'lucide-react';
import { useWorkbench } from './bridge';
import { ELEMENT_KINDS } from './elementKinds';
import { ELEMENT_VIEWS } from './elementViews';
import { useScreens } from './screens';

export const TOOL_FORMAT = 'application/x-mythos-hmi-element';

export function insertElement(screenId: string, type: string, position?: { x: number; y: number }) {
  const elementId = useScreens.getState().addElement(screenId, type, position);
  if (elementId) useWorkbench.getState().select({ kind: 'element', screenId, elementId });
}

/** Click or use the keyboard for default placement. Drag for precise placement. */
export function Toolbox({ screenId }: { screenId: string }) {
  return (
    <div data-testid="toolbox" className="toolbox">
      {ELEMENT_KINDS.map((kind) => {
        const Icon = ELEMENT_VIEWS[kind.type].icon;
        return (
          <button key={kind.type} type="button" className="toolbox__item"
            title={`Add ${kind.label} or drag onto the canvas`}
            draggable onDragStart={(event) => {
              event.dataTransfer.setData(TOOL_FORMAT, kind.type);
              event.dataTransfer.effectAllowed = 'copy';
            }}
            onClick={() => insertElement(screenId, kind.type)}>
            <GripVertical size={14} aria-hidden />
            <Icon size={18} aria-hidden />
            <span>
              <strong>{kind.label}</strong>
              <small>{kind.summary}</small>
            </span>
            <Plus size={14} aria-hidden />
          </button>
        );
      })}
    </div>
  );
}
