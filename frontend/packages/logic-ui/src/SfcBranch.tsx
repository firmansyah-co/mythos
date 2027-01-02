import { useId, useLayoutEffect, useRef } from 'react';
import { BranchRoute, RouteFields, type Port, type RouteProps, type Stop } from './BranchRoute';
import { firstId, type SfcBranch } from './sfcbranch';
import type { Placed } from './SfcView';

export type SfcDraft = Omit<RouteProps, 'route'> & {
  plan: SfcBranch;
  update: (plan: SfcBranch) => void;
  finish: () => void;
  cancel: () => void;
};

export function SfcBranchBar({ draft: d }: { draft: SfcDraft }) {
  const p = d.plan;
  const fieldId = useId();
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (window.matchMedia?.('(pointer: coarse)').matches) return;
    input.current?.focus();
    input.current?.select();
  }, []);
  const proposed = d.ends.find((s) => s.value === p.originalJoin) ?? d.ends[0];
  return (
    <div className="branch-bar" data-testid="sfc-branch-draft">
      <div className="branch-title">
        <strong>
          {p.moving ? 'Move ' : ''}
          {p.alt ? 'Alternative' : 'Simultaneous'}
        </strong>
        <span>{p.fixed ? 'Ends with a jump' : p.alt ? 'Connect steps' : 'Connect transitions'}</span>
      </div>
      {!p.fixed && <RouteFields {...d} route={p} />}
      {!p.moving && (
        <div className="branch-input">
          <label htmlFor={fieldId}>{p.alt ? 'Condition' : 'Step name'}</label>
          <input
            ref={input}
            id={fieldId}
            className="mono"
            data-testid={p.alt ? 'sfc-condition' : 'sfc-step-name'}
            value={p.field}
            onChange={(e) => d.update({ ...p, field: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                d.finish();
              }
            }}
          />
          {!p.fixed && (
            <button type="button" className="btn" onClick={() => d.update({ ...p, extra: p.extra + 1 })}>
              + Step{p.extra ? ` (${p.extra})` : ''}
            </button>
          )}
          {p.extra > 0 && (
            <button type="button" className="btn" aria-label="Remove last pair" onClick={() => d.update({ ...p, extra: p.extra - 1 })}>
              −
            </button>
          )}
        </div>
      )}
      <div className="branch-buttons">
        <button type="button" className="btn btn--primary" data-testid="sfc-join" disabled={!!p.loose || (p.moving && p.to === null)} onClick={d.finish}>
          {p.moving ? 'Apply move' : p.fixed ? 'Add branch' : p.to === null && proposed ? `Join at ${proposed.label.slice(0, 20)}` : 'Join branch'}
        </button>
        <button type="button" className="btn" onClick={d.cancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export function SfcBranchTrace({ draft: d, placed }: { draft: SfcDraft; placed: Map<number, Placed> }) {
  const p = d.plan;
  if (p.fixed) return null;
  const position = (s: Stop): Port => {
    const item = p.track[s.value]!;
    const anchor = placed.get(firstId(item));
    if (anchor) {
      const b = anchor.box;
      return { ...s, x: b.x - 10, y: b.y + b.h / 2 };
    }
    // Adding beside the final step can introduce a new destination on join.
    const last = p.track
      .slice(0, s.value)
      .reverse()
      .map((i) => placed.get(firstId(i)))
      .find(Boolean);
    return { ...s, x: (last?.box.x ?? 0) - 10, y: (last?.box.y ?? 0) + 80 };
  };
  const starts = d.starts.map(position);
  const ends = d.ends.map(position);
  const a = starts.find((s) => s.value === p.from);
  if (!a) return null;
  // Leave the right edge available for action blocks and condition labels.
  const x = Math.min(a.x, ...ends.map((s) => s.x)) - 58;
  const free = { x, y: a.y + 48 + 26 * p.extra };
  const y = (a.y + (ends.find((s) => s.value === p.to)?.y ?? free.y)) / 2;
  return (
    <g data-testid="sfc-path-preview">
      <BranchRoute
        route={p}
        starts={starts}
        ends={ends}
        pick={d.pick}
        choose={d.choose}
        free={free}
        looseStart={{ x, y: a.y }}
        line={(a, b, open) => `M${a.x} ${a.y}H${x}V${b.y}${open ? '' : 'H' + b.x}`}
      />
      <g className="branch-symbol" transform={`translate(${x} ${y})`}>
        {p.alt ? <path stroke="var(--c-focus)" strokeWidth={4} d="M-14 0H14" /> : <rect x="-20" y="-10" width="40" height="20" />}
        <text y={p.alt ? -6 : 4}>{p.field.slice(0, p.alt ? 8 : 5)}</text>
        {p.extra > 0 && <text y={18}>+{p.extra}</text>}
      </g>
    </g>
  );
}
