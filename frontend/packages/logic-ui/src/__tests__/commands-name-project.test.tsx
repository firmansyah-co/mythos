// A runtime command names its project (ADR-013 evidence 39, stage S4). The core lists the project
// each runtime was started for (`project`: an id, or `null` when it does not know it), and takes
// `?project_id=` on run, stop, cold start, force, release and watch: naming another project than
// the runtime's is refused 409 with words, and nothing is sent to the runtime. The workbench:
//
// - names the open project on every command and watch it sends;
// - takes a runtime as the open project's from the project the core lists it as started for,
//   compared exactly; a runtime listed with `null` as nobody's known (the core refuses every
//   command naming a project for it); and from the project the controller runs only for a core
//   before the field;
// - shows a refusal in the core's words.
//
// Every assertion reads a rendered element by its test id, or the requests sent.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckResult, RuntimesAnswer, RuntimeStatus, Variable } from '../bridge';
import { ProgramEditor } from '../ProgramEditor';
import { usePrograms } from '../programs';
import { attributionOf, RUNTIME_EDITOR, type RuntimeEntry } from '../runtimes';
import { RUNTIME_STATUS_OWNER, RuntimeEditor } from '../RuntimeEditor';
import { useRuntimes } from '../runtimestore';
import {
  byLabel,
  byTestId,
  click,
  connection,
  doing,
  endTest,
  entryOf,
  ioStatus,
  paneOf,
  project,
  render,
  resetStores,
  runtimeOf,
  runtimesOf,
  server,
  settle,
  timeScale,
  until,
  useController,
  useShell,
  watchOf,
  type Backend,
  type Call,
} from './harness';

vi.setConfig({ testTimeout: 20_000 * timeScale });

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  endTest();
  vi.restoreAllMocks();
});

/** What was asked to change something: a watch only reads, and so is the library's check on open. */
const writes = (calls: Call[]) =>
  calls
    .filter((call) => call.method !== 'GET' && !/\/watch(\?|$)/.test(call.path))
    .filter((call) => !(call.path.endsWith('/logic/library/check') && JSON.stringify(call.body) === '{}'))
    .map((call) => `${call.method} ${call.path.replace(/^.*\/api\/v1/, '')}`);
const watches = (calls: Call[]) => calls.filter((call) => /\/watch(\?|$)/.test(call.path)).map((call) => call.path.replace(/^.*\/api\/v1/, ''));

const button = (container: HTMLElement, id: string) => byTestId(container, id) as HTMLButtonElement | null;

describe('the program editor names the open project, and takes a runtime as its own by the project the controller lists', () => {
  const TANK = 'PROGRAM Tank\nVAR_INPUT level : INT; ok : BOOL; END_VAR\nVAR_OUTPUT speed : INT; END_VAR\nEND_PROGRAM\n';
  const variable = (path: string, type: string, section: string): Variable => ({ path, type, section, bindable: true });
  const compiles = (): CheckResult => ({
    ok: true,
    diagnostics: [],
    variables: [variable('level', 'INT', 'input'), variable('ok', 'BOOL', 'input'), variable('speed', 'INT', 'output')],
    code_size: 120,
    memory_size: 16,
    binding_problems: [],
  });
  const RUNNING = { level: { type: 'INT', value: 20 }, speed: { type: 'INT', value: 444, forced: true }, ok: { type: 'BOOL', value: true } };
  /** Runtime Tank in RUN, speed forced, listed as started for project `listed` (`undefined`: a core before the field). */
  const tank = (listed: string | null | undefined): Backend => ({
    programs: [{ entry: entryOf('Tank'), source: TANK }],
    check: () => compiles(),
    runtimes: runtimesOf(
      runtimeOf('Tank', {
        version: 'bbbbbbbbbbbb',
        forced: [{ variable: 'speed', value: 444 }],
        ...(listed === undefined ? {} : { project: listed }),
      })
    ),
    watch: watchOf(RUNNING),
  });

  async function opened(listed: string | null | undefined, active: string | null | undefined) {
    const calls = server(tank(listed));
    useShell.setState({ project: project('plant'), view: 'project' });
    useController.setState({ activeProjectId: active, io: ioStatus([connection('plc1', [])]) });
    await settle();
    const container = render(<ProgramEditor name="Tank" />);
    await until(
      'the runtimes read and the variables known',
      () =>
        usePrograms.getState().runtimes.runtimes !== null &&
        usePrograms.getState().programs.find((d) => d.entry.name === 'Tank')?.variables != null
    );
    await settle();
    return { calls, container };
  }

  it("takes a runtime the controller lists as the open project's as its own while which project it runs is not known, and names the project on every command and watch", async () => {
    const { calls, container } = await opened('plant', undefined);

    expect(byTestId(container, 'runtime-mode')?.textContent).toBe('RUN');
    expect(byTestId(container, 'runtime-version')?.textContent).toBe('Tank · version bbbbbbbbbbbb');
    expect(byTestId(container, 'runtime-active-unknown')).toBeNull();
    for (const id of ['runtime-run', 'runtime-stop', 'runtime-release-all']) expect(button(container, id)?.disabled).toBe(false);
    await until('a watch is asked', () => watches(calls).length > 0);
    expect(new Set(watches(calls))).toEqual(new Set(['/runtimes/Tank/watch?project_id=plant']));

    calls.length = 0;
    vi.stubGlobal('confirm', () => true);
    vi.stubGlobal('prompt', () => '7');
    click(byLabel(container, 'Force level'));
    await settle();
    click(byLabel(container, 'Release speed'));
    await settle();
    click(button(container, 'runtime-run'));
    await settle();
    click(button(container, 'runtime-stop'));
    await settle();
    expect(writes(calls)).toEqual([
      'POST /runtimes/Tank/force?project_id=plant',
      'POST /runtimes/Tank/release?project_id=plant',
      'POST /runtimes/Tank/run?project_id=plant',
      'POST /runtimes/Tank/stop?project_id=plant',
    ]);
    expect(byTestId(container, 'program-error')).toBeNull();
  });

  it("offers nothing, sends nothing and watches nothing of a runtime the controller lists as another project's, although it runs the open one", async () => {
    const why = "The controller lists runtime Tank as project other's, so it is not this project's.";
    const { calls, container } = await opened('other', 'plant');

    expect(byTestId(container, 'runtime-mode')?.textContent).toBe('NOT LOADED');
    for (const id of ['runtime-version', 'runtime-forced-badge', 'runtime-forced']) expect(byTestId(container, id)).toBeNull();
    for (const id of ['runtime-run', 'runtime-stop', 'runtime-release-all']) {
      expect(button(container, id)?.disabled).toBe(true);
      expect(button(container, id)?.title).toBe(why);
    }
    expect(watches(calls)).toEqual([]);

    calls.length = 0;
    await doing(() => usePrograms.getState().command('Tank', true));
    expect(usePrograms.getState().error).toBe(`Runtime Tank was not asked to run: ${why.charAt(0).toLowerCase()}${why.slice(1)}`);
    await doing(() => usePrograms.getState().command('Tank', false));
    expect(await usePrograms.getState().force('Tank', 'level', 7)).toBe(false);
    expect(writes(calls)).toEqual([]);
  });

  it("takes a runtime listed with no project as nobody's known though the controller runs the open project: nothing shown, no Run, Force or watch, and the core's refusal of a Stop in its words", async () => {
    const why = "The controller does not say which project runtime Tank is of, so it is not taken as this project's.";
    const { calls, container } = await opened(null, 'plant');

    expect(byTestId(container, 'runtime-mode')?.textContent).toBe('UNKNOWN');
    expect(byTestId(container, 'runtime-project-unsaid')?.textContent).toBe(why);
    for (const id of ['runtime-version', 'runtime-forced-badge', 'runtime-forced', 'runtime-active-unknown']) expect(byTestId(container, id)).toBeNull();
    expect(button(container, 'runtime-run')?.disabled).toBe(true);
    expect(button(container, 'runtime-run')?.title).toBe(why);
    expect(button(container, 'runtime-release-all')?.disabled).toBe(true);
    expect(watches(calls)).toEqual([]);

    calls.length = 0;
    await doing(() => usePrograms.getState().command('Tank', true));
    expect(usePrograms.getState().error).toBe(`Runtime Tank was not asked to run: ${why.charAt(0).toLowerCase()}${why.slice(1)}`);
    expect(await usePrograms.getState().force('Tank', 'level', 7)).toBe(false);
    expect(writes(calls)).toEqual([]);

    // Stop, the safe direction, as while whose a runtime is is not known: it names the project, and the core refuses it.
    expect(button(container, 'runtime-stop')?.disabled).toBe(false);
    expect(button(container, 'runtime-stop')?.title).toBe(
      "Put the program in STOP. Its outputs are written their safe values. The controller does not say which project runtime Tank is of, so this page cannot tell whether it is this project's or another's: Stop, the safe direction, is offered."
    );
    click(button(container, 'runtime-stop'));
    await settle();
    expect(writes(calls)).toEqual(['POST /runtimes/Tank/stop?project_id=plant']);
    expect(byTestId(container, 'program-error')?.textContent).toBe(
      "Runtime Tank was not asked to stop: 409 Conflict: runtime 'Tank' runs no known project, so it was not asked to stop as project 'plant''s: nothing changed"
    );
  });

  it('takes a runtime of a core that lists no project at all as the open project\'s while the controller runs it', async () => {
    const { calls, container } = await opened(undefined, 'plant');
    expect(byTestId(container, 'runtime-mode')?.textContent).toBe('RUN');
    expect(button(container, 'runtime-run')?.disabled).toBe(false);
    expect(byTestId(container, 'runtime-project-unsaid')).toBeNull();
    await until('a watch is asked', () => watches(calls).length > 0);
    expect(new Set(watches(calls))).toEqual(new Set(['/runtimes/Tank/watch?project_id=plant']));
  });

  it('falls back to the project the controller runs for a core that lists no project at all', async () => {
    const { calls, container } = await opened(undefined, 'other');
    expect(button(container, 'runtime-run')?.disabled).toBe(true);
    expect(button(container, 'runtime-run')?.title).toBe("The controller runs another project (other), so a runtime Tank it lists is not this project's.");
    expect(watches(calls)).toEqual([]);
  });
});

describe("a configured runtime's card names the open project, and takes the runtime as its own by the project the controller lists", () => {
  const LINE: RuntimeEntry = {
    id: 'Line',
    module: 'vm',
    target: 'pc',
    run: true,
    tasks: [{ name: 'fast', kind: { type: 'cyclic', interval_ms: 10, phase_ms: 0 }, priority: 1, programs: ['Tank', 'Pump'] }],
  };
  const listing = (...runtimes: RuntimeStatus[]): RuntimesAnswer => ({
    runtimes,
    modules: [{ provides: 'vm', profile: { name: 'pc', tasks: { kinds: ['cycle', 'cyclic', 'startup', 'event'] } } }],
    problem: null,
  });
  const program = (name: string) => ({ entry: entryOf(name), source: `PROGRAM ${name}\nEND_PROGRAM\n` });
  const line = (listed: string | null): Backend => ({
    programs: [program('Tank'), program('Pump')],
    configured: [LINE],
    config: { instances: [] },
    runtimes: listing(
      runtimeOf('Line', {
        project: listed,
        program: 'Tank, Pump',
        version: 'x, y',
        programs: [
          { name: 'Tank', version: 'x' },
          { name: 'Pump', version: 'y' },
        ],
        tasks: [
          { name: 'fast', kind: { type: 'cyclic', interval_ms: 10 }, priority: 1, programs: ['Tank', 'Pump'], watchdog_ms: 100, runs: 9, overruns: 0, preemptions: 0 },
        ],
      })
    ),
  });

  async function opened(listed: string | null, active: string | null | undefined) {
    const calls = server(line(listed));
    useShell.setState({ project: project('plant'), view: 'project' });
    useController.setState({ activeProjectId: active });
    await settle();
    useShell.getState().openEditor(RUNTIME_EDITOR, 'Line');
    const container = render(<RuntimeEditor id="Line" onClose={() => undefined} />);
    await until('the runtime is read', () => byTestId(container, 'runtime-editor') !== null);
    await until('the runtimes are read', () => usePrograms.getState().runtimes.runtimes !== null);
    await settle();
    const card = paneOf(container, 'task-cards', RUNTIME_STATUS_OWNER);
    if (!card) throw new Error('no runtime card');
    return { calls, card };
  }

  it("shows the runtime the controller lists as this project's, and sends Run and Stop naming it, while the controller is said to run another project", async () => {
    const { calls, card } = await opened('plant', 'other');
    expect(byTestId(card, 'runtime-status-mode')?.textContent).toBe('RUN');
    expect(byTestId(card, 'runtime-status-version')?.textContent).toBe('Tank, Pump · version x, y');
    expect(button(card, 'runtime-card-run')?.disabled).toBe(false);
    expect(button(card, 'runtime-card-stop')?.disabled).toBe(false);
    calls.length = 0;
    vi.stubGlobal('confirm', () => true);
    click(button(card, 'runtime-card-run'));
    await settle();
    click(button(card, 'runtime-card-stop'));
    await settle();
    expect(writes(calls)).toEqual(['POST /runtimes/Line/run?project_id=plant', 'POST /runtimes/Line/stop?project_id=plant']);
  });

  it("says the runtime the controller lists is another project's, and offers neither Run nor Stop, while the controller is said to run this one", async () => {
    const { calls, card } = await opened('other', 'plant');
    expect(byTestId(card, 'runtime-status-mode')?.textContent).toBe('NOT LOADED');
    expect(byTestId(card, 'runtime-status-why')?.textContent).toBe(
      "Runtime Line of this project is not loaded: the runtime Line the controller lists is project other's, not this one."
    );
    for (const id of ['runtime-card-run', 'runtime-card-stop']) {
      expect(button(card, id)?.disabled).toBe(true);
      expect(button(card, id)?.title).toBe("The controller lists runtime Line as project other's, so it is not this project's.");
    }
    calls.length = 0;
    await doing(() => useRuntimes.getState().command('Line', false));
    expect(writes(calls)).toEqual([]);
  });

  it("takes a runtime listed with no project as nobody's known though the controller runs this one: no Run, and the core's refusal of a Stop in its words", async () => {
    const why = "the controller does not say which project runtime Line is of, so it is not taken as this project's";
    const { calls, card } = await opened(null, 'plant');
    expect(byTestId(card, 'runtime-status-mode')?.textContent).toBe('UNKNOWN');
    expect(byTestId(card, 'runtime-status-version')).toBeNull();
    expect(byTestId(card, 'runtime-status-why')?.textContent).toBe(`Whether runtime Line of this project is loaded is not known: ${why}.`);
    expect(byTestId(card, 'runtime-status-project')).toBeNull();
    expect(button(card, 'runtime-card-run')?.disabled).toBe(true);
    expect(button(card, 'runtime-card-run')?.title).toBe("The controller does not say which project runtime Line is of, so it is not taken as this project's.");

    const asked: string[] = [];
    vi.stubGlobal('confirm', (question: string) => {
      asked.push(question);
      return false;
    });
    click(button(card, 'runtime-card-unload'));
    await settle();
    expect(asked).toEqual([
      "Take runtime Line out of the project's runtimes? The controller does not say which project runtime Line is of, so it is not taken as this project's. What it runs now is not shown; its configuration names Tank, Pump. Whatever it runs stops, and the outputs go to their safe values. Its configuration in the logic module is kept.",
    ]);

    calls.length = 0;
    await doing(() => useRuntimes.getState().command('Line', true));
    expect(writes(calls)).toEqual([]);
    expect(button(card, 'runtime-card-stop')?.title).toBe(
      "Put the runtime in STOP, every program it runs. Their outputs are written their safe values. The controller does not say which project runtime Line is of, so this page cannot tell whether it is this project's or another's: Stop, the safe direction, is offered."
    );
    click(button(card, 'runtime-card-stop'));
    await settle();
    expect(writes(calls)).toEqual(['POST /runtimes/Line/stop?project_id=plant']);
    expect(byTestId(card, 'command-refused-error')?.textContent).toBe(
      "runtime 'Line' runs no known project, so it was not asked to stop as project 'plant''s: nothing changed"
    );
  });
});

describe('two stored projects that differ only in letter case', () => {
  it("takes a runtime listed under the other one as another project's, as the core does", () => {
    expect(attributionOf(undefined, 'plant', 'Plant')).toBe('elsewhere');
    expect(attributionOf('plant', 'plant', 'Plant')).toBe('elsewhere');
    expect(attributionOf(undefined, 'plant', 'plant')).toBe('mine');
  });
});

describe('a runtime listed with no project, and one of a core that does not give the field', () => {
  it("takes the first as nobody's known whatever the controller runs, and only the second by the project the controller runs", () => {
    for (const active of ['plant', 'other', null, undefined]) expect(attributionOf(active, 'plant', null)).toBe('unknown');
    expect(attributionOf('plant', 'plant', undefined)).toBe('mine');
    expect(attributionOf('plant', 'plant')).toBe('mine');
    expect(attributionOf('other', 'plant', undefined)).toBe('elsewhere');
    expect(attributionOf(undefined, 'plant', undefined)).toBe('unknown');
  });
});
