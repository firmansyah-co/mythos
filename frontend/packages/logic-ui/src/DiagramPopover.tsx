// On-canvas floating popovers & context menus for LD, FBD, and SFC (CODESYS / TIA Portal style).
// Zero layout shift: floats neatly over the diagram canvas, clamps inside the diagram bounds,
// and closes on Escape or outside pointerdown.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Eye, EyeOff, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import type { BoxDef, PinDef } from './ldcatalog';
import { openDiagramProperties } from './diagramInspector';

export interface AnchorBox {
  /** Left coordinate in SVG user units (or container pixels when `pixel` is true). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** True when x/y are already relative to the container in CSS pixels (e.g. contextmenu click). */
  pixel?: boolean;
}

/** Convert an SVG user-unit anchor box to CSS pixel coordinates inside `container`. */
export function anchorToPixels(
  anchor: AnchorBox,
  container: HTMLElement | null,
  svg: SVGSVGElement | null
): { left: number; top: number; width: number; height: number } {
  if (anchor.pixel || !container || !svg) {
    return { left: anchor.x, top: anchor.y, width: anchor.w, height: anchor.h };
  }
  const hostRect = container.getBoundingClientRect();
  const svgRect = svg.getBoundingClientRect();
  const vb = svg.viewBox?.baseVal;
  const scaleX = vb && vb.width > 0 ? svgRect.width / vb.width : 1;
  const scaleY = vb && vb.height > 0 ? svgRect.height / vb.height : 1;
  const originX = vb ? vb.x : 0;
  const originY = vb ? vb.y : 0;
  return {
    left: svgRect.left - hostRect.left + (anchor.x - originX) * scaleX,
    top: svgRect.top - hostRect.top + (anchor.y - originY) * scaleY,
    width: anchor.w * scaleX,
    height: anchor.h * scaleY,
  };
}

/**
 * Floating popover anchored to a diagram element inside its relative diagram container.
 * Uses `position: fixed` computed from the anchor's viewport rect so it NEVER clips at network
 * card borders or scroll containers.
 */
export function CanvasPopover({
  anchor,
  container,
  svg,
  title,
  subtitle,
  testId,
  width = 320,
  onClose,
  children,
}: {
  anchor: AnchorBox;
  container: HTMLElement | null;
  svg: SVGSVGElement | null;
  title: string;
  subtitle?: string;
  testId: string;
  width?: number;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const compute = () => {
      const margin = 10;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const popRect = ref.current?.getBoundingClientRect();
      const popW = popRect?.width || width;
      const popH = popRect?.height || 240;

      let ax: number;
      let ay: number;
      let aw: number;
      let ah: number;
      if (anchor.pixel) {
        const hostRect = container?.getBoundingClientRect();
        ax = (hostRect?.left ?? 0) + anchor.x;
        ay = (hostRect?.top ?? 0) + anchor.y;
        aw = anchor.w;
        ah = anchor.h;
      } else if (svg) {
        const svgRect = svg.getBoundingClientRect();
        const vb = svg.viewBox?.baseVal;
        const sx = vb && vb.width > 0 ? svgRect.width / vb.width : 1;
        const sy = vb && vb.height > 0 ? svgRect.height / vb.height : 1;
        ax = svgRect.left + (anchor.x - (vb?.x ?? 0)) * sx;
        ay = svgRect.top + (anchor.y - (vb?.y ?? 0)) * sy;
        aw = anchor.w * sx;
        ah = anchor.h * sy;
      } else {
        const hostRect = container?.getBoundingClientRect();
        ax = (hostRect?.left ?? 40) + 40;
        ay = (hostRect?.top ?? 40) + 40;
        aw = 120;
        ah = 60;
      }

      // Prefer right of the block if room, else below the block, clamped strictly inside viewport.
      let left = ax + aw + 14;
      let top = ay;
      if (left + popW + margin > vw) {
        left = Math.max(margin, Math.min(ax, vw - popW - margin));
        top = ay + ah + 14;
      }
      if (top + popH + margin > vh) {
        top = Math.max(margin, Math.min(ay - popH - 8, vh - popH - margin));
      }
      if (top < margin) top = margin;
      setPos({ left: Math.round(left), top: Math.round(top) });
    };
    compute();
    window.addEventListener('resize', compute);
    window.addEventListener('scroll', compute, true);
    return () => {
      window.removeEventListener('resize', compute);
      window.removeEventListener('scroll', compute, true);
    };
  }, [anchor.x, anchor.y, anchor.w, anchor.h, anchor.pixel, container, svg, width]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="canvas-popover"
      data-testid={testId}
      role="dialog"
      aria-label={title}
      style={{
        left: pos ? `${pos.left}px` : '-9999px',
        top: pos ? `${pos.top}px` : '-9999px',
        width: `${width}px`,
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="canvas-popover__head">
        <div className="canvas-popover__titles">
          <strong className="canvas-popover__title">{title}</strong>
          {subtitle && <span className="canvas-popover__sub mono">{subtitle}</span>}
        </div>
        <button type="button" className="icon-btn canvas-popover__close" aria-label="Close" onClick={onClose}>
          <X size={13} aria-hidden />
        </button>
      </div>
      <div className="canvas-popover__body">{children}</div>
    </div>
  );
}

/**
 * Floating CODESYS-style Parameters (`VAR_INPUT CONSTANT`) popover opened by clicking the `P` / `P2`
 * canvas badge on an FB box. Zero layout shift on the network canvas.
 */
export function BlockParamsPopover({
  anchor,
  container,
  svg,
  def,
  instance,
  vars,
  overrides,
  onSetParam,
  onClose,
}: {
  anchor: AnchorBox;
  container: HTMLElement | null;
  svg: SVGSVGElement | null;
  def: BoxDef;
  instance: string;
  vars: readonly { name: string; section: string }[];
  overrides: Record<string, string>;
  onSetParam: (param: string, value: string) => void;
  onClose: () => void;
}) {
  const params = def.parameters ?? [];
  const trimmed = instance.trim();
  const varInfo = trimmed ? vars.find((v) => v.name.toLowerCase() === trimmed.toLowerCase()) : undefined;
  const isExternal = varInfo?.section === 'externalVars';
  const editable = trimmed.length > 0 && !isExternal;
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    setDrafts({});
  }, [trimmed, overrides]);

  return (
    <CanvasPopover
      anchor={anchor}
      container={container}
      svg={svg}
      title={`${def.name} · Parameters`}
      subtitle={trimmed || undefined}
      testId="box-params-popover"
      width={360}
      onClose={onClose}
    >
      <div className="diag-params" data-testid="box-params-panel">
        <p className="muted diag-params__caption">
          Compile-time <code className="mono">VAR_INPUT CONSTANT</code> values for this instance.
        </p>
        {!trimmed && (
          <p className="muted diag-params__note">Assign an instance name first to customize parameters.</p>
        )}
        {isExternal && (
          <p className="muted diag-params__note" data-testid="box-params-external-note">
            Instance data blocks (<code className="mono">VAR_EXTERNAL</code>) use the FB’s declared defaults; declare a local instance to override parameters per call.
          </p>
        )}
        <div className="diag-params__list">
          {params.map((p) => {
            const key = p.name.toLowerCase();
            const storedKey = Object.keys(overrides).find((k) => k.toLowerCase() === key);
            const stored = storedKey ? overrides[storedKey] ?? '' : '';
            const val = drafts[key] ?? stored;
            const hasOverride = stored.trim().length > 0;
            const commit = () => {
              const next = (drafts[key] ?? stored).trim();
              if (next !== stored.trim()) onSetParam(p.name, next);
            };
            return (
              <div key={p.name} className="diag-params__row" data-testid="box-param-row" data-param={p.name}>
                <label className="diag-params__label" htmlFor={`pop-param-${trimmed}-${p.name}`}>
                  <span className="mono diag-params__name">{p.name}</span>
                  <span className="mono diag-params__type">{p.type}</span>
                </label>
                <div className="diag-params__ctrl">
                  <input
                    id={`pop-param-${trimmed}-${p.name}`}
                    className="mono diag-params__input"
                    data-testid="box-param-input"
                    data-param={p.name}
                    aria-label={`${p.name} (${p.type})`}
                    placeholder={p.default ? `Default: ${p.default}` : 'Default (zero)'}
                    value={val}
                    disabled={!editable}
                    onChange={(e) => setDrafts((d) => ({ ...d, [key]: e.target.value }))}
                    onBlur={commit}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commit();
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setDrafts((d) => {
                          const n = { ...d };
                          delete n[key];
                          return n;
                        });
                        onClose();
                      }
                    }}
                  />
                  {editable && hasOverride && (
                    <button
                      type="button"
                      className="icon-btn"
                      data-testid="box-param-reset"
                      data-param={p.name}
                      title={`Reset ${p.name} to default${p.default ? ` (${p.default})` : ''}`}
                      onClick={() => {
                        setDrafts((d) => {
                          const n = { ...d };
                          delete n[key];
                          return n;
                        });
                        onSetParam(p.name, '');
                      }}
                    >
                      <RotateCcw size={12} aria-hidden />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </CanvasPopover>
  );
}

export interface PinMenuEntry {
  side: 'inputs' | 'outputs';
  pin: PinDef;
  visible: boolean;
  canHide: boolean;
  reason?: string;
}

export interface ContextAction {
  label: string;
  testId?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

/**
 * Floating CODESYS-style Pin Visibility & Block Context Menu popover, opened by clicking `+N`
 * on a block OR right-clicking a block on the LD/FBD canvas.
 */
export function BlockPinsMenuPopover({
  anchor,
  container,
  svg,
  title,
  subtitle,
  pins,
  hideableCount,
  hiddenCount,
  paramsTotal,
  paramsSet,
  onTogglePin,
  onHideUnused,
  onShowAll,
  onOpenParams,
  actions,
  onClose,
}: {
  anchor: AnchorBox;
  container: HTMLElement | null;
  svg: SVGSVGElement | null;
  title: string;
  subtitle?: string;
  pins: PinMenuEntry[];
  hideableCount: number;
  hiddenCount: number;
  paramsTotal: number;
  paramsSet: number;
  onTogglePin: (side: 'inputs' | 'outputs', formal: string, nextVisible: boolean) => void;
  onHideUnused: () => void;
  onShowAll: () => void;
  onOpenParams?: () => void;
  actions?: ContextAction[];
  onClose: () => void;
}) {
  const inputs = pins.filter((p) => p.side === 'inputs');
  const outputs = pins.filter((p) => p.side === 'outputs');
  return (
    <CanvasPopover
      anchor={anchor}
      container={container}
      svg={svg}
      title={title}
      subtitle={subtitle}
      testId="block-pins-popover"
      width={276}
      onClose={onClose}
    >
      <div className="canvas-ctx">
        <div className="canvas-ctx__section">
          <div className="canvas-ctx__head">
            <span>Visible pins</span>
            <span className="canvas-ctx__quick">
              {hideableCount > 0 && (
                <button type="button" className="btn btn--flat canvas-ctx__mini" data-testid="popover-hide-unused" onClick={onHideUnused}>
                  <EyeOff size={11} aria-hidden /> Hide unused
                </button>
              )}
              {hiddenCount > 0 && (
                <button type="button" className="btn btn--flat canvas-ctx__mini" data-testid="popover-show-all" onClick={onShowAll}>
                  <Eye size={11} aria-hidden /> Show all
                </button>
              )}
            </span>
          </div>
          <div className="canvas-ctx__pins" data-testid="popover-pins-list">
            {(['inputs', 'outputs'] as const).map((side) => {
              const list = side === 'inputs' ? inputs : outputs;
              if (list.length === 0) return null;
              return (
                <div key={side} className="canvas-ctx__group">
                  <span className="canvas-ctx__group-label">{side === 'inputs' ? 'Inputs' : 'Outputs'}</span>
                  {list.map((entry) => {
                    const locked = entry.visible && !entry.canHide;
                    return (
                      <label
                        key={`${side}:${entry.pin.name}`}
                        className={`canvas-ctx__pin${locked ? ' is-locked' : ''}`}
                        title={locked ? (entry.reason ?? 'In use — disconnect or clear before hiding') : entry.visible ? `Hide ${entry.pin.name}` : `Show ${entry.pin.name}`}
                      >
                        <input
                          type="checkbox"
                          checked={entry.visible}
                          disabled={locked}
                          data-testid="popover-pin-toggle"
                          data-side={side}
                          data-pin={entry.pin.name}
                          onChange={(e) => onTogglePin(side, entry.pin.name, e.target.checked)}
                        />
                        <span className="mono">{entry.pin.name}</span>
                        <span className="mono muted canvas-ctx__pin-ty">{entry.pin.type}</span>
                      </label>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
        {(paramsTotal > 0 || (actions && actions.length > 0)) && (
          <div className="canvas-ctx__actions">
            {paramsTotal > 0 && onOpenParams && (
              <button
                type="button"
                className="canvas-ctx__btn"
                data-testid="popover-open-params"
                onClick={() => {
                  onOpenParams();
                }}
              >
                <SlidersHorizontal size={12} aria-hidden />
                Parameters ({paramsSet}/{paramsTotal})…
              </button>
            )}
            <button
              type="button"
              className="canvas-ctx__btn"
              onClick={() => {
                openDiagramProperties();
                onClose();
              }}
            >
              Properties…
            </button>
            {actions?.map((act) => (
              <button
                key={act.label}
                type="button"
                className={`canvas-ctx__btn${act.danger ? ' is-danger' : ''}`}
                data-testid={act.testId}
                disabled={act.disabled}
                onClick={() => {
                  act.onClick();
                  onClose();
                }}
              >
                {act.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </CanvasPopover>
  );
}

/** Simple right-click context menu popover for non-block elements (contacts, coils, SFC items, etc.). */
export function ElementContextMenu({
  anchor,
  container,
  svg,
  title,
  subtitle,
  actions,
  onClose,
}: {
  anchor: AnchorBox;
  container: HTMLElement | null;
  svg: SVGSVGElement | null;
  title: string;
  subtitle?: string;
  actions: ContextAction[];
  onClose: () => void;
}) {
  return (
    <CanvasPopover
      anchor={anchor}
      container={container}
      svg={svg}
      title={title}
      subtitle={subtitle}
      testId="element-context-menu"
      width={220}
      onClose={onClose}
    >
      <div className="canvas-ctx__actions canvas-ctx__actions--solo">
        {actions.map((act) => (
          <button
            key={act.label}
            type="button"
            className={`canvas-ctx__btn${act.danger ? ' is-danger' : ''}`}
            data-testid={act.testId}
            disabled={act.disabled}
            onClick={() => {
              act.onClick();
              onClose();
            }}
          >
            {act.label}
          </button>
        ))}
        <button
          type="button"
          className="canvas-ctx__btn"
          onClick={() => {
            openDiagramProperties();
            onClose();
          }}
        >
          Properties…
        </button>
      </div>
    </CanvasPopover>
  );
}
