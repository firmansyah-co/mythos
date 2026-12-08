// A program that a configured runtime runs (ADR-013 §2.19, C8d-2a): found in that runtime by the
// PROGRAM its last good check declared, watched and forced there by the name the VM takes
// (`<PROGRAM>.<variable>` in a runtime of several programs, the bare path with one), drawn live
// only at its own version and while its own task is current, and its forces kept apart from the
// other programs'. The fake controller answers a runtime with its tasks written out as the VM
// does: its refusals of a name word for word, and the forces it keeps.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChartProbe, CheckResult, PowerProbe, RuntimeStatus, TaskState, Variable, WatchAnswer, WatchedValue } from '../bridge';
import { ProgramEditor } from '../ProgramEditor';
import { runState, usePrograms, type RuntimesView } from '../programs';
import { RUNTIMES_CHANGED_EVENT } from '../runtimes';
import {
  byLabel,
  byTestId,
  click,
  connection,
  doing,
  emit,
  endTest,
  entryOf,
  fbdOf,
  ioStatus,
  ladderOf,
  project,
  render,
  resetStores,
  runtimeOf,
  runtimesOf,
  server,
  settle,
  sfcOf,
  texts,
  timeScale,
  unmountAll,
  until,
  useController,
  useSession,
  useShell,
  vmSplit,
  type Backend,
  type Call,
} from './harness';

vi.setConfig({ testTimeout: 20_000 * timeScale });

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  endTest();
});

const variable = (path: string, type: string, hidden = false): Variable => ({ path, type, section: 'local', bindable: !hidden, hidden });
const VARIABLES: Record<string, Variable[]> = {
  Tank: [variable('level', 'INT'), variable('run', 'BOOL')],
  Pump: [variable('speed', 'INT')],
};
const stOf = (program: string) => `PROGRAM ${program}\nVAR level : INT; run : BOOL; END_VAR\nEND_PROGRAM\n`;

/** The PROGRAM a text declares: `PROGRAM <name>` of ST, a program POU of TC6. */
const declared = (source: string) => /PROGRAM\s+(\w+)/.exec(source)?.[1] ?? /pou name="(\w+)" pouType="program"/.exec(source)?.[1] ?? '';

/** A check as the logic module answers it for a configured program: its PROGRAM and its version in the runtime. */
const checkOf =
  (extra: Partial<CheckResult> = {}, versions: Record<string, string> = {}) =>
  (source: string): CheckResult => {
    const program = declared(source);
    return {
      ok: true,
      diagnostics: [],
      program,
      version: versions[program] ?? `v-${program}`,
      variables: VARIABLES[program] ?? [],
      code_size: 10,
      memory_size: 4,
      binding_problems: [],
      ...extra,
    };
  };

/** What a runtime says of a task, as it ended a run 3 ms before the read. */
const taskOf = (name: string, programs: string[], over: Partial<TaskState> = {}): TaskState => ({
  name,
  kind: { type: 'cyclic', interval_ms: 10, phase_ms: 0 },
  priority: 1,
  programs,
  watchdog_ms: 100,
  runs: 50,
  overruns: 0,
  preemptions: 0,
  last_run_us: 5,
  longest_run_us: 9,
  run_age_us: 3000,
  ...over,
});

/** Runtime Line: Pump in task slow, Tank in task fast, as `GET /api/v1/runtimes` lists it. */
const lineOf = (over: Partial<RuntimeStatus> = {}, tasks = [taskOf('fast', ['Tank']), taskOf('slow', ['Pump'], { priority: 5 })]) =>
  runtimeOf('Line', {
    program: 'Pump, Tank',
    version: 'v-Pump, v-Tank',
    interval_ms: 10,
    programs: [
      { name: 'Pump', version: 'v-Pump' },
      { name: 'Tank', version: 'v-Tank' },
    ],
    tasks,
    forced: [],
    ...over,
  });

/** A watch of runtime `runtime` as the core answers one of a runtime with its tasks written out. */
const watchLine =
  (values: Record<string, Partial<WatchedValue>>, over: { mode?: string; tasks?: TaskState[]; age_ms?: number; versions?: string } = {}) =>
  (variables: string[], runtime: string): WatchAnswer =>
    JSON.parse(
      JSON.stringify({
        id: runtime,
        state: {
          mode: over.mode ?? 'run',
          program: 'Pump, Tank',
          version: over.versions ?? 'v-Pump, v-Tank',
          scans: 100,
          programs: [
            { name: 'Pump', version: (over.versions ?? 'v-Pump, v-Tank').split(', ')[0] },
            { name: 'Tank', version: (over.versions ?? 'v-Pump, v-Tank').split(', ')[1] },
          ],
          tasks: over.tasks ?? [taskOf('fast', ['Tank']), taskOf('slow', ['Pump'], { priority: 5 })],
        },
        values: variables.map((name) => ({
          variable: name,
          type: null,
          value: null,
          error: `the program has no variable ${name}`,
          ...(values[name] ? { error: null, ...values[name] } : {}),
        })),
        age_ms: over.age_ms ?? 12,
        fresh_ms: 1000,
      })
    ) as WatchAnswer;

const TANK_RUNNING = { 'Tank.level': { type: 'INT', value: 20 }, 'Tank.run': { type: 'BOOL', value: true } };

const line = (over: Partial<Backend> = {}): Backend => ({
  programs: [
    { entry: entryOf('Pump'), source: stOf('Pump') },
    { entry: entryOf('Tank'), source: stOf('Tank') },
  ],
  check: checkOf(),
  runtimes: runtimesOf(lineOf()),
  configured: [{ id: 'Line', programs: ['Pump', 'Tank'] }],
  watch: watchLine(TANK_RUNNING),
  ...over,
});

const state = () => usePrograms.getState();

async function opened(backend: Backend, name = 'Tank') {
  const calls = server(backend);
  useShell.setState({ project: project('plant'), view: 'project' });
  useController.setState({ activeProjectId: 'plant', io: ioStatus([connection('plc1', [])]) });
  await settle();
  const container = render(<ProgramEditor name={name} />);
  await settle();
  return { calls, container };
}

const mode = (container: HTMLElement) => byTestId(container, 'runtime-mode')?.textContent;
/** Each value cell: its state, then what it shows. */
const values = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-testid="variable-value"]')].map((cell) => `${cell.getAttribute('data-state')}:${cell.textContent}`);
/** The lists of names watched at runtime `runtime`, in the order asked. */
const watchedAt = (calls: Call[], runtime: string) =>
  calls.filter((call) => call.path.split('?')[0]?.endsWith(`/runtimes/${runtime}/watch`)).map((call) => (call.body as { variables: string[] }).variables);
const forceButtons = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-testid="variable-force"]')].map((b) => b.getAttribute('aria-label'));

const viewOf = (runtimes: RuntimeStatus[], over: Partial<RuntimesView> = {}): RuntimesView => ({
  runtimes,
  modules: ['vm'],
  error: null,
  readAtMs: 0,
  configured: { tank: 'Line', pump: 'Line' },
  configuredError: null,
  ...over,
});

describe('what runs a program of a configured runtime', () => {
  it('a program in a configured runtime that the controller lists is loaded in it', async () => {
    const listed = lineOf();
    // By the PROGRAM its check declared, matched without case.
    expect(runState('Tank', viewOf([listed]), 'tank', 'v-Tank')).toEqual({
      kind: 'loaded',
      runtime: listed,
      stale: false,
      owner: { id: 'Line', program: 'Tank', other: null },
    });
    // After a failed read, the last known, said to be so.
    expect(runState('Tank', viewOf([listed], { error: 'the runtimes cannot be read' }), 'Tank', 'v-Tank')).toEqual({
      kind: 'loaded',
      runtime: listed,
      stale: true,
      owner: { id: 'Line', program: 'Tank', other: null },
    });

    const { container } = await opened(line());
    expect(mode(container)).toBe('RUN');
    expect(byTestId(container, 'runtime-unknown-why')).toBeNull();
    expect(byTestId(container, 'runtime-open')?.textContent).toBe('Open runtime Line');
  });

  it('a configured program whose runtime runs another PROGRAM says which it runs', async () => {
    const listed = lineOf();
    expect(runState('Tank', viewOf([]), 'Tank')).toEqual({ kind: 'unknown', runtime: 'Line', why: 'program Tank is in runtime Line, which is not loaded' });
    expect(runState('Tank', viewOf([listed]), null)).toEqual({
      kind: 'unknown',
      runtime: 'Line',
      why: 'program Tank runs in runtime Line; which of its programs it is, is known once this text has compiled',
    });
    expect(runState('Tank', viewOf([listed]), 'Other')).toEqual({
      kind: 'unknown',
      runtime: 'Line',
      why: 'program Tank runs in runtime Line, which runs Pump, Tank and no PROGRAM Other: load runtime Line to run this text',
    });
    // Its build alone, loaded before it was put in Line, still runs: said after each.
    expect(runState('Tank', viewOf([listed, runtimeOf('Tank')]), 'Other')).toEqual({
      kind: 'unknown',
      runtime: 'Line',
      why: 'program Tank runs in runtime Line, which runs Pump, Tank and no PROGRAM Other: load runtime Line to run this text; its build alone, loaded before, still runs as runtime Tank',
    });

    // Its text now declares PROGRAM Other: Line runs no such PROGRAM, and nothing is watched there.
    const { calls, container } = await opened(line({ programs: [{ entry: entryOf('Tank'), source: stOf('Other') }] }));
    expect(mode(container)).toBe('UNKNOWN');
    expect(byTestId(container, 'runtime-unknown-why')?.textContent).toBe(
      'program Tank runs in runtime Line, which runs Pump, Tank and no PROGRAM Other: load runtime Line to run this text'
    );
    expect(watchedAt(calls, 'Line')).toEqual([]);
    expect(forceButtons(container)).toEqual([]);
  });
});

describe('another build of the PROGRAM a configured program declares', () => {
  const OTHER =
    "runtime Line runs version v-Tank of PROGRAM Tank, and the last text of program Copy that compiled builds version v-Copy: what it runs is another build of Copy, or another program's of that PROGRAM name; load runtime Line to run this text";

  it("a program declaring another project program's PROGRAM is not shown, watched nor forced on that program's running build", async () => {
    // Copy is Tank's text with a comment, so it declares PROGRAM Tank; it is configured in Line in
    // Tank's place and Line is not loaded again: Line still runs project program Tank's build.
    const copy = `${stOf('Tank')}(* copy *)\n`;
    const backend = line({
      programs: [
        { entry: entryOf('Pump'), source: stOf('Pump') },
        { entry: entryOf('Tank'), source: stOf('Tank') },
        { entry: entryOf('Copy'), source: copy },
      ],
      configured: [{ id: 'Line', programs: ['Pump', 'Copy'] }],
      check: (source: string) => ({ ...checkOf()(source), version: source.includes('copy') ? 'v-Copy' : `v-${declared(source)}` }),
      runtimes: runtimesOf(lineOf({ forced: [{ variable: 'Tank.level', value: 444 }] })),
    });
    const { calls, container } = await opened(backend, 'Copy');
    const listed = state().runtimes.runtimes?.[0];
    expect(runState('Copy', state().runtimes, 'Tank', 'v-Copy')).toEqual({ kind: 'loaded', runtime: listed, stale: false, owner: { id: 'Line', program: 'Tank', other: OTHER } });
    // The runtime's state is still said; its values are not this program's.
    expect(mode(container)).toBe('RUN');
    expect(byTestId(container, 'runtime-other-build')?.textContent).toBe(`${OTHER}.`);
    expect(watchedAt(calls, 'Line')).toEqual([]);
    expect(values(container).some((v) => v.startsWith('live:'))).toBe(false);
    expect(container.querySelector('[data-testid="variable-value"]')?.getAttribute('title')).toBe(`Not this program's values: ${OTHER}.`);
    expect(forceButtons(container)).toEqual([]);
    expect(byTestId(container, 'variable-release')).toBeNull();
    expect((byTestId(container, 'runtime-release-all') as HTMLButtonElement).disabled).toBe(true);
    // The store refuses a force and a release too, and nothing reaches the runtime.
    backend.forcing = [];
    expect(await state().force('Copy', 'level', 5)).toBe(false);
    expect(state().error).toBe(`level of Copy was not forced: ${OTHER}.`);
    expect(await state().release('Copy', 'level')).toBe(false);
    expect(state().error).toBe(`level of Copy was not released: ${OTHER}.`);
    expect(backend.forcing).toEqual([]);
  });

  it('an older build of a configured program shows no live values and offers no Force', async () => {
    // Line runs Tank at v-Old; this text builds v-Tank.
    const backend = line({
      runtimes: runtimesOf(lineOf({ version: 'v-Pump, v-Old', programs: [{ name: 'Pump', version: 'v-Pump' }, { name: 'Tank', version: 'v-Old' }] })),
      watch: watchLine(TANK_RUNNING, { versions: 'v-Pump, v-Old' }),
    });
    const { calls, container } = await opened(backend);
    expect(byTestId(container, 'runtime-other-build')?.textContent).toBe(
      "runtime Line runs version v-Old of PROGRAM Tank, and the last text of program Tank that compiled builds version v-Tank: what it runs is another build of Tank, or another program's of that PROGRAM name; load runtime Line to run this text."
    );
    expect(watchedAt(calls, 'Line')).toEqual([]);
    expect(values(container).some((v) => v.startsWith('live:'))).toBe(false);
    expect(forceButtons(container)).toEqual([]);
    // Loaded with this text: its own build, watched and forced.
    backend.runtimes = runtimesOf(lineOf());
    backend.watch = watchLine(TANK_RUNNING);
    await doing(() => state().readRuntimes());
    await until('live', () => values(container).join() === 'live:20,live:TRUE');
    expect(byTestId(container, 'runtime-other-build')).toBeNull();
    expect(forceButtons(container)).toEqual(['Force level', 'Force run']);
  });
});

describe('the fake controller forces and releases as the core and the VM do', () => {
  const post = async (path: string, body: unknown) => {
    const answer = await fetch(path, { method: 'POST', body: JSON.stringify(body) });
    return `${answer.status} ${((await answer.json()) as { error?: string }).error ?? 'ok'}`;
  };

  it('refuses what the core and the VM refuse, in their words', async () => {
    const backend = line({ watch: watchLine({ ...TANK_RUNNING, 'Tank.at': { type: 'TIME', value: 't#1s' } }) });
    server(backend);
    // The core: a runtime it does not list; a value neither a number nor a boolean.
    expect(await post('/api/v1/runtimes/Nowhere/force', { variable: 'x', value: 1 })).toBe("404 no runtime 'Nowhere' is loaded on this node");
    expect(await post('/api/v1/runtimes/Nowhere/release', { variable: 'x' })).toBe("404 no runtime 'Nowhere' is loaded on this node");
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.level', value: 'high' })).toBe('422 nothing was forced: the value must be a number or a boolean');
    // The VM: a variable the program does not declare, a type it does not force, a value not of the type.
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.nosuch', value: 1 })).toBe('409 the program has no variable nosuch');
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.at', value: 1 })).toBe('409 Tank.at is a TIME; only a BOOL or a number can be forced');
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.run', value: 1 })).toBe('409 1 is not a value of Tank.run, a BOOL: nothing was forced');
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.level', value: 1.5 })).toBe('409 1.5 is not a value of Tank.level, a INT: nothing was forced');
    expect(await post('/api/v1/runtimes/Line/release', { variable: 'Tank.level' })).toBe('409 Tank.level is not forced');
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.level', value: 4 })).toBe('200 ok');
    expect(await post('/api/v1/runtimes/Line/release', { variable: 'Tank.level' })).toBe('200 ok');
  });

  it('holds no force outside RUN, releases them on Stop, and refuses past 64', async () => {
    const backend = line({ watch: (variables, runtime) => ({ ...watchLine({})(variables, runtime), values: variables.map((v) => ({ variable: v, type: 'INT', value: 0, error: null })) }) });
    server(backend);
    const listed = () => (typeof backend.runtimes === 'object' ? backend.runtimes.runtimes[0] : undefined);
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.level', value: 4 })).toBe('200 ok');
    // Stop releases every force.
    expect((await fetch('/api/v1/runtimes/Line/stop', { method: 'POST' })).status).toBe(200);
    expect(listed()?.forced).toEqual([]);
    // In STOP: nothing is forced, a release is of what is not forced, a force is refused.
    const stopped = listed();
    if (stopped !== undefined) {
      stopped.mode = 'stop';
      stopped.forced = [{ variable: 'Tank.level', value: 4 }];
    }
    expect(await post('/api/v1/runtimes/Line/release', { variable: 'Tank.level' })).toBe('409 Tank.level is not forced');
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.level', value: 4 })).toBe(
      '409 the program is not running: a variable is forced only while it runs, and stopping it releases every force'
    );
    // Unreachable: the core's 502.
    if (stopped !== undefined) {
      stopped.mode = 'unreachable';
      stopped.reason = 'the module is gone';
    }
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.level', value: 4 })).toBe("502 the runtime's module does not answer: the module is gone");
    // 64 forces of one program; another program's are its own.
    if (stopped !== undefined) {
      stopped.mode = 'run';
      stopped.forced = Array.from({ length: 64 }, (_, n) => ({ variable: `Tank.v${n}`, value: 1 }));
    }
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.v64', value: 1 })).toBe('409 64 variables are forced already, the most one program may have');
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Tank.v3', value: 2 })).toBe('200 ok');
    expect(await post('/api/v1/runtimes/Line/force', { variable: 'Pump.speed', value: 2 })).toBe('200 ok');
  });
});

describe('the names a configured program is watched by', () => {
  it('a runtime of several programs is asked for each variable by its program', async () => {
    const backend = line();
    const { calls, container } = await opened(backend);
    expect(watchedAt(calls, 'Line').at(-1)).toEqual(['Tank.level', 'Tank.run']);
    // Nothing is asked of a runtime named like the program.
    expect(watchedAt(calls, 'Tank')).toEqual([]);
    expect(values(container)).toEqual(['live:20', 'live:TRUE']);

    // The fake answers a name as the VM splits it, word for word.
    expect(vmSplit(['Pump', 'Tank'], 'level')).toEqual({ refused: 'name the program first, as in Pump.level (this runtime runs Pump, Tank)' });
    expect(vmSplit(['Pump', 'Tank'], 'Mixer.level')).toEqual({ refused: 'the runtime has no program Mixer; it runs Pump, Tank' });
    const answered = (await (await fetch('/api/v1/runtimes/Line/watch', { method: 'POST', body: JSON.stringify({ variables: ['level', 'Mixer.level', 'Tank.depth'] }) })).json()) as WatchAnswer;
    expect(answered.values.map((v) => v.error)).toEqual([
      'name the program first, as in Pump.level (this runtime runs Pump, Tank)',
      'the runtime has no program Mixer; it runs Pump, Tank',
      'the program has no variable depth',
    ]);
  });

  it('a configured runtime of one program is asked by bare names', async () => {
    const solo = runtimeOf('Solo', { program: 'Tank', version: 'v-Tank', programs: [{ name: 'Tank', version: 'v-Tank' }], tasks: [taskOf('fast', ['Tank'])], forced: [] });
    const backend = line({
      runtimes: runtimesOf(solo),
      configured: [{ id: 'Solo', programs: ['Tank'] }],
      watch: (variables, runtime) => {
        const answer = watchLine({ level: { type: 'INT', value: 20 }, run: { type: 'BOOL', value: true } })(variables, runtime);
        return { ...answer, state: { ...answer.state, program: 'Tank', version: 'v-Tank', programs: [{ name: 'Tank', version: 'v-Tank' }], tasks: [taskOf('fast', ['Tank'])] } };
      },
    });
    const { calls, container } = await opened(backend);
    expect(watchedAt(calls, 'Solo').at(-1)).toEqual(['level', 'run']);
    expect(values(container)).toEqual(['live:20', 'live:TRUE']);
  });
});

/** Tank as a Ladder Diagram: contact `run` to coil `q`, its power kept where the check says. */
const LADDER = ladderOf(
  'Tank',
  `<contact localId="10"><position x="40" y="20"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><connectionPointOut/><variable>run</variable></contact>
   <coil localId="12"><position x="300" y="20"/><connectionPointIn><connection refLocalId="10"/></connectionPointIn><connectionPointOut/><variable>q</variable></coil>`
);
const POWER: PowerProbe[] = [
  { local_id: 1, output: '', on: true },
  { local_id: 10, output: '', variable: '__LD_10', negated: false },
  { local_id: 10, network: [10, 12], variable: '__NET_10', negated: false },
  { local_id: 12, output: '', variable: '__LD_12', negated: false },
];
const LADDER_RUNNING = {
  'Tank.run': { type: 'BOOL', value: true },
  'Tank.q': { type: 'BOOL', value: true },
  'Tank.__LD_10': { type: 'BOOL', value: true },
  'Tank.__LD_12': { type: 'BOOL', value: true },
  'Tank.__NET_10': { type: 'BOOL', value: true },
};
const ladderLine = (over: Partial<Backend> = {}) => {
  VARIABLES.Tank = [variable('run', 'BOOL'), variable('q', 'BOOL'), ...['__LD_10', '__LD_12', '__NET_10'].map((p) => variable(p, 'BOOL', true))];
  return line({
    programs: [
      { entry: entryOf('Pump'), source: stOf('Pump') },
      { entry: entryOf('Tank', { language: 'ld' }), source: LADDER },
    ],
    check: checkOf({ power: POWER }),
    watch: watchLine(LADDER_RUNNING),
    ...over,
  });
};

describe('the live views of a configured program', () => {
  afterEach(() => {
    VARIABLES.Tank = [variable('level', 'INT'), variable('run', 'BOOL')];
  });

  it("the Interface table shows a configured program's values live", async () => {
    const { container } = await opened(line());
    expect(values(container)).toEqual(['live:20', 'live:TRUE']);
    // Pump's task has stalled: Tank's values are judged by Tank's own task, which has not.
    const backend = line({
      watch: watchLine(TANK_RUNNING, { tasks: [taskOf('fast', ['Tank']), taskOf('slow', ['Pump'], { run_age_us: 9_000_000 })] }),
    });
    unmountAll();
    const again = await opened(backend);
    expect(values(again.container)).toEqual(['live:20', 'live:TRUE']);
    // Tank's own task stalled: not live.
    backend.watch = watchLine(TANK_RUNNING, { tasks: [taskOf('fast', ['Tank'], { run_age_us: 9_000_000 }), taskOf('slow', ['Pump'])] });
    await doing(() => state().readWatch('Line', ['Tank.level', 'Tank.run']));
    expect(values(again.container)).toEqual(['unknown:UNKNOWN', 'unknown:UNKNOWN']);
    expect(again.container.querySelector('[data-testid="variable-value"]')?.getAttribute('title')).toContain(
      'When read, task fast had ended no run for 9000 ms, past the 20.009 ms within which a task run every 10 ms ends one'
    );
  });

  it('a configured program is drawn live only at the version the runtime runs', async () => {
    const backend = ladderLine({ runtimes: runtimesOf(lineOf({ version: 'v-Pump, v-Old', programs: [{ name: 'Pump', version: 'v-Pump' }, { name: 'Tank', version: 'v-Old' }] })) });
    const { container } = await opened(backend);
    const live = byTestId(container, 'ld-live');
    expect(live?.getAttribute('data-live')).toBe('none');
    expect(live?.textContent).toBe(
      'No live state is drawn: runtime Line runs version v-Old of Tank, and this text builds version v-Tank. Load runtime Line to see it live.'
    );
    // Loaded: Line runs this text's version of Tank; Pump's version is not this program's.
    backend.runtimes = runtimesOf(lineOf({ version: 'v-Other, v-Tank', programs: [{ name: 'Pump', version: 'v-Other' }, { name: 'Tank', version: 'v-Tank' }] }));
    await doing(() => state().readRuntimes());
    await until('drawn live', () => byTestId(container, 'ld-live')?.getAttribute('data-live') === 'live');
  });

  it('the Ladder view of a configured program is drawn live', async () => {
    const { calls, container } = await opened(ladderLine());
    await until('drawn live', () => byTestId(container, 'ld-live')?.getAttribute('data-live') === 'live');
    expect(watchedAt(calls, 'Line').at(-1)).toEqual(['Tank.run', 'Tank.q', 'Tank.__LD_10', 'Tank.__LD_12', 'Tank.__NET_10']);
  });

  it('the FBD view of a configured program is drawn live', async () => {
    VARIABLES.Tank = [variable('run', 'BOOL')];
    const { container } = await opened(
      line({
        programs: [
          { entry: entryOf('Pump'), source: stOf('Pump') },
          { entry: entryOf('Tank', { language: 'fbd' }), source: fbdOf('Tank', '') },
        ],
        check: checkOf({ values: [] }),
        watch: watchLine({ 'Tank.run': { type: 'BOOL', value: true } }),
      })
    );
    await until('drawn live', () => byTestId(container, 'fbd-live')?.getAttribute('data-live') === 'live');
  });

  it('the SFC view of a configured program is drawn live', async () => {
    VARIABLES.Tank = [];
    const chart: ChartProbe[] = [{ local_id: 1, step: 'X', variable: 'Start.X', negated: false }];
    const { calls, container } = await opened(
      line({
        programs: [
          { entry: entryOf('Pump'), source: stOf('Pump') },
          { entry: entryOf('Tank', { language: 'sfc' }), source: sfcOf('Tank') },
        ],
        check: checkOf({ chart }),
        watch: watchLine({ 'Tank.Start.X': { type: 'BOOL', value: true } }),
      })
    );
    await until('drawn live', () => byTestId(container, 'sfc-live')?.getAttribute('data-live') === 'live');
    expect(watchedAt(calls, 'Line').at(-1)).toEqual(['Tank.Start.X']);
  });

  it("a change of a program's task checks it again", async () => {
    const backend = line();
    const { calls, container } = await opened(backend);
    expect(values(container)).toEqual(['live:20', 'live:TRUE']);
    const checks = () => calls.filter((call) => call.path.endsWith('/programs/Tank/check')).length;
    const before = checks();
    // Tank's task is changed and Line loaded again: its version in Line is another.
    backend.check = checkOf({}, { Tank: 'v-Tank2' });
    backend.runtimes = runtimesOf(lineOf({ version: 'v-Pump, v-Tank2', programs: [{ name: 'Pump', version: 'v-Pump' }, { name: 'Tank', version: 'v-Tank2' }] }));
    emit(RUNTIMES_CHANGED_EVENT, { project: 'plant', runtime: 'Line', what: 'saved' });
    await settle();
    expect(checks()).toBe(before + 1);
    expect(state().programs.find((d) => d.entry.name === 'Tank')?.check?.version).toBe('v-Tank2');
    // Another project's change checks nothing.
    emit(RUNTIMES_CHANGED_EVENT, { project: 'other', runtime: 'Line', what: 'saved' });
    await settle();
    expect(checks()).toBe(before + 1);
  });
});

describe('forcing a variable of a configured program', () => {
  const forcing = (backend: Backend) => backend.forcing?.map((f) => `${f.what} ${f.runtime} ${f.variable ?? '(every force)'}`) ?? [];

  it('Force on a program of a configured runtime sends <P>.<path> to that runtime', async () => {
    const backend = line();
    const { container } = await opened(backend);
    expect(forceButtons(container)).toEqual(['Force level', 'Force run']);
    const asked: string[] = [];
    vi.stubGlobal('prompt', (message: string) => (asked.push(message), '444'));
    click(byLabel(container, 'Force level'));
    await settle();
    expect(asked[0]).toContain('Force level (INT) of Tank to what value?');
    expect(forcing(backend)).toEqual(['force Line Tank.level']);
    // FORCED is what the runtime then says, not what was asked.
    await doing(() => state().readWatch('Line', ['Tank.level', 'Tank.run']));
    expect(values(container)).toEqual(['live:20FORCED', 'live:TRUE']);
    expect(byTestId(container, 'runtime-forced-badge')?.textContent).toBe('FORCED 1');
    expect(texts(container, 'runtime-forced-variable')).toEqual(['level = 444']);

    // A force the runtime refuses is not shown as forced: what is asked is not what is.
    backend.intercept = (call) =>
      call.path.split('?')[0]?.endsWith('/runtimes/Line/force') ? Response.json({ error: 'the runtime has no program Tank; it runs Pump' }, { status: 409, statusText: 'Conflict' }) : undefined;
    vi.stubGlobal('prompt', () => 'true');
    click(byLabel(container, 'Force run'));
    await settle();
    expect(byTestId(container, 'program-error')?.textContent).toBe('run of Tank was not forced: 409 Conflict: the runtime has no program Tank; it runs Pump');
    expect(byTestId(container, 'runtime-forced-badge')?.textContent).toBe('FORCED 1');
    expect(texts(container, 'runtime-forced-variable')).toEqual(['level = 444']);
    expect(values(container)).toEqual(['live:20FORCED', 'live:TRUE']);
  });

  it("only this program's forces are listed in its editor", async () => {
    const backend = line({
      runtimes: runtimesOf(
        lineOf({ forced: [{ variable: 'Tank.level', value: 444 }, { variable: 'Pump.speed', value: 9 }, { variable: 'pump.LEVEL', value: 1 }] })
      ),
    });
    const { container } = await opened(backend);
    await doing(() => state().readWatch('Line', ['Tank.level', 'Tank.run']));
    expect(byTestId(container, 'runtime-forced-badge')?.textContent).toBe('FORCED 1');
    expect(texts(container, 'runtime-forced-variable')).toEqual(['level = 444']);
    expect(values(container)).toEqual(['live:20FORCED', 'live:TRUE']);
    // Pump's LEVEL is not Tank's level: Tank's run may be forced, and level released.
    expect(forceButtons(container)).toEqual(['Force run']);
    expect(byLabel(container, 'Release level')).not.toBeNull();
  });

  it("Release all of a configured program releases its own forces and no other program's", async () => {
    const forced = [
      { variable: 'Tank.level', value: 444 },
      { variable: 'Pump.speed', value: 9 },
      { variable: 'Tank.run', value: false },
    ];
    const backend = line({ runtimes: runtimesOf(lineOf({ forced })) });
    const { container } = await opened(backend);
    const asked: string[] = [];
    vi.stubGlobal('confirm', (message: string) => (asked.push(message), true));
    click(byTestId(container, 'runtime-release-all'));
    await until('released', () => (backend.forcing ?? []).length === 2);
    await settle();
    expect(asked[0]).toContain('Release the 2 forced variables of Tank in runtime Line?');
    expect(forcing(backend)).toEqual(['release Line Tank.level', 'release Line Tank.run']);
    expect(typeof backend.runtimes === 'object' && backend.runtimes.runtimes[0]?.forced).toEqual([{ variable: 'Pump.speed', value: 9 }]);

    // A refusal stops it, and says what was released and what was not.
    unmountAll();
    const refusing = line({ runtimes: runtimesOf(lineOf({ forced })) });
    refusing.intercept = (call) =>
      call.path.split('?')[0]?.endsWith('/runtimes/Line/release')
        ? Response.json({ error: "runtime 'Line' had no exchange within 2000 ms, so it was not asked and nothing changed" }, { status: 504, statusText: 'Gateway Timeout' })
        : undefined;
    const second = await opened(refusing);
    vi.stubGlobal('confirm', () => true);
    click(byTestId(second.container, 'runtime-release-all'));
    await until('refused', () => byTestId(second.container, 'program-error') !== null);
    expect(second.calls.filter((call) => call.path.split('?')[0]?.endsWith('/release')).map((call) => call.body)).toEqual([{ variable: 'Tank.level' }]);
    expect(byTestId(second.container, 'program-error')?.textContent).toBe(
      "level of Tank was not released: 504 Gateway Timeout: runtime 'Line' had no exchange within 2000 ms, so it was not asked and nothing changed. Released: none; not asked: run; runtime Line now lists as forced: level, run."
    );
  });

  it('Release all stops at the second of three refused, and says what the runtime then lists forced', async () => {
    const forced = [
      { variable: 'Tank.level', value: 444 },
      { variable: 'Tank.run', value: false },
      { variable: 'Pump.speed', value: 9 },
      { variable: 'Tank.q', value: true },
    ];
    const backend = line({
      runtimes: runtimesOf(lineOf({ forced })),
      watch: watchLine({ ...TANK_RUNNING, 'Tank.q': { type: 'BOOL', value: true } }),
    });
    // Tank.run's force is gone before its release arrives (released elsewhere): the VM says so.
    backend.intercept = (call) => {
      if (!call.path.split('?')[0]?.endsWith('/runtimes/Line/release') || (call.body as { variable?: string }).variable !== 'Tank.run') return undefined;
      if (typeof backend.runtimes === 'object') {
        const listed = backend.runtimes.runtimes[0];
        if (listed !== undefined) listed.forced = (listed.forced ?? []).filter((f) => f.variable !== 'Tank.run');
      }
      return Response.json({ error: 'Tank.run is not forced' }, { status: 409, statusText: 'Conflict' });
    };
    const { calls, container } = await opened(backend);
    vi.stubGlobal('confirm', () => true);
    click(byTestId(container, 'runtime-release-all'));
    await until('refused', () => byTestId(container, 'program-error') !== null);
    await settle();
    // The first released, the second refused, the third not asked.
    expect(calls.filter((call) => call.path.split('?')[0]?.endsWith('/release')).map((call) => call.body)).toEqual([{ variable: 'Tank.level' }, { variable: 'Tank.run' }]);
    // What is forced is what the runtime lists when read again: never "run is still forced".
    expect(byTestId(container, 'program-error')?.textContent).toBe(
      'run of Tank was not released: 409 Conflict: Tank.run is not forced. Released: level; not asked: q; runtime Line now lists as forced: q.'
    );
  });

  it('a whole-runtime release is never sent for a program of a configured runtime, even of one program', async () => {
    // Listed with Tank alone: the runtime may have been loaded with a second program since.
    const solo = runtimeOf('Solo', { program: 'Tank', version: 'v-Tank', programs: [{ name: 'Tank', version: 'v-Tank' }], tasks: [taskOf('fast', ['Tank'])], forced: [{ variable: 'level', value: 1 }] });
    const backend = line({ runtimes: runtimesOf(solo), configured: [{ id: 'Solo', programs: ['Tank'] }] });
    await opened(backend);
    backend.forcing = [];
    expect(await state().release('Tank', null)).toBe(false);
    expect(backend.forcing).toEqual([]);
    expect(state().error).toBe(
      'The forces of Tank were not released: runtime Solo is a configured runtime, which may run other programs, and releasing every force would release theirs too. Release them one by one.'
    );
  });

  it("a viewer sees a configured program's values and no Force", async () => {
    useSession.setState({ phase: 'signed-in', user: { username: 'vera', display_name: 'Vera', role: 'viewer', via: 'session' } });
    const { calls, container } = await opened(line({ runtimes: runtimesOf(lineOf({ forced: [{ variable: 'Tank.level', value: 444 }] })) }));
    expect(watchedAt(calls, 'Line').at(-1)).toEqual(['Tank.level', 'Tank.run']);
    expect(values(container)).toEqual(['live:20FORCED', 'live:TRUE']);
    expect(forceButtons(container)).toEqual([]);
    expect(byTestId(container, 'variable-release')).toBeNull();
    expect((byTestId(container, 'runtime-release-all') as HTMLButtonElement).disabled).toBe(true);
    expect(byTestId(container, 'runtime-forced-badge')?.textContent).toBe('FORCED 1');
  });
});
