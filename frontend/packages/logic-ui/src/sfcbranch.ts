// Build on a private model. No provisional ID, transition or unconnected edge is
// written to the TC6 document or to the undo stack while the user is routing.
import type { End, Route, Stop } from './BranchRoute';
import type { Ids, VarInfo } from './ldmodel';
import { altBranch, insertPair, locate, renameStep, setCondition, simBranch, type Edited, type Sel } from './sfcedit';
import type { SfcPou } from './sfc';
import { converges, itemsOf, wellFormed, type DocModel, type Item } from './sfcmodel';

export const firstId = (item: Item): number =>
  item.t === 'step' ? item.step.id : item.t === 'trans' ? item.trans.id : item.t === 'jump' ? item.id : item.div;
const name = (item: Item) =>
  item.t === 'step' ? item.step.name : item.t === 'trans' ? `T${item.trans.id} · ${item.trans.text}` : item.t === 'jump' ? `→ ${item.target}` : 'Branch';
export type Start = 'alt' | 'sim' | 'move';
export type SfcBranch = Route & {
  model: DocModel;
  ids: Ids;
  selected: Extract<Sel, { kind: 'el' }>;
  alt: boolean;
  moving: { seq: Item[]; owner: Extract<Item, { t: 'sel' | 'sim' }> } | null;
  field: string;
  extra: number;
  originalStart: number;
  originalJoin: number;
  track: Item[];
  stops: Stop[];
  fixed: boolean;
};

function lift(model: DocModel, sel: Extract<Sel, { kind: 'el' }>) {
  const loc = locate(model.pous[sel.pou]!, sel.id);
  if (!loc?.owner || !loc.ownerLoc) return null;
  const { owner, ownerLoc, branch, seq } = loc;
  const rest = owner.branches.filter((_, i) => i !== branch);
  const track = ownerLoc.seq.slice();
  const replacement = rest.length === 1 ? rest[0]! : [{ ...owner, branches: rest }];
  track.splice(ownerLoc.index, 1, ...replacement);
  return { track, owner, ownerLoc, branch, seq, from: ownerLoc.index - 1, to: ownerLoc.index + replacement.length };
}

export function startBranch(model: DocModel, sourceIds: Ids, sel: Sel, kind: Start, vars: VarInfo[], cut?: End): SfcBranch | string {
  const pi = sel.pou;
  const ids = { next: sourceIds.next, used: new Set(sourceIds.used) };
  if (kind !== 'move') {
    // A simultaneous path needs a transition after the last step to meet at.
    const pou = model.pous[pi]!;
    const seq = sel.kind === 'chart' ? pou.charts[sel.chart]?.items : undefined;
    const loc = sel.kind === 'el' ? locate(pou, sel.id) : seq?.length ? locate(pou, firstId(seq.at(-1)!)) : null;
    if (kind === 'sim' && loc) {
      const i = loc.index + Number(loc.item.t === 'trans');
      const item = loc.seq[i];
      if (item?.t === 'step' && loc.seq[i - 1]?.t === 'trans' && i === loc.seq.length - 1 && loc.where === 'top') {
        const at = { kind: 'el' as const, pou: pi, id: item.step.id };
        const extended = insertPair(model, ids, pi, at, vars);
        if (!extended.ok) return extended.error;
        model = extended.model;
        sel = at;
      }
    }
    const next = (kind === 'alt' ? altBranch : simBranch)(model, ids, pi, sel, vars);
    if (!next.ok) return next.error;
    if (next.sel?.kind !== 'el') return 'Select a step or transition first.';
    model = next.model;
    sel = next.sel;
  }
  if (sel.kind !== 'el') return 'Select an element in a branch first.';
  const lifted = lift(model, sel);
  if (!lifted) return 'Select an element in a branch first.';
  const { track, owner, seq, from, to } = lifted;
  const alt = owner.t === 'sel';
  const moving = kind === 'move';
  const fixed = alt && (owner.conv === null || !owner.branches.every(converges));
  if (moving && fixed) return 'A branch ending in a jump must keep its target. Edit the jump instead.';
  const first = seq[0]!;
  const field = first.t === 'step' ? first.step.name : first.t === 'trans' ? first.trans.text : '';
  const stops = track.flatMap((item, value) =>
    (alt ? item.t === 'step' || item.t === 'jump' : item.t === 'trans') ? [{ value, label: name(item) }] : []
  );
  return {
    model,
    ids,
    selected: sel,
    alt,
    moving: moving ? { seq, owner } : null,
    field,
    extra: 0,
    originalStart: from,
    originalJoin: to,
    from,
    to: moving && cut !== 'to' ? to : null,
    picking: cut ?? 'to',
    loose: cut,
    track,
    stops,
    fixed,
  };
}

// Render the rest of the sequence in place. When a two-way fork loses one
// path, bypass its two bars. Larger forks keep the bars for the remaining paths.
export function withoutBranch(drawn: SfcPou, { seq, owner }: NonNullable<SfcBranch['moving']>) {
  const lifted = new Set<number>();
  for (const item of itemsOf(seq)) {
    lifted.add(firstId(item));
    if (item.t === 'step') {
      if (item.step.block !== null) lifted.add(item.step.block);
      for (const action of item.step.actions) lifted.add(action.id);
    }
    if ((item.t === 'sel' || item.t === 'sim') && item.conv !== null) lifted.add(item.conv);
  }
  const bypass = new Map<number, number[]>();
  if (owner.branches.length === 2) {
    for (const e of drawn.elements) {
      if (e.localId !== owner.div && e.localId !== owner.conv) continue;
      bypass.set(e.localId, e.from.filter((id) => !lifted.has(id)));
      lifted.add(e.localId);
    }
  }
  const elements = drawn.elements.filter((e) => !lifted.has(e.localId)).map((e) => ({
    ...e,
    from: e.from.flatMap((id) => bypass.get(id) ?? (lifted.has(id) ? [] : [id])),
  }));
  return { chart: { ...drawn, elements }, lifted };
}

export const endpoints = (p: SfcBranch) => ({
  starts: p.stops.filter((s) => p.track[s.value]?.t !== 'jump' && s.value < p.stops.at(-1)!.value),
  ends: p.stops.filter((s) => s.value > p.from),
});

export function joinBranch(p: SfcBranch, ids: Ids, vars: VarInfo[]): Edited {
  const fail = (error: string): Edited => ({ ok: false, error });
  if (p.loose) return fail('Connect the loose end before applying.');
  const { selected, from, to, moving, alt } = p;
  if (!p.fixed && (to === null || !endpoints(p).starts.some((s) => s.value === from) || !endpoints(p).ends.some((s) => s.value === to)))
    return fail('Pick a compatible join after the start.');
  const pi = selected.pou;
  const tentative = { next: p.ids.next, used: new Set(p.ids.used) };
  let model = p.model;
  if (!moving) {
    if (!p.field.trim()) return fail(alt ? 'Enter a transition condition.' : 'Enter a step name.');
    const changed = alt ? setCondition(model, pi, selected.id, 'st', p.field) : renameStep(model, pi, selected.id, p.field, vars);
    if (!changed.ok) return changed;
    model = changed.model;
    for (let i = 0; i < p.extra; i++) {
      const last = locate(model.pous[pi]!, selected.id)!.seq.at(-1)!;
      const extended = insertPair(model, tentative, pi, { ...selected, id: firstId(last) }, vars);
      if (!extended.ok) return extended;
      model = extended.model;
    }
  }
  if (!p.fixed && to !== null && (from !== p.originalStart || to !== p.originalJoin)) {
    model = structuredClone(model);
    const { track, owner, ownerLoc, branch, seq } = lift(model, selected)!;
    const span = track.slice(from + 1, to);
    if (span.length === 1 && span[0]?.t === owner.t) {
      span[0].branches.splice(branch, 0, seq);
    } else {
      // If three or more paths shared the old bars, those bars remain in use.
      const bars = owner.branches.length > 2 ? { div: tentative.next++, conv: tentative.next++ } : {};
      track.splice(from + 1, span.length, { ...owner, ...bars, branches: branch === 0 ? [seq, span] : [span, seq] });
    }
    ownerLoc.seq.splice(0, ownerLoc.seq.length, ...track);
    const pou = model.pous[pi]!;
    const error = wellFormed(pou.charts[ownerLoc.chart]!.items, 'top');
    if (error) return fail(`Cannot join here. ${error}.`);
    pou.touched = true;
    model.rev++;
    tentative.used.add(pi);
  }
  ids.next = tentative.next;
  ids.used = tentative.used;
  return { ok: true, model, sel: selected };
}
