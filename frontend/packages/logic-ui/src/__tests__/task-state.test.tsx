// Each task's state in the workbench (ADR-013 §2.19, C8d-2 stage 3, R17–R20): the program editor's
// Runtime panel of a program in a configured runtime shows the task that runs it, not the whole
// runtime's figures; the runtime card lists every task of the runtime in its order; a figure the
// runtime did not send is NOT MEASURED or UNKNOWN, never 0; a fault keeps its words; a reading
// that failed is never shown as current. Every assertion reads a rendered element by its test id.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckResult, RuntimesAnswer, RuntimeStatus, TaskState, Variable, WatchAnswer } from '../bridge';
import { ProgramEditor } from '../ProgramEditor';
import { usePrograms } from '../programs';
import { RUNTIME_EDITOR, type RuntimeEntry } from '../runtimes';
import { RUNTIME_STATUS_OWNER, RuntimeEditor } from '../RuntimeEditor';
import { TASKS_UNKNOWN, TaskFacts } from '../TaskFacts';
import {
  byTestId,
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
  type Backend,
} from './harness';

vi.setConfig({ testTimeout: 20_000 * timeScale });

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  endTest();
  vi.restoreAllMocks();
});

const variable = (path: string, type: string): Variable => ({ path, type, section: 'local', bindable: true, hidden: false });
const stOf = (program: string) => `PROGRAM ${program}\nVAR level : INT; END_VAR\nEND_PROGRAM\n`;
const declared = (source: string) => /PROGRAM\s+(\w+)/.exec(source)?.[1] ?? '';

/** A check as the logic module answers it for a configured program: its PROGRAM and its version in the runtime. */
const checkOf =
  (versions: Record<string, string> = {}) =>
  (source: string): CheckResult => {
    const program = declared(source);
    return {
      ok: true,
      diagnostics: [],
      program,
      version: versions[program] ?? `v-${program}`,
      variables: [variable('level', 'INT')],
      code_size: 10,
      memory_size: 4,
      binding_problems: [],
    };
  };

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

/**
 * Runtime Line as the core lists it: task `slow` running Pump first, then task `fast` running Tank,
 * each with figures of its own, and runtime-wide figures that are neither task's (the sums and the
 * longest of the two, as the VM sends them).
 */
const SLOW = taskOf('slow', ['Pump'], {
  kind: { type: 'cyclic', interval_ms: 500, phase_ms: 0 },
  priority: 5,
  runs: 12,
  overruns: 1,
  preemptions: 4,
  last_run_us: 40,
  longest_run_us: 61,
  run_age_us: 250_000,
  watchdog_ms: 800,
});
const FAST = taskOf('fast', ['Tank'], {
  kind: { type: 'cycle', min_cycle_ms: 20 },
  priority: 1,
  runs: 600,
  overruns: 2,
  preemptions: 0,
  last_run_us: 7,
  longest_run_us: 15,
  run_age_us: 1500,
  watchdog_ms: 100,
});
/** `tasks` `null`: listed with none, as the core lists a runtime while nothing is known of it. */
const lineOf = (over: Partial<RuntimeStatus> = {}, tasks: TaskState[] | null = [SLOW, FAST]): RuntimeStatus =>
  runtimeOf('Line', {
    program: 'Pump, Tank',
    version: 'v-Pump, v-Tank',
    interval_ms: 500,
    scans: 612,
    last_scan_us: 7,
    max_scan_us: 61,
    overruns: 3,
    programs: [
      { name: 'Pump', version: 'v-Pump' },
      { name: 'Tank', version: 'v-Tank' },
    ],
    ...(tasks === null ? {} : { tasks }),
    forced: [],
    ...over,
  });

const watchLine = (variables: string[], runtime: string): WatchAnswer => ({
  id: runtime,
  state: { mode: 'run', program: 'Pump, Tank', version: 'v-Pump, v-Tank', scans: 612, tasks: [SLOW, FAST] },
  values: variables.map((name) => ({ variable: name, type: 'INT', value: 1, error: null })),
  age_ms: 12,
  fresh_ms: 1000,
});

const listing = (...runtimes: RuntimeStatus[]): RuntimesAnswer => runtimesOf(...runtimes);

const plant = (over: Partial<Backend> = {}): Backend => ({
  programs: [
    { entry: entryOf('Pump'), source: stOf('Pump') },
    { entry: entryOf('Tank'), source: stOf('Tank') },
  ],
  check: checkOf(),
  runtimes: listing(lineOf()),
  configured: [{ id: 'Line', programs: ['Pump', 'Tank'] }],
  config: { instances: [] },
  watch: watchLine,
  ...over,
});

async function programOpened(backend: Backend, name = 'Tank') {
  const calls = server(backend);
  useShell.setState({ project: project('plant'), view: 'project' });
  useController.setState({ activeProjectId: 'plant', io: ioStatus([connection('plc1', [])]) });
  await settle();
  const container = render(<ProgramEditor name={name} />);
  await settle();
  return { calls, container };
}

const LINE: RuntimeEntry = {
  id: 'Line',
  module: 'vm',
  target: 'pc',
  run: true,
  tasks: [
    { name: 'slow', kind: { type: 'cyclic', interval_ms: 500, phase_ms: 0 }, priority: 5, programs: ['Pump'] },
    { name: 'fast', kind: { type: 'cycle', min_cycle_ms: 20 }, priority: 1, programs: ['Tank'] },
  ],
};

async function runtimeOpened(backend: Backend) {
  backend.configured = [LINE];
  const calls = server(backend);
  useShell.setState({ project: project('plant'), view: 'project' });
  useController.setState({ activeProjectId: 'plant' });
  await settle();
  useShell.getState().openEditor(RUNTIME_EDITOR, 'Line');
  const container = render(<RuntimeEditor id="Line" onClose={() => undefined} />);
  await until('the runtime is read', () => byTestId(container, 'runtime-editor') !== null);
  await settle();
  return { calls, container };
}

const card = (container: HTMLElement) => {
  const pane = paneOf(container, 'task-cards', RUNTIME_STATUS_OWNER);
  if (!pane) throw new Error('no runtime card');
  return pane;
};
const reread = () => doing(() => usePrograms.getState().readRuntimes());

/** Each figure of a task's facts, by test id: its words, and whether they stand for a figure not sent. */
const facts = (at: Element | null) =>
  Object.fromEntries(
    [...(at?.querySelectorAll('[data-testid="task-facts"] dd') ?? [])].map((dd) => [
      dd.getAttribute('data-testid'),
      `${dd.textContent}${dd.getAttribute('data-missing') === 'true' ? ' (missing)' : ''}`,
    ])
  );

const FAST_FACTS = {
  'task-state-kind': 'cycle, at least 20 ms from start to start',
  'task-state-priority': '1',
  'task-state-programs': 'Tank',
  'task-runs': '600',
  'task-overruns': '2',
  'task-preemptions': '0 times',
  'task-last-run': '7 µs',
  'task-longest-run': '15 µs',
  'task-run-age': "1.5 ms before the controller's report",
  'task-state-watchdog': '100 ms',
};
const SLOW_FACTS = {
  'task-state-kind': 'cyclic, every 500 ms',
  'task-state-priority': '5',
  'task-state-programs': 'Pump',
  'task-runs': '12',
  'task-overruns': '1',
  'task-preemptions': '4 times',
  'task-last-run': '40 µs',
  'task-longest-run': '61 µs',
  'task-run-age': "250 ms before the controller's report",
  'task-state-watchdog': '800 ms',
};

describe("the Runtime panel of a program in a configured runtime", () => {
  it("a configured program's panel shows its task's state", async () => {
    const { container } = await programOpened(plant());
    const panel = byTestId(container, 'program-runtime');
    expect(byTestId(container, 'runtime-mode')?.textContent).toBe('RUN');
    const task = byTestId(container, 'runtime-task');
    expect(task?.getAttribute('data-task')).toBe('fast');
    expect(task?.getAttribute('data-stale')).toBe('false');
    expect(byTestId(container, 'runtime-task-title')?.textContent).toBe('Task fast of runtime Line');
    // Its own task's figures, not the second task's nor the runtime's sums.
    expect(facts(panel)).toEqual(FAST_FACTS);
    for (const whole of ['runtime-scans', 'runtime-scan-time', 'runtime-overruns']) expect(byTestId(container, whole), whole).toBeNull();
    expect(byTestId(container, 'runtime-task-other')).toBeNull();
    // Overruns is explained where it is shown.
    expect([...(panel?.querySelectorAll('dt') ?? [])].find((dt) => dt.textContent === 'Overruns')?.getAttribute('title')).toBe(
      'Runs not made because the task was due or triggered again before its last run ended'
    );
  });

  it("a configured program whose runtime runs another build shows the task's figures as the runtime's, not this text's", async () => {
    const { container } = await programOpened(plant({ check: checkOf({ Tank: 'v-new' }) }));
    expect(byTestId(container, 'runtime-other-build')).not.toBeNull();
    expect(byTestId(container, 'runtime-task')?.getAttribute('data-task')).toBe('fast');
    expect(byTestId(container, 'runtime-task-other')?.textContent).toBe(
      'These are the figures of what runtime Line runs as PROGRAM Tank, which is not the build of this text.'
    );
    expect(facts(byTestId(container, 'program-runtime'))).toEqual(FAST_FACTS);
  });

  it("a program running alone keeps the runtime's figures and shows no task", async () => {
    const { container } = await programOpened(
      plant({ configured: [], runtimes: listing(runtimeOf('Tank')), watch: (variables, runtime) => ({ ...watchLine(variables, runtime), state: { mode: 'run', program: 'Tank', version: 'v-Tank', scans: 42 } }) })
    );
    expect(byTestId(container, 'runtime-scans')?.textContent).toBe('42');
    expect(byTestId(container, 'runtime-scan-time')?.textContent).toBe('last 7 µs · longest 19 µs');
    expect(byTestId(container, 'runtime-overruns')?.textContent).toBe('0');
    expect(byTestId(container, 'runtime-task')).toBeNull();
    expect(byTestId(container, 'runtime-task-unknown')).toBeNull();
  });

  it("a configured program whose runtime reports no tasks shows the runtime's own figures", async () => {
    // A module that reports no tasks: figures for the whole runtime, and no task list.
    const one = runtimeOf('Line', { program: 'Tank', version: 'v-Tank', scans: 77, last_scan_us: 7, max_scan_us: 19, overruns: 0, forced: [] });
    delete one.tasks;
    delete one.programs;
    const { container } = await programOpened(plant({ runtimes: listing(one), configured: [{ id: 'Line', programs: ['Tank'] }] }));
    expect(byTestId(container, 'runtime-mode')?.textContent).toBe('RUN');
    expect(byTestId(container, 'runtime-scans')?.textContent).toBe('77');
    expect(byTestId(container, 'runtime-scan-time')?.textContent).toBe('last 7 µs · longest 19 µs');
    expect(byTestId(container, 'runtime-overruns')?.textContent).toBe('0');
    expect(byTestId(container, 'runtime-no-tasks')?.textContent).toBe('Runtime Line reports no tasks, so these are the figures of the whole runtime.');
    expect(byTestId(container, 'runtime-task-unknown')).toBeNull();
    expect(byTestId(container, 'runtime-task')).toBeNull();
    expect(byTestId(container, 'task-facts')).toBeNull();
  });

  it('a configured program none of whose runtime\'s tasks names it says so, and shows no figure', async () => {
    const { container } = await programOpened(plant({ runtimes: listing(lineOf({}, [SLOW])) }));
    expect(byTestId(container, 'runtime-task-unknown')?.textContent).toBe('The runtime does not say which of its tasks runs Tank.');
    expect(byTestId(container, 'runtime-task')).toBeNull();
    expect(byTestId(container, 'task-facts')).toBeNull();
    expect(byTestId(container, 'runtime-no-tasks')).toBeNull();
    for (const whole of ['runtime-scans', 'runtime-scan-time', 'runtime-overruns']) expect(byTestId(container, whole), whole).toBeNull();
  });

  it('a program is matched to its task ignoring case and surrounding spaces', async () => {
    // The project names the program Tank; its source declares PROGRAM TankX; the task says " TANKX ".
    const only = taskOf('only', [' TANKX '], { runs: 9 });
    const line = runtimeOf('Line', {
      program: 'TankX',
      version: 'v-TankX',
      scans: 9,
      overruns: 0,
      programs: [{ name: 'TankX', version: 'v-TankX' }],
      tasks: [only],
      forced: [],
    });
    const { container } = await programOpened(
      plant({ programs: [{ entry: entryOf('Tank'), source: stOf('TankX') }], runtimes: listing(line), configured: [{ id: 'Line', programs: ['Tank'] }] })
    );
    expect(byTestId(container, 'runtime-task')?.getAttribute('data-task')).toBe('only');
    expect(byTestId(container, 'task-runs')?.textContent).toBe('9');
    expect(byTestId(container, 'runtime-task-unknown')).toBeNull();
  });

  it("a configured program's task is last known when the runtimes can no longer be read", async () => {
    const backend = plant();
    const { container } = await programOpened(backend);
    expect(byTestId(container, 'runtime-task')?.getAttribute('data-stale')).toBe('false');
    backend.runtimes = 'fails';
    await reread();
    expect(byTestId(container, 'runtime-stale')?.textContent).toBe('LAST KNOWN');
    expect(byTestId(container, 'runtime-task')?.getAttribute('data-stale')).toBe('true');
    expect(byTestId(container, 'runtime-task-title')?.textContent).toBe('Task fast of runtime Line, as last known');
  });
});

describe('the runtime card', () => {
  it("the runtime card shows each task's state", async () => {
    const { container } = await runtimeOpened(plant());
    const at = card(container);
    expect(byTestId(at, 'runtime-tasks')?.getAttribute('data-stale')).toBe('false');
    const rows = [...at.querySelectorAll('[data-testid="runtime-task-state"]')];
    // In the runtime's order, slow before fast: never sorted here.
    expect(rows.map((row) => row.getAttribute('data-task'))).toEqual(['slow', 'fast']);
    expect(rows.map((row) => byTestId(row as HTMLElement, 'runtime-task-title')?.textContent)).toEqual(['Task slow', 'Task fast']);
    expect(facts(rows[0] ?? null)).toEqual(SLOW_FACTS);
    expect(facts(rows[1] ?? null)).toEqual(FAST_FACTS);
    expect(byTestId(at, 'runtime-tasks-unknown')).toBeNull();
    // Named for assistive technology with its runtime; a rule between two tasks.
    expect(byTestId(at, 'runtime-tasks')?.getAttribute('aria-label')).toBe('Tasks of runtime Line');
    expect(rows.map((row) => row.className)).toEqual(['logic-runtime__task', 'logic-runtime__task']);
  });

  it("the card's task state and the form's task have ids of their own", async () => {
    const { container } = await runtimeOpened(plant());
    const tags = (id: string) => [...container.querySelectorAll(`[data-testid="${id}"]`)].map((e) => e.tagName);
    // The form: a section and a watchdog input per task; the card: an item and a figure per task.
    expect(tags('runtime-task')).toEqual(['SECTION', 'SECTION']);
    expect(tags('task-watchdog')).toEqual(['INPUT', 'INPUT']);
    expect(tags('runtime-task-state')).toEqual(['LI', 'LI']);
    expect(tags('task-state-watchdog')).toEqual(['DD', 'DD']);
    // No id of a task's figures is one of the form's.
    const form = new Set([...container.querySelectorAll('[data-testid="runtime-task"] [data-testid]')].map((e) => e.getAttribute('data-testid')));
    const figures = [...card(container).querySelectorAll('[data-testid="task-facts"] [data-testid]')].map((e) => e.getAttribute('data-testid'));
    expect(figures.filter((id) => form.has(id))).toEqual([]);
  });

  it('a task that has not run shows no time, not 0', async () => {
    // As the VM sends a runtime none of whose tasks has run yet: every program of the runtime is in
    // a task, and its scans and overruns are the sums of its tasks' (plugins/runtime-vm/src/tasks.rs).
    const notRun = { runs: 0, overruns: 0, preemptions: 0, last_run_us: null, run_age_us: null };
    const slow = taskOf('slow', ['Pump'], { ...SLOW, ...notRun });
    const fresh = taskOf('fast', ['Tank'], { ...FAST, ...notRun });
    delete slow.longest_run_us;
    delete fresh.longest_run_us;
    const { container } = await runtimeOpened(
      plant({ runtimes: listing(lineOf({ scans: 0, overruns: 0, last_scan_us: null, max_scan_us: null }, [slow, fresh])) })
    );
    const rows = card(container).querySelectorAll('[data-testid="runtime-task-state"]');
    expect([...rows].map((row) => row.getAttribute('data-task'))).toEqual(['slow', 'fast']);
    const row = rows[1] ?? null;
    expect(facts(row)).toMatchObject({
      'task-runs': '0',
      'task-last-run': 'NOT MEASURED (missing)',
      'task-longest-run': 'NOT MEASURED (missing)',
      'task-run-age': 'NOT MEASURED (missing)',
    });
    // A count the runtime did not send is UNKNOWN, a kind it does not say is UNKNOWN: nothing is 0.
    endTest();
    resetStores();
    const said = JSON.parse(JSON.stringify(taskOf('t', ['Tank']))) as Record<string, unknown>;
    for (const key of ['runs', 'overruns', 'preemptions', 'priority', 'watchdog_ms', 'programs']) delete said[key];
    said.kind = { type: 'cycle' };
    const alone = render(<TaskFacts task={said as unknown as TaskState} />);
    expect(facts(alone)).toEqual({
      'task-state-kind': 'UNKNOWN',
      'task-state-priority': 'UNKNOWN (missing)',
      'task-state-programs': 'UNKNOWN (missing)',
      'task-runs': 'UNKNOWN (missing)',
      'task-overruns': 'UNKNOWN (missing)',
      'task-preemptions': 'UNKNOWN (missing)',
      'task-last-run': '5 µs',
      'task-longest-run': '9 µs',
      'task-run-age': "3 ms before the controller's report",
      'task-state-watchdog': 'UNKNOWN (missing)',
    });
  });

  it("an unreachable runtime's tasks are UNKNOWN", async () => {
    const unreachable = lineOf(
      { mode: 'unreachable', reason: 'the runtime module does not answer', scans: null, overruns: null, last_scan_us: null, max_scan_us: null, forced: null },
      null
    );
    delete unreachable.programs;
    const backend = plant({ runtimes: listing(unreachable) });
    const { container } = await runtimeOpened(backend);
    const at = card(container);
    expect(byTestId(at, 'runtime-tasks-unknown')?.textContent).toBe(TASKS_UNKNOWN);
    expect(byTestId(at, 'runtime-tasks')).toBeNull();
    expect(byTestId(at, 'runtime-status-reason')?.textContent).toBe('the runtime module does not answer');

    // Answering again with no task (known to have none): nothing is said of tasks, as before.
    backend.runtimes = listing(lineOf({}, null));
    await reread();
    expect(byTestId(at, 'runtime-tasks-unknown')).toBeNull();
    expect(byTestId(at, 'runtime-tasks')).toBeNull();

    // The program editor of a program it runs says the same, and shows no figure.
    endTest();
    resetStores();
    const opened = await programOpened(plant({ runtimes: listing(unreachable), watch: 'fails' }));
    expect(byTestId(opened.container, 'runtime-task-unknown')?.textContent).toBe(TASKS_UNKNOWN);
    expect(byTestId(opened.container, 'runtime-task')).toBeNull();
    expect(byTestId(opened.container, 'task-facts')).toBeNull();
  });

  it('a faulted runtime shows its fault and its tasks as last reported', async () => {
    const fault = 'task fast ran 140 ms, past its watchdog of 100 ms';
    const faulted = lineOf({ mode: 'fault', reason: fault }, [SLOW, FAST]);
    const { container } = await runtimeOpened(plant({ runtimes: listing(faulted) }));
    const at = card(container);
    expect(byTestId(at, 'runtime-status-mode')?.textContent).toBe('FAULT');
    expect(byTestId(at, 'runtime-status-reason')?.textContent).toBe(fault);
    // The fault is said above the tasks.
    const reason = byTestId(at, 'runtime-status-reason');
    const tasks = byTestId(at, 'runtime-tasks');
    expect(reason !== null && tasks !== null && reason.compareDocumentPosition(tasks) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...at.querySelectorAll('[data-testid="runtime-task-state"]')].map((row) => row.getAttribute('data-task'))).toEqual(['slow', 'fast']);
    expect(facts(at.querySelectorAll('[data-testid="runtime-task-state"]')[1] ?? null)).toEqual(FAST_FACTS);

    // The program editor of a program it runs shows the fault, and its task as last reported.
    endTest();
    resetStores();
    const opened = await programOpened(plant({ runtimes: listing(faulted), watch: 'fails' }));
    expect(byTestId(opened.container, 'runtime-mode')?.textContent).toBe('FAULT');
    expect(byTestId(opened.container, 'runtime-reason')?.textContent).toBe(fault);
    expect(facts(byTestId(opened.container, 'program-runtime'))).toEqual(FAST_FACTS);
  });

  it("the card's tasks become last known with the runtime when a read fails", async () => {
    const backend = plant();
    const { container } = await runtimeOpened(backend);
    const at = card(container);
    expect(byTestId(at, 'runtime-tasks')?.getAttribute('data-stale')).toBe('false');
    backend.runtimes = 'fails';
    await reread();
    expect(byTestId(at, 'runtime-status-stale')?.textContent).toBe('LAST KNOWN');
    expect(byTestId(at, 'runtime-tasks')?.getAttribute('data-stale')).toBe('true');
    expect([...at.querySelectorAll('[data-testid="runtime-task-title"]')].map((t) => t.textContent)).toEqual([
      'Task slow, as last known',
      'Task fast, as last known',
    ]);
  });
});
