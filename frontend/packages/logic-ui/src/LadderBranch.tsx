import { useId } from 'react';
import { Plus, X } from 'lucide-react';
import { BranchRoute, DraftLabel, RouteFields, type Port, type End } from './BranchRoute';
import { BitSymbol, type BitSpec } from './DiagramSymbols';
import { ladderTrack, type LadderBranch, type Part } from './ldbranch';
import { elementsOf } from './ldedit';
import type { Item, VarInfo } from './ldmodel';

export interface LadderDraft {
  plan: LadderBranch;
  track: NonNullable<ReturnType<typeof ladderTrack>>;
  update: (plan: LadderBranch) => void;
  choose: (end: End, value: number) => void;
  finish: () => void;
  append: () => void;
  call: () => void;
  cancel: () => void;
  vars: VarInfo[];
}
const describe = (p: Part) => p.call?.instance ?? p.call?.def.name ?? p.operand;
export function LadderBranchBar({ draft: d }: { draft: LadderDraft }) {
  const id = useId();
  const { plan: p, track } = d;
  const spec = p.input.spec;
  const variant = spec.kind === 'coil' ? 'coil' : spec.kind === 'contact' ? (spec.edge ?? (spec.negated ? 'nc' : 'no')) : 'no';
  const output = p.parts.at(-1)?.spec.kind === 'coil';
  const needsJoin = !p.moving && p.to === null && p.parts.length > 0 && !p.input.operand.trim();
  const change = (input: Part) => d.update({ ...p, input });
  return (
    <div className="branch-bar ld-branch-draft" data-testid="ld-branch-open">
      <div className="branch-title">
        <strong>{p.moving ? 'Move branch' : p.to === null ? 'Open branch' : 'Parallel path'}</strong>
        <span>
          {p.waiting
            ? 'Insert the first instruction.'
            : p.picking === 'from'
              ? 'Pick the new start.'
              : p.to === null
                ? 'Tap a node or drag + to join.'
                : 'Drag either end or choose a point.'}
        </span>
      </div>
      <RouteFields route={p} starts={track.starts} ends={track.ends} pick={(picking) => d.update({ ...p, picking })} choose={d.choose} />
      {!p.moving && (
        <>
          {!!p.parts.length && (
            <div className="branch-parts">
              {p.parts.map((part, i) => (
                <button
                  key={i}
                  type="button"
                  className="btn"
                  aria-label={`Remove ${describe(part)} from draft`}
                  onClick={() => d.update({ ...p, parts: p.parts.filter((_, j) => j !== i) })}
                >
                  {describe(part)}
                  <X size={13} />
                </button>
              ))}
            </div>
          )}
          {!output && (
            <div className="branch-input">
              <select
                aria-label="Parallel contact"
                value={variant}
                onChange={(e) => {
                  const v = e.target.value;
                  change({
                    ...p.input,
                    spec:
                      v === 'coil'
                        ? { kind: 'coil' }
                        : v === 'rising' || v === 'falling'
                          ? { kind: 'contact', edge: v }
                          : { kind: 'contact', negated: v === 'nc' },
                  });
                }}
              >
                <option value="no">NO · Open</option>
                <option value="nc">NC · Closed</option>
                <option value="rising">Rising</option>
                <option value="falling">Falling</option>
                <option value="coil">Coil</option>
              </select>
              <input
                list={id}
                placeholder="BOOL operand"
                aria-label="Parallel operand"
                autoCapitalize="none"
                value={p.input.operand}
                onChange={(e) => change({ ...p.input, operand: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (p.to !== null) d.finish();
                    else d.append();
                  }
                }}
              />
              <datalist id={id}>
                {d.vars
                  .filter((v) => v.type.toUpperCase() === 'BOOL')
                  .map((v) => (
                    <option key={v.name} value={v.name} />
                  ))}
              </datalist>
              <button
                type="button"
                className="btn"
                title="Append instruction"
                aria-label="Append instruction"
                disabled={!p.input.operand.trim()}
                onClick={d.append}
              >
                <Plus size={16} />
              </button>
              <button type="button" className="btn" aria-label="Fn · Append function or function block" onClick={d.call}>
                Fn
              </button>
            </div>
          )}
        </>
      )}
      <div className="branch-buttons">
        <button
          type="button"
          className="btn btn--primary"
          disabled={needsJoin || !!p.loose || (p.moving && p.to === null) || (!p.moving && !p.parts.length && !p.input.operand.trim())}
          onClick={d.finish}
        >
          {p.moving ? 'Apply move' : needsJoin ? 'Pick a join' : p.to === null ? 'Add to branch' : 'Add path'}
        </button>
        <button type="button" className="btn" onClick={d.cancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

type Box = { x: number; y: number; w: number; h: number; line: number };
export function LadderBranchTrace({ draft: d, places, bottom, rail }: { draft: LadderDraft; places: Map<number, Box>; bottom: number; rail: number }) {
  const {
    plan: p,
    track: { track, held, starts, ends },
  } = d;
  const parts = p.input.operand.trim() ? [...p.parts, p.input] : p.parts;
  const existing = held ? elementsOf(held) : [];
  const names = held ? existing.map((e) => e.operand || e.instance || e.typeName) : parts.map(describe);
  const boxes = (item: Item | undefined) => (item ? elementsOf([item]).flatMap((e) => places.get(e.id) ?? []) : []);
  const port = (value: number) => {
    const before = boxes(track[value - 1]);
    const after = boxes(track[value]);
    const left = before.length ? Math.max(...before.map((b) => b.x + b.w)) : rail;
    const right = after.length ? Math.min(...after.map((b) => b.x)) : left + 44;
    const y = boxes(track[0])[0]?.line ?? 50;
    return { x: (left + right) / 2, y };
  };
  const markers = (list: typeof starts): Port[] => list.map((stop) => ({ ...stop, ...port(stop.value) }));
  const y = bottom + 36;
  const start = port(p.from);
  const tip = { x: start.x + Math.max(54, 68 * names.length + 28), y };
  function symbols(from: { x: number }, to: { x: number }) {
    const width = to.x - from.x;
    if (!names.length || width < 32) return null;
    const spacing = width / names.length;
    if (spacing < 36) {
      return (
        <g className="branch-symbol" transform={`translate(${from.x + width / 2} ${y})`}>
          <title>{names.join(' → ')}</title>
          <rect x="-15" y="-10" width="30" height="20" rx="3" />
          <text y="4">×{names.length}</text>
        </g>
      );
    }
    return names.map((name, i) => {
      const x = from.x + spacing * (i + 0.5);
      const spec = existing[i] ?? parts[i]!.spec;
      const bit: BitSpec | null =
        spec.kind === 'coil'
          ? { kind: 'coil', negated: spec.negated, edge: spec.edge, storage: spec.storage }
          : spec.kind === 'contact'
            ? { kind: 'contact', negated: spec.negated, edge: spec.edge }
            : null;
      return (
        <g key={i} transform={`translate(${x} ${y})`} className="branch-symbol">
          <rect x="-16" y="-11" width="32" height="22" rx="4" style={bit ? { stroke: 'none' } : undefined} />
          {bit ? (
            <BitSymbol bit={bit} x={-16} y={-11} w={32} h={22} stroke="var(--c-focus)" />
          ) : spec.kind === 'jump' ? (
            <path d="M-10 0H2M-3 -5L3 0L-3 5M3 -5L9 0L3 5" fill="none" stroke="var(--c-focus)" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" />
          ) : spec.kind === 'return' ? (
            <path d="M9 -4V2H-7M-3 -2L-7 2L-3 6" fill="none" stroke="var(--c-focus)" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" />
          ) : (
            <text y="4">Fn</text>
          )}
          <DraftLabel text={name} y={-21} limit={Math.min(12, Math.floor((spacing - 10) / 7))} />
        </g>
      );
    });
  }
  return (
    <g data-testid="ld-path-preview">
      <BranchRoute
        route={p}
        starts={markers(starts)}
        ends={markers(ends)}
        free={tip}
        looseStart={{ x: start.x, y: y - 20 }}
        choose={d.choose}
        pick={(picking) => d.update({ ...p, picking })}
        line={(a, b, open) => `M${a.x} ${a.y}V${y}H${b.x}${open ? '' : 'V' + b.y}`}
        symbols={symbols}
      />
    </g>
  );
}
