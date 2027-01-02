// A branch remains outside the source and its ID allocator until the user joins it.
import { declareVariable, elementsOf, locate, newElement, seriesAt, type Edited, type Sel, type Spec } from './ldedit';
import type { DocModel, Ids, Item, VarInfo } from './ldmodel';
import type { CallChoice } from './calls';
import type { Route } from './BranchRoute';

export type Part = { spec: Spec; operand: string; call?: CallChoice };
export type LadderBranch = Route & {
  pou: number;
  net: number;
  path: number[];
  moving?: { at: number; lane: number; selected: number; join: number };
  parts: Part[];
  input: Part;
  // Shift+F9 can choose the join before the first instruction is inserted.
  waiting?: boolean;
};
export const contact = (): Part => ({ spec: { kind: 'contact' }, operand: '' });
const same = (a: number[], b: number[]) => a.join() === b.join();
const nameOf = (e: ReturnType<typeof elementsOf>[number]) => e.operand || e.instance || e.typeName || e.kind;

export function openPath(rung: Item[], sel: Sel, move = false): LadderBranch | string {
  const defaults = { pou: sel.pou, net: sel.net, parts: [], input: contact(), picking: 'to' as const };
  if (sel.kind === 'gap' && !move) {
    const lane = seriesAt(rung, sel.path);
    if (!lane?.[sel.index]) return 'Start before an instruction on the rung.';
    return { ...defaults, path: sel.path, from: sel.index, to: null };
  }
  if (sel.kind !== 'element') return 'Select a contact, call or insertion point first.';
  const a = locate(rung, sel.id);
  const b = locate(rung, sel.to ?? sel.id);
  if (!a || !b || !same(a.path, b.path)) return 'Choose both ends on one path.';
  if (!move) return { ...defaults, path: a.path, from: Math.min(a.index, b.index), to: sel.to === null ? null : Math.max(a.index, b.index) + 1 };
  const path = a.path.slice(0, -2);
  const at = a.path.at(-2);
  const lane = a.path.at(-1);
  const group = at === undefined ? null : seriesAt(rung, path)?.[at];
  if (at === undefined || lane === undefined || group?.t !== 'par') return 'Select an instruction in a parallel branch.';
  const rest = group.branches.filter((_, i) => i !== lane);
  if (rest.some((b) => !b.length)) return 'Fill or remove the empty path first.';
  const width = rest.length === 1 ? rest[0]!.length : 1;
  return { ...defaults, path, from: at, to: at + width, moving: { at, lane, selected: sel.id, join: at + width } };
}

const hasOutput = (items: Item[]) => elementsOf(items).some((e) => ['coil', 'return', 'jump'].includes(e.kind));

// An empty draft may choose a join before the instruction is known (Shift+F9).
// A held branch always has a known shape, even during a disconnect.
function joinProblem(terminal: boolean, spanOutput: boolean, pathOutput: boolean | null) {
  if (terminal) {
    if (!spanOutput || pathOutput === false) return 'Use a coil at the right rail, or rejoin before the output.';
  } else if (spanOutput || pathOutput) return 'A path with an output must end at the right rail.';
  return null;
}

// For relocation, expose the original series with the chosen path lifted off it.
// The remaining branches stay grouped, including any nested parallels.
export function ladderTrack(rung: Item[], plan: LadderBranch) {
  const series = seriesAt(rung, plan.path);
  if (!series) return null;
  const track = series.slice();
  const move = plan.moving;
  let held: Item[] | undefined;
  if (move) {
    const original = track[move.at];
    if (original?.t !== 'par') return null;
    held = original.branches[move.lane];
    const rest = original.branches.filter((_, i) => i !== move.lane);
    if (!held?.length || !rest.length) return null;
    track.splice(move.at, 1, ...(rest.length === 1 ? rest[0]! : [{ t: 'par' as const, branches: rest }]));
  }
  const labels = track.map((item, i) => {
    const el = elementsOf([item])[0];
    return { value: i, label: `${i + 1} · ${item.t === 'par' ? 'Parallel' : el ? nameOf(el) : 'Wire'}` };
  });
  const rail = endOfRung(rung, plan.path);
  const pathOutput = held ? hasOutput(held)
    : plan.input.spec.kind === 'coil' || plan.parts.some((part) => part.spec.kind === 'coil') ? true
    : plan.parts.length || plan.input.operand.trim() ? false : null;
  // Count output positions once so testing each socket stays constant time.
  const outputs = [0];
  for (const item of track) outputs.push(outputs.at(-1)! + Number(hasOutput([item])));
  const problem = (from: number, to: number) =>
    joinProblem(rail && to === track.length, outputs[to]! !== outputs[from]!, pathOutput);
  const starts = labels
    .filter(({ value }) => !held || !problem(value, value + 1) || !problem(value, track.length))
    .map((p) => ({ ...p, label: 'Before ' + p.label }));
  const ends = labels.slice(plan.from)
    .filter(({ value }) => !problem(plan.from, value + 1))
    .map((p) => ({ value: p.value + 1, label: 'After ' + p.label }));
  return { track, held, starts, ends, problem };
}

export function ladderDestination(rung: Item[], plan: LadderBranch, sel: Sel): number | null {
  if (sel.pou !== plan.pou || sel.net !== plan.net) return null;
  const layout = ladderTrack(rung, plan);
  if (!layout) return null;
  if (sel.kind === 'element') {
    const i = layout.track.findIndex((item) => elementsOf([item]).some((el) => el.id === (sel.to ?? sel.id)));
    return i < 0 ? null : i + Number(plan.picking === 'to');
  }
  if (sel.kind !== 'gap') return null;
  const move = plan.moving;
  if (same(sel.path, plan.path)) {
    const length = seriesAt(rung, plan.path)?.length ?? 0;
    return sel.index + (move && sel.index > move.at ? layout.track.length - length : 0);
  }
  if (move && same(sel.path.slice(0, -2), plan.path) && sel.path.at(-2) === move.at && sel.path.at(-1) !== move.lane) {
    const owner = seriesAt(rung, plan.path)?.[move.at];
    if (owner?.t === 'par' && owner.branches.length === 2) return move.at + sel.index;
  }
  return null;
}

function endOfRung(rung: Item[], path: number[]) {
  for (let i = 0; i < path.length; i += 2) {
    const seq = seriesAt(rung, path.slice(0, i));
    if (!seq || path[i] !== seq.length - 1) return false;
  }
  return true;
}

export function joinPath(model: DocModel, ids: Ids, plan: LadderBranch, vars: VarInfo[], parts: Part[]): Edited {
  const fail = (error: string): Edited => ({ ok: false, error });
  const { pou, net, from, to, moving } = plan;
  if (to === null || to <= from) return fail('Choose a point after the start to rejoin the rung.');
  let candidate = model;
  for (const part of parts) {
    const call = part.call;
    if (call?.declare && call.instance) {
      const d = declareVariable(candidate, pou, { name: call.instance, type: call.def.name, section: 'localVars' }, vars);
      if (!d.ok) return d;
      candidate = d.model;
    }
  }
  const m = structuredClone(candidate);
  const owner = m.pous[pou];
  const network = owner?.networks[net];
  const rung = network?.rung;
  if (!owner || !network || !rung) return fail('The network is no longer available.');
  const layout = ladderTrack(rung, plan);
  const series = seriesAt(rung, plan.path);
  if (!series || !layout || to > layout.track.length || from < 0) return fail('Choose points on the same path.');
  const { track, held } = layout;
  const parallel =
    held ??
    parts.map(({ spec, operand, call }, i): Item => {
      const el = newElement(spec, ids.next + i, call ? [call.def] : []);
      el.operand = operand.trim();
      if (call?.instance) el.instance = call.instance;
      return { t: 'el', el };
    });
  const span = track.slice(from, to);
  const last = parallel.at(-1);
  if (!last) return fail('Add a contact or a call before joining.');
  const terminal = to === track.length && endOfRung(rung, plan.path);
  const problem = joinProblem(terminal, hasOutput(span), hasOutput(parallel));
  if (problem) return fail(problem);
  if (!held && hasOutput(parallel.slice(0, -1))) return fail('A coil must be the last instruction.');
  const slot = moving?.lane ?? 1;
  const group = span.length === 1 && span[0]?.t === 'par' ? span[0] : { t: 'par' as const, branches: [span] };
  group.branches.splice(moving ? slot : group.branches.length, 0, parallel);
  track.splice(from, to - from, group);
  series.splice(0, series.length, ...track);
  if (!held) {
    ids.next += parts.length;
    ids.used.add(pou);
  }
  network.dirty = true;
  owner.touched = true;
  m.rev++;
  const selected = moving?.selected ?? elementsOf(parallel).at(-1)!.id;
  return { ok: true, model: m, sel: { kind: 'element', pou, net, id: selected, to: null } };
}
