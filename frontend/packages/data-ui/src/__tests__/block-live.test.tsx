// The live values of a data block, per runtime (D4b, R1-R12), as the block editor draws them
// against the workbench's real host and a fake controller: the core's `GET /api/v1/runtimes` and
// a watch the VM answers (harness `vmWatch`, its words verbatim). Every value asserted is one a
// copy of the fake VM holds; a value no runtime reported is never drawn.

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskState } from '@mythos/workbench-sdk';
import { ACTIVE_NOT_KNOWN, BlockEditor, LIVE_HEADING, LIVE_NOTE, PROGRAMS_CHANGED } from '../BlockEditor';
import { useController } from '../../../ui-shell/src/data/controller';
import type { LiveAnswer, LoadedMember, LoadedRuntime } from '../bridge';
import { BLOCK_EDITOR } from '../entry';
import { whoseRuntime } from '../live';
import { useData } from '../store';
import {
  allByTestId,
  byTestId,
  endTest,
  held,
  layoutOf,
  project,
  render,
  resetStores,
  server,
  settle,
  timeScale,
  unmountAll,
  until,
  useSession,
  useShell,
  vmWatch,
  writes,
  type Backend,
  type Call,
  type Copy,
  type VmState,
} from './harness';

const LINE = 'TYPE LineT :\nSTRUCT\n  n : DINT;\n  ok : BOOL;\nEND_STRUCT;\nEND_TYPE\n';
const SAVED_LAYOUT = layoutOf(LINE);

vi.setConfig({ testTimeout: 20_000 * timeScale });

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  endTest();
  vi.restoreAllMocks();
});

const task = (name: string, programs: string[], over: Partial<TaskState> = {}): TaskState => ({
  name,
  kind: { type: 'cyclic', interval_ms: 100 },
  priority: 1,
  programs,
  watchdog_ms: 500,
  runs: 10,
  overruns: 0,
  preemptions: 0,
  last_run_us: 19,
  longest_run_us: 19,
  run_age_us: 1000,
  ...over,
});

const member = (name: string, type: string, writer: string | null): LoadedMember => ({ name, type, writer });
const MEMBERS = [member('n', 'DINT', 'Writer'), member('ok', 'BOOL', null)];
const TASKS = [task('fast', ['Writer']), task('slow', ['Reader'])];

/** Runtime `line1` of the project: programs Writer and Reader, each in its own task, holding block Line. */
const line1 = (over: Partial<LoadedRuntime> = {}, members: LoadedMember[] = MEMBERS): LoadedRuntime => ({
  id: 'line1',
  program: 'Writer, Reader',
  version: 'v1, v1',
  interval_ms: 100,
  mode: 'run',
  programs: [
    { name: 'Writer', version: 'v1' },
    { name: 'Reader', version: 'v1' },
  ],
  tasks: TASKS,
  data: [{ name: 'Line', type: 'LineT', layout: SAVED_LAYOUT, retain: false, members }],
  ...over,
});

/** A runtime that holds no data block. */
const tank: LoadedRuntime = { id: 'tank', program: 'Tank', version: 'v3', interval_ms: 50, mode: 'run' };

/** Each copy holds its own values: only the writer's is the value every program takes. */
const COPIES: Record<string, Copy> = {
  Writer: { 'Line.n': { type: 'DINT', value: 7 }, 'Line.ok': { type: 'BOOL', value: true } },
  Reader: { 'Line.n': { type: 'DINT', value: 5 }, 'Line.ok': { type: 'BOOL', value: false } },
};
const STATE: VmState = { tasks: TASKS, scan_age_us: undefined, max_scan_us: undefined };

const plant = (over: Partial<Backend> = {}): Backend => ({
  types: { LineT: LINE },
  blocks: [{ name: 'Line', type: 'LineT', retain: false }],
  compile: (types, blocks) => ({
    ok: true,
    layouts: Object.fromEntries(
      blocks.map((b) => [
        b.name,
        {
          layout: layoutOf(types[b.type] ?? ''),
          size: 5,
          members: [
            { name: 'n', type: 'DINT', offset: 0, size: 4 },
            { name: 'ok', type: 'BOOL', offset: 4, size: 1 },
          ],
        },
      ])
    ),
  }),
  active: 'plant',
  loaded: [line1(), tank],
  watch: vmWatch(COPIES, STATE),
  ...over,
});

/** The workbench has `backend`'s project open and an editor on block `name`. */
async function opened(backend: Backend, name = 'Line') {
  const calls = server(backend);
  useShell.setState({ project: project('plant'), view: 'project' });
  await settle();
  useShell.getState().openEditor(BLOCK_EDITOR, name);
  const container = render(<BlockEditor name={name} onRemoved={() => undefined} />);
  await settle();
  return { calls, container };
}

const table = (container: HTMLElement, id = 'line1') => byTestId(container, `live-runtime-${id}`);
const valueOf = (container: HTMLElement, m: string, id = 'line1') =>
  table(container, id)?.querySelector(`[data-testid="live-row"][data-member="${m}"] [data-testid="live-value"]`) ?? null;
const shown = (container: HTMLElement, m: string, id = 'line1') => {
  const value = valueOf(container, m, id);
  return value === null ? null : { text: value.textContent, state: value.getAttribute('data-state'), title: value.getAttribute('title') };
};
const watchCalls = (calls: Call[]) => calls.filter((c) => /\/watch(\?|$)/.test(c.path));
const loadedCalls = (calls: Call[]) => calls.filter((c) => c.path === '/api/v1/runtimes');
const asked = (call: Call | undefined) => (call?.body as { variables?: string[] } | undefined)?.variables;
/** Let `ms` of real time pass, inside `act`. */
const pass = (ms: number) => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, ms));
});
const live = (container: HTMLElement, m: string) => () => shown(container, m)?.state === 'live';

describe('where and in which runtime a data block shows live values (R1, R2, R6)', () => {
  it('a block is shown live only in the loaded runtime that holds it', async () => {
    const { container, calls } = await opened(plant());
    expect(byTestId(container, 'live-heading')?.textContent).toBe(LIVE_HEADING);
    expect(LIVE_HEADING).toBe('Live values, per runtime');
    await until('n live', live(container, 'n'));
    // Runtime tank holds no block Line: it has no table, and is never watched.
    expect(table(container, 'tank')).toBeNull();
    expect(table(container)?.querySelector('[data-testid="live-caption"]')?.textContent).toBe('Runtime line1, RUN');
    expect(watchCalls(calls).every((c) => c.path === '/api/v1/runtimes/line1/watch?project_id=plant')).toBe(true);
    // Columns, writer, and the value of the writer's copy.
    expect([...(table(container)?.querySelectorAll('th') ?? [])].map((th) => th.textContent)).toEqual(['Member', 'Type', 'Writer', 'Value']);
    expect(allByTestId(table(container)!, 'live-writer').map((w) => w.textContent)).toEqual(['Writer', 'none: initial or kept value']);
    expect(shown(container, 'n')).toEqual({ text: '7', state: 'live', title: null });
    expect(byTestId(container, 'live-note')?.textContent).toBe(LIVE_NOTE);
    expect(LIVE_NOTE).toBe(
      "Each value is the member as its writer's task last completed a run, or as a setpoint written since set it, the value every other program of the runtime takes: read from the writer's own copy. The runtime has no read of its master copy."
    );
    // The loaded runtimes are read again while the editor is open.
    const before = loadedCalls(calls).length;
    await until('a second read of the runtimes', () => loadedCalls(calls).length > before);
  });

  it('shows no value of a runtime of another project, and says why', async () => {
    const { container, calls } = await opened(plant({ active: 'other' }));
    await until('the runtimes read', () => byTestId(container, 'live-none') !== null);
    expect(byTestId(container, 'live-none')?.textContent).toBe('The controller runs another project (other): no value of this block is shown.');
    expect(allByTestId(container, 'live-value')).toEqual([]);
    await settle();
    expect(watchCalls(calls)).toEqual([]);
  });

  it("shows a runtime the controller lists as this project's while which project it runs is not known, and asks it naming the project", async () => {
    const { container, calls } = await opened(plant({ active: undefined, loaded: [line1({ project: 'plant' }), { ...tank, project: 'other' }] }));
    await until('n live', live(container, 'n'));
    expect(shown(container, 'n')).toEqual({ text: '7', state: 'live', title: null });
    expect(byTestId(container, 'live-none')).toBeNull();
    expect(watchCalls(calls).length).toBeGreaterThan(0);
    expect(watchCalls(calls).every((c) => c.path === '/api/v1/runtimes/line1/watch?project_id=plant')).toBe(true);
  });

  it("shows no value of a runtime the controller lists as another project's although it runs this one, and asks nothing of it", async () => {
    const { container, calls } = await opened(plant({ active: 'plant', loaded: [line1({ project: 'other' })] }));
    await until('the runtimes read', () => byTestId(container, 'live-none') !== null);
    expect(byTestId(container, 'live-none')?.textContent).toBe("The runtimes the controller lists are another project's: no value of this block is shown.");
    expect(allByTestId(container, 'live-value')).toEqual([]);
    await settle();
    expect(watchCalls(calls)).toEqual([]);
  });

  it("says no runtime of this project holds the block when the only runtime that holds it is another project's, and asks nothing", async () => {
    const { container, calls } = await opened(plant({ active: 'plant', loaded: [line1({ project: 'other' }), { ...tank, project: 'plant' }] }));
    await until('the runtimes read', () => byTestId(container, 'live-none') !== null);
    expect(byTestId(container, 'live-none')?.textContent).toBe(
      "No loaded runtime of this project holds this block, so it has no value here: a data block has values only in a runtime whose programs declare it. Runtimes the controller lists as another project's are not read."
    );
    expect(allByTestId(container, 'live-value')).toEqual([]);
    await settle();
    expect(watchCalls(calls)).toEqual([]);
  });

  it("shows no value of a runtime listed with no project though the controller runs this one, says why, and asks nothing of it", async () => {
    const { container, calls } = await opened(plant({ active: 'plant', loaded: [line1({ project: null })] }));
    await until('the runtimes read', () => byTestId(container, 'live-none') !== null);
    expect(byTestId(container, 'live-none')?.textContent).toBe(
      "The controller does not say which project runtime line1 is of, so it is not read as this project's. No value of this block is shown."
    );
    expect(allByTestId(container, 'live-value')).toEqual([]);
    await settle();
    expect(watchCalls(calls)).toEqual([]);
  });

  it("says a runtime listed with no project is not read, beside this project's, which do not hold the block", async () => {
    const { container, calls } = await opened(plant({ active: 'plant', loaded: [line1({ project: null }), { ...tank, project: 'plant' }] }));
    await until('the runtimes read', () => byTestId(container, 'live-none') !== null);
    expect(byTestId(container, 'live-none')?.textContent).toBe(
      "No loaded runtime of this project holds this block, so it has no value here: a data block has values only in a runtime whose programs declare it. The controller does not say which project runtime line1 is of, so it is not read as this project's."
    );
    await settle();
    expect(watchCalls(calls)).toEqual([]);
  });

  it('takes a runtime listed with no project as nobody\'s known, and by the project the controller runs only one of a core that does not give the field', () => {
    for (const active of ['plant', 'other', null, undefined]) expect(whoseRuntime({ project: null }, active, 'plant')).toBe('unknown');
    expect(whoseRuntime({}, 'plant', 'plant')).toBe('mine');
    expect(whoseRuntime({}, 'other', 'plant')).toBe('elsewhere');
    expect(whoseRuntime({}, undefined, 'plant')).toBe('unknown');
  });

  it("takes a runtime listed under a project whose name differs only in letter case as another project's", () => {
    expect(whoseRuntime({ project: 'Plant' }, undefined, 'plant')).toBe('elsewhere');
    expect(whoseRuntime({ project: 'plant' }, undefined, 'plant')).toBe('mine');
  });

  it('says why there is no value when the controller runs no project, holds no such block, or cannot be read', async () => {
    const none = await opened(plant({ active: null }));
    await until('no project', () => byTestId(none.container, 'live-none') !== null);
    expect(byTestId(none.container, 'live-none')?.textContent).toBe('The controller runs no project: this block has no value.');
    endTest();
    resetStores();

    const nobody = await opened(plant({ loaded: [tank] }));
    await until('no holder', () => byTestId(nobody.container, 'live-none') !== null);
    expect(byTestId(nobody.container, 'live-none')?.textContent).toBe(
      'No loaded runtime holds this block, so it has no value: a data block has values only in a runtime whose programs declare it.'
    );
    endTest();
    resetStores();

    const failed = await opened(plant({ loaded: 'fails' }));
    await until('read failed', () => byTestId(failed.container, 'live-none') !== null);
    expect(byTestId(failed.container, 'live-none')?.textContent).toBe(
      "The controller's runtimes could not be read: the runtime module could not be reached: connection refused. Values are UNKNOWN."
    );
    for (const c of [none, nobody, failed]) expect(watchCalls(c.calls)).toEqual([]);
  });
});

describe('while the project the controller runs is not known (R2)', () => {
  it('shows no value and sends no watch, though a loaded runtime holds a block of this name', async () => {
    const { container, calls } = await opened(plant({ active: undefined }));
    expect(useController.getState().activeProjectId).toBeUndefined();
    await until('the runtimes read', () => loadedCalls(calls).length > 0);
    await pass(1500);
    expect(shown(container, 'n')).toBeNull();
    expect(allByTestId(container, 'live-value')).toEqual([]);
    expect(watchCalls(calls)).toHaveLength(0);
    expect(byTestId(container, 'live-none')?.textContent).toBe('The project the controller runs is not known: no value of this block is shown.');
    expect(ACTIVE_NOT_KNOWN).toBe('The project the controller runs is not known: no value of this block is shown.');
  });

  it('shows the values once the controller is known to run this project', async () => {
    const { container, calls } = await opened(plant({ active: undefined }));
    await until('the runtimes read', () => loadedCalls(calls).length > 0);
    await settle();
    expect(watchCalls(calls)).toHaveLength(0);
    expect(byTestId(container, 'live-none')?.textContent).toBe(ACTIVE_NOT_KNOWN);
    await act(async () => useController.setState({ activeProjectId: 'plant' }));
    await until('n live', live(container, 'n'));
    expect(shown(container, 'n')?.text).toBe('7');
    expect(byTestId(container, 'live-none')).toBeNull();
  });

  it('a failed poll of the controller takes "live" away at once', async () => {
    const { container } = await opened(plant());
    await until('n live', live(container, 'n'));
    // The workbench's own poll, against a controller that answers none of its routes.
    await act(() => useController.getState().refresh());
    expect(useController.getState().activeProjectId).toBeUndefined();
    expect(allByTestId(container, 'live-value').filter((v) => v.getAttribute('data-state') === 'live')).toEqual([]);
    expect(byTestId(container, 'live-none')?.textContent).toBe(ACTIVE_NOT_KNOWN);
  });
});

describe('what a runtime that can no longer be read shows (R3)', () => {
  it('a runtimes read unanswered for 3 s shows no value', async () => {
    let reads = 0;
    const hang = held();
    const { container } = await opened(
      plant({
        intercept: (call) => {
          if (call.path !== '/api/v1/runtimes') return undefined;
          reads += 1;
          // The first read answers; every one after is left unanswered.
          return reads === 1 ? undefined : hang.response;
        },
      })
    );
    await until('n live', live(container, 'n'));
    const caption = () => table(container)?.querySelector('[data-testid="live-caption"]')?.textContent;
    expect(caption()).toBe('Runtime line1, RUN');
    await until('LAST KNOWN', () => caption() === 'Runtime line1, RUN, LAST KNOWN');
    // The watch still answers: its values are not shown as the runtime's now.
    for (const m of ['n', 'ok']) {
      expect(shown(container, m)).toEqual({ text: 'UNKNOWN', state: 'unknown', title: 'The runtimes can no longer be read.' });
    }
    expect(byTestId(container, 'live-stale')?.textContent).toBe('The runtimes can no longer be read. What follows is the last known.');
  });
});

describe('one read of the runtimes for every open editor (R3)', () => {
  /** The plant, its runtimes answered `delayMs` after each is asked; `inFlight.most` the most ever out at once. */
  const slow = (delayMs: number) => {
    const inFlight = { now: 0, most: 0 };
    const backend = plant({
      intercept: (call) => {
        if (call.path !== '/api/v1/runtimes' || call.method !== 'GET') return undefined;
        inFlight.now += 1;
        inFlight.most = Math.max(inFlight.most, inFlight.now);
        return new Promise<Response>((resolve) =>
          setTimeout(() => {
            inFlight.now -= 1;
            resolve(Response.json({ runtimes: [line1(), tank], modules: [], problem: null }));
          }, delayMs)
        );
      },
    });
    return { backend, inFlight };
  };
  const another = () => render(<BlockEditor name="Line" onRemoved={() => undefined} />);

  for (const delayMs of [400, 600]) {
    it(`three editors opened 333 ms apart, each read answered after ${delayMs} ms: the answers are applied and none goes LAST KNOWN`, async () => {
      const { backend, inFlight } = slow(delayMs);
      const { container } = await opened(backend);
      const containers = [container];
      for (let k = 0; k < 2; k += 1) {
        await pass(333);
        containers.push(another());
      }
      let lastKnown = 0;
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        await pass(50);
        for (const c of containers) if (byTestId(c, 'live-stale') !== null) lastKnown += 1;
      }
      expect(lastKnown).toBe(0);
      for (const c of containers) {
        expect(shown(c, 'n')).toMatchObject({ text: '7', state: 'live' });
        expect(table(c)?.querySelector('[data-testid="live-caption"]')?.textContent).toBe('Runtime line1, RUN');
      }
      expect(inFlight.most).toBe(1);
    });
  }

  it('reads the runtimes about once a second with three editors open, and never once all are closed', async () => {
    const { calls } = await opened(plant());
    for (let k = 0; k < 2; k += 1) {
      await pass(333);
      another();
    }
    await pass(300);
    const from = loadedCalls(calls).length;
    await pass(3000);
    const inThree = loadedCalls(calls).length - from;
    expect(inThree).toBeGreaterThanOrEqual(2);
    expect(inThree).toBeLessThanOrEqual(4);
    unmountAll();
    const after = loadedCalls(calls).length;
    await pass(1300);
    expect(loadedCalls(calls).length).toBe(after);
  });

  it('applies an answer no later read has overtaken yet, and none older than one applied', async () => {
    const holds = [held(), held(), held()];
    let reads = 0;
    server(
      plant({
        intercept: (call) => {
          if (call.path !== '/api/v1/runtimes') return undefined;
          reads += 1;
          // Reads 1 to 3 are answered when the test says; every one after at once, by the fake.
          return holds[reads - 1]?.response;
        },
      })
    );
    useShell.setState({ project: project('plant'), view: 'project' });
    await settle();
    expect(useData.getState().projectId).toBe('plant');
    const listing = (mode: string) => Response.json({ runtimes: [line1({ mode })], modules: [], problem: null });
    const modes = () => useData.getState().loaded?.map((r) => `${r.id} ${r.mode}`) ?? null;
    const { readLoaded } = useData.getState();

    // Read 1 answers while read 2, sent after it, is still out: nothing newer is shown, so it is.
    const one = readLoaded();
    const two = readLoaded();
    holds[0]!.release(listing('stop'));
    await act(() => one);
    expect(modes()).toEqual(['line1 stop']);
    holds[1]!.release(listing('run'));
    await act(() => two);
    expect(modes()).toEqual(['line1 run']);

    // Read 3 comes back after read 4 was applied: it is older than what is shown, and not applied.
    const three = readLoaded();
    await act(() => readLoaded());
    expect(modes()).toEqual(['line1 run', 'tank run']);
    holds[2]!.release(listing('fault'));
    await act(() => three);
    expect(reads).toBe(4);
    expect(modes()).toEqual(['line1 run', 'tank run']);
  });
});

describe('the members a runtime runs (R4)', () => {
  it('a runtime that runs another layout shows its own members and says the layout differs', async () => {
    const other = line1({ data: [{ name: 'Line', type: 'LineT', layout: '00000000deadbeef', retain: false, members: [...MEMBERS, member('extra', 'INT', 'Writer')] }] });
    const copies = { ...COPIES, Writer: { ...COPIES.Writer, 'Line.extra': { type: 'INT', value: 12 } } };
    const { container } = await opened(plant({ loaded: [other], watch: vmWatch(copies, STATE) }));
    await until('extra live', live(container, 'extra'));
    expect(allByTestId(table(container)!, 'live-row').map((r) => r.getAttribute('data-member'))).toEqual(['n', 'ok', 'extra']);
    expect(shown(container, 'extra')?.text).toBe('12');
    expect(byTestId(container, 'live-layout-differs')?.textContent).toBe(
      `Runtime line1 runs this block laid out as 00000000deadbeef; the saved block is laid out as ${SAVED_LAYOUT}. Build and load its programs again to run the saved one.`
    );
  });

  it('says nothing of the layout when the runtime runs the saved one', async () => {
    const { container } = await opened(plant());
    await until('n live', live(container, 'n'));
    expect(byTestId(container, 'live-layout-differs')).toBeNull();
  });
});

describe('which copy each value is read from (R5)', () => {
  it("the page reads a member from its writer's copy, and one nobody writes from a program that declares the block", async () => {
    const { container, calls } = await opened(plant());
    await until('ok live', live(container, 'ok'));
    expect(asked(watchCalls(calls)[0])).toEqual(['Writer.Line.n', 'Writer.Line.ok']);
    // Writer's copy, never Reader's 5 or FALSE.
    expect(shown(container, 'n')?.text).toBe('7');
    expect(shown(container, 'ok')?.text).toBe('TRUE');
  });

  it('a block no program writes, in a runtime of several programs, is NOT READ and said why', async () => {
    const nobody = line1({}, [member('n', 'DINT', null), member('ok', 'BOOL', null)]);
    const { container, calls } = await opened(plant({ loaded: [nobody] }));
    await until('the table', () => table(container) !== null);
    await settle();
    for (const m of ['n', 'ok']) {
      expect(shown(container, m)).toEqual({
        text: 'NOT READ',
        state: 'none',
        title: 'No program writes any member of this block, and the runtime does not say which program declares it.',
      });
    }
    expect(watchCalls(calls)).toEqual([]);
  });
});

describe('a watch answered of other programs than its names were built for (R5)', () => {
  it('shows no value, and says the programs changed, when the runtime runs more programs than the list it was named from', async () => {
    // The list read last: runtime solo runs Writer alone, so member n of Line is asked as Line.n.
    const solo: LoadedRuntime = {
      id: 'solo',
      program: 'Writer',
      version: 'v1',
      interval_ms: 100,
      mode: 'run',
      data: [{ name: 'Line', type: 'LineT', layout: SAVED_LAYOUT, retain: false, members: [member('n', 'DINT', 'Writer')] }],
    };
    // The VM now runs a program Line too: Line.n is program Line's variable n.
    const copies: Record<string, Copy> = { Line: { n: { type: 'DINT', value: 99 } }, Writer: { 'Line.n': { type: 'DINT', value: 7 } } };
    const { container, calls } = await opened(plant({ loaded: [solo], watch: vmWatch(copies, { version: 'v1' }) }));
    await until('a watch answered', () => watchCalls(calls).length > 0);
    await pass(300);
    expect(asked(watchCalls(calls)[0])).toEqual(['Line.n']);
    expect(shown(container, 'n', 'solo')).toEqual({ text: 'UNKNOWN', state: 'unknown', title: PROGRAMS_CHANGED });
    expect(byTestId(container, 'live-programs-changed')?.textContent).toBe(
      "Runtime solo now runs Line, Writer; its names were read for Writer. The runtime's programs changed since its names were read: no value is shown until its runtimes are read again."
    );
    expect(allByTestId(container, 'live-value').filter((v) => v.textContent?.includes('99'))).toEqual([]);
  });

  it('reads the values again once the runtimes list says the programs the watch answered of', async () => {
    const solo: LoadedRuntime = {
      id: 'solo',
      program: 'Writer',
      version: 'v1',
      interval_ms: 100,
      mode: 'run',
      data: [{ name: 'Line', type: 'LineT', layout: SAVED_LAYOUT, retain: false, members: [member('n', 'DINT', 'Writer')] }],
    };
    const copies: Record<string, Copy> = { Line: { n: { type: 'DINT', value: 99 } }, Writer: { 'Line.n': { type: 'DINT', value: 7 } } };
    const backend = plant({ loaded: [solo], watch: vmWatch(copies, { version: 'v1, v1' }) });
    const { container, calls } = await opened(backend);
    await until('programs changed said', () => byTestId(container, 'live-programs-changed') !== null);
    // The list now says both programs: the names are built for them, and Writer's copy is read.
    backend.loaded = [{ ...solo, program: 'Line, Writer', version: 'v1, v1' }];
    await until('n live', () => shown(container, 'n', 'solo')?.state === 'live');
    expect(asked(watchCalls(calls).at(-1))).toEqual(['Writer.Line.n']);
    expect(shown(container, 'n', 'solo')?.text).toBe('7');
    expect(byTestId(container, 'live-programs-changed')).toBeNull();
  });
});

describe('a value in its type, and what the runtime says instead of one (R7)', () => {
  it('says a structure has no single value, a member the program lacks is not in the running program, and the runtime’s own words', async () => {
    const members = [member('n', 'DINT', 'Writer'), member('rec', 'Recipe', 'Writer'), member('gone', 'INT', 'Writer'), member('r', 'REAL', 'Writer'), member('bad', 'BOOL', 'Writer')];
    const copies = { ...COPIES, Writer: { ...COPIES.Writer, 'Line.r': { type: 'REAL', value: Number.NaN }, 'Line.bad': { type: 'BOOL', value: 1 } } };
    const { container, calls } = await opened(plant({ loaded: [line1({}, members)], watch: vmWatch(copies, STATE) }));
    await until('n live', live(container, 'n'));
    expect(asked(watchCalls(calls)[0])).toEqual(['Writer.Line.n', 'Writer.Line.gone', 'Writer.Line.r', 'Writer.Line.bad']);
    expect(shown(container, 'rec')).toEqual({ text: '—', state: 'none', title: 'A Recipe has no single value to show; its members are not listed here.' });
    expect(shown(container, 'gone')).toEqual({ text: 'not in the running program', state: 'absent', title: 'the program has no variable Line.gone' });
    expect(shown(container, 'r')).toEqual({ text: 'it is NaN, not a finite number', state: 'none', title: 'it is NaN, not a finite number' });
    expect(shown(container, 'bad')).toEqual({ text: '—', state: 'none', title: 'The runtime sent something that is not a value of its type.' });
  });
});

describe('whether a value is current (R8)', () => {
  it('judges each member by the task of the program it is read from: a late cyclic task makes its members UNKNOWN', async () => {
    const members = [member('n', 'DINT', 'Writer'), member('m', 'DINT', 'Reader')];
    const late = [task('fast', ['Writer']), task('slow', ['Reader'], { run_age_us: 900_000 })];
    const copies = { Writer: { 'Line.n': { type: 'DINT', value: 7 } }, Reader: { 'Line.m': { type: 'DINT', value: 3 } } };
    const { container } = await opened(plant({ loaded: [line1({ tasks: late }, members)], watch: vmWatch(copies, { ...STATE, tasks: late }) }));
    await until('n live', live(container, 'n'));
    expect(shown(container, 'm')).toEqual({
      text: 'UNKNOWN',
      state: 'unknown',
      title:
        'The values are not current. When read, task slow had ended no run for 900 ms, past the 200.019 ms within which a task run every 100 ms ends one (two intervals and its longest run): it is not running on time.',
    });
  });

  it('a cycle task past its watchdog makes its members UNKNOWN', async () => {
    const tasks = [task('loop', ['Writer'], { kind: { type: 'cycle' }, run_age_us: 600_000 }), task('slow', ['Reader'])];
    const { container } = await opened(plant({ loaded: [line1({ tasks })], watch: vmWatch(COPIES, { ...STATE, tasks }) }));
    await until('n judged', () => shown(container, 'n')?.state === 'unknown');
    expect(shown(container, 'n')?.title).toBe(
      'The values are not current. When read, task loop had ended no run for 600 ms, past the 500.019 ms within which a cycle task under a watchdog of 500 ms ends one (its watchdog and its longest run): it is not running on time.'
    );
  });

  it('a startup task has no bound: its value is live, with when it last ran', async () => {
    const tasks = [task('init', ['Writer'], { kind: { type: 'startup' }, run_age_us: 9_000_000 }), task('slow', ['Reader'])];
    const { container } = await opened(plant({ loaded: [line1({ tasks })], watch: vmWatch(COPIES, { ...STATE, tasks }) }));
    await until('n live', live(container, 'n'));
    expect(shown(container, 'n')).toEqual({
      text: '7',
      state: 'live',
      title: 'Task init last ended a run 9000 ms before the read; it runs startup, once when the runtime starts.',
    });
  });

  it('a runtime of one program in its implied task is judged by its scan', async () => {
    const counter: LoadedRuntime = {
      id: 'solo',
      program: 'Counter',
      version: 'v2',
      interval_ms: 100,
      mode: 'run',
      data: [{ name: 'Line', type: 'LineT', layout: SAVED_LAYOUT, retain: false, members: [member('n', 'DINT', 'Counter')] }],
    };
    const copies = { Counter: { 'Line.n': { type: 'DINT', value: 4 } } };
    const late = await opened(plant({ loaded: [counter], watch: vmWatch(copies, { version: 'v2', scan_age_us: 300_000 }) }));
    await until('n judged', () => shown(late.container, 'n', 'solo')?.state === 'unknown');
    expect(shown(late.container, 'n', 'solo')?.title).toBe(
      'The values are not current. When read, the program had completed no scan for 300 ms, past the 200.019 ms within which a program scanning every 100 ms completes one (two intervals and its longest scan): it is not scanning on time.'
    );
    expect(asked(watchCalls(late.calls)[0])).toEqual(['Line.n']);
    endTest();
    resetStores();
    const onTime = await opened(plant({ loaded: [counter], watch: vmWatch(copies, { version: 'v2' }) }));
    await until('n live', () => shown(onTime.container, 'n', 'solo')?.state === 'live');
    expect(shown(onTime.container, 'n', 'solo')?.text).toBe('4');
  });

  it('a runtime not in RUN shows the value it stopped with, flagged, never as live', async () => {
    const { container } = await opened(plant({ loaded: [line1({ mode: 'stop' })], watch: vmWatch(COPIES, { ...STATE, mode: 'stop' }) }));
    await until('n stopped', () => shown(container, 'n')?.state === 'stopped');
    const value = valueOf(container, 'n');
    expect(value?.firstChild?.textContent).toBe('7');
    expect(value?.querySelector('.tagvalue__flag')?.textContent).toBe('STOP');
    expect(value?.getAttribute('title')).toBe('The runtime is not running: this is the value it stopped with.');
    expect(table(container)?.querySelector('[data-testid="live-caption"]')?.textContent).toBe('Runtime line1, STOP');
    expect(allByTestId(container, 'live-value').filter((v) => v.getAttribute('data-state') === 'live')).toEqual([]);
  });
});

describe('forces (R9)', () => {
  it("marks a forced writer's copy, and says a force on another program's copy under the row", async () => {
    const copies = { ...COPIES, Writer: { ...COPIES.Writer, 'Line.n': { type: 'DINT', value: 42, forced: true } } };
    const forced = [
      { variable: 'Writer.Line.n', value: 42 },
      { variable: 'reader.LINE.ok', value: false },
      { variable: 'Reader.Other.n', value: 1 },
    ];
    const { container } = await opened(plant({ watch: vmWatch(copies, { ...STATE, forced }) }));
    await until('n live', live(container, 'n'));
    const n = valueOf(container, 'n');
    expect(n?.firstChild?.textContent).toBe('42');
    expect(n?.querySelector('[data-testid="live-forced"]')?.textContent).toBe('FORCED');
    expect(n?.getAttribute('title')).toBe('An engineer holds this member at this value in program Writer: every program of the runtime takes it.');
    // Reader's copy of ok is forced; the value shown is Writer's, which Reader does not run on.
    const elsewhere = allByTestId(table(container)!, 'live-forced-elsewhere');
    expect(elsewhere.map((e) => [e.getAttribute('data-member'), e.textContent])).toEqual([
      ['ok', "Forced in program reader's copy at FALSE: reader runs on it; the value above does not hold it."],
    ]);
  });
});

describe('the bound of a watch and its refusal (R10)', () => {
  it('asks at most 256 members and says how many are not read', async () => {
    const members = Array.from({ length: 300 }, (_, i) => member(`m${i}`, 'INT', 'Writer'));
    const copy: Copy = Object.fromEntries(members.map((m, i) => [`Line.${m.name}`, { type: 'INT', value: i }]));
    const { container, calls } = await opened(plant({ loaded: [line1({}, members)], watch: vmWatch({ Writer: copy, Reader: {} }, STATE) }));
    await until('m0 live', live(container, 'm0'));
    expect(asked(watchCalls(calls)[0])).toHaveLength(256);
    expect(byTestId(container, 'live-bound')?.textContent).toBe('300 members of this block have a value; a watch reads at most 256, so 44 are not read.');
    expect(shown(container, 'm255')?.text).toBe('255');
    expect(shown(container, 'm256')).toEqual({ text: 'NOT READ', state: 'none', title: 'A watch reads at most 256 names: this member is past them and is not read.' });
    expect(allByTestId(container, 'live-value').filter((v) => v.textContent === 'NOT READ')).toHaveLength(44);
  });

  it('says the controller refused the watch, in its words, and shows no value', async () => {
    const { container } = await opened(plant({ watch: 409 }));
    await until('refused', () => byTestId(container, 'live-refused') !== null);
    expect(byTestId(container, 'live-refused')?.textContent).toBe(
      "The controller refused the watch: runtime 'line1' would be read for 3 variables at every exchange, and at most 256 are: other watches name 256 of them; a watch nobody asks for again within 5 s is let go. Values are UNKNOWN."
    );
    for (const m of ['n', 'ok']) expect(shown(container, m)?.text).toBe('UNKNOWN');
  });
});

describe('asking only while shown (R11)', () => {
  it('a block editor closed asks nothing more', async () => {
    const { container, calls } = await opened(plant());
    await until('n live', live(container, 'n'));
    unmountAll();
    const count = calls.length;
    await pass(1300);
    expect(calls.slice(count).map((c) => `${c.method} ${c.path}`)).toEqual([]);
  });

  it('asks nothing once the project is closed', async () => {
    const { container, calls } = await opened(plant());
    await until('n live', live(container, 'n'));
    useShell.setState({ project: null, view: 'project' });
    await settle();
    const count = calls.length;
    await pass(1300);
    expect(calls.slice(count).filter((c) => c.path.startsWith('/api/v1/runtimes')).map((c) => `${c.method} ${c.path}`)).toEqual([]);
  });

  it('shows no answer older than one already shown', async () => {
    const first = held();
    let watches = 0;
    const later = vmWatch({ ...COPIES, Writer: { ...COPIES.Writer, 'Line.n': { type: 'DINT', value: 8 } } }, STATE);
    const { container } = await opened(
      plant({
        intercept: (call) => {
          if (!/\/watch(\?|$)/.test(call.path)) return undefined;
          watches += 1;
          return watches === 1 ? first.response : Response.json(later((call.body as { variables: string[] }).variables, 'line1'));
        },
      })
    );
    await until('n live at 8', () => shown(container, 'n')?.text === '8');
    const old: LiveAnswer = vmWatch({ ...COPIES, Writer: { ...COPIES.Writer, 'Line.n': { type: 'DINT', value: 1 } } }, STATE)(
      ['Writer.Line.n', 'Writer.Line.ok'],
      'line1'
    );
    first.release(Response.json(old));
    await settle();
    expect(shown(container, 'n')?.text).toBe('8');
  });
});

describe('no write (R12)', () => {
  it('offers an engineer no Force, Release or write of any kind, and sends nothing but reads', async () => {
    useSession.setState({ phase: 'signed-in', user: { username: 'erin', display_name: 'Erin', role: 'engineer', via: 'session' } });
    const copies = { ...COPIES, Writer: { ...COPIES.Writer, 'Line.n': { type: 'DINT', value: 42, forced: true } } };
    const { container, calls } = await opened(plant({ watch: vmWatch(copies, { ...STATE, forced: [{ variable: 'Reader.Line.ok', value: true }] }) }));
    await until('n live', live(container, 'n'));
    // The editor's own Save and Delete are there for an engineer: the live section has none.
    expect(byTestId(container, 'block-save')).not.toBeNull();
    for (const section of [table(container)!, byTestId(container, 'live-note')!]) {
      expect(section.querySelectorAll('button, input, select, textarea, [role="button"]')).toHaveLength(0);
    }
    expect([...container.querySelectorAll('button')].map((b) => b.textContent?.trim()).filter((t) => /force|release/i.test(t ?? ''))).toEqual([]);
    expect(writes(calls)).toEqual([]);
    expect(calls.filter((c) => c.path.includes('/force') || c.path.includes('/release'))).toEqual([]);
  });
});
