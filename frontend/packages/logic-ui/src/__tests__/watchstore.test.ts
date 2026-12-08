// The store of live values, keyed by list (C8d-2 stage 1): the runtime asked and the exact names
// sent, as the core keys a watch. Two views of one runtime never see each other's values, and one
// view letting go never clears another's.
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type CheckResult, type Variable, type WatchAnswer } from '../bridge';
import { ProgramEditor } from '../ProgramEditor';
import { usePrograms, watchKey } from '../programs';
import {
  doing,
  endTest,
  entryOf,
  ioStatus,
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
} from './harness';

vi.setConfig({ testTimeout: 20_000 * timeScale });

const store = () => usePrograms.getState();
const valueIn = (runtime: string, names: string[], variable: string) =>
  store().watches[watchKey(runtime, names)]?.answer?.values.find((v) => v.variable === variable)?.value;

/** Each next call of `api.watch` answers when the returned function is called with an answer, or an error. */
const pending = () => {
  const answers: Array<(a: WatchAnswer | Error) => void> = [];
  vi.spyOn(api, 'watch').mockImplementation(
    () =>
      new Promise<WatchAnswer>((resolve, reject) => {
        answers.push((a) => (a instanceof Error ? reject(a) : resolve(a)));
      })
  );
  return answers;
};

beforeEach(() => {
  resetStores();
  store().reset();
  // A watch is read only of a runtime of the project the controller is known to run.
  usePrograms.setState({ projectId: 'plant' });
  useController.setState({ activeProjectId: 'plant' });
});

afterEach(() => {
  endTest();
  vi.restoreAllMocks();
  store().reset();
});

describe('the store of live values', () => {
  it('two lists of one runtime are kept apart in the store', async () => {
    const backend: Backend = { programs: [], watch: watchOf({ x: { type: 'INT', value: 1 }, y: { type: 'INT', value: 2 } }) };
    server(backend);
    const releaseX = store().holdWatch('Tank', ['x']);
    const releaseY = store().holdWatch('Tank', ['y']);
    await doing(() => store().readWatch('Tank', ['x']));
    await doing(() => store().readWatch('Tank', ['y']));
    expect(Object.keys(store().watches).sort()).toEqual([watchKey('Tank', ['x']), watchKey('Tank', ['y'])].sort());
    expect(valueIn('Tank', ['x'], 'x')).toBe(1);
    expect(valueIn('Tank', ['y'], 'y')).toBe(2);
    expect(valueIn('Tank', ['x'], 'y')).toBeUndefined();

    // A failed read of one list takes nothing from the other.
    backend.watch = 'fails';
    await doing(() => store().readWatch('Tank', ['y']));
    expect(store().watches[watchKey('Tank', ['y'])]?.answer).toBeNull();
    expect(valueIn('Tank', ['x'], 'x')).toBe(1);

    // The same names in another order are another list, as the core keys it.
    expect(watchKey('Tank', ['x', 'y'])).not.toBe(watchKey('Tank', ['y', 'x']));
    releaseX();
    releaseY();
  });

  it('one view letting go of a list does not clear another view\'s values', async () => {
    server({ programs: [], watch: watchOf({ x: { type: 'INT', value: 7 } }) });
    const first = store().holdWatch('Tank', ['x']);
    const second = store().holdWatch('Tank', ['x']);
    await doing(() => store().readWatch('Tank', ['x']));
    expect(valueIn('Tank', ['x'], 'x')).toBe(7);

    first();
    expect(valueIn('Tank', ['x'], 'x')).toBe(7);
    // Letting go twice is letting go once: the other view still holds the list.
    first();
    expect(valueIn('Tank', ['x'], 'x')).toBe(7);

    second();
    expect(store().watches[watchKey('Tank', ['x'])]).toBeUndefined();
  });

  it('an answer to a list let go is not shown', async () => {
    const answers = pending();
    const read = store().readWatch;
    const answer = (value: number) => watchOf({ x: { type: 'INT', value } })(['x']);

    const releaseX = store().holdWatch('Tank', ['x']);
    const releaseY = store().holdWatch('Tank', ['y']);
    const toX = read('Tank', ['x']);
    const toY = read('Tank', ['y']);
    releaseX();
    answers[0]?.(answer(1));
    await toX;
    expect(store().watches[watchKey('Tank', ['x'])]).toBeUndefined();
    // The numbering is per list: a list still held takes its answer, asked before the other was let go.
    answers[1]?.(watchOf({ y: { type: 'INT', value: 2 } })(['y']));
    await toY;
    expect(valueIn('Tank', ['y'], 'y')).toBe(2);

    // Nor one asked before a reset.
    const again = read('Tank', ['y']);
    store().reset();
    answers[2]?.(watchOf({ y: { type: 'INT', value: 3 } })(['y']));
    await again;
    expect(store().watches[watchKey('Tank', ['y'])]).toBeUndefined();
    releaseY();
  });

  it('answers the runtime a watch was sent to, as the fake backend reads it from the path', async () => {
    const asked: string[] = [];
    server({
      programs: [],
      watch: (variables, runtime) => {
        asked.push(runtime);
        return watchOf({ x: { type: 'INT', value: 4 } })(variables);
      },
    });
    const release = store().holdWatch('Line 1', ['x']);
    await doing(() => store().readWatch('Line 1', ['x']));
    expect(asked).toEqual(['Line 1']);
    expect(valueIn('Line 1', ['x'], 'x')).toBe(4);
    release();
  });
});

describe('the program editor and the store', () => {
  const TANK = 'PROGRAM Tank\nVAR_INPUT level : INT; END_VAR\nEND_PROGRAM\n';
  const variable = (path: string, type: string): Variable => ({ path, type, section: 'input', bindable: true });
  const compiles =
    (variables: Variable[]) =>
    (): CheckResult => ({ ok: true, diagnostics: [], variables, code_size: 120, memory_size: 16, binding_problems: [] });
  const values = (container: HTMLElement) =>
    [...container.querySelectorAll('[data-testid="variable-value"]')].map((cell) => `${cell.getAttribute('data-state')}:${cell.textContent}`);
  const watchCalls = (calls: Array<{ path: string; body: unknown }>) =>
    calls.filter((call) => call.path.split('?')[0]?.endsWith('/runtimes/Tank/watch')).map((call) => (call.body as { variables: string[] }).variables);

  async function opened(backend: Backend) {
    const calls = server(backend);
    useShell.setState({ project: project('plant'), view: 'project' });
    useController.setState({ activeProjectId: 'plant', io: ioStatus([]) });
    await settle();
    const container = render(createElement(ProgramEditor, { name: 'Tank' }));
    await settle();
    return { calls, container };
  }

  it('each view reads the values of its own list, not another list of its runtime', async () => {
    const backend: Backend = {
      programs: [{ entry: entryOf('Tank'), source: TANK }],
      check: compiles([variable('level', 'INT')]),
      runtimes: runtimesOf(runtimeOf('Tank')),
      // Another list of the runtime reads another value of `level`: it must not be drawn here.
      watch: (variables) => watchOf({ level: { type: 'INT', value: variables.length === 1 && variables[0] === 'LEVEL' ? 99 : 20 } })(variables),
    };
    server(backend);
    // Another view's list of the same runtime, in the store before this editor's.
    const other = store().holdWatch('Tank', ['LEVEL']);
    await doing(() => store().readWatch('Tank', ['LEVEL']));
    const { container } = await opened(backend);
    await until('the level is drawn live', () => values(container)[0] === 'live:20');
    expect(values(container)).toEqual(['live:20']);
    await doing(() => other());
  });

  it('a list changed by a check is a new watch, and the old one is let go', async () => {
    const backend: Backend = {
      programs: [{ entry: entryOf('Tank'), source: TANK }],
      check: compiles([variable('level', 'INT')]),
      runtimes: runtimesOf(runtimeOf('Tank')),
      watch: watchOf({ level: { type: 'INT', value: 20 }, ok: { type: 'BOOL', value: true } }),
    };
    const { calls, container } = await opened(backend);
    await until('the level is drawn live', () => values(container)[0] === 'live:20');
    expect(Object.keys(store().watches)).toEqual([watchKey('Tank', ['level'])]);

    // A variable added: the check gives a new list.
    backend.check = compiles([variable('level', 'INT'), variable('ok', 'BOOL')]);
    await doing(() => store().check('Tank'));
    await until('the new list is asked', () => watchCalls(calls).at(-1)?.length === 2);
    expect(watchCalls(calls).at(-1)).toEqual(['level', 'ok']);
    await until('the new list is read', () => store().watches[watchKey('Tank', ['level', 'ok'])]?.answer != null);
    // The old list is let go: only the new one is kept, and only its answers are drawn.
    expect(Object.keys(store().watches)).toEqual([watchKey('Tank', ['level', 'ok'])]);
    expect(values(container)).toEqual(['live:20', 'live:TRUE']);
  });
});
