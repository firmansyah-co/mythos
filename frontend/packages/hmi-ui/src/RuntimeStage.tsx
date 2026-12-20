// What the operator runtime and the draft preview draw alike: the link in the runtime's words,
// what stands between the screen and a current value, and the screen itself, scaled to fit.
//
// Neither the screens nor the permission to act come from here. The runtime passes the released
// screens and wraps them in its write path. The preview passes the draft and wraps nothing.

import { useEffect, useRef, useState, type RefObject } from 'react';
import { useRuntimeScope } from './scope';
import type { ScreenCanvas } from './screenModel';
import { ElementBody } from './ScreenElements';

export const STREAM_WORDS = {
  IDLE: { label: 'OFFLINE — VALUES ARE NOT BEING READ', tone: 'neutral' },
  CONNECTING: { label: 'CONNECTING…', tone: 'warn' },
  OPEN: { label: 'ONLINE', tone: 'online' },
  CLOSED: { label: 'CONNECTION LOST — VALUES ARE NOT CURRENT', tone: 'bad' },
} as const;

/**
 * The scale at which a `width` × `height` canvas fills the stage the returned ref is put on,
 * larger or smaller than drawn, kept as the stage is resized.
 */
export function useFitScale(
  width: number | undefined,
  height: number | undefined
): [RefObject<HTMLElement | null>, number] {
  const stage = useRef<HTMLElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const element = stage.current;
    if (!element || width === undefined || height === undefined) return;
    const fit = () => {
      const availableWidth = element.clientWidth - 24;
      const availableHeight = element.clientHeight - 24;
      setScale(
        availableWidth > 0 && availableHeight > 0
          ? Math.min(availableWidth / width, availableHeight / height)
          : 1
      );
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [width, height]);
  return [stage, scale];
}

/** The controller cannot be reached, or runs another project or none: no value is current. */
export function ScopeAlerts() {
  const scope = useRuntimeScope();
  return (
    <>
      {scope.kind === 'unreachable' && (
        <div className="rt__alert rt__alert--bad" role="alert" data-testid="runtime-unreachable">
          The controller cannot be reached. Nothing on this screen is current. ({scope.error})
        </div>
      )}
      {scope.kind === 'not-active' && (
        <div className="rt__alert rt__alert--warn" role="alert" data-testid="runtime-not-active">
          {scope.activeProjectId
            ? `The controller is running “${scope.activeProjectId}”, not this project. No values are shown.`
            : 'The controller is running no project. No values are shown.'}
        </div>
      )}
    </>
  );
}

/** Says how many elements of the screen cannot be drawn, when any cannot. */
export function IncompleteAlert({ canvas }: { canvas: ScreenCanvas | undefined }) {
  const unknown = canvas?.elements.filter((element) => element.type === 'unknown').length ?? 0;
  if (unknown === 0) return null;
  return (
    <div className="rt__alert rt__alert--warn" role="alert" data-testid="runtime-incomplete">
      This screen is incomplete: {unknown} element{unknown === 1 ? '' : 's'} cannot be shown.
    </div>
  );
}

/** The screen at `scale`, each element the workbench can draw in its place. */
export function ScaledCanvas({ screenId, canvas, scale }: { screenId: string; canvas: ScreenCanvas; scale: number }) {
  return (
    <div className="rt__sizer" style={{ width: canvas.width * scale, height: canvas.height * scale }}>
      <div
        className="rt__canvas"
        data-testid="runtime-canvas"
        data-screen-id={screenId}
        style={{ width: canvas.width, height: canvas.height, transform: `scale(${scale})` }}
      >
        {canvas.elements.map((element) =>
          element.type === 'unknown' ? null : (
            <div
              key={element.id}
              className="rt__element"
              data-testid="runtime-element"
              style={{ left: element.x, top: element.y, width: element.width, height: element.height }}
            >
              <ElementBody element={element} />
            </div>
          )
        )}
      </div>
    </div>
  );
}
