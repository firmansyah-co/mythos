// What a module UI needs to show the values a runtime's watch answers (`POST
// /api/v1/runtimes/<id>/watch`, ADR-013 §2.8): whether they are current, and each as text in its
// declared type. Shared so that two pages showing one value judge it alike: the program editor
// (logic UI) and the live values of a data block (data UI) read the same rules from here.

/**
 * When a task runs (`TaskKind` of crates/mythos-module/src/protocol.rs, tagged by `type`). As the
 * module stores it every number is there; in a draft a number not typed yet is `null`, and one
 * left out takes the module's own default (`min_cycle_ms`, `phase_ms`: 0).
 */
export type TaskKind =
  | { type: 'cycle'; min_cycle_ms?: number | null }
  | { type: 'cyclic'; interval_ms: number | null; phase_ms?: number | null }
  | { type: 'startup' }
  | { type: 'event'; tag: string };

/** A task's kind as configured, in words: what the module stores, nothing assumed. */
export function describeKind(kind: TaskKind | null): string {
  if (kind === null) return 'UNKNOWN';
  switch (kind.type) {
    case 'cycle':
      return typeof kind.min_cycle_ms === 'number' && kind.min_cycle_ms > 0
        ? `cycle, at least ${kind.min_cycle_ms} ms from start to start`
        : 'cycle, one run after another';
    case 'cyclic':
      return `cyclic, every ${kind.interval_ms === null ? 'UNKNOWN' : `${kind.interval_ms} ms`}${typeof kind.phase_ms === 'number' && kind.phase_ms > 0 ? `, phase ${kind.phase_ms} ms` : ''}`;
    case 'startup':
      return 'startup, once when the runtime starts';
    case 'event':
      return `event, at each rising edge of ${kind.tag}`;
  }
}

/**
 * What a runtime says of one of its tasks (`TaskState` of crates/mythos-module/src/protocol.rs).
 * A time not measured is absent, never 0.
 */
export interface TaskState {
  name: string;
  kind: unknown;
  priority: number;
  programs: string[];
  watchdog_ms: number;
  runs: number;
  overruns: number;
  preemptions: number;
  last_run_us?: number | null;
  longest_run_us?: number | null;
  run_age_us?: number | null;
}

/** One variable of a watch: its value, or why it has none. */
export interface WatchedValue {
  variable: string;
  type: string | null;
  value: unknown;
  error: string | null;
  /** Whether an engineer holds it at this value, rather than the program. */
  forced?: boolean;
}

/** As much of a watch answer as the rules here read. */
export interface WatchAnswer {
  state: {
    mode: string;
    version: string;
    max_scan_us?: number;
    scan_age_us?: number | null;
    tasks?: TaskState[];
  };
  values: WatchedValue[];
  /** How long ago the runtime was read. */
  age_ms: number;
  /** How old an answer may be and still be given at once (absent from an older server). */
  fresh_ms?: number;
}

/** As much of a runtime of `GET /api/v1/runtimes` as {@link currencyOf} reads. */
export interface RuntimeTiming {
  /** Its versions, joined by `, `. */
  version: string;
  /** Its smallest cyclic interval; `null` when it has no cyclic task. */
  interval_ms: number | null;
}

/** How often a runtime's watched variables are read while a view shows them. */
export const WATCH_POLL_MS = 500;

/**
 * The clock every age a view judges is measured on: monotonic, so that setting the wall clock
 * (back an hour, or forward) neither keeps old values current nor puts off judging them.
 */
export const monotonicNow = (): number => performance.now();

/**
 * Whether the values of a watch answer are the program's current ones, and until when. `note`:
 * what the view's line adds of a task that has no cadence to judge it by (startup, event).
 */
export type Currency = { current: true; untilMs: number; note?: string } | { current: false; why: string };

const isAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const millis = (us: number) => `${(us / 1000).toFixed(3).replace(/\.?0+$/, '')} ms`;

/** The read is recent: within `fresh_ms` and one interval of asking. The first rule of both judges. */
export function readIsRecent(answer: WatchAnswer, sentAtMs: number, nowMs: number): Currency {
  const age: unknown = answer.age_ms;
  const fresh: unknown = answer.fresh_ms;
  if (!isAmount(age)) return { current: false, why: 'The controller does not say how old these values are.' };
  if (!isAmount(fresh)) return { current: false, why: 'The controller does not say for how long its values are current.' };
  const allowed = fresh + WATCH_POLL_MS;
  const read = age + Math.max(0, nowMs - sentAtMs);
  if (read > allowed) {
    return {
      current: false,
      why: `They were read ${Math.round(read)} ms ago and no newer answer has come: an answer is current for ${fresh} ms, and one is asked for every ${WATCH_POLL_MS} ms.`,
    };
  }
  return { current: true, untilMs: sentAtMs + allowed - age };
}

/**
 * Whether the values of `answer`, asked for at `sentAtMs`, are what the program does at `nowMs`
 * (both `monotonicNow`; ADR-013 §2.8). Both bounds are worked out from what the controller says, none is a
 * constant of this view's:
 *
 * - the read is recent: its age (`age_ms` and the time since it came) is within `fresh_ms`, the
 *   oldest answer the route gives as current, and one interval of asking (`WATCH_POLL_MS`). An
 *   answer older than that should have been replaced and was not: asking has stopped getting
 *   answers (a request left hanging, a core no longer reading the runtime);
 * - in RUN, the program was scanning when read: its last scan had completed within two of its
 *   intervals and its longest scan (`scan_age_us` against `interval_ms` and `max_scan_us`), the
 *   interval taken only from a `runtime` of the version that answered (another version's
 *   interval is not this program's: a list read before a load still names the old one). A
 *   scan starting less than an interval late is on time (the VM's scan thread counts an overrun
 *   from one interval), so on time a program completes one at least that often; past it, its
 *   scan thread has stopped or fallen behind, and the values are older than the program's own
 *   cycle (a runtime still saying RUN, before its watchdog's ten intervals have passed).
 *
 * What it needs and is not told makes the values not current, never current.
 */
export function currencyOf(answer: WatchAnswer, sentAtMs: number, runtime: RuntimeTiming, nowMs: number): Currency {
  const recent = readIsRecent(answer, sentAtMs, nowMs);
  if (!recent.current) return recent;
  if (answer.state.mode === 'run') {
    const scan: unknown = answer.state.scan_age_us;
    const longest: unknown = answer.state.max_scan_us;
    const interval: unknown = runtime.interval_ms;
    if (!isAmount(scan)) return { current: false, why: 'The runtime does not say when the program last completed a scan.' };
    if (!isAmount(longest)) return { current: false, why: 'The runtime does not say how long the program’s longest scan took.' };
    if (runtime.version !== answer.state.version) {
      return {
        current: false,
        why: `The runtimes were read of version ${runtime.version} and the values are of version ${answer.state.version}: the interval of the version that answered is not known yet.`,
      };
    }
    if (!isAmount(interval) || interval === 0) return { current: false, why: 'The program’s interval is not known.' };
    const bound = 2 * interval * 1000 + longest;
    if (scan > bound) {
      return {
        current: false,
        why: `When read, the program had completed no scan for ${millis(scan)}, past the ${millis(bound)} within which a program scanning every ${interval} ms completes one (two intervals and its longest scan): it is not scanning on time.`,
      };
    }
  }
  return recent;
}

/** The kind of a task as the runtime said it, when it is one known here; `null` otherwise. */
function kindOf(kind: unknown): TaskKind | null {
  if (kind === null || typeof kind !== 'object') return null;
  const type = (kind as { type?: unknown }).type;
  return type === 'cycle' || type === 'cyclic' || type === 'startup' || type === 'event' ? (kind as TaskKind) : null;
}

/**
 * Whether the values of `answer` are what PROGRAM `program` does at `nowMs`, in a runtime with its
 * tasks written out (ADR-013 §2.19): judged by the answer's own task that runs it, never by the
 * runtime's smallest interval nor its `scan_age_us`, which a runtime of two tasks does not send.
 * The read is recent as in {@link currencyOf}; in RUN, the task ended a run within:
 *
 * - cyclic: two of its intervals and its longest run, as a program alone;
 * - cycle: its watchdog and its longest run (past its watchdog the runtime faults);
 * - startup and event: no bound, since nothing says when it should run again: current while the
 *   read is recent, with how long before the read it last ended a run in `note`.
 *
 * No figure is invented for what the runtime does not say: it makes the values not current.
 */
export function taskCurrencyOf(answer: WatchAnswer, program: string, sentAtMs: number, nowMs: number): Currency {
  const recent = readIsRecent(answer, sentAtMs, nowMs);
  if (!recent.current || answer.state.mode !== 'run') return recent;
  const wanted = program.trim().toLowerCase();
  const tasks: TaskState[] = Array.isArray(answer.state.tasks) ? answer.state.tasks : [];
  const task = tasks.find((t) => Array.isArray(t.programs) && t.programs.some((p) => p.trim().toLowerCase() === wanted));
  if (task === undefined) return { current: false, why: `The runtime does not say which of its tasks runs ${program}.` };
  const age: unknown = task.run_age_us;
  const longest: unknown = task.longest_run_us;
  if (!isAmount(age)) return { current: false, why: `Task ${task.name} has not ended a run since the runtime was put in RUN.` };
  if (!isAmount(longest)) return { current: false, why: `The runtime does not say how long task ${task.name}'s longest run took.` };
  const kind = kindOf(task.kind);
  if (kind === null) return { current: false, why: `The runtime does not say what kind of task ${task.name} is.` };
  if (kind.type === 'cyclic') {
    const interval: unknown = kind.interval_ms;
    if (!isAmount(interval) || interval === 0) return { current: false, why: `The interval of task ${task.name} is not known.` };
    const bound = 2 * interval * 1000 + longest;
    if (age > bound) {
      return {
        current: false,
        why: `When read, task ${task.name} had ended no run for ${millis(age)}, past the ${millis(bound)} within which a task run every ${interval} ms ends one (two intervals and its longest run): it is not running on time.`,
      };
    }
    return recent;
  }
  if (kind.type === 'cycle') {
    const watchdog: unknown = task.watchdog_ms;
    if (!isAmount(watchdog) || watchdog === 0) return { current: false, why: `The watchdog of task ${task.name} is not known.` };
    const bound = watchdog * 1000 + longest;
    if (age > bound) {
      return {
        current: false,
        why: `When read, task ${task.name} had ended no run for ${millis(age)}, past the ${millis(bound)} within which a cycle task under a watchdog of ${watchdog} ms ends one (its watchdog and its longest run): it is not running on time.`,
      };
    }
    return recent;
  }
  return { ...recent, note: `Task ${task.name} last ended a run ${millis(age)} before the read; it runs ${describeKind(kind)}.` };
}

// ---------------------------------------------------------------------------------------------
// A watched variable's value as text, in its declared type. What does not have the shape its
// type declares gives `null`, so the caller shows no value instead of a guess.
// ---------------------------------------------------------------------------------------------

export const INTEGER_TYPES: ReadonlySet<string> = new Set(['SINT', 'INT', 'DINT', 'LINT']);

/** The length of a `STRING[n]` (the name the compiler gives the type), or null. */
function stringLength(type: string): number | null {
  const found = /^STRING\[(\d+)\]$/.exec(type);
  return found ? Number(found[1]) : null;
}

/** The types whose variables have one value to show. */
export function hasOneValue(type: string): boolean {
  return (
    type === 'BOOL' ||
    type === 'REAL' ||
    type === 'LREAL' ||
    type === 'TIME' ||
    INTEGER_TYPES.has(type) ||
    stringLength(type) !== null
  );
}

/**
 * A STRING as Structured Text writes it: between quotes, `$` and `'` as `$$` and `$'`, and a
 * character that is not printable as `$` and its two hexadecimal digits. Each character of
 * the value is one byte of the string; a code past 255 is not one, and gives null.
 */
function stringLiteral(value: string, length: number): string | null {
  const chars = Array.from(value);
  if (chars.length > length) return null;
  let text = "'";
  for (const ch of chars) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0xff) return null;
    if (ch === '$') text += '$$';
    else if (ch === "'") text += "$'";
    else if (code >= 0x20 && code <= 0x7e) text += ch;
    else text += `$${code.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return `${text}'`;
}

export function formatVariable(type: string, value: unknown): string | null {
  if (type === 'BOOL') return typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : null;
  const length = stringLength(type);
  if (length !== null) return typeof value === 'string' ? stringLiteral(value, length) : null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (INTEGER_TYPES.has(type)) return Number.isInteger(value) ? String(value) : null;
  // A REAL is a 32-bit float carried as a double: more digits than it has would be noise.
  if (type === 'REAL') return String(Number(value.toPrecision(7)));
  if (type === 'LREAL') return String(Number(value.toPrecision(15)));
  // A TIME is its nanoseconds; shown in milliseconds, to the microsecond.
  if (type === 'TIME') return Number.isInteger(value) ? `${Number((value / 1e6).toFixed(3))} ms` : null;
  return null;
}
