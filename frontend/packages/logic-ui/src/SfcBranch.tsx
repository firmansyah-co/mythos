import { useId, useLayoutEffect, useRef } from 'react';
import { BranchRoute, DraftLabel, RouteFields, type Port, type RouteProps, type Stop } from './BranchRoute';
import { firstId, type SfcBranch } from './sfcbranch';
import type { Placed } from './SfcView';
import { conditionShown, type Item } from './sfcmodel';

export type SfcDraft = Omit<RouteProps, 'route'> & {
  plan: SfcBranch;
  update: (plan: SfcBranch) => void;
  finish: () => void;
  cancel: () => void;
};

function PathContents({ items }: { items: Item[] }) {
  return (
    <ol>
      {items.map((item) => (
        <li key={firstId(item)}>
          {item.t === 'step' ? (
            <>
              <strong>{item.step.name}</strong>
              {item.step.actions.map((a) => (
                <div key={a.id}><code>{a.qualifier} {a.duration}</code> {a.kind === 'kept' ? `(${a.text})` : a.text}</div>
              ))}
            </>
          ) : item.t === 'trans' ? <code>{conditionShown(item.trans) || 'No condition'}</code>
            : item.t === 'jump' ? `Jump to ${item.target}`
            : <>
                {item.t === 'sel' ? 'Alternative' : 'Simultaneous'}
                {item.branches.map((seq, i) => (
                  <div key={i}>Path {i + 1}<PathContents items={seq} /></div>
                ))}
              </>}
        </li>
      ))}
    </ol>
  );
}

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
        <button type="button" className="btn btn--primary" data-testid="sfc-join" disabled={!!p.loose || (!!p.moving && p.to === null)} onClick={d.finish}>
          {p.moving ? 'Apply move' : p.fixed ? 'Add branch' : p.to === null && proposed ? `Join at ${proposed.label.slice(0, 20)}` : 'Join branch'}
        </button>
        <button type="button" className="btn" onClick={d.cancel}>
          Cancel
        </button>
      </div>
      {p.moving && (
        <details className="branch-contents">
          <summary>Path contents</summary>
          <PathContents items={p.moving.seq} />
        </details>
      )}
    </div>
  );
}

// The overlay is the only drawing of the lifted path. Preserve its order,
// summarize nested forks and use a count if the available span is too short.
function MovingPath({ items, x, start, end }: { items: Item[]; x: number; start: number; end: number }) {
  const spacing = (end - start) / items.length;
  if (spacing < 48) {
    return (
      <g className="branch-symbol" transform={`translate(${x} ${(start + end) / 2})`}>
        <DraftLabel text={`×${items.length}`} y={0} limit={8} />
      </g>
    );
  }
  return items.map((item, index) => {
    const y = start + (index + 0.5) * spacing;
    const transition = item.t === 'trans';
    const label = transition ? conditionShown(item.trans)
      : item.t === 'step' ? item.step.name
      : item.t === 'jump' ? `→ ${item.target}` : `${item.branches.length} paths`;
    const actions = item.t === 'step' ? item.step.actions.length : 0;
    return (
      <g key={firstId(item)} className="branch-symbol" data-local-id={firstId(item)} transform={`translate(${x} ${y})`}>
        {transition ? (
          <path stroke="var(--c-focus)" strokeWidth={3.5} strokeLinecap="round" d="M-14 0H14" />
        ) : item.t === 'jump' ? (
          <>
            <path d="M-6 -6H6L0 3Z" fill="var(--c-focus)" stroke="var(--c-focus)" strokeLinejoin="round" />
            <DraftLabel text={label} y={14} limit={12} />
          </>
        ) : (
          <>
            <rect x="-45" y="-12" width="90" height="24" rx="4" />
            {item.t === 'step' && item.step.initial && <rect x="-42" y="-9" width="84" height="18" rx="2" fill="none" stroke="var(--c-focus)" />}
          </>
        )}
        {item.t !== 'jump' && <DraftLabel text={label} y={transition ? -12 : 0} limit={transition ? 16 : 11} />}
        {actions > 0 && <DraftLabel text={`${actions} action${actions === 1 ? '' : 's'}`} y={21} limit={12} />}
      </g>
    );
  });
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
  const x = Math.min(...Array.from(placed.values(), (item) => item.box.x)) - 80;
  const free = { x, y: a.y + 64 + 26 * p.extra };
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
        symbols={(from, to) => p.moving ? (
          <MovingPath items={p.moving.seq} x={x} start={from.y} end={to.y} />
        ) : Math.abs(to.y - from.y) >= 52 && (
          <g className="branch-symbol" transform={`translate(${x} ${(from.y + to.y) / 2})`}>
            {p.alt ? <path stroke="var(--c-focus)" strokeWidth={3.5} strokeLinecap="round" d="M-14 0H14" /> : <rect x="-34" y="-11" width="68" height="22" rx="4" />}
            <DraftLabel text={p.field} y={p.alt ? -12 : 0} limit={p.alt ? 14 : 8} />
            {p.extra > 0 && <DraftLabel text={`+${p.extra}`} y={p.alt ? 12 : 20} limit={6} />}
          </g>
        )}
      />
    </g>
  );
}
