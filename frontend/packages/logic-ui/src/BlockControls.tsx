import { useEffect, useState } from 'react';
import { Eye, EyeOff, RotateCcw, SlidersHorizontal } from 'lucide-react';
import type { BoxDef, ParamDef, PinDef } from './ldcatalog';
import type { VarInfo } from './ldmodel';

function ParamField({
  param,
  instance,
  value,
  onCommit,
}: {
  param: ParamDef;
  instance: string;
  value: string;
  onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);
  const commit = () => {
    if (draft.trim() !== value) onCommit(draft.trim());
  };
  return (
    <input
      className="mono ld-params__input"
      data-testid="box-param-input"
      data-param={param.name}
      aria-label={`Parameter ${param.name} of ${instance}`}
      value={draft}
      placeholder={param.default !== undefined ? `Default: ${param.default}` : 'Type default'}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          setDraft(value);
        }
      }}
    />
  );
}

/**
 * CODESYS-style `VAR_INPUT CONSTANT` parameter editor for a selected function block call inside
 * the Inspector Properties sheet. Overrides are persisted on the local instance declaration
 * (`<initialValue><structValue>`).
 */
export function BlockParamsControl({
  def,
  instance,
  vars,
  overrides,
  open = true,
  collapsible = false,
  onToggle,
  onSetParam,
  hideTestId = false,
}: {
  def: BoxDef | null;
  instance: string;
  vars: readonly VarInfo[];
  overrides: Record<string, string>;
  open?: boolean;
  collapsible?: boolean;
  onToggle?: () => void;
  onSetParam: (paramName: string, value: string) => void;
  /** Avoid duplicate box-params-panel testid when the floating canvas popover is open simultaneously. */
  hideTestId?: boolean;
}) {
  const params = def?.parameters ?? [];
  if (!def || params.length === 0) return null;
  const trimmed = instance.trim();
  const decl = trimmed ? vars.find((v) => v.name.toLowerCase() === trimmed.toLowerCase()) : undefined;
  const isExternal = decl?.section === 'externalVars';
  const editable = Boolean(decl && !isExternal);
  const valueOf = (name: string) => {
    const k = Object.keys(overrides).find((x) => x.toLowerCase() === name.toLowerCase());
    return k ? (overrides[k] ?? '') : '';
  };
  const setCount = params.filter((p) => valueOf(p.name) !== '').length;
  return (
    <div className="diag-props__section" data-testid={hideTestId ? 'inspector-params-panel' : 'box-params-panel'} role="region" aria-label={`${def.name} parameters`}>
      <div className="diag-props__section-head">
        <span>
          <SlidersHorizontal size={11} aria-hidden style={{ verticalAlign: '-1px', marginRight: 4 }} />
          Parameters ({setCount}/{params.length})
        </span>
        {trimmed && <span className="diag-insp__badge">{trimmed}</span>}
        {collapsible && onToggle && (
          <button
            type="button"
            className="btn btn--flat"
            data-testid="box-params-toggle"
            aria-expanded={open}
            onClick={onToggle}
          >
            {open ? 'Hide' : 'Edit'}
          </button>
        )}
      </div>
      {open && (
        <div className="diag-params">
          {!trimmed ? (
            <p className="muted diag-params__note">Name a local instance to customize parameters for this call.</p>
          ) : isExternal ? (
            <p className="muted diag-params__note">
              Instance data blocks use the FB defaults here. Declare a local instance to override parameters per call.
            </p>
          ) : !decl ? (
            <p className="muted diag-params__note">Declare instance {trimmed} first to store per-instance parameter values.</p>
          ) : null}
          <div className="diag-params__list">
            {params.map((p) => {
              const current = valueOf(p.name);
              return (
                <div key={p.name} className="diag-params__row" data-testid={hideTestId ? 'inspector-param-row' : 'box-param-row'} data-param={p.name}>
                  <span className="diag-params__label">
                    <span className="diag-params__name mono">{p.name}</span>
                    <span className="diag-params__type mono">{p.type}</span>
                  </span>
                  {editable ? (
                    <span className="diag-params__ctrl">
                      <ParamField param={p} instance={trimmed} value={current} onCommit={(val) => onSetParam(p.name, val)} />
                      {current !== '' && (
                        <button
                          type="button"
                          className="icon-btn"
                          data-testid={hideTestId ? 'inspector-param-reset' : 'box-param-reset'}
                          data-param={p.name}
                          title={`Reset ${p.name} to FB default`}
                          aria-label={`Reset parameter ${p.name}`}
                          onClick={() => onSetParam(p.name, '')}
                        >
                          <RotateCcw size={12} aria-hidden />
                        </button>
                      )}
                    </span>
                  ) : (
                    <span className="muted mono">{p.default !== undefined ? `= ${p.default}` : '(type default)'}</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * CODESYS-style Hide / Show unused pins controls for a selected LD or FBD block.
 */
export function BlockPinsControl({
  hideableCount,
  hidden,
  open: controlledOpen,
  onToggle,
  onHideUnused,
  onShowPin,
  onShowAll,
}: {
  hideableCount: number;
  hidden: { inputs: PinDef[]; outputs: PinDef[] };
  open?: boolean;
  onToggle?: () => void;
  onHideUnused: () => void;
  onShowPin: (which: 'inputs' | 'outputs', formal: string) => void;
  onShowAll: () => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const toggle = onToggle ?? (() => setLocalOpen((v) => !v));
  const hiddenTotal = hidden.inputs.length + hidden.outputs.length;
  useEffect(() => {
    if (hiddenTotal === 0) setLocalOpen(false);
  }, [hiddenTotal]);
  if (hideableCount === 0 && hiddenTotal === 0) return null;
  return (
    <span className="ld-pins-ctl" data-testid="box-pins-control">
      {hideableCount > 0 && (
        <button
          type="button"
          className="btn btn--flat"
          data-testid="box-hide-unused-pins"
          title="Hide all currently unused optional pins on this box"
          onClick={onHideUnused}
        >
          <EyeOff size={12} aria-hidden /> Hide unused ({hideableCount})
        </button>
      )}
      {hiddenTotal > 0 && (
        <>
          <button
            type="button"
            className="btn btn--flat"
            data-testid="box-show-pins-toggle"
            aria-expanded={open}
            title="Show hidden pins on this box"
            onClick={toggle}
          >
            <Eye size={12} aria-hidden /> Hidden pins ({hiddenTotal})
          </button>
          {open && (
            <span className="ld-pins-restore" data-testid="box-hidden-pins-list">
              {hidden.inputs.map((p) => (
                <button
                  key={`in:${p.name}`}
                  type="button"
                  className="btn btn--flat mono ld-pin-chip"
                  data-testid="box-show-pin"
                  data-side="inputs"
                  data-pin={p.name}
                  title={`Show input pin ${p.name} (${p.type})`}
                  onClick={() => onShowPin('inputs', p.name)}
                >
                  + {p.name}
                </button>
              ))}
              {hidden.outputs.map((p) => (
                <button
                  key={`out:${p.name}`}
                  type="button"
                  className="btn btn--flat mono ld-pin-chip"
                  data-testid="box-show-pin"
                  data-side="outputs"
                  data-pin={p.name}
                  title={`Show output pin ${p.name} (${p.type})`}
                  onClick={() => onShowPin('outputs', p.name)}
                >
                  + {p.name}
                </button>
              ))}
              <button type="button" className="btn btn--flat" data-testid="box-show-all-pins" onClick={onShowAll}>
                Show all
              </button>
            </span>
          )}
        </>
      )}
    </span>
  );
}

/**
 * Subtle clickable canvas badges on the editor overlay for blocks with VAR_INPUT CONSTANT
 * parameters or hidden unused pins. Never alters static viewer `<text>` order.
 */
export function BlockCanvasBadges({
  id,
  x,
  y,
  w,
  h,
  paramsTotal,
  paramsSet,
  hiddenPins,
  onOpenParams,
  onSelectBox,
}: {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  paramsTotal: number;
  paramsSet: number;
  hiddenPins: number;
  onOpenParams: () => void;
  onSelectBox: () => void;
}) {
  if (paramsTotal === 0 && hiddenPins === 0) return null;
  const paramLabel = paramsSet > 0 ? `P${paramsSet}` : 'P';
  const paramW = paramsSet > 0 ? 18 : 13;
  const hiddenLabel = `+${hiddenPins}`;
  const hiddenW = Math.max(22, hiddenLabel.length * 6 + 8);
  return (
    <g className="logic-block-badges">
      {paramsTotal > 0 && (
        <g
          className={`logic-param-badge${paramsSet > 0 ? ' is-configured' : ''}`}
          data-testid="block-param-badge"
          data-local-id={id}
          style={{ pointerEvents: 'auto', cursor: 'pointer' }}
          onClick={(e) => {
            e.stopPropagation();
            onOpenParams();
          }}
        >
          <title>{`Parameters: ${paramsSet} of ${paramsTotal} set — click to edit`}</title>
          <rect
            x={x + w - paramW - 3}
            y={y + 4}
            width={paramW}
            height={12}
            rx={3}
            fill={paramsSet > 0 ? 'var(--c-accent)' : 'var(--c-surface)'}
            stroke={paramsSet > 0 ? 'var(--c-accent)' : 'var(--c-text-muted)'}
            strokeWidth={1}
          />
          <text
            x={x + w - paramW / 2 - 3}
            y={y + 12.8}
            textAnchor="middle"
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '8.5px',
              fontWeight: 700,
              fill: paramsSet > 0 ? 'var(--c-text-inverse)' : 'var(--c-text)',
            }}
          >
            {paramLabel}
          </text>
        </g>
      )}
      {hiddenPins > 0 && (
        <g
          className="logic-hidden-pins-badge"
          data-testid="block-hidden-pins-badge"
          data-local-id={id}
          style={{ pointerEvents: 'auto', cursor: 'pointer' }}
          onClick={(e) => {
            e.stopPropagation();
            onSelectBox();
          }}
        >
          <title>{`${hiddenPins} hidden unused ${hiddenPins === 1 ? 'pin' : 'pins'} — click to manage pins`}</title>
          <rect
            x={x + w / 2 - hiddenW / 2}
            y={y + h + 1}
            width={hiddenW}
            height={12}
            rx={6}
            fill="var(--c-surface)"
            stroke="var(--c-text-muted)"
            strokeWidth={1}
          />
          <text
            x={x + w / 2}
            y={y + h + 9.8}
            textAnchor="middle"
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '8.5px',
              fontWeight: 600,
              fill: 'var(--c-text)',
            }}
          >
            {hiddenLabel}
          </text>
        </g>
      )}
    </g>
  );
}
