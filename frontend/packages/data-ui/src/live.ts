// Which names a watch asks a loaded runtime for, to show the live values of one data block
// (ADR-014 §2.8, D4b). Pure: nothing here reads the controller.
//
// The core has no read of a block's master copy: each program of the runtime that declares the
// block has its own copy, which the watch of that program's variables reads. A member is read
// from its writer's copy, which the VM makes equal to the master after every completed run of
// the writer's task and at every setpoint written into the member (plugins/runtime-vm/src/
// tasks.rs `finish` and `set`, pinned in RUN by plugins/runtime-vm/tests/data_blocks.rs): the
// value every other program takes. A member no
// program writes keeps its initial or kept value in every copy, so any declaring program's copy
// is its value; the runtime names only writers, so in a runtime of several programs a block no
// program writes has no program known to declare it, and is not read.

import { hasOneValue } from '@mythos/workbench-sdk';
import type { LiveAnswer, LoadedBlock, LoadedMember, LoadedRuntime } from './bridge';
import { sameName } from './model';

/** The most names one watch takes (`POST /api/v1/runtimes/:id/watch`, crates/mythos-core/src/api/runtimes.rs). */
export const WATCH_BOUND = 256;

/** Why a member of a block no program writes, in a runtime of several programs, is not read. */
export const NOBODY_WRITES =
  'No program writes any member of this block, and the runtime does not say which program declares it.';
/** Why a member past the watch's bound is not read. */
export const PAST_THE_BOUND = `A watch reads at most ${WATCH_BOUND} names: this member is past them and is not read.`;
/** Why a member of a type with no single value (a structure, an array, …) is not asked for. */
export const noSingleValue = (type: string) => `A ${type} has no single value to show; its members are not listed here.`;

/**
 * Whether loaded runtime `runtime` is project `projectId`'s: by the project the core lists it as
 * started for, compared exactly (both are stored directory names, and two that differ only in case
 * are two projects). Listed with `null`, no project was known when it was started and the core
 * refuses every watch naming a project for it: `unknown`, whatever the controller runs. Only when
 * the list does not give the field (a core older than it) does the project the controller runs
 * (`active`) say so, `unknown` while that is not known.
 */
export function whoseRuntime(
  runtime: Pick<LoadedRuntime, 'project'>,
  active: string | null | undefined,
  projectId: string
): 'mine' | 'elsewhere' | 'unknown' {
  if (typeof runtime.project === 'string') return runtime.project === projectId ? 'mine' : 'elsewhere';
  if (runtime.project === null) return 'unknown';
  if (active === undefined) return 'unknown';
  return active === projectId ? 'mine' : 'elsewhere';
}

/** One member of a block in a runtime, and how its value is read. */
export interface LiveRow {
  member: string;
  type: string;
  /** The program that writes it, as the runtime names it; `null`: none. */
  writer: string | null;
  /** The name the watch asks for; `null` when it is not asked (`why`). */
  asked: string | null;
  /** The program whose copy `asked` reads; `null` when not asked. */
  readFrom: string | null;
  /** Why it is not asked, when it is not. */
  why: string | null;
}

/** The name a runtime takes for member `member` of block `block` in program `program`'s copy. */
export const memberName = (several: boolean, program: string, block: string, member: string) =>
  several ? `${program}.${block}.${member}` : `${block}.${member}`;

/**
 * The PROGRAM names a runtime runs, as the runtimes list or a watch's `state` says them: its
 * `programs` when it lists them, else its `program` split at `, `.
 */
export function programsOf(runtime: Pick<LoadedRuntime, 'program' | 'programs'> | LiveAnswer['state']): string[] {
  if (Array.isArray(runtime.programs) && runtime.programs.length > 0) {
    return runtime.programs.flatMap((p) => (typeof p?.name === 'string' ? [p.name] : []));
  }
  return typeof runtime.program === 'string' ? runtime.program.split(', ').filter((p) => p !== '') : [];
}

/**
 * Whether a watch answered of the programs its names were built for (`built`, from the runtimes
 * list): the same PROGRAM names, without case and in any order. A name means another variable in
 * a runtime of other programs (`Line.n` is block Line's member in a runtime of one program, and
 * program Line's variable `n` in one of several), so an answer of others is not read by them.
 * An answer that names no program cannot be told to be of them.
 */
export function answeredOfBuilt(built: readonly string[], answer: LiveAnswer): boolean {
  const key = (names: readonly string[]) => names.map((n) => n.trim().toLowerCase()).sort();
  const answered = key(programsOf(answer.state));
  const wanted = key(built);
  return answered.length > 0 && answered.length === wanted.length && answered.every((n, k) => n === wanted[k]);
}

const isText = (value: unknown): value is string => typeof value === 'string';

/** A member as the runtime sent it, when it has the shape the core sends; otherwise nothing. */
function memberOf(value: unknown): LoadedMember | null {
  if (value === null || typeof value !== 'object') return null;
  const m = value as Record<string, unknown>;
  if (!isText(m.name) || !isText(m.type)) return null;
  if (m.writer !== null && !isText(m.writer)) return null;
  return { name: m.name, type: m.type, writer: m.writer };
}

/**
 * Block `block` as `runtime` holds it (`data`, matched without case), or `null` when it holds
 * none of that name. A member that does not have the shape the core sends is left out.
 */
export function heldBlock(runtime: LoadedRuntime, block: string): LoadedBlock | null {
  if (!Array.isArray(runtime.data)) return null;
  for (const entry of runtime.data as unknown[]) {
    if (entry === null || typeof entry !== 'object') continue;
    const b = entry as Record<string, unknown>;
    if (!isText(b.name) || !sameName(b.name, block)) continue;
    const members = Array.isArray(b.members) ? b.members.flatMap((m) => memberOf(m) ?? []) : [];
    return {
      name: b.name,
      type: isText(b.type) ? b.type : '',
      layout: isText(b.layout) ? b.layout : '',
      retain: b.retain === true,
      members,
    };
  }
  return null;
}

/**
 * What a watch of block `block` in `runtime` asks: the names, at most {@link WATCH_BOUND}, each
 * row's name and the copy it reads, how many members with a value are past the bound, and the
 * programs the names were built for (an answer of others is not read by them: `answeredOfBuilt`).
 * The rows are the runtime's members, in its order, never the saved block's.
 */
export function blockWatch(
  runtime: LoadedRuntime,
  block: string
): { names: string[]; rows: LiveRow[]; unread: number; programs: string[] } {
  const programs = programsOf(runtime);
  const held = heldBlock(runtime, block);
  if (held === null) return { names: [], rows: [], unread: 0, programs };
  const several = programs.length >= 2;
  // A member nobody writes is read from a program that declares the block: the first writer of
  // any of its members, or the runtime's one program.
  const declarer = held.members.find((m) => m.writer !== null)?.writer ?? (several ? null : (programs[0] ?? null));
  const names: string[] = [];
  let unread = 0;
  const rows = held.members.map((m): LiveRow => {
    const base = { member: m.name, type: m.type, writer: m.writer };
    if (!hasOneValue(m.type)) return { ...base, asked: null, readFrom: null, why: noSingleValue(m.type) };
    const from = m.writer ?? declarer;
    if (from === null) return { ...base, asked: null, readFrom: null, why: NOBODY_WRITES };
    if (names.length >= WATCH_BOUND) {
      unread += 1;
      return { ...base, asked: null, readFrom: null, why: PAST_THE_BOUND };
    }
    const asked = memberName(several, from, held.name, m.name);
    names.push(asked);
    return { ...base, asked, readFrom: from, why: null };
  });
  return { names, rows, unread, programs };
}
