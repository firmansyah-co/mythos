// A runtime the controller lists names no project: the workbench knows it is the open project's
// only from the project the controller is known to run (`activeProjectId`). While that is not
// known (`undefined`: before the first poll of the controller, after one failed), or is another
// project or none, a runtime named like the open project's program or configured runtime may be,
// or is, another project's. Nothing of it is then shown as this project's, and nothing is sent to
// it but Stop, and Stop only while whose it is is not known: STOP is the safe direction. The store
// refuses the same, so that a disabled button is not the only guard. Every assertion reads a
// rendered element by its test id, or the requests sent.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckResult, RuntimesAnswer, RuntimeStatus, Variable } from '../bridge';
import { ProgramEditor } from '../ProgramEditor';
import { usePrograms } from '../programs';
import { RUNTIME_EDITOR, type RuntimeEntry } from '../runtimes';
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

/** What was asked to change something: a watch is a POST that only reads, and so is the library's check on open. */
const writes = (calls: Call[]) =>
  calls
    .filter((call) => call.method !== 'GET' && !call.path.split('?')[0]?.endsWith('/watch'))
    .filter((call) => !(call.path.endsWith('/logic/library/check') && JSON.stringify(call.body) === '{}'))
    .map((call) => `${call.method} ${call.path.replace(/^.*\/api\/v1/, '')}`);

const button = (container: HTMLElement, id: string) => byTestId(container, id) as HTMLButtonElement | null;

/** The project the controller runs, as the workbench last read it: `plant` is the one open. */
type Active = string | null | undefined;
const NOT_KNOWN: Active = undefined;
/** A reason as it follows a colon. */
const low = (why: string) => `${why.charAt(0).toLowerCase()}${why.slice(1)}`;

describe("a program's runtime that is not known to be this project's", () => {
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
  /** Runtime Tank in RUN, speed forced: another project's, or this one's, depending on `active`. */
  const tank = (): Backend => ({
    programs: [{ entry: entryOf('Tank'), source: TANK }],
    check: () => compiles(),
    runtimes: runtimesOf(runtimeOf('Tank', { version: 'bbbbbbbbbbbb', forced: [{ variable: 'speed', value: 444 }] })),
    watch: watchOf(RUNNING),
  });

  async function opened(active: Active) {
    const calls = server(tank());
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

  const forces = (container: HTMLElement) => [...container.querySelectorAll<HTMLButtonElement>('[data-testid="variable-force"]')];
  const store = () => usePrograms.getState();

  for (const [what, active, why] of [
    ['not known', NOT_KNOWN, "The project the controller runs is not known, so a runtime Tank it lists may be another project's."],
    ['another project', 'other', "The controller runs another project (other), so a runtime Tank it lists is not this project's."],
    ['no project', null, "The controller runs no project, so a runtime Tank it lists is not this project's."],
  ] as const) {
    it(`shows nothing of it as the program's, and offers no Run, Force or Release, when the project the controller runs is ${what}`, async () => {
      const { container } = await opened(active);

      expect(byTestId(container, 'runtime-mode')?.textContent).toBe(active === undefined ? 'UNKNOWN' : 'NOT LOADED');
      for (const id of ['runtime-version', 'runtime-forced-badge', 'runtime-forced', 'runtime-scans', 'runtime-outputs']) {
        expect(byTestId(container, id)).toBeNull();
      }
      expect(byTestId(container, active === undefined ? 'runtime-active-unknown' : 'runtime-elsewhere')).not.toBeNull();

      for (const id of ['runtime-run', 'runtime-release-all']) {
        expect(button(container, id)?.disabled).toBe(true);
        expect(button(container, id)?.title).toBe(why);
      }
      // Which of its variables are forced is not this program's to show: no Release of one.
      expect(byTestId(container, 'variable-release')).toBeNull();
      expect(forces(container).map((b) => b.getAttribute('aria-label'))).toEqual(['Force level', 'Force ok', 'Force speed']);
      for (const force of forces(container)) {
        expect(force.disabled).toBe(true);
        expect(force.title).toBe(why);
      }
    });

    it(`sends no Run, force or release when the store is asked directly and the project the controller runs is ${what}`, async () => {
      const { calls, container } = await opened(active);
      calls.length = 0;

      await doing(() => store().command('Tank', true));
      expect(store().error).toBe(`Runtime Tank was not asked to run: ${low(why)}`);
      expect(await store().force('Tank', 'level', 7)).toBe(false);
      expect(store().error).toBe(`level of Tank was not forced: ${low(why)}`);
      expect(await store().release('Tank', 'speed')).toBe(false);
      expect(await store().release('Tank', null)).toBe(false);
      expect(store().error).toBe(`The forces of Tank were not released: ${low(why)}`);
      // Clicked anyway (a disabled button is not the only guard): nothing.
      vi.stubGlobal('confirm', () => true);
      click(button(container, 'runtime-run'));
      click(button(container, 'runtime-release-all'));
      await settle();
      expect(writes(calls)).toEqual([]);
    });
  }

  it('keeps Stop while the project the controller runs is not known, and says why it is offered', async () => {
    const { calls, container } = await opened(NOT_KNOWN);
    const stop = button(container, 'runtime-stop');
    expect(stop?.disabled).toBe(false);
    expect(stop?.title).toBe(
      "Put the program in STOP. Its outputs are written their safe values. The project the controller runs is not known, so this page cannot tell whether runtime Tank is this project's or another's: Stop, the safe direction, is offered."
    );
    calls.length = 0;
    click(stop);
    await settle();
    expect(writes(calls)).toEqual(['POST /runtimes/Tank/stop?project_id=plant']);
  });

  for (const [what, active, why] of [
    ['another project', 'other', "The controller runs another project (other), so a runtime Tank it lists is not this project's."],
    ['no project', null, "The controller runs no project, so a runtime Tank it lists is not this project's."],
  ] as const) {
    it(`offers no Stop, and the store sends none, when the controller is known to run ${what}`, async () => {
      const { calls, container } = await opened(active);
      expect(button(container, 'runtime-stop')?.disabled).toBe(true);
      expect(button(container, 'runtime-stop')?.title).toBe(why);
      calls.length = 0;
      await doing(() => store().command('Tank', false));
      expect(store().error).toBe(`Runtime Tank was not asked to stop: ${low(why)}`);
      expect(writes(calls)).toEqual([]);
    });
  }

  it("offers and sends Run, Force, Release and Stop as before while the controller is known to run this project", async () => {
    const { calls, container } = await opened('plant');
    expect(byTestId(container, 'runtime-mode')?.textContent).toBe('RUN');
    expect(byTestId(container, 'runtime-version')?.textContent).toBe('Tank · version bbbbbbbbbbbb');
    expect(byTestId(container, 'runtime-forced-badge')?.textContent).toBe('FORCED 1');
    for (const id of ['runtime-run', 'runtime-stop', 'runtime-release-all']) expect(button(container, id)?.disabled).toBe(false);
    expect(forces(container).map((b) => [b.getAttribute('aria-label'), b.disabled])).toEqual([
      ['Force level', false],
      ['Force ok', false],
    ]);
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
  });
});

describe("a configured runtime's card when the runtime is not known to be this project's", () => {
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
  const line = (): Backend => ({
    programs: [program('Tank'), program('Pump')],
    configured: [LINE],
    config: { instances: [] },
    runtimes: listing(
      runtimeOf('Line', {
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

  async function opened(active: Active) {
    const calls = server(line());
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

  const NOT_KNOWN_WHY = "The project the controller runs is not known, so a runtime Line it lists may be another project's.";

  it('shows nothing of it as this runtime, offers no Run, and keeps Stop while the project the controller runs is not known', async () => {
    const { calls, card } = await opened(NOT_KNOWN);
    expect(byTestId(card, 'runtime-status-mode')?.textContent).toBe('UNKNOWN');
    for (const id of ['runtime-status-version', 'runtime-tasks', 'runtime-program-compare']) expect(byTestId(card, id)).toBeNull();
    expect(byTestId(card, 'runtime-status-why')?.textContent).toBe(
      "Whether runtime Line of this project is loaded is not known: the project the controller runs is not known, so a runtime Line it lists may be another project's."
    );
    expect(byTestId(card, 'runtime-status-project')?.textContent).toBe(
      "Which project the controller runs is not known yet: what it lists is not shown as this project's."
    );
    expect(button(card, 'runtime-card-run')?.disabled).toBe(true);
    expect(button(card, 'runtime-card-run')?.title).toBe(NOT_KNOWN_WHY);
    const stop = button(card, 'runtime-card-stop');
    expect(stop?.disabled).toBe(false);
    expect(stop?.title).toBe(
      "Put the runtime in STOP, every program it runs. Their outputs are written their safe values. The project the controller runs is not known, so this page cannot tell whether runtime Line is this project's or another's: Stop, the safe direction, is offered."
    );

    calls.length = 0;
    await doing(() => useRuntimes.getState().command('Line', true));
    expect(writes(calls)).toEqual([]);
    expect(byTestId(card, 'command-refused')?.textContent).toContain(`Runtime Line was not asked to run: ${low(NOT_KNOWN_WHY)}`);

    click(stop);
    await settle();
    expect(writes(calls)).toEqual(['POST /runtimes/Line/stop?project_id=plant']);
  });

  for (const [what, active, why] of [
    ['another project', 'other', "The controller runs another project (other), so a runtime Line it lists is not this project's."],
    ['no project', null, "The controller runs no project, so a runtime Line it lists is not this project's."],
  ] as const) {
    it(`offers neither Run nor Stop, and the store sends neither, when the controller is known to run ${what}`, async () => {
      const { calls, card } = await opened(active);
      expect(byTestId(card, 'runtime-status-mode')?.textContent).toBe('NOT LOADED');
      for (const id of ['runtime-card-run', 'runtime-card-stop']) {
        expect(button(card, id)?.disabled).toBe(true);
        expect(button(card, id)?.title).toBe(why);
      }
      calls.length = 0;
      await doing(() => useRuntimes.getState().command('Line', true));
      await doing(() => useRuntimes.getState().command('Line', false));
      expect(writes(calls)).toEqual([]);
      expect(byTestId(card, 'command-refused')?.textContent).toContain(`Runtime Line was not asked to stop: ${low(why)}`);
    });
  }

  it('offers and sends Run and Stop as before while the controller is known to run this project', async () => {
    const { calls, card } = await opened('plant');
    expect(byTestId(card, 'runtime-status-mode')?.textContent).toBe('RUN');
    expect(byTestId(card, 'runtime-status-version')?.textContent).toBe('Tank, Pump · version x, y');
    expect(byTestId(card, 'runtime-tasks')).not.toBeNull();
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
});
