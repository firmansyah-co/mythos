// The open project's control programs: what the logic module has stored, the engineer's draft
// of each, what the last check and the last build said, and what the controller's runtimes are
// doing. Nothing here runs a program: loading is saving a built instance into the project's
// runtimes, which the core does.

import { create } from 'zustand';
import {
  api,
  host,
  log,
  problemsOf,
  type ApplyAnswer,
  type BuildResult,
  type CheckResult,
  type ConfigProblem,
  type Language,
  type ProgramEntry,
  type RuntimeLoad,
  type RuntimeStatus,
  type TaskState,
  type Variable,
  type WatchAnswer,
} from './bridge';
import { describeKind, type TaskConfig, type TaskKind } from './runtimes';

export interface ProgramDoc {
  /** The settings being edited. */
  entry: ProgramEntry;
  /** The settings as the module has them, serialized, to tell whether they changed. */
  savedEntry: string;
  /** The source being edited; `null` until it has been read. */
  source: string | null;
  /** The source as the module has it. */
  savedSource: string | null;
  /** Why the source could not be read. */
  readError: string | null;
  /** The last check, and the text it was a check of. */
  check: CheckResult | null;
  checkedSource: string | null;
  /**
   * The project's library changed (`LOGIC_LIBRARY_CHANGED`) since the last check was asked: it
   * is the check of an earlier library, and says nothing of this one.
   */
  libraryStale: boolean;
  /**
   * The project's user types or data blocks changed (the data module's `DATA_CHANGED`) since the
   * last check was asked: it is a check with earlier types and blocks.
   */
  dataStale: boolean;
  /** The variables of the last text that compiled, and that text. */
  variables: Variable[] | null;
  variablesSource: string | null;
  /**
   * The PROGRAM name that check declared (its `program`): what a runtime of several programs
   * names these variables by. `null` when the check that gave them did not say.
   */
  variablesProgram: string | null;
  /**
   * The version that check answered: for a program of a configured runtime, its version in that
   * runtime. What a runtime must run for its PROGRAM `variablesProgram` to be this program's
   * build: the controller does not say which project program a running build was made from.
   */
  variablesVersion: string | null;
  /**
   * What changed since the check that gave the variables, other than the text: the library, the
   * project's types and data blocks, or both. `null` while they are of the library and types now.
   */
  variablesStale: StaleCause | null;
  /** The last build this workbench made, and whether it was loaded. */
  built: BuildResult | null;
  loaded: ApplyAnswer | null;
  /** Why the runtime did not start what was loaded, when the controller said it did not. */
  startFailure: string | null;
}

export type Busy = 'saving' | 'checking' | 'loading' | 'commanding' | 'forcing' | 'creating' | 'removing' | null;
export type Phase = 'idle' | 'reading' | 'ready' | 'unreadable';

/** The controller's runtimes as last read, or why they could not be. */
export interface RuntimesView {
  /** `null`: never read. */
  runtimes: RuntimeStatus[] | null;
  /** The runtime modules installed (their `provides`); `null`: never read. */
  modules: string[] | null;
  /** Why the last read failed. While set, `runtimes` is what was read before, not what is. */
  error: string | null;
  /** When the last read that succeeded was sent (ms, `monotonicNow`). */
  readAtMs: number | null;
  /**
   * The runtimes configured in the logic module (its `logic/tasks.json`, ADR-013 §2.19), read
   * with the controller's: for each program a configured runtime runs, by its name in lower
   * case, that runtime's id. A program in none runs alone, as a runtime of its own name.
   * `null`: not known, never read or the last read failed (`configuredError`). Left out of a
   * view, the editor reads the controller's runtimes alone, as before there were configured
   * runtimes.
   */
  configured?: Record<string, string> | null;
  /** Why the configured runtimes could not be read. */
  configuredError?: string | null;
  /**
   * Read with `configured`: for each program a configured runtime runs, by its name in lower
   * case, that runtime's id and the task, as configured, that runs it. `null` when not known.
   */
  assigned?: Record<string, Assignment> | null;
}

/** The configured runtime and task that run a program, as the logic module's configuration says. */
export interface Assignment {
  runtime: string;
  task: TaskConfig;
}

/** The variables of a running program as last read, or why they could not be. */
export interface WatchView {
  /** `null`: not read, or the last read failed: nothing read before is shown as a value. */
  answer: WatchAnswer | null;
  error: string | null;
  /**
   * When the request `answer` answers was sent (ms, `monotonicNow`); `null` with no answer. Not
   * when it came: the time it spent in transit is time its values aged, so the send time is a
   * bound on their age that never says them younger than they are.
   */
  sentAtMs: number | null;
}

/** How often the running program's variables are read while its editor is open. */
export const WATCH_POLL_MS = 500;

/**
 * The key of a watch in the store: the runtime asked and the exact list of names sent, in their
 * order and spelling, as the core keys a watch. Two lists of one runtime are two entries, so no
 * view is shown the values another view asked for.
 */
export const watchKey = (runtime: string, names: readonly string[]): string => JSON.stringify([runtime, names]);

/**
 * The clock every age the editor judges is measured on: monotonic, so that setting the wall
 * clock (back an hour, or forward) neither keeps old values current nor puts off judging them.
 */
export const monotonicNow = (): number => performance.now();

/**
 * How long the runtimes may go unanswered before what was read of them is the last known state,
 * not the current one: the rule of Settings → Runtimes (`RUNTIMES_STALE_AFTER_MS`, 3 s for a list
 * read once a second), reused for the same list read as often.
 */
export const RUNTIMES_STALE_AFTER_MS = 3000;

/**
 * Whether the values of a watch answer are the program's current ones, and until when. `note`:
 * what the view's line adds of a task that has no cadence to judge it by (startup, event).
 */
export type Currency = { current: true; untilMs: number; note?: string } | { current: false; why: string };

const isAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const millis = (us: number) => `${(us / 1000).toFixed(3).replace(/\.?0+$/, '')} ms`;

/** The read is recent: within `fresh_ms` and one interval of asking. The first rule of both judges. */
function readIsRecent(answer: WatchAnswer, sentAtMs: number, nowMs: number): Currency {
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
export function currencyOf(answer: WatchAnswer, sentAtMs: number, runtime: RuntimeStatus, nowMs: number): Currency {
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

/** The kind of a task as the runtime said it, when it is one this editor knows; `null` otherwise. */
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

export interface ProgramsState {
  projectId: string | null;
  phase: Phase;
  loadError: string | null;
  programs: ProgramDoc[];
  busy: Busy;
  /** Why the last request failed. */
  error: string | null;
  /**
   * The core's `problems` with the refusal that `error` says, verbatim (a refused save of the
   * project's runtimes); shown only beside that error.
   */
  refusedProblems: { error: string; problems: ConfigProblem[] } | null;
  runtimes: RuntimesView;
  /** By watchKey(runtime, names): a list as the core keys it. */
  watches: Record<string, WatchView>;

  load: (projectId: string) => Promise<void>;
  reset: () => void;
  create: (name: string, language?: Language) => Promise<string | null>;
  /** Read the program's source again, unless it has changes here: someone else saved it. */
  reread: (name: string) => Promise<void>;
  /**
   * The project's library changed: every last check is of an earlier library, and every program
   * whose source was read is checked again, quietly.
   */
  libraryChanged: () => void;
  /** The project's user types or data blocks changed: the same, for that cause. */
  dataChanged: () => void;
  remove: (name: string) => Promise<boolean>;
  open: (name: string) => Promise<void>;
  setSource: (name: string, source: string) => void;
  setSettings: (name: string, change: Partial<ProgramEntry>) => void;
  discard: (name: string) => void;
  save: (name: string) => Promise<boolean>;
  /**
   * Check the text in the editor. `quiet`: the check the Ladder Diagram editor makes by itself
   * after an edit, which neither marks the editor busy nor reports a failure as an error.
   */
  check: (name: string, quiet?: boolean) => Promise<void>;
  /**
   * Save, check, build, and put what was built into the project's runtimes. With `cold`, it
   * starts from its initial values, RETAIN ones included, instead of being changed online.
   */
  download: (name: string, cold?: boolean) => Promise<boolean>;
  /** Take the program out of the project's runtimes. */
  unload: (name: string) => Promise<boolean>;
  command: (name: string, run: boolean) => Promise<void>;
  /** Hold a variable of the running program at a value. */
  force: (name: string, variable: string, value: number | boolean) => Promise<boolean>;
  /** Release one forced variable of the running program, or every one with `null`. */
  release: (name: string, variable: string | null) => Promise<boolean>;
  readRuntimes: () => Promise<void>;
  /**
   * The project's configured runtimes changed (`LOGIC_RUNTIMES_CHANGED`): a program's version in
   * its runtime depends on its task, so every program read is checked again, quietly.
   */
  runtimesChanged: () => void;
  /** Read this list of names of a runtime, kept under `watchKey(runtime, names)`. */
  readWatch: (runtime: string, names: string[]) => Promise<void>;
  /**
   * Hold the list's values while a view shows them; the returned function lets go. The values
   * are dropped when the last holder of the list lets go, never while another still holds it.
   */
  holdWatch: (runtime: string, names: string[]) => () => void;
}

/** A value as text with every object's keys in one fixed order (the module sorts them). */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        )
      : inner
  );
}

/** How the controller says the runtime of program `name` started at this load, if it says. */
export function loadOf(answer: ApplyAnswer | null, name: string): RuntimeLoad | null {
  return answer?.changes?.runtimes?.find((load) => load.runtime === name) ?? null;
}

/**
 * How a loaded program started, in one sentence that claims what the controller said and
 * nothing more: changed online only when it says so.
 */
export function describeStart(load: RuntimeLoad | null): string {
  if (load === null) return 'The controller did not say how it started.';
  const notCarried = load.dropped.length + load.initialized.length;
  switch (load.start) {
    case 'online':
      return (
        `Changed online: it took over the running version's variables (${load.carried ?? 'UNKNOWN'} carried over) and scans on without a restart.` +
        (notCarried > 0
          ? ` ${load.dropped.length} of the running version's did not carry over, and ${load.initialized.length} of its own started from their initial values.`
          : '')
      );
    case 'warm':
      return `Not changed online${load.why ? `: ${load.why}` : ''}. Its RETAIN variables start from the values kept for them${(load.not_given ?? []).length > 0 ? ', except those listed as not given' : ''}, every other variable from its initial value.`;
    case 'cold':
      return 'Loaded cold: every variable starts from its initial value, RETAIN ones included.';
    case 'unknown':
      return `How its variables started is not known${load.why ? `: ${load.why}` : ''}.`;
  }
}

export function isDirty(doc: ProgramDoc): boolean {
  return doc.source !== doc.savedSource || canonical(doc.entry) !== doc.savedEntry;
}

/**
 * Whether an open program follows a source saved elsewhere (an agent over MCP, another workbench)
 * by reading it again: a diagram, LD, FBD or SFC, whose view draws the saved text. A chart above
 * all: until its editor (ADR-013 L3d-3) it is only ever written elsewhere, and a view left on an
 * older text would never be live (its check's version is not the runtime's).
 */
export const followsSavedSource = (language: string): boolean => language === 'ld' || language === 'fbd' || language === 'sfc';

export function anyDirty(state: Pick<ProgramsState, 'programs'>): boolean {
  return state.programs.some(isDirty);
}

/**
 * Whether the last check is of the text now in the editor, with the library and the project's
 * types and data blocks as they are now.
 */
export function checkIsCurrent(doc: ProgramDoc): boolean {
  return doc.check !== null && doc.checkedSource === doc.source && !doc.libraryStale && !doc.dataStale;
}

/** What changed since the last check other than the text, when something did. */
export type StaleCause = 'library' | 'data' | 'both';

export function staleCause(doc: ProgramDoc): StaleCause | null {
  if (doc.libraryStale && doc.dataStale) return 'both';
  if (doc.libraryStale) return 'library';
  if (doc.dataStale) return 'data';
  return null;
}

/**
 * How what the controller runs compares with this program, in words that claim no more than
 * is known. The runtime of a program running alone has the program's name as its id. A program
 * that the logic module's configuration puts in a runtime (ADR-013 §2.19) is `loaded` in it with
 * `owner` (that runtime's id and the PROGRAM it runs this program as) when the controller lists
 * that runtime and it runs the PROGRAM the program's last good check declared; otherwise it is
 * `unknown` with that runtime's id in `runtime`. Either way the commands that act on a runtime as
 * a whole (Load, Run, Stop, Unload) are not offered for it: they are the runtime's own editor's.
 */
export type RunState =
  | { kind: 'unknown'; why: string; runtime?: string }
  | { kind: 'not-loaded' }
  | { kind: 'loaded'; runtime: RuntimeStatus; stale: boolean; owner?: Owner };

/**
 * The configured runtime that runs a program, and the PROGRAM it runs it as. `other`: why what
 * that runtime runs as PROGRAM `program` is not known to be this program's build (its version is
 * not the one of this program's last good check: an older build of it, or another project
 * program's that declares the same PROGRAM); `null` when it is. Its values are not shown as this
 * program's, and its variables are not forced nor released from this program's editor, unless
 * `other` is `null`.
 */
export interface Owner {
  id: string;
  program: string;
  other: string | null;
}

/** The PROGRAM names a runtime runs: its `programs`, else its joined `program`. */
export function programsIn(runtime: RuntimeStatus): string[] {
  if (Array.isArray(runtime.programs) && runtime.programs.length > 0) return runtime.programs.map((p) => p.name);
  return runtime.program === '' ? [] : runtime.program.split(', ');
}

/**
 * The version of PROGRAM `program` among `programs` (each name and version), else the one at its
 * place in the joined `version`; `null` when it is not among them.
 */
function versionAmong(
  programs: Array<{ name: string; version: string }> | undefined,
  joinedProgram: string,
  joinedVersion: string,
  program: string
): string | null {
  const wanted = program.trim().toLowerCase();
  if (Array.isArray(programs) && programs.length > 0) {
    return programs.find((p) => p.name.trim().toLowerCase() === wanted)?.version ?? null;
  }
  const at = joinedProgram.split(', ').findIndex((p) => p.trim().toLowerCase() === wanted);
  return at < 0 ? null : (joinedVersion.split(', ')[at] ?? null);
}

/** The version of this program that the runtime of `state` runs: its own in a configured runtime. */
export function runningVersion(state: RunState & { kind: 'loaded' }): string | null {
  const { runtime, owner } = state;
  return owner === undefined ? runtime.version : versionAmong(runtime.programs, runtime.program, runtime.version, owner.program);
}

/** The version of this program a watch answered of: its own in a configured runtime. */
export function answeredVersion(state: RunState & { kind: 'loaded' }, answer: WatchAnswer): string | null {
  const { owner } = state;
  return owner === undefined
    ? answer.state.version
    : versionAmong(answer.state.programs, answer.state.program, answer.state.version, owner.program);
}

/**
 * The PROGRAM a variable's name starts with in the runtime of `state`: the owner's PROGRAM when the
 * runtime lists two programs or more, `null` otherwise (with one program a name is its bare path,
 * even in a configured runtime, as the VM splits it).
 */
export function prefixOf(state: RunState): string | null {
  if (state.kind !== 'loaded' || state.owner === undefined) return null;
  const runs = programsIn(state.runtime);
  return runs.length > 1 ? state.owner.program : null;
}

/** A variable's name as the runtime takes it: `<program>.<path>`, or the bare path when `program` is `null`. */
export const runtimeName = (program: string | null, path: string): string => (program === null ? path : `${program}.${path}`);

/**
 * The path in the program of a name the runtime gave back, when it is of `program` (`null`: the
 * name is the path); `null` when it is another program's. Case and spaces do not count.
 */
export function pathIn(program: string | null, name: string): string | null {
  if (program === null) return name;
  const dot = name.indexOf('.');
  if (dot < 0) return null;
  return name.slice(0, dot).trim().toLowerCase() === program.trim().toLowerCase() ? name.slice(dot + 1) : null;
}

/** The configured runtime that runs program `name`, if the logic module says one does. */
const configuredOf = (name: string, view: RuntimesView): string | undefined => {
  const configured = view.configured;
  const key = name.toLowerCase();
  return configured && Object.hasOwn(configured, key) ? configured[key] : undefined;
};

/**
 * What runs program `name`. `program` is the PROGRAM name its last good check declared
 * (`variablesProgram`): which of a configured runtime's programs it is, matched without case;
 * `version` the version that check answered (`variablesVersion`), which the runtime must run as
 * that PROGRAM for its build to be taken as this program's (`Owner.other`).
 */
export function runState(name: string, view: RuntimesView, program: string | null = null, version: string | null = null): RunState {
  if (view.runtimes === null) {
    return { kind: 'unknown', why: view.error ?? 'the runtimes have not been read yet' };
  }
  const runtime = view.runtimes.find((r) => r.id === name);
  // Which runtime runs a program is the logic module's configuration, never a guess from the
  // controller's runtimes: those name the PROGRAM a source declares, which need not be the
  // program's name (a program alone may declare any, and a copy of another's text declares that
  // one's). After a failed read, the configuration and the runtimes read last are the last known.
  const owner = configuredOf(name, view);
  if (owner !== undefined) {
    const running = view.runtimes.find((r) => r.id === owner);
    // Its build alone, loaded before it was put in the runtime: it runs, and Load cannot replace it.
    const alone = runtime ? `; its build alone, loaded before, still runs as runtime ${name}` : '';
    const unknown = (why: string): RunState =>
      // What was read before the failure is not what is.
      ({ kind: 'unknown', runtime: owner, why: view.error ?? `${why}${alone}` });
    if (!running) return unknown(`program ${name} is in runtime ${owner}, which is not loaded`);
    if (program === null) {
      return unknown(`program ${name} runs in runtime ${owner}; which of its programs it is, is known once this text has compiled`);
    }
    const runs = programsIn(running);
    const matched = runs.find((p) => p.trim().toLowerCase() === program.trim().toLowerCase());
    if (matched === undefined) {
      return unknown(`program ${name} runs in runtime ${owner}, which runs ${runs.join(', ')} and no PROGRAM ${program}: load runtime ${owner} to run this text`);
    }
    // The controller does not say which project program a running build was made from: two
    // project programs may declare one PROGRAM, and a runtime keeps running the build it was
    // loaded with after the configuration changes. Only the version tells this program's build.
    const inRuntime = versionAmong(running.programs, running.program, running.version, matched);
    const other =
      version !== null && inRuntime === version
        ? null
        : `runtime ${owner} runs version ${inRuntime ?? 'UNKNOWN'} of PROGRAM ${matched}, and the last text of program ${name} that compiled builds version ${version ?? 'UNKNOWN'}: what it runs is another build of ${name}, or another program's of that PROGRAM name; load runtime ${owner} to run this text`;
    return { kind: 'loaded', runtime: running, stale: view.error !== null, owner: { id: owner, program: matched, other } };
  }
  if (view.error !== null) {
    // What was read before the failure is not what is: it is shown only as the last known.
    return runtime
      ? { kind: 'loaded', runtime, stale: true }
      : { kind: 'unknown', why: view.error };
  }
  if (!runtime && view.configured === null) {
    // It may run in a configured runtime: not said to be not loaded.
    return {
      kind: 'unknown',
      why: `whether program ${name} runs in a runtime configured in the logic module is not known: ${view.configuredError ?? 'the configured runtimes have not been read yet'}`,
    };
  }
  return runtime ? { kind: 'loaded', runtime, stale: false } : { kind: 'not-loaded' };
}

/**
 * Why no command for the runtime as a whole (Load, Load cold, Run, Stop, Unload) is offered, when
 * the program runs in a runtime of another id: those are that runtime's, in its own editor. `null`
 * otherwise. Forcing and releasing this program's own variables stay offered in a runtime it is
 * known to run in.
 */
export function inOtherRuntime(state: RunState, name: string): string | null {
  if (state.kind === 'loaded' && state.owner !== undefined) {
    return `Program ${name} runs in runtime ${state.owner.id}: run, stop, load and unload it there.`;
  }
  return state.kind === 'unknown' && state.runtime !== undefined ? state.why : null;
}

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const docOf = (entry: ProgramEntry): ProgramDoc => ({
  entry,
  savedEntry: canonical(entry),
  source: null,
  savedSource: null,
  readError: null,
  check: null,
  checkedSource: null,
  libraryStale: false,
  dataStale: false,
  variables: null,
  variablesSource: null,
  variablesProgram: null,
  variablesVersion: null,
  variablesStale: null,
  built: null,
  loaded: null,
  startFailure: null,
});

/**
 * `doc` with the answer of a check of `source`. A text that compiled gives the variables. The
 * answer is of the library and the types as they are, unless they changed after it was asked
 * (see {@link asOf}).
 */
const checked = (doc: ProgramDoc, result: CheckResult, source: string): ProgramDoc => ({
  ...doc,
  check: result,
  checkedSource: source,
  libraryStale: false,
  dataStale: false,
  ...(result.ok && result.variables
    ? { variables: result.variables, variablesSource: source, variablesProgram: result.program ?? null, variablesVersion: result.version ?? null, variablesStale: null }
    : {}),
});

/** `cause` with `added` to it. */
const withCause = (cause: StaleCause | null, added: 'library' | 'data'): StaleCause =>
  cause === null || cause === added ? added : 'both';

const EMPTY_RUNTIMES: RuntimesView = {
  runtimes: null,
  modules: null,
  error: null,
  readAtMs: null,
  configured: null,
  configuredError: null,
  assigned: null,
};

/** The configured runtimes' answer of the logic module, as far as this editor reads it. */
interface ConfiguredAnswer {
  runtimes: Array<{ id: string; tasks: TaskConfig[] }>;
}

/** The configured runtime and task of program `name`; `null` in none; `undefined` while that is not known. */
export function assignmentOf(name: string, view: RuntimesView): Assignment | null | undefined {
  const assigned = view.assigned;
  if (assigned === null || assigned === undefined) return undefined;
  const key = name.toLowerCase();
  return Object.hasOwn(assigned, key) ? (assigned[key] ?? null) : null;
}

/**
 * Which configured runtime of the logic module runs each program of `projectId`, by program
 * name in lower case (the module compares names without case), or why that is not known.
 */
async function readConfigured(
  projectId: string | null
): Promise<Pick<RuntimesView, 'configured' | 'configuredError' | 'assigned'>> {
  if (!projectId) return { configured: null, configuredError: 'no project is open', assigned: null };
  try {
    const answer = await host().api<ConfiguredAnswer>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/logic/runtimes`
    );
    const configured: Record<string, string> = {};
    const assigned: Record<string, Assignment> = {};
    for (const runtime of answer.runtimes) {
      for (const task of runtime.tasks) {
        for (const program of task.programs) {
          configured[program.toLowerCase()] ??= runtime.id;
          assigned[program.toLowerCase()] ??= { runtime: runtime.id, task };
        }
      }
    }
    return { configured, configuredError: null, assigned };
  } catch (cause) {
    return { configured: null, configuredError: message(cause), assigned: null };
  }
}

const EMPTY = {
  projectId: null,
  phase: 'idle' as Phase,
  loadError: null,
  programs: [] as ProgramDoc[],
  busy: null as Busy,
  error: null,
  refusedProblems: null,
  runtimes: EMPTY_RUNTIMES,
  watches: {} as Record<string, WatchView>,
};

/**
 * Requests overlap (each is asked on time, whether the one before has come back or not), and an
 * answer may come after a newer one: each is numbered when asked, and one older than what was
 * last applied, or than a drop or a reset, is not applied. Numbers grow across every program.
 */
let asked = 0;
/** The newest request applied (or dropped) for each list's watch, by `watchKey`. */
const watchApplied = new Map<string, number>();
/** How many views hold each list's values, by `watchKey`. */
const watchHolders = new Map<string, number>();
/** The newest runtimes request asked, and the newest applied. */
let runtimesAsked = 0;
let runtimesApplied = 0;
/** Nothing asked before this was applied: the store was reset after it was asked. */
let floor = 0;
/** The newest read of the list of programs: an answer to an older one is not applied. */
let listAsked = 0;
/** Fires when no read of the runtimes has come back for `RUNTIMES_STALE_AFTER_MS`. */
let runtimesOverdue: ReturnType<typeof setTimeout> | null = null;
/** The newest check applied (or failed) for each program, by program name. */
const checkApplied = new Map<string, number>();
/** How many times the library, and the project's types and blocks, were heard to change. */
let libraryChanges = 0;
let dataChanges = 0;

/** What had changed when a check was asked: an answer is of the library and types of then. */
interface AskedAt {
  library: number;
  data: number;
}
const askedNow = (): AskedAt => ({ library: libraryChanges, data: dataChanges });

/** `doc` just checked, still marked stale when the library or the types changed after the check was asked. */
const asOf = (doc: ProgramDoc, at: AskedAt): ProgramDoc =>
  at.library === libraryChanges && at.data === dataChanges
    ? doc
    : {
        ...doc,
        libraryStale: doc.libraryStale || at.library !== libraryChanges,
        dataStale: doc.dataStale || at.data !== dataChanges,
        // The variables it gave, if any, are of the earlier library or types too.
        variablesStale:
          doc.variables === null
            ? doc.variablesStale
            : [...(at.library !== libraryChanges ? (['library'] as const) : []), ...(at.data !== dataChanges ? (['data'] as const) : [])].reduce<StaleCause | null>(
                (cause, added) => withCause(cause, added),
                doc.variablesStale
              ),
      };

export const usePrograms = create<ProgramsState>((set, get) => {
  /** (Re)start waiting for the runtimes: past the bound with a read still out, what was read is no longer what is. */
  const awaitRuntimes = () => {
    if (runtimesOverdue !== null) clearTimeout(runtimesOverdue);
    runtimesOverdue = setTimeout(() => {
      runtimesOverdue = null;
      // Only while a read is out: an editor that stopped reading has nothing overdue.
      if (runtimesAsked <= Math.max(runtimesApplied, floor)) return;
      set((state) =>
        state.runtimes.error !== null
          ? state
          : {
              runtimes: {
                ...state.runtimes,
                error: `the controller has not answered for ${RUNTIMES_STALE_AFTER_MS / 1000} s`,
              },
            }
      );
    }, RUNTIMES_STALE_AFTER_MS);
  };

  const change = (name: string, edit: (doc: ProgramDoc) => ProgramDoc) =>
    set((state) => ({
      programs: state.programs.map((doc) => (doc.entry.name === name ? edit(doc) : doc)),
    }));
  const find = (name: string) => get().programs.find((doc) => doc.entry.name === name);
  /** Whether the project the request was made for is still the one open. */
  const still = (projectId: string) => get().projectId === projectId;

  /** Number a check of program `name`; `newest()` says whether its answer is newer than any applied. */
  const numberCheck = (name: string) => {
    const number = ++asked;
    return () => {
      if (number <= Math.max(checkApplied.get(name) ?? 0, floor)) return false;
      checkApplied.set(name, number);
      return true;
    };
  };

  /** Every last check is stale for `cause`; every program read is checked again, quietly. */
  const changedUnder = (cause: 'library' | 'data') => {
    if (cause === 'library') libraryChanges += 1;
    else dataChanges += 1;
    set((state) => ({
      programs: state.programs.map((doc) => {
        // The variables listed are of a check made with what changed: said so until a check
        // of the library and types as they are gives them again.
        const variables = doc.variables === null ? doc : { ...doc, variablesStale: withCause(doc.variablesStale, cause) };
        return variables.check === null
          ? variables
          : cause === 'library'
            ? { ...variables, libraryStale: true }
            : { ...variables, dataStale: true };
      }),
    }));
    for (const doc of get().programs) {
      if (doc.source !== null) void get().check(doc.entry.name, true);
    }
  };

  const failed = (what: string, cause: unknown) => {
    const text = `${what}: ${message(cause)}`;
    const problems = problemsOf(cause);
    log.error(text);
    for (const problem of problems ?? []) log.error(`${problem.connection_id}: ${problem.message}`);
    set({ busy: null, error: text, refusedProblems: problems === null ? null : { error: text, problems } });
  };

  /**
   * Whether a command for program `name` is refused before it is sent, and said so: the program
   * runs in a runtime of another id, and every command here acts on the runtime named like the
   * program (Load and Unload replace or drop that instance; Run, Stop and the forces address it),
   * so none would have the effect it reports.
   */
  const stateOf = (name: string): RunState => runState(name, get().runtimes, find(name)?.variablesProgram ?? null, find(name)?.variablesVersion ?? null);
  const refusedElsewhere = (name: string, what: string): boolean => {
    const why = inOtherRuntime(stateOf(name), name);
    if (why === null) return false;
    set({ error: `${what}: ${why.replace(/\.$/, '')}.` });
    return true;
  };

  /**
   * Where a force or a release of program `name`'s variable goes, and by which name: the runtime
   * that runs it, the name prefixed by its PROGRAM in a runtime of several. Refused, and said so,
   * while the program is in a configured runtime that is not known to run it.
   */
  const forceTarget = (name: string, what: string): { runtime: string; prefix: string | null; configured: boolean } | null => {
    const state = stateOf(name);
    if (state.kind === 'unknown' && state.runtime !== undefined) {
      set({ error: `${what}: ${state.why}.` });
      return null;
    }
    const owner = state.kind === 'loaded' ? state.owner : undefined;
    // Another build of this PROGRAM: its variables are not this program's to force or release.
    if (owner !== undefined && owner.other !== null) {
      set({ error: `${what}: ${owner.other}.` });
      return null;
    }
    const prefix = prefixOf(state);
    return { runtime: owner?.id ?? name, prefix, configured: owner !== undefined };
  };

  /** Save what changed. Resolves with whether everything is saved. */
  const saveDoc = async (projectId: string, name: string): Promise<boolean> => {
    const doc = find(name);
    if (!doc || doc.source === null) return false;
    if (doc.source !== doc.savedSource) {
      const source = doc.source;
      await api.saveSource(projectId, name, source);
      change(name, (d) => ({ ...d, savedSource: source }));
    }
    const after = find(name);
    if (after && canonical(after.entry) !== after.savedEntry) {
      const saved = await api.saveSettings(projectId, name, after.entry);
      change(name, (d) => ({ ...d, entry: saved.program, savedEntry: canonical(saved.program) }));
    }
    return true;
  };

  return {
    ...EMPTY,

    load: async (projectId) => {
      // Another project's configured runtimes are not this one's.
      set({
        ...EMPTY,
        projectId,
        phase: 'reading',
        runtimes: { ...get().runtimes, configured: null, configuredError: null, assigned: null },
      });
      // Asked again before this one answered (a program made or deleted elsewhere meanwhile):
      // this answer may be older than the project is, and the newer read sets the list.
      listAsked += 1;
      const mine = listAsked;
      try {
        const listed = await api.list(projectId);
        if (!still(projectId) || mine !== listAsked) return;
        set({ phase: 'ready', programs: listed.programs.map(docOf) });
      } catch (cause) {
        if (!still(projectId) || mine !== listAsked) return;
        // Not an empty list: the programs are there or not, and this workbench does not know.
        set({ phase: 'unreadable', loadError: message(cause) });
        log.error(`The project's programs could not be read: ${message(cause)}`);
      }
    },

    reset: () => {
      floor = asked;
      if (runtimesOverdue !== null) clearTimeout(runtimesOverdue);
      runtimesOverdue = null;
      set({ ...EMPTY });
    },

    create: async (name, language = 'st') => {
      const projectId = get().projectId;
      if (!projectId) return null;
      set({ busy: 'creating', error: null });
      try {
        const made = await api.create(projectId, name, language);
        if (!still(projectId)) return null;
        set((state) => ({
          busy: null,
          programs: [
            ...state.programs,
            { ...docOf(made.program), source: made.source, savedSource: made.source },
          ],
        }));
        log.info(`Program ${made.program.name} was added.`);
        return made.program.name;
      } catch (cause) {
        failed(`Program ${name} was not added`, cause);
        return null;
      }
    },

    remove: async (name) => {
      const projectId = get().projectId;
      if (!projectId) return false;
      set({ busy: 'removing', error: null });
      try {
        await api.remove(projectId, name);
        set((state) => ({
          busy: null,
          programs: state.programs.filter((doc) => doc.entry.name !== name),
        }));
        log.info(`Program ${name} was removed from the project. A runtime that runs it was not touched.`);
        return true;
      } catch (cause) {
        failed(`Program ${name} was not removed`, cause);
        return false;
      }
    },

    open: async (name) => {
      const projectId = get().projectId;
      const doc = find(name);
      if (!projectId || !doc || doc.source !== null) return;
      try {
        const read = await api.read(projectId, name);
        if (!still(projectId)) return;
        change(name, (d) =>
          // Edits made while the read was on its way are kept.
          d.source !== null
            ? d
            : { ...d, source: read.source, savedSource: read.source, readError: null }
        );
      } catch (cause) {
        change(name, (d) => ({ ...d, readError: message(cause) }));
      }
    },

    reread: async (name) => {
      const projectId = get().projectId;
      const doc = find(name);
      if (!projectId || !doc || doc.source === null || isDirty(doc)) return;
      try {
        const read = await api.read(projectId, name);
        if (!still(projectId)) return;
        let followed = false;
        change(name, (d) => {
          // An edit made here while the read was on its way is kept.
          if (isDirty(d) || d.source === null) return d;
          followed = d.source !== read.source;
          return { ...d, source: read.source, savedSource: read.source, readError: null };
        });
        // A text followed from elsewhere is checked at once, quietly (nobody here asked: the
        // editor is not busy, a failure is logged, and an answer for an older text is dropped),
        // so what everyone sees, a viewer's diagram as an engineer's, is checked text and can be
        // drawn live, rather than an unchecked one that never would be.
        if (followed) void get().check(name, true);
      } catch (cause) {
        log.error(`Program ${name} could not be read again: ${message(cause)}`);
      }
    },

    libraryChanged: () => changedUnder('library'),

    dataChanged: () => changedUnder('data'),

    setSource: (name, source) => change(name, (doc) => ({ ...doc, source })),

    setSettings: (name, edit) =>
      change(name, (doc) => ({ ...doc, entry: { ...doc.entry, ...edit, name: doc.entry.name } })),

    discard: (name) =>
      change(name, (doc) => ({
        ...doc,
        source: doc.savedSource,
        entry: JSON.parse(doc.savedEntry) as ProgramEntry,
      })),

    save: async (name) => {
      const projectId = get().projectId;
      if (!projectId) return false;
      set({ busy: 'saving', error: null });
      try {
        const saved = await saveDoc(projectId, name);
        set({ busy: null });
        return saved;
      } catch (cause) {
        failed(`Program ${name} was not saved`, cause);
        return false;
      }
    },

    check: async (name, quiet = false) => {
      const projectId = get().projectId;
      const doc = find(name);
      if (!projectId || !doc || doc.source === null) return;
      const source = doc.source;
      const at = askedNow();
      const newest = numberCheck(name);
      if (!quiet) set({ busy: 'checking', error: null });
      try {
        const result = await api.check(projectId, name, source);
        // An answer older than one applied already is not shown over it; a quiet check answered
        // after the text moved on is of a text no longer shown: dropped.
        if (newest() && still(projectId)) {
          change(name, (d) => (quiet && d.source !== source ? d : asOf(checked(d, result, source), at)));
        }
        if (!quiet) set({ busy: null });
      } catch (cause) {
        // No result is kept: an old one would read as the answer for this text.
        if (newest() && still(projectId)) change(name, (d) => ({ ...d, check: null, checkedSource: null }));
        if (quiet) log.error(`Program ${name} was not checked: ${message(cause)}`);
        else failed(`Program ${name} was not checked`, cause);
      }
    },

    download: async (name, cold = false) => {
      const projectId = get().projectId;
      if (!projectId || !find(name)) return false;
      if (refusedElsewhere(name, `Program ${name} was not loaded`)) return false;
      set({ busy: 'loading', error: null });
      try {
        if (!(await saveDoc(projectId, name))) {
          set({ busy: null, error: `Program ${name} has not been read yet.` });
          return false;
        }
        const source = find(name)?.source ?? '';
        // The check says what is wrong, with a line and a column; a refused build says only
        // that it was refused.
        const at = askedNow();
        const newest = numberCheck(name);
        const result = await api.check(projectId, name, source);
        if (newest()) change(name, (d) => asOf(checked(d, result, source), at));
        if (!result.ok || (result.binding_problems?.length ?? 0) > 0) {
          set({
            busy: null,
            error: result.ok
              ? `Program ${name} was not loaded: its bindings do not match its variables.`
              : `Program ${name} was not loaded: it does not compile.`,
          });
          return false;
        }
        const built = await api.build(projectId, name);
        change(name, (d) => ({ ...d, built, loaded: null, startFailure: null }));
        const applied = await api.setInstance(projectId, name, built.instance, cold);
        // Saved and applied is not started: the controller lists what did not start, and why.
        const refused = (applied.changes?.failed ?? []).find(([id]) => id === `runtime:${name}`);
        change(name, (d) => ({ ...d, loaded: applied, startFailure: refused ? refused[1] : null }));
        if (refused) {
          set({
            busy: null,
            error: `Program ${name} version ${built.version} was saved into the project's runtimes but did not start: ${refused[1]}`,
          });
          log.error(`Program ${name} did not start: ${refused[1]}`);
          void get().readRuntimes();
          return false;
        }
        set({ busy: null });
        log.info(
          applied.applied
            ? `Program ${name} version ${built.version} was loaded. ${describeStart(loadOf(applied, name))}`
            : `Program ${name} version ${built.version} was saved into the project's runtimes. The controller runs another project, so nothing was started.`
        );
        void get().readRuntimes();
        return true;
      } catch (cause) {
        failed(`Program ${name} was not loaded`, cause);
        return false;
      }
    },

    unload: async (name) => {
      const projectId = get().projectId;
      if (!projectId) return false;
      if (refusedElsewhere(name, `Program ${name} was not unloaded`)) return false;
      set({ busy: 'loading', error: null });
      try {
        await api.setInstance(projectId, name, null);
        change(name, (d) => ({ ...d, loaded: null, startFailure: null }));
        set({ busy: null });
        log.info(`Program ${name} was taken out of the project's runtimes.`);
        void get().readRuntimes();
        return true;
      } catch (cause) {
        failed(`Program ${name} was not unloaded`, cause);
        return false;
      }
    },

    command: async (name, run) => {
      if (refusedElsewhere(name, `Runtime ${name} was not asked to ${run ? 'run' : 'stop'}`)) return;
      set({ busy: 'commanding', error: null });
      try {
        await (run ? api.run(name) : api.stop(name));
        set({ busy: null });
        log.info(`Runtime ${name} was asked to ${run ? 'run' : 'stop'}.`);
        void get().readRuntimes();
      } catch (cause) {
        failed(`Runtime ${name} was not asked to ${run ? 'run' : 'stop'}`, cause);
      }
    },

    force: async (name, variable, value) => {
      const target = forceTarget(name, `${variable} of ${name} was not forced`);
      if (target === null) return false;
      set({ busy: 'forcing', error: null });
      try {
        await api.force(target.runtime, runtimeName(target.prefix, variable), value);
        set({ busy: null });
        log.info(`${variable} of ${name} is forced to ${String(value)}.`);
        void get().readRuntimes();
        return true;
      } catch (cause) {
        failed(`${variable} of ${name} was not forced`, cause);
        return false;
      }
    },

    release: async (name, variable) => {
      const what = variable === null ? `The forces of ${name} were` : `${variable} of ${name} was`;
      const target = forceTarget(name, `${what} not released`);
      if (target === null) return false;
      // Every force of a configured runtime may be its other programs' too: released one by one
      // instead. Refused whatever the runtimes read last listed, since the runtime may have been
      // loaded with more programs since that read.
      if (variable === null && target.configured) {
        set({
          error: `${what} not released: runtime ${target.runtime} is a configured runtime, which may run other programs, and releasing every force would release theirs too. Release them one by one.`,
        });
        return false;
      }
      set({ busy: 'forcing', error: null });
      try {
        await api.release(target.runtime, variable === null ? null : runtimeName(target.prefix, variable));
        set({ busy: null });
        log.info(`${what} released.`);
        void get().readRuntimes();
        return true;
      } catch (cause) {
        failed(`${what} not released`, cause);
        return false;
      }
    },

    readRuntimes: async () => {
      const number = ++asked;
      runtimesAsked = number;
      const sentAtMs = monotonicNow();
      if (runtimesOverdue === null) awaitRuntimes();
      const newest = () => {
        if (number <= Math.max(runtimesApplied, floor)) return false;
        runtimesApplied = number;
        return true;
      };
      try {
        const projectId = get().projectId;
        const [answer, configured] = await Promise.all([api.runtimes(), readConfigured(projectId)]);
        if (!newest()) return;
        awaitRuntimes();
        set({
          runtimes: {
            runtimes: answer.runtimes,
            modules: answer.modules.map((module) => module.provides),
            error: null,
            readAtMs: sentAtMs,
            // Read for another project than the one open now: not known.
            ...(get().projectId === projectId
              ? configured
              : { configured: null, configuredError: 'the configured runtimes are being read', assigned: null }),
          },
        });
      } catch (cause) {
        if (!newest()) return;
        // What was read before stays, marked by the error: it is no longer what is.
        set((state) => ({ runtimes: { ...state.runtimes, error: message(cause) } }));
      }
    },

    runtimesChanged: () => {
      for (const doc of get().programs) {
        if (doc.source !== null) void get().check(doc.entry.name, true);
      }
    },

    readWatch: async (runtime, names) => {
      const key = watchKey(runtime, names);
      const number = ++asked;
      const sentAtMs = monotonicNow();
      const newest = () => {
        if (number <= Math.max(watchApplied.get(key) ?? 0, floor)) return false;
        watchApplied.set(key, number);
        return true;
      };
      try {
        const answer = await api.watch(runtime, names);
        if (!newest()) return;
        set((state) => ({ watches: { ...state.watches, [key]: { answer, error: null, sentAtMs } } }));
      } catch (cause) {
        if (!newest()) return;
        // The values read before are dropped: shown on, they would read as the program's now.
        set((state) => ({ watches: { ...state.watches, [key]: { answer: null, error: message(cause), sentAtMs: null } } }));
      }
    },

    holdWatch: (runtime, names) => {
      const key = watchKey(runtime, names);
      watchHolders.set(key, (watchHolders.get(key) ?? 0) + 1);
      let held = true;
      return () => {
        // Letting go twice is letting go once: another view's hold is not taken with it.
        if (!held) return;
        held = false;
        const left = (watchHolders.get(key) ?? 1) - 1;
        watchHolders.set(key, left);
        // The values stay while another view holds the list.
        if (left > 0) return;
        watchHolders.delete(key);
        // An answer to a request asked before the last holder let go is not shown after it.
        watchApplied.set(key, asked);
        set((state) => {
          const { [key]: _dropped, ...watches } = state.watches;
          return { watches };
        });
      };
    },
  };
});
