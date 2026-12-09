// A project's configured runtimes and their tasks (ADR-013 §2.19, C8d): the logic module's file
// `logic/tasks.json`, through its six routes, what they answer, and the few pure rules this UI
// needs to show them. The rules the module owns (what a runtime id may be, the task rules, a
// program in one runtime) are not repeated here: the module answers them, and its words are
// shown. A runtime written here is "configured"; whether the controller runs it is the core's,
// read elsewhere, and never said from this file.

import type { TaskKind } from '@mythos/workbench-sdk';
import { host, notAppliedSaid, saveQuery, type ApplyAnswer, type Diagnostic, type RuntimesAnswer, type RuntimeStatus } from './bridge';

/** The runtime editor's kind; its target is the runtime's id. */
export const RUNTIME_EDITOR = 'logic-runtime';
/** Sent by the logic module after a runtime was saved or deleted. */
export const RUNTIMES_CHANGED_EVENT = 'LOGIC_RUNTIMES_CHANGED';
/** The program editor's kind (entry.tsx's `EDITOR`), which a program's diagnostic opens. */
export const PROGRAM_EDITOR = 'logic-program';

/** The kinds of task the module's protocol knows, in the order the form offers them. */
export const TASK_KINDS = ['cycle', 'cyclic', 'startup', 'event'] as const;
export type TaskKindName = (typeof TASK_KINDS)[number];

// When a task runs, and its kind in words, are the workbench SDK's (the currency of a watch reads
// them): re-exported here so every import of them is unchanged.
export { describeKind, type TaskKind } from '@mythos/workbench-sdk';

/**
 * One task: its name, kind, priority, watchdog and programs in the order they run. As the module
 * stores it, `kind` and `priority` are always given; in a draft they are `null` until the engineer
 * gives them: no kind and no priority is right for every task, so none is assumed.
 */
export interface TaskConfig {
  name: string;
  kind: TaskKind | null;
  priority: number | null;
  /** Left out (or `null` in a draft): the runtime's default. */
  watchdog_ms?: number | null;
  programs: string[];
}

/** What `PUT /runtimes/:runtime` takes; in a draft `run` is `null` until it is chosen. */
export interface RuntimeBody {
  module: string;
  target: string;
  run: boolean | null;
  tasks: TaskConfig[];
}

/** A runtime of `logic/tasks.json`, as the module answers it (or as a draft of one). */
export interface RuntimeEntry extends RuntimeBody {
  id: string;
}

/** `GET /runtimes`: the configured runtimes in file order, the implied ones, and what a hand edit broke. */
export interface RuntimesList {
  runtimes: RuntimeEntry[];
  implied: RuntimeEntry[];
  problems: string[];
}

/** One program of a runtime's check, as the build would compile it. */
export interface ProgramCheck {
  name: string;
  ok: boolean;
  diagnostics: Diagnostic[];
  binding_problems: string[];
  version?: string;
  code_size?: number;
  memory_size?: number;
}

/** What `POST /runtimes/:runtime/check` answers. A compile error is listed, never refused. */
export interface RuntimeCheck {
  ok: boolean;
  runtime: string;
  programs: ProgramCheck[];
  /** The configuration's problems and the runtime's as a whole, in the module's words. */
  problems: string[];
  /** Only when ok. */
  version?: string;
  data?: unknown;
  project_problems?: Diagnostic[];
}

/** A program of an instance, as the core's runtimes configuration takes it. */
export interface RuntimeProgramWire {
  name: string;
  /** The project's program it was built from (logic module 0.8.0 and later). */
  built_from?: string;
  version?: string;
  [key: string]: unknown;
}

/** An instance of the core's runtimes configuration. */
export interface Instance {
  id: string;
  module?: string;
  run?: boolean;
  tasks?: unknown[];
  program?: RuntimeProgramWire;
  programs?: RuntimeProgramWire[];
  [key: string]: unknown;
}

/** What `POST /runtimes/:runtime/build` answers. */
export interface RuntimeBuild {
  version: string;
  warnings: string[];
  programs: Array<{ name: string; version: string; code_size: number; memory_size: number }>;
  /** The ids the runtime's programs ran under alone. */
  replaces: string[];
  instance: Instance;
  project_problems?: Diagnostic[];
}

/** `LOGIC_RUNTIMES_CHANGED`'s data. */
export interface RuntimesChanged {
  project: string;
  /** The request's id for a save, the stored spelling for a delete. */
  runtime: string;
  what: 'saved' | 'deleted';
}

/** `LOGIC_RUNTIMES_CHANGED`'s data, when it has the shape the module sends; otherwise nothing. */
export function runtimesEventOf(data: unknown): RuntimesChanged | null {
  if (data === null || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (typeof d.project !== 'string' || typeof d.runtime !== 'string') return null;
  if (d.what !== 'saved' && d.what !== 'deleted') return null;
  return { project: d.project, runtime: d.runtime, what: d.what };
}

export const bodyOf = (r: RuntimeEntry): RuntimeBody => ({ module: r.module, target: r.target, run: r.run, tasks: r.tasks });
/** The module compares runtime ids with eq_ignore_ascii_case. */
export const sameId = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Said before a runtime is deleted from the project's configuration. */
export const deleteRuntimeQuestion = (id: string) =>
  `Delete runtime ${id} from the project's configuration? Nothing that runs is touched: if the controller runs it, it runs on with all its programs until it is unloaded. Each of its programs then runs alone only once it is built and loaded alone.`;

/** A task as the form names it: by its name, or by its place when it has none yet. */
export const taskLabel = (task: TaskConfig, index: number): string =>
  task.name.trim() === '' ? `task ${index + 1}` : `task ${task.name}`;

/**
 * What a draft lacks to be a body the module takes: the decisions not made (run, a task's kind,
 * its priority) and the one number a kind has no default for (a cyclic task's interval). Each is
 * said; nothing else is judged here, the module answers every other rule in its words.
 */
export function missingOf(body: RuntimeBody): string[] {
  const missing: string[] = [];
  if (body.run === null) missing.push('whether it runs when loaded: choose "Run when loaded" or "Stay in STOP when loaded"');
  body.tasks.forEach((task, index) => {
    const label = taskLabel(task, index);
    // Typed text that is not a finite number: JSON cannot carry it (it would go as `null`, and a
    // default would stand in for what was typed), so it is said, never sent.
    const notNumber = (field: string, n: number | null | undefined) => {
      if (typeof n === 'number' && Number.isNaN(n)) missing.push(`${label}: its ${field} as a number (what is typed is not one)`);
    };
    if (task.kind === null) missing.push(`${label}: its kind`);
    else if (task.kind.type === 'cyclic' && task.kind.interval_ms === null) missing.push(`${label}: its interval`);
    if (task.kind?.type === 'cyclic') {
      notNumber('interval', task.kind.interval_ms);
      notNumber('phase', task.kind.phase_ms);
    }
    if (task.kind?.type === 'cycle') notNumber('shortest cycle', task.kind.min_cycle_ms);
    if (task.priority === null) missing.push(`${label}: its priority`);
    notNumber('priority', task.priority);
    notNumber('watchdog', task.watchdog_ms);
  });
  return missing;
}

/** A task's kind as sent: a number not given is left out, where the module has a default for it. */
function kindSent(kind: TaskKind): TaskKind {
  switch (kind.type) {
    case 'cycle':
      return kind.min_cycle_ms === null || kind.min_cycle_ms === undefined ? { type: 'cycle' } : { type: 'cycle', min_cycle_ms: kind.min_cycle_ms };
    case 'cyclic':
      return kind.phase_ms === null || kind.phase_ms === undefined
        ? { type: 'cyclic', interval_ms: kind.interval_ms }
        : { type: 'cyclic', interval_ms: kind.interval_ms, phase_ms: kind.phase_ms };
    case 'startup':
      return { type: 'startup' };
    case 'event':
      return { type: 'event', tag: kind.tag };
  }
}

/**
 * The body to send for `draft`: exactly the four keys the route takes, each task's keys the
 * protocol's. `null` while it is not a complete body ({@link missingOf}): nothing is sent then.
 */
export function sentOf(draft: RuntimeBody): RuntimeBody | null {
  if (missingOf(draft).length > 0) return null;
  return {
    module: draft.module,
    target: draft.target,
    run: draft.run,
    tasks: draft.tasks.map((task) => ({
      name: task.name,
      kind: task.kind === null ? null : kindSent(task.kind),
      priority: task.priority,
      ...(task.watchdog_ms === null || task.watchdog_ms === undefined ? {} : { watchdog_ms: task.watchdog_ms }),
      programs: task.programs,
    })),
  };
}

/** A new runtime's draft: nothing chosen that the engineer has not chosen. */
export const newRuntime = (id: string): RuntimeEntry => ({ id, module: '', target: '', run: null, tasks: [] });
/** A new task: no kind and no priority until they are given. */
export const newTask = (): TaskConfig => ({ name: '', kind: null, priority: null, programs: [] });
/** A kind chosen in the form: its numbers not typed yet. */
export function kindOf(type: TaskKindName): TaskKind {
  switch (type) {
    case 'cycle':
      return { type: 'cycle', min_cycle_ms: null };
    case 'cyclic':
      return { type: 'cyclic', interval_ms: null, phase_ms: null };
    case 'startup':
      return { type: 'startup' };
    case 'event':
      return { type: 'event', tag: '' };
  }
}

/**
 * The kinds of task module `module` says it runs (`profile.tasks.kinds`), `null` when its profile
 * says nothing of tasks, `undefined` when it is not among `modules` (not installed, or not known).
 */
export function kindsOf(modules: RuntimesAnswer['modules'] | null, module: string): string[] | null | undefined {
  const found = modules?.find((m) => m.provides === module);
  if (found === undefined) return undefined;
  const tasks = (found.profile as { tasks?: { kinds?: unknown } } | null | undefined)?.tasks;
  return Array.isArray(tasks?.kinds) ? tasks.kinds.filter((k): k is string => typeof k === 'string') : null;
}

/** Which configured runtime (other than `id`) names each program, by program name in lower case. */
export function heldBy(runtimes: readonly RuntimeEntry[], id: string): Map<string, string> {
  const held = new Map<string, string>();
  for (const runtime of runtimes) {
    if (sameId(runtime.id, id)) continue;
    for (const task of runtime.tasks) {
      for (const program of task.programs) if (!held.has(program.toLowerCase())) held.set(program.toLowerCase(), runtime.id);
    }
  }
  return held;
}

// ---------------------------------------------------------------------------------------------
// Loading a configured runtime: the core's runtimes configuration it goes into (ADR-013 §2.19)
// ---------------------------------------------------------------------------------------------

/** The programs of an instance: its one `program`, or its `programs`. */
export const programsOf = (i: Instance): RuntimeProgramWire[] => (i.program ? [i.program] : (i.programs ?? []));

/** The other instances that hold a program of `built` by its project name (the core refuses both in one save). */
export function holdersOf(saved: readonly Instance[], built: Instance, replaces: readonly string[]): Instance[] {
  const mine = new Set(programsOf(built).flatMap((p) => (typeof p.built_from === 'string' ? [p.built_from.toLowerCase()] : [])));
  return saved.filter(
    (other) =>
      other.id !== built.id &&
      !replaces.includes(other.id) &&
      programsOf(other).some((p) => typeof p.built_from === 'string' && mine.has(p.built_from.toLowerCase()))
  );
}

/**
 * The instances among `kept` built before the logic module said which project program each
 * program is a build of (no `built_from`) whose PROGRAM name is one of `built`'s: they may run the
 * same program. The core does not compare them, and neither does this UI: they are said, and kept.
 */
export function mayAlsoRun(kept: readonly Instance[], built: Instance): Array<{ instance: Instance; programs: string[] }> {
  const names = new Set(programsOf(built).map((p) => p.name.toLowerCase()));
  const named = (other: Instance) => programsOf(other).filter((p) => names.has(p.name.toLowerCase())).map((p) => p.name);
  return kept
    .filter((other) =>
      programsOf(other).some((p) => p.built_from === undefined && names.has(p.name.toLowerCase()))
    )
    .map((instance) => ({ instance, programs: named(instance) }));
}

/**
 * The controller's runtimes as last read (`GET /api/v1/runtimes`), or why they could not be, with
 * the project the workbench last read as active (`undefined`: not known) and the open project.
 * Whose each listed runtime is, is said by the project it is listed under ([`attributionOf`]); by
 * the project the controller runs only for a list that does not give the field (a core older than
 * it), which lists only that project's runtimes. Whether a save is put in force now is always the
 * project the controller runs: the core applies a save only for it.
 */
export interface StatusView {
  runtimes: RuntimeStatus[] | null;
  error: string | null;
  active: string | null | undefined;
  projectId: string | null;
}

/** Whether the list says the project of its runtimes: each is then attributed by its own. */
const listsProjects = (status: StatusView): boolean => status.runtimes !== null && status.runtimes.some((r) => 'project' in r);

/** Why the controller's runtimes are not taken as the open project's as a whole, by the project it runs; `null` when they may be. */
const unattributedAll = (status: StatusView): string | null =>
  elsewhereOf(status.active, status.projectId) ?? (attributionOf(status.active, status.projectId) === 'unknown' ? PROJECT_NOT_KNOWN : null);

/** Whose listed runtime `runtime` is, by the project it is listed under, and why not the open project's. */
const whoseListed = (status: StatusView, runtime: RuntimeStatus): { attribution: Attribution; why: string | null } => {
  const listed = listedProjectOf([runtime], runtime.id);
  return {
    attribution: attributionOf(status.active, status.projectId, listed),
    why: unattributedWhy(status.active, status.projectId, runtime.id, false, listed),
  };
};

/** Said when which project the controller runs is not known. */
export const PROJECT_NOT_KNOWN = 'the project the controller runs is not known';

/**
 * Why the runtimes the controller lists are not project `projectId`'s, from the project the
 * workbench last read as active; `null` when they are, or when which one is active is not known.
 */
export function elsewhereOf(active: string | null | undefined, projectId: string | null): string | null {
  if (active === undefined || projectId === null || active === projectId) return null;
  return active === null ? 'the controller runs no project' : `the controller runs another project (${active})`;
}

/**
 * Whether two project ids are one project. Both are names of stored directories as the core gave
 * them (a runtime's `project`, a project's `project_id`), and the core compares those exactly: two
 * directories that differ only in letter case are two projects, so nothing is folded here.
 */
export const sameProject = (a: string, b: string): boolean => a === b;

/**
 * The project the controller lists runtime `runtime` as started for: its id; `null` when the core
 * says it does not know it; `undefined` when the list does not say (not read, the runtime not
 * listed, or a core older than the field).
 */
export function listedProjectOf(runtimes: readonly RuntimeStatus[] | null | undefined, runtime: string): string | null | undefined {
  const listed = runtimes?.find((r) => r.id === runtime);
  if (listed === undefined || !('project' in listed)) return undefined;
  return typeof listed.project === 'string' ? listed.project : null;
}

/**
 * Whether a runtime the controller lists is project `projectId`'s. The core lists the project each
 * runtime was started for (`listed`): when it names one, that says it, compared exactly
 * ([`sameProject`]). When it lists it with `null`, no project was known when it was started, and
 * the core refuses every command naming a project for it: `unknown`, whatever the controller runs.
 * Only when the list does not give the field (`undefined`: a core older than it) does the project
 * the workbench last read as active say so: `unknown` before the workbench's first poll of the
 * controller and after one failed; `elsewhere` while it runs another project or none.
 */
export type Attribution = 'mine' | 'elsewhere' | 'unknown';

export function attributionOf(active: string | null | undefined, projectId: string | null, listed?: string | null): Attribution {
  if (projectId === null) return 'unknown';
  if (typeof listed === 'string') return sameProject(listed, projectId) ? 'mine' : 'elsewhere';
  if (listed === null) return 'unknown';
  if (active === undefined) return 'unknown';
  return active === projectId ? 'mine' : 'elsewhere';
}

/**
 * Why runtime `runtime`, which the controller lists with no project (`project: null`), is not
 * taken as this project's: the controller does not say whose it is.
 */
export const projectUnsaid = (runtime: string) =>
  `the controller does not say which project runtime ${runtime} is of, so it is not taken as this project's`;

/**
 * Why nothing is sent to runtime `runtime` as project `projectId`'s (Run, a force, a release),
 * after a colon; `null` when it is the project's. With `stop`, why Stop is not sent: only while the
 * runtime is known to be another project's. While whose it is is not known, it may be the
 * project's, and Stop, the safe direction, is still sent: it names the project, and the core
 * refuses it if the runtime runs another. `listed`: the project the controller lists the runtime
 * as started for ([`listedProjectOf`]).
 */
export function unattributedWhy(
  active: string | null | undefined,
  projectId: string | null,
  runtime: string,
  stop = false,
  listed?: string | null
): string | null {
  const attribution = attributionOf(active, projectId, listed);
  if (attribution === 'mine') return null;
  if (attribution === 'unknown') {
    if (stop) return null;
    if (listed === null) return projectUnsaid(runtime);
    return `the project the controller runs is not known, so a runtime ${runtime} it lists may be another project's`;
  }
  if (typeof listed === 'string') return `the controller lists runtime ${runtime} as project ${listed}'s, so it is not this project's`;
  return `${elsewhereOf(active, projectId) ?? 'the controller runs another project'}, so a runtime ${runtime} it lists is not this project's`;
}

/**
 * Said, as a sentence, on Stop while whose runtime `runtime` is is not known: the controller lists
 * it with no project (`listed` `null`), or the project the controller runs is not known.
 */
export const stopNotKnown = (runtime: string, listed?: string | null) =>
  listed === null
    ? `The controller does not say which project runtime ${runtime} is of, so this page cannot tell whether it is this project's or another's: Stop, the safe direction, is offered, and is sent naming no project, as the controller refuses one that names a project for such a runtime.`
    : `The project the controller runs is not known, so this page cannot tell whether runtime ${runtime} is this project's or another's: Stop, the safe direction, is offered.`;

/** A reason that follows a colon, as a sentence of its own. */
export const sentenceOf = (why: string) => `${why.charAt(0).toUpperCase()}${why.slice(1)}.`;

/**
 * The name the core lists program `entry` of `instance` under: the PROGRAM its source declares,
 * which the logic module names the instance's program by (`runtime_program`); the project name
 * when the instance does not say which project program each of its programs is a build of.
 */
export function listedNameOf(instance: Instance, entry: string): string {
  return programsOf(instance).find((p) => typeof p.built_from === 'string' && sameId(p.built_from, entry))?.name ?? entry;
}

/**
 * The version of project program `program` the controller runs now, and in which runtime, in
 * words that claim no more than was read: "not known" when the runtimes could not be read, "last
 * known" when what is shown was read before a read that failed, "none" only after a good read of
 * the runtimes of this very project. It is looked for where it is loaded into (`built`, by the
 * PROGRAM name the build gives it), where the project's saved runtimes (`saved`) say a build of it
 * is, and, for an instance that does not say, under the id it runs alone.
 */
export function runningOf(status: StatusView, saved: readonly Instance[], built: Instance, program: string): string {
  const perRuntime = listsProjects(status);
  if (!perRuntime) {
    const elsewhere = elsewhereOf(status.active, status.projectId);
    if (elsewhere) return `none: ${elsewhere}`;
    if (attributionOf(status.active, status.projectId) === 'unknown') return `not known (${PROJECT_NOT_KNOWN})`;
  }
  if (status.runtimes === null) return `not known (${status.error ?? 'the runtimes have not been read'})`;
  // Of a list that names each runtime's project, only this project's are looked in: another
  // project's runtime of the same id is not what this load replaces, and one whose project is not
  // said makes what runs not known.
  let notKnown: string | null = null;
  const ours = (runtime: RuntimeStatus | undefined): RuntimeStatus | undefined => {
    if (runtime === undefined || !perRuntime) return runtime;
    const whose = whoseListed(status, runtime);
    if (whose.attribution === 'unknown' && notKnown === null) notKnown = whose.why;
    return whose.attribution === 'mine' ? runtime : undefined;
  };
  const last = status.error === null ? '' : ', last known';
  /** Runtime `runtime`'s program listed as `name`: its version, or `undefined`. */
  const versionIn = (runtime: RuntimeStatus, name: string): string | undefined =>
    Array.isArray(runtime.programs)
      ? runtime.programs.find((p) => sameId(p.name, name))?.version
      : sameId(runtime.program, name)
        ? runtime.version
        : undefined;
  // In the runtime it is loaded into, unless the saved instance of that id says its program of
  // that PROGRAM name is a build of another project program.
  const here = ours(status.runtimes.find((r) => r.id === built.id));
  const as = listedNameOf(built, program);
  const there = saved.find((i) => i.id === built.id);
  const other = there === undefined ? undefined : programsOf(there).find((p) => sameId(p.name, as));
  const another = typeof other?.built_from === 'string' && !sameId(other.built_from, program);
  const inHere = here === undefined || another ? undefined : versionIn(here, as);
  if (here !== undefined && inHere !== undefined) return `version ${inHere} in runtime ${here.id}${last}`;
  // Where the project's saved runtimes say a build of it is.
  for (const holder of saved) {
    if (!programsOf(holder).some((p) => typeof p.built_from === 'string' && sameId(p.built_from, program))) continue;
    const runtime = ours(status.runtimes.find((r) => r.id === holder.id));
    const version = runtime === undefined ? undefined : versionIn(runtime, listedNameOf(holder, program));
    if (runtime !== undefined && version !== undefined) return `version ${version} in runtime ${runtime.id}${last}`;
  }
  // Alone, under its own name, by an instance that does not say what it is a build of.
  const alone = ours(status.runtimes.find((r) => !Array.isArray(r.programs) && sameId(r.id, program)));
  if (alone !== undefined) return `version ${alone.version} in runtime ${alone.id}${last}`;
  if (notKnown !== null) return `not known (${notKnown})`;
  return status.error === null ? 'none: the controller runs no build of it' : `not known (${status.error})`;
}

/**
 * Whether runtime `instance` runs once this load starts or restarts it, from its own `run` (the
 * core puts an instance in RUN when it starts only when `run` is set, and loads it in STOP
 * otherwise), with the mode the controller lists it in now when that is known. The load names the
 * runtime to the core (`load`), so this holds for a build the controller already runs too.
 */
export function modeAfter(instance: Instance, status: StatusView): string {
  const elsewhere = elsewhereOf(status.active, status.projectId);
  const notKnown = attributionOf(status.active, status.projectId) === 'unknown';
  const found = status.runtimes?.find((r) => r.id === instance.id);
  // Its mode now only from a runtime of this id that is this project's: by the project it is
  // listed under, or for a list that does not say, by the project the controller runs.
  const unattributed = listsProjects(status)
    ? found !== undefined && whoseListed(status, found).attribution !== 'mine'
    : elsewhere !== null || notKnown;
  const listed = unattributed ? undefined : found;
  const now =
    unattributed || status.runtimes === null
      ? ''
      : listed !== undefined
        ? ` (it is in ${listed.mode.toUpperCase()} now${status.error === null ? '' : ', last known'})`
        : status.error === null
          ? ' (the controller does not list it now)'
          : '';
  // The core starts a runtime of a save only for the project it runs: said, so that "it is put in
  // RUN" is never read as a fact about a controller that runs another project.
  const when = elsewhere
    ? 'This save starts nothing now. Once the controller runs this project: '
    : notKnown
      ? 'If the controller runs this project: '
      : '';
  const lower = (text: string) => (when === '' ? text : text.charAt(0).toLowerCase() + text.slice(1));
  // A load replaces the runtime's process, whatever build it runs: what is forced in it goes.
  const forces = ' Every variable forced in it is released.';
  if (instance.run === true) return when + lower(`It is put in RUN${now}, and its programs write their outputs.${forces}`);
  if (instance.run === false) return when + lower(`It is loaded in STOP${now}, and writes no output until it is put in RUN.${forces}`);
  return when + lower(`Whether it is put in RUN is not known: its build does not say${now}.${forces}`);
}

/** What a load of a configured runtime will send to the core, and what it changes. */
export interface LoadPlan {
  runtime: string;
  cold: boolean;
  build: RuntimeBuild;
  /** The instances to send, in order: every one kept as it was read, then the new ones. */
  instances: Instance[];
  /**
   * The saved instances of an id an instance put in replaces (its own, or one its programs ran
   * under alone), each with the runtime that replaces it.
   */
  replaced: Array<{ instance: Instance; by: string }>;
  /** Holders of a program of an instance put in that are not configured runtimes: taken out whole. */
  takenOut: Instance[];
  /** Holders that are configured runtimes, each with what its new build runs instead. */
  rebuilt: Array<{ before: Instance; build: RuntimeBuild }>;
  /**
   * Instances kept that may also run a program of an instance put in (`beside`), built before
   * 0.8.0: they do not say what they are a build of, so neither the core nor this UI compares them.
   */
  mayAlsoRun: Array<{ instance: Instance; programs: string[]; beside: string }>;
  /** For each program of the new build, by its name, the version the controller runs now. */
  running: Array<{ name: string; version: string; runs: string }>;
  /** For this runtime, then each rebuilt one: whether it is put in RUN, in words. */
  modes: Record<string, string>;
  /**
   * Why the runtimes the controller lists are not taken as this project's as a whole (it runs
   * another project or none, or which one is not known), for a list that does not name each
   * runtime's project: then nothing of what runs now is said. `null` for a list that names them:
   * each is then said by its own ([`runningOf`], [`modeAfter`]).
   */
  unattributed: string | null;
}

/**
 * The plan of a load of `build` into the core's saved configuration `saved`: this id and the ids
 * in `replaces` replaced, each holder of one of its programs (by `built_from`, without case) taken
 * out, and put back as `rebuilt` gives it when it is a configured runtime; and the same again for
 * each runtime put back, whose own `replaces` and holders are taken out too (the core refuses a
 * program in two runtimes of one save); everything else sent back untouched, in its order.
 */
export function planLoad(saved: readonly Instance[], build: RuntimeBuild, rebuilt: readonly RuntimeBuild[], cold: boolean, status: StatusView): LoadPlan {
  const built = build.instance;
  // Each instance put in, with the saved one it is a new build of; each is taken apart in turn.
  const putIn: Array<{ build: RuntimeBuild; before: Instance | null }> = [{ build, before: null }];
  const out = new Set<string>(saved.filter((other) => other.id === built.id).map((other) => other.id));
  const replaced: Array<{ instance: Instance; by: string }> = saved
    .filter((other) => other.id === built.id)
    .map((instance) => ({ instance, by: built.id }));
  const holderList: Instance[] = [];
  const takenOut: Instance[] = [];
  for (let at = 0; at < putIn.length; at += 1) {
    const step = putIn[at];
    if (step === undefined) break;
    const mine = step.build.instance;
    for (const other of saved) {
      if (out.has(other.id) || !step.build.replaces.includes(other.id)) continue;
      out.add(other.id);
      replaced.push({ instance: other, by: mine.id });
    }
    const rest = saved.filter((other) => !out.has(other.id));
    for (const holder of holdersOf(rest, mine, step.build.replaces)) {
      out.add(holder.id);
      holderList.push(holder);
      const again = rebuilt.find((b) => sameId(b.instance.id, holder.id));
      if (again === undefined) takenOut.push(holder);
      else putIn.push({ build: again, before: holder });
    }
  }
  const replaces = putIn.flatMap((step) => step.build.replaces);
  const holders = new Set(holderList.map((h) => h.id));
  const kept = saved.filter((other) => other.id !== built.id && !replaces.includes(other.id) && !holders.has(other.id));
  const again = putIn.flatMap((step) => (step.before === null ? [] : [{ before: step.before, build: step.build }]));
  const instances = putIn.map((step) => step.build.instance);
  return {
    runtime: built.id,
    cold,
    build,
    instances: [...kept, ...instances],
    replaced,
    takenOut,
    rebuilt: again,
    mayAlsoRun: instances.flatMap((instance) => mayAlsoRun(kept, instance).map((m) => ({ ...m, beside: instance.id }))),
    running: build.programs.map((p) => ({ name: p.name, version: p.version, runs: runningOf(status, saved, built, p.name) })),
    modes: Object.fromEntries(instances.map((instance) => [instance.id, modeAfter(instance, status)])),
    unattributed: listsProjects(status) ? null : unattributedAll(status),
  };
}

/** The names of the programs an instance runs, for a sentence. */
const namesOf = (i: Instance): string => {
  const names = programsOf(i).map((p) => p.name);
  return names.length === 0 ? 'no program it names' : names.join(', ');
};

/**
 * The question asked before a load sends anything to the core: every runtime it starts, restarts
 * or takes out, and every program each runs, each program with the version it loads and the one
 * that runs now.
 */
export function loadQuestion(plan: LoadPlan): string {
  const lines: string[] = [];
  lines.push(
    plan.cold
      ? `Load runtime ${plan.runtime} cold? Every runtime this save starts or replaces starts from its initial values, RETAIN variables included.`
      : `Load runtime ${plan.runtime}? If it runs the same programs now it is changed online where it can be; otherwise it restarts warm.`
  );
  if (plan.unattributed !== null) {
    // The runtimes the controller lists name no project: nothing of them is said as this one's.
    lines.push(`Saved into this project's runtimes, runtime ${plan.runtime} will run:`);
    for (const p of plan.running) lines.push(`- ${p.name}: version ${p.version} to load`);
    lines.push(`${sentenceOf(plan.unattributed)} What runs now, and in which mode, is not shown.`);
  } else {
    lines.push(`Runtime ${plan.runtime} will run:`);
    for (const p of plan.running) lines.push(`- ${p.name}: version ${p.version} to load; runs now: ${p.runs}`);
  }
  const mode = plan.modes[plan.runtime];
  if (mode !== undefined) lines.push(`Runtime ${plan.runtime}: ${mode}`);
  for (const r of plan.replaced) lines.push(`Taken out, replaced by runtime ${r.by}: ${r.instance.id} (ran ${namesOf(r.instance)}).`);
  for (const i of plan.takenOut) {
    lines.push(`Taken out whole, as it is not a configured runtime: ${i.id} (ran ${namesOf(i)}). Its outputs go to their safe values.`);
  }
  for (const r of plan.rebuilt) {
    const now = r.build.programs.map((p) => `${p.name} (version ${p.version})`).join(', ');
    const after = plan.modes[r.build.instance.id];
    lines.push(
      `Runtime ${r.before.id} gives up the moved program: it is built again from the project's saved programs and restarts ${plan.cold ? 'cold' : 'warm'} (not the same programs). It ran ${namesOf(r.before)}; it will run ${now === '' ? 'no program' : now}.${after === undefined ? '' : ` ${after}`}`
    );
  }
  for (const m of plan.mayAlsoRun) {
    lines.push(
      m.beside === plan.runtime
        ? `Runtime ${m.instance.id} may also run ${m.programs.join(', ')} (built before 0.8.0, not compared by the core). It is kept.`
        : `Runtime ${m.instance.id} may also run ${m.programs.join(', ')}, which runtime ${m.beside} will run too (built before 0.8.0, not compared by the core). It is kept.`
    );
  }
  return lines.join('\n');
}

/** What a load answered, as kept by the editor. */
export interface LoadAnswer {
  plan: LoadPlan;
  answer: ApplyAnswer;
}

/** The ids of the runtimes a load put in: this one, then each rebuilt one. */
export const loadedIds = (plan: LoadPlan): string[] => [plan.runtime, ...plan.rebuilt.map((r) => r.build.instance.id)];

/** What a load did, in one sentence that claims only what the core answered. */
export function describeLoad(loaded: LoadAnswer): string {
  const { plan, answer } = loaded;
  if (!answer.applied) return `Saved into the project's runtimes. ${notAppliedSaid(answer)}`;
  if (answer.changes === null || answer.changes === undefined) {
    // What the core answers when its field I/O is not running (io/manager.rs `reload_with`):
    // applied, with no word of anything started or stopped. Nothing is said to have started.
    return "Saved into the project's runtimes. The controller said nothing of what it started or stopped, as it answers while its field I/O is not running, so nothing is said here of how any runtime started. Whether each runtime runs is on its card, as the controller lists it.";
  }
  const failed = (answer.changes?.failed ?? []).filter(([id]) => loadedIds(plan).some((r) => id === `runtime:${r}`));
  return failed.length > 0
    ? "Saved into the project's runtimes and applied, but the controller did not start everything it was given:"
    : "Saved into the project's runtimes and applied by the controller. Whether each runtime runs is on its card, as the controller lists it.";
}

const runtimesPath = (projectId: string) => `/api/v1/projects/${encodeURIComponent(projectId)}/logic/runtimes`;
const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export const api = {
  list: (projectId: string) => host().api<RuntimesList>(runtimesPath(projectId)),
  /** A configured runtime (`implied: false`), or a program's runtime alone (`implied: true`). */
  getRuntime: (projectId: string, id: string) =>
    host().api<{ runtime: RuntimeEntry; implied: boolean }>(`${runtimesPath(projectId)}/${encodeURIComponent(id)}`),
  /** Make or replace runtime `id`; the module checks every rule and answers what it stored. */
  save: (projectId: string, id: string, body: RuntimeBody) =>
    host().api<{ runtime: RuntimeEntry; created: boolean }>(`${runtimesPath(projectId)}/${encodeURIComponent(id)}`, json('PUT', body)),
  remove: (projectId: string, id: string) =>
    host().api<{ deleted: string }>(`${runtimesPath(projectId)}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Check runtime `id` with `body` put in, as a save would put it, against the stored rest. Writes nothing. */
  check: (projectId: string, id: string, body: RuntimeBody | Record<string, never>) =>
    host().api<RuntimeCheck>(`${runtimesPath(projectId)}/${encodeURIComponent(id)}/check`, json('POST', body)),
  build: (projectId: string, id: string) =>
    host().api<RuntimeBuild>(`${runtimesPath(projectId)}/${encodeURIComponent(id)}/build`, { method: 'POST' }),
  /** The core's runtimes and installed modules (`GET /api/v1/runtimes`): here, the modules. */
  installed: () => host().api<RuntimesAnswer>('/api/v1/runtimes'),
  /**
   * The project's runtimes configuration as the core has it saved (`null`: none), and the
   * revision of what is stored: `undefined` when the core gave none (a core older than the
   * revision gives none), never assumed.
   */
  config: async (projectId: string): Promise<{ config: { instances?: Instance[] } | null; revision: string | undefined }> => {
    const read = await host().api<{ config: { instances?: Instance[] } | null; revision?: unknown }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/runtimes`
    );
    return { config: read.config, revision: typeof read.revision === 'string' ? read.revision : undefined };
  },
  /**
   * Save `instances`, exactly these in this order, as the project's runtimes configuration. With
   * `cold`, every runtime it starts or replaces starts from its initial values. With `revision`,
   * the one a read answered, the core refuses the save (409) if the configuration has changed
   * since that read, and nothing is saved. `load` is the runtime this save loads: the core loads
   * it even when what is saved for it is the configuration it already runs; left out (a save
   * that only takes a runtime out), every runtime nobody changed is kept as it is.
   */
  setInstances: (projectId: string, instances: Instance[], cold = false, revision?: string, load?: string) =>
    host().api<ApplyAnswer>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/runtimes${saveQuery(cold, revision, load)}`,
      json('PUT', { instances })
    ),
};
