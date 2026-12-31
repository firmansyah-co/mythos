import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatLocation, parseLocation } from '../../../ui-shell/src/data/location';
import { useKiosk } from '../../../ui-shell/src/data/kiosk';
import { moduleView, useModuleUi } from '../../../ui-shell/src/modules/registry';
import { screenToShow, useRuntime } from '../runtime';
import { IoField } from '../IoField';
import { RuntimeView } from '../RuntimeView';
import {
  connection,
  goOffline,
  ioStatus,
  project,
  render,
  resetStores,
  sample,
  typeInto,
  unmountAll,
  useController,
  useSession,
  useShell,
  useTelemetry,
} from './harness';

const TAG = 'BoilerHouse.Unit1.steam_temp';
const FIELD = { id: 'f1', type: 'io_field' as const, x: 40, y: 80, width: 200, height: 56, tag: TAG, label: 'Steam', unit: '°C' };
const text = (id: string, value: string) => ({ id, type: 'text', x: 8, y: 16, width: 160, height: 32, text: value });
const screenOf = (id: string, name: string, components: unknown[], isRoot = false) => ({
  id,
  name,
  is_root: isRoot,
  canvasData: { width: 1280, height: 720, components },
});

/** A stand-in for the browser's EventSource that the test drives by hand. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Array<(event: { data: string }) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, listener: (event: { data: string }) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  close() {}
  emit(name: string, data: unknown) {
    for (const listener of this.listeners.get(name) ?? []) listener({ data: JSON.stringify(data) });
  }
  static last(): FakeEventSource {
    const instance = FakeEventSource.instances.at(-1);
    if (!instance) throw new Error('no EventSource was opened');
    return instance;
  }
}

interface Backend {
  active: unknown[] | 'fails';
  draft: unknown[];
}

function server(backend: Backend) {
  const reads: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      reads.push(path);
      if (path.endsWith('view=active')) {
        return backend.active === 'fails'
          ? new Response('{"error":"disk"}', { status: 500, statusText: 'Internal Server Error' })
          : Response.json(backend.active);
      }
      if (path.endsWith('view=draft')) return Response.json(backend.draft);
      return new Response('{}', { status: 404 });
    })
  );
  return { reads, backend };
}

const releasedReads = (reads: string[]) => reads.filter((path) => path.endsWith('view=active')).length;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

async function openRuntime(running = true) {
  useShell.setState({
    project: project('plant', 'Boiler House'),
    view: 'module',
    moduleView: { id: 'runtime' },
  });
  useController.setState({
    activeProjectId: running ? 'plant' : 'other_project',
    io: ioStatus([connection('plc1', [TAG])]),
  });
  const container = render(<RuntimeView />);
  await flush();
  return container;
}

const texts = (container: HTMLElement) =>
  [...container.querySelectorAll('.textfield')].map((el) => el.textContent);

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  resetStores();
});

afterEach(() => {
  unmountAll();
  goOffline();
  vi.unstubAllGlobals();
});

describe('what the runtime shows', () => {
  it('shows what was released, not what is being edited', async () => {
    const { reads } = server({
      active: [screenOf('s1', 'Overview', [text('t', 'released text')])],
      draft: [screenOf('s1', 'Overview', [text('t', 'draft text')])],
    });
    const container = await openRuntime();

    // The draft is read too, by the screens the project tree lists; the runtime shows only
    // what was released.
    expect(texts(container)).toEqual(['released text']);
    expect(reads.some((path) => path.endsWith('view=active'))).toBe(true);
  });

  it('opens on the root screen and switches when asked', async () => {
    server({
      active: [
        screenOf('s1', 'Detail', [text('t', 'detail')]),
        screenOf('s2', 'Overview', [text('t', 'overview')], true),
      ],
      draft: [],
    });
    const container = await openRuntime();
    expect(texts(container)).toEqual(['overview']);

    const detail = [...container.querySelectorAll('.rt__screen')].find((b) => b.textContent === 'Detail');
    act(() => (detail as HTMLButtonElement).click());
    expect(texts(container)).toEqual(['detail']);
  });

  it('says that nothing has been released instead of showing a blank screen', async () => {
    server({ active: [], draft: [screenOf('s1', 'Overview', [text('t', 'draft text')])] });
    const container = await openRuntime();

    expect(container.querySelector('[data-testid="runtime-nothing-released"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="runtime-canvas"]')).toBeNull();
    expect(container.textContent).not.toContain('draft text');
  });

  it('says the released screens are unreadable instead of showing nothing released', async () => {
    server({ active: 'fails', draft: [] });
    const container = await openRuntime();

    expect(container.querySelector('[data-testid="runtime-unreadable"]')).not.toBeNull();
    // The module's words, not the status line.
    expect(container.querySelector('[data-testid="runtime-unreadable"] p')?.textContent).toBe('disk');
    expect(container.querySelector('[data-testid="runtime-nothing-released"]')).toBeNull();
  });

  it('tells the operator when part of the screen cannot be drawn', async () => {
    server({
      active: [screenOf('s1', 'Overview', [text('t', 'shown'), { id: 'm', type: 'motor' }, { id: 'v', type: 'valve' }])],
      draft: [],
    });
    const container = await openRuntime();

    expect(container.querySelector('[data-testid="runtime-incomplete"]')?.textContent).toContain('2 elements');
    expect(container.querySelectorAll('[data-testid="runtime-element"]').length).toBe(1);
  });
});

describe('a new release', () => {
  it('is taken up when the controller announces it for this project', async () => {
    const { reads, backend } = server({ active: [screenOf('s1', 'Overview', [text('t', 'first release')])], draft: [] });
    const container = await openRuntime();
    expect(texts(container)).toEqual(['first release']);
    const before = releasedReads(reads);

    backend.active = [screenOf('s1', 'Overview', [text('t', 'second release')])];
    act(() => FakeEventSource.last().emit('SCREENS_RELEASED', { project_id: 'plant', screens: 1 }));
    await flush();

    expect(releasedReads(reads)).toBe(before + 1);
    expect(texts(container)).toEqual(['second release']);
  });

  it('is ignored when it is another project’s', async () => {
    const { reads } = server({ active: [screenOf('s1', 'Overview', [text('t', 'first release')])], draft: [] });
    await openRuntime();
    const before = releasedReads(reads);

    act(() => FakeEventSource.last().emit('SCREENS_RELEASED', { project_id: 'elsewhere', screens: 3 }));
    await flush();
    expect(releasedReads(reads)).toBe(before);
  });

  it('is looked for again after the stream comes back, in case one was announced meanwhile', async () => {
    const { reads, backend } = server({ active: [screenOf('s1', 'Overview', [text('t', 'first release')])], draft: [] });
    const container = await openRuntime();
    act(() => FakeEventSource.last().onopen?.());
    await flush();
    const before = releasedReads(reads);

    act(() => useTelemetry.setState({ stream: 'CLOSED' }));
    backend.active = [screenOf('s1', 'Overview', [text('t', 'released while away')])];
    act(() => useTelemetry.setState({ stream: 'OPEN' }));
    await flush();

    expect(releasedReads(reads)).toBe(before + 1);
    expect(texts(container)).toEqual(['released while away']);
  });

  it('takes the screens off the display when they can no longer be read', async () => {
    const { backend } = server({ active: [screenOf('s1', 'Overview', [text('t', 'first release')])], draft: [] });
    const container = await openRuntime();
    expect(texts(container)).toEqual(['first release']);

    backend.active = 'fails';
    act(() => FakeEventSource.last().emit('SCREENS_RELEASED', { project_id: 'plant', screens: 1 }));
    await flush();

    expect(container.querySelector('[data-testid="runtime-unreadable"]')).not.toBeNull();
    expect(texts(container)).toEqual([]);
    // Not merely hidden by this view: nothing that reads the store can still draw them.
    expect(useRuntime.getState().screens).toEqual([]);
  });
});

describe('what stands between the operator and a current value', () => {
  const field = (container: HTMLElement) => {
    const el = container.querySelector('[data-testid="io-field"]');
    return { state: el?.getAttribute('data-state'), text: el?.textContent ?? '' };
  };
  const good = () =>
    act(() =>
      useTelemetry.setState({
        tags: new Map([[TAG, sample(TAG, { type: 'REAL', value: 56.25 })]]),
        stream: 'OPEN',
        lastBatchAtMs: 1_700_000_000_000,
      })
    );

  it('shows a live value, and when it was last updated, for the running project online', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime();
    good();
    await flush();

    expect(field(container).state).toBe('live');
    expect(field(container).text).toContain('56.25');
    expect(container.querySelector('[data-testid="runtime-stream"]')?.textContent).toBe('ONLINE');
    expect(container.querySelector('[data-testid="runtime-updated"]')?.textContent).toMatch(/^updated \d\d:\d\d:\d\d/);
  });

  it('shows a published STRING as the text it is, and no text when the program gives none', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime();
    const text = (over: Parameters<typeof sample>[1]) =>
      act(() =>
        useTelemetry.setState({
          tags: new Map([[TAG, sample(TAG, { type: 'TEXT', ...over })]]),
          stream: 'OPEN',
          lastBatchAtMs: 1_700_000_000_000,
        })
      );

    text({ value: 'filling' });
    await flush();
    expect(field(container).state).toBe('live');
    expect(field(container).text).toContain("'filling'");

    // An empty text is a text, and is seen to be one.
    text({ value: '' });
    expect(field(container).state).toBe('live');
    expect(field(container).text).toContain("''");

    // The program stopped: there is no text, and the field says why instead of the last one.
    text({ value: null, qualityName: 'BAD_DEVICE_FAILURE', qualityCode: 0x000c });
    expect(field(container).state).toBe('never-read');
    expect(field(container).text).not.toContain('filling');
    expect(field(container).text).toContain('BAD DEVICE FAILURE');

    // A number under the name TEXT is not a text: nothing is drawn from it.
    text({ value: 7 });
    expect(field(container).state).toBe('never-read');
    expect(field(container).text).not.toContain('7');
  });

  it('says the connection is lost, and shows no value and no update time', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime();
    good();
    await flush();
    act(() => useTelemetry.setState({ stream: 'CLOSED', tags: new Map(), lastBatchAtMs: null }));

    expect(container.querySelector('[data-testid="runtime-stream"]')?.textContent).toContain('CONNECTION LOST');
    expect(field(container).state).toBe('offline');
    expect(field(container).text).not.toContain('56.25');
    expect(container.querySelector('[data-testid="runtime-updated"]')?.textContent).toBe('');
  });

  it('says the controller is running another project, and shows none of its values', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime(false);
    good();
    await flush();

    expect(container.querySelector('[data-testid="runtime-not-active"]')?.textContent).toContain('other_project');
    expect(field(container).state).toBe('offline');
    expect(field(container).text).not.toContain('56.25');
  });

  it('says the controller cannot be reached', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime();
    act(() =>
      useController.setState({ activeProjectId: undefined, io: null, error: 'The controller did not answer' })
    );
    expect(container.querySelector('[data-testid="runtime-unreachable"]')?.textContent).toContain('did not answer');
    expect(field(container).state).toBe('offline');
  });
});

describe('guarded HMI writes', () => {
  const writableMetadata = (tag: string) =>
    new Map([[tag, { uri: tag, runtime_source: tag === published, slot_id: 1, description: 'Steam setpoint', engineering_units: '°C', access_mode: 'READ_WRITE' }]]);
  const goodSample = (tag: string) =>
    act(() =>
      useTelemetry.setState({
        tags: new Map([[tag, sample(tag, { type: 'REAL', value: 56.25 })]]),
        stream: 'OPEN',
        lastBatchAtMs: 1_700_000_000_000,
      })
    );

  async function openWritableRuntime(
    response: Response | (() => Promise<Response>),
    role: 'viewer' | 'operator' = 'operator',
    tag = TAG
  ) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.endsWith('view=active')) return Response.json([screenOf('s1', 'Overview', [{ ...FIELD, tag }])]);
        if (path.endsWith('view=draft')) return Response.json([]);
        if (path.endsWith('/value')) return typeof response === 'function' ? response() : response;
        throw new Error(`unexpected request ${path} ${init?.method ?? 'GET'}`);
      })
    );
    useSession.setState({ phase: 'signed-in', user: { username: role, display_name: role, role, via: 'session' } });
    useController.setState({
      activeProjectId: 'plant',
      io: ioStatus([connection('plc1', [TAG])]),
      tagMeta: writableMetadata(tag),
      forcedTags: [],
      forceReportComplete: true,
    });
    const container = await openRuntime();
    goodSample(tag);
    await flush();
    return container;
  }

  function openDialog(container: HTMLElement, value = '77.5', reason = 'adjust setpoint') {
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="io-field-write"]')!;
    act(() => trigger.click());
    const input = container.querySelector<HTMLInputElement>('[data-testid="io-field-input"]')!;
    const why = container.querySelector<HTMLInputElement>('[data-testid="io-field-reason"]')!;
    const confirm = container.querySelector<HTMLButtonElement>('[data-testid="io-field-confirm"]')!;
    typeInto(input, value);
    typeInto(why, reason);
    return { trigger, input, why, confirm };
  }

  const writes = () => vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith('/value'));

  it('does not offer a write to a viewer', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }), 'viewer');
    expect(container.querySelector('[data-testid="io-field-write"]')).toBeNull();
  });

  const published = 'BoilerHouse.Unit1.steam_setpoint';

  it('dispatches a published runtime tag when I/O status excludes its runtime', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }), 'operator', published);
    act(() => useController.setState({ io: ioStatus([]) }));
    const { confirm } = openDialog(container);
    await act(async () => confirm.click());
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.[0]).toBe(`/api/v1/hmi/tags/${published}/value`);
  });

  it.each([
    ['stopped', connection('plc1', [published], { state: 'STOPPED' })],
    ['simulated', connection('plc1', [published], { mode: 'manual_simulation' })],
  ] as const)('blocks a runtime tag with an explicit %s source', async (_name, source) => {
    const container = await openWritableRuntime(Response.json({ written: true }), 'operator', published);
    const { confirm } = openDialog(container);
    act(() => {
      useController.setState({ io: ioStatus([source]) });
      confirm.click();
    });
    expect(container.querySelector('[data-testid="io-field-write"]')).toBeNull();
    expect(writes()).toHaveLength(0);
  });

  it('does not infer a running physical source for a field tag', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    act(() => useController.setState({ io: ioStatus([]) }));
    expect(container.querySelector('[data-testid="io-field-write"]')).toBeNull();
  });

  it('never offers a command in a draft, including when a released screen is open', async () => {
    const runtime = await openWritableRuntime(Response.json({ written: true }));
    const draft = render(<IoField element={FIELD} />);
    expect(runtime.querySelector('[data-testid="io-field-write"]')).not.toBeNull();
    expect(draft.querySelector('[data-testid="io-field-write"]')).toBeNull();
  });

  it('opens a named modal outside the scaled canvas and restores focus on Escape', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    const { trigger, input, why } = openDialog(container);
    const dialog = container.querySelector('dialog')!;
    expect(dialog.open).toBe(true);
    expect(dialog.closest('.rt__canvas')).toBeNull();
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toBe('Set Steam');
    expect(dialog.textContent).toContain(TAG);
    expect(dialog.textContent).toContain('operator');
    expect(dialog.textContent).toContain('56.25');
    expect(why.maxLength).toBe(512);
    expect(document.activeElement).toBe(input);
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(container.querySelector('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(writes()).toHaveLength(0);
  });

  it('confirms the released field in the open project without mutating telemetry', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    const { confirm, trigger } = openDialog(container, '77.5', '  adjust setpoint  ');
    await act(async () => confirm.click());
    expect(writes()).toHaveLength(1);
    const [url, init] = writes()[0]!;
    expect(url).toBe(`/api/v1/hmi/tags/${encodeURIComponent(TAG)}/value`);
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({
      value: 77.5, element_id: 'f1', reason: 'adjust setpoint', project_id: 'plant', screen_id: 's1',
    });
    expect(container.querySelector('[data-testid="io-field-written"]')?.textContent).toContain('WRITTEN');
    expect(container.querySelector('[data-testid="io-field"]')?.textContent).toContain('56.25');
    expect(document.activeElement).toBe(trigger);
  });

  it('accepts a boolean false as a command', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    act(() => useTelemetry.setState({ tags: new Map([[TAG, sample(TAG, { type: 'BOOL', value: true })]]) }));
    const { confirm } = openDialog(container, 'false');
    await act(async () => confirm.click());
    expect(JSON.parse(String(writes()[0]?.[1]?.body)).value).toBe(false);
  });

  it.each(['', '   ', 'a'.repeat(513)])('requires a bounded reason (case %#)', async (reason) => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    const { confirm, why } = openDialog(container, '1', reason);
    act(() => confirm.click());
    expect(container.querySelector('[data-testid="io-field-refused"]')?.textContent).toContain('reason');
    expect(document.activeElement).toBe(why);
    expect(writes()).toHaveLength(0);
  });

  it.each([
    ['REAL', ''], ['REAL', '    '], ['REAL', 'Infinity'], ['REAL', '1e50'],
    ['LINT', '9007199254740993'], ['INT', '1.9'], ['UINT', '-1'], ['BYTE', '256'],
  ])('rejects invalid input for %s (case %#)', async (type, value) => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    act(() => useTelemetry.setState({ tags: new Map([[TAG, sample(TAG, { type, value: 1 })]]) }));
    const { confirm } = openDialog(container, value);
    act(() => confirm.click());
    expect(container.querySelector('[data-testid="io-field-refused"]')?.textContent).toContain(type);
    expect(writes()).toHaveLength(0);
  });

  it.each([
    ['quality', () => useTelemetry.setState({ tags: new Map([[TAG, sample(TAG, { type: 'REAL', qualityName: 'BAD_COMM_FAILURE' })]]) })],
    ['missing timestamp', () => useTelemetry.setState({ tags: new Map([[TAG, sample(TAG, { type: 'REAL', timestampNs: 0 })]]) })],
    ['simulated source', () => useController.setState({ io: ioStatus([connection('plc1', [TAG], { mode: 'manual_simulation' })]) })],
    ['stopped connection', () => useController.setState({ io: ioStatus([connection('plc1', [TAG], { state: 'STOPPED' })]) })],
    ['type', () => useTelemetry.setState({ tags: new Map([[TAG, sample(TAG, { type: 'INT' })]]) })],
    ['stream', () => useTelemetry.setState({ stream: 'CLOSED' })],
    ['forced', () => useController.setState({ forcedTags: [TAG] })],
    ['incomplete force report', () => useController.setState({ forceReportComplete: false })],
    ['unknown forces', () => useController.setState({ forcedTags: null })],
    ['project', () => useController.setState({ activeProjectId: 'other' })],
    ['metadata', () => useController.setState({ tagMeta: new Map() })],
    ['release', () => useRuntime.setState({ screens: [] })],
  ] as const)('cancels on a change in %s during confirmation', async (_name, change) => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    const { confirm } = openDialog(container);
    act(() => { change(); });
    expect(container.querySelector('dialog')).toBeNull();
    expect(container.querySelector('[data-testid="io-field-refused"]')?.textContent).toContain('CANCELLED');
    act(() => confirm.click());
    expect(writes()).toHaveLength(0);
  });

  it('rechecks the user at dispatch even without a session subscription', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    const { confirm } = openDialog(container);
    act(() => {
      useSession.setState({ user: null });
      confirm.click();
    });
    expect(writes()).toHaveLength(0);
  });

  it('retains known force badges while blocking writes on a partial report', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    const { confirm } = openDialog(container);
    act(() => {
      useController.setState({ forceReportComplete: false });
      confirm.click();
    });
    expect(writes()).toHaveLength(0);
    expect(container.querySelector('[data-testid="io-field-write"]')).toBeNull();
    act(() => useController.setState({ forcedTags: [TAG] }));
    expect(container.querySelector('[data-testid="tag-forced"]')?.textContent).toBe('FORCED');
    act(() => useController.setState({ forcedTags: [], forceReportComplete: true }));
    expect(container.querySelector('[data-testid="io-field-write"]')).not.toBeNull();
  });

  it('rechecks force status before React has rendered the changed controller state', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    const { confirm } = openDialog(container);
    act(() => {
      useController.setState({ forcedTags: [TAG] });
      confirm.click();
    });
    expect(writes()).toHaveLength(0);
  });

  it('serializes double clicks while a command is in flight', async () => {
    let done!: (response: Response) => void;
    const wait = new Promise<Response>((resolve) => { done = resolve; });
    const container = await openWritableRuntime(() => wait);
    const { confirm, trigger } = openDialog(container);
    act(() => { confirm.click(); confirm.click(); });
    expect(container.querySelector('[data-testid="io-field-pending"]')).not.toBeNull();
    expect(trigger.getAttribute('aria-disabled')).toBe('true');
    act(() => trigger.click());
    expect(container.querySelector('dialog')).toBeNull();
    await act(async () => done(Response.json({ written: true })));
    expect(writes()).toHaveLength(1);
    expect(trigger.getAttribute('aria-disabled')).toBe('false');
  });

  it.each([
    ['lost network', async () => { throw new TypeError('network'); }],
    ['device timeout', async () => Response.json({ written: 'unknown' }, { status: 502 })],
    ['unreadable response', async () => new Response('invalid JSON')],
  ] as const)('reports unknown confirmation after %s', async (_name, response) => {
    const container = await openWritableRuntime(response);
    const { confirm } = openDialog(container);
    await act(async () => confirm.click());
    expect(container.querySelector('[data-testid="io-field-unknown"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="io-field-refused"]')).toBeNull();
    expect(writes()).toHaveLength(1);
  });

  it('explains an explicit refusal', async () => {
    const container = await openWritableRuntime(Response.json({ written: false, error: 'read-only' }, { status: 409 }));
    const { confirm } = openDialog(container);
    await act(async () => confirm.click());
    expect(container.querySelector('[data-testid="io-field-refused"]')?.textContent).toContain('read-only');
  });
});

describe('a forced value on the operator\'s screen', () => {
  const OTHER = 'BoilerHouse.Unit1.feed_flow';
  const mark = (container: HTMLElement) =>
    container.querySelector('[data-testid="io-field"] [data-testid="tag-forced"]');
  const good = () =>
    act(() =>
      useTelemetry.setState({
        tags: new Map([[TAG, sample(TAG, { type: 'REAL', value: 56.25 })]]),
        stream: 'OPEN',
        lastBatchAtMs: 1_700_000_000_000,
      })
    );

  it('is marked FORCED beside the value, saying why', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime();
    good();
    await flush();
    act(() => useController.setState({ forcedTags: [TAG] }));

    expect(mark(container)?.textContent).toBe('FORCED');
    expect(mark(container)?.getAttribute('title')).toBe(
      "An engineer forces the program variable bound to this tag: this value is not the program's (or the field's)."
    );
    // The value is still shown: the mark says whose it is, it does not hide it.
    expect(container.querySelector('[data-testid="io-field"]')?.getAttribute('data-state')).toBe('live');
  });

  it('is not marked when another tag is forced, nor when none is', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime();
    good();
    await flush();
    act(() => useController.setState({ forcedTags: [OTHER] }));
    expect(mark(container)).toBeNull();
    act(() => useController.setState({ forcedTags: [] }));
    expect(mark(container)).toBeNull();
  });

  it('is not marked while the forced tags are not known', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime();
    good();
    await flush();
    act(() => useController.setState({ forcedTags: null }));
    expect(mark(container)).toBeNull();
  });

  it('is not marked on a screen of a project the controller does not run', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime(false);
    good();
    await flush();
    act(() => useController.setState({ forcedTags: [TAG] }));
    expect(mark(container)).toBeNull();
  });
});

describe('addresses and choosing a screen', () => {
  it.each([
    { projectId: 'plant', view: { id: 'runtime' } },
    { projectId: 'plant', view: { id: 'runtime', target: 'screen_1' } },
  ])('round-trips the runtime address %o', (location) => {
    expect(parseLocation(formatLocation(location))).toEqual(location);
  });

  it('is the address the runtime always had', () => {
    expect(formatLocation({ projectId: 'plant', view: { id: 'runtime' } })).toBe('#/runtime/plant');
  });

  it('falls back from a screen that is gone to the root, then to the first', () => {
    const [a, b] = [
      { id: 'a', name: 'A', isRoot: false, canvas: useRuntime.getState().screens as never },
      { id: 'b', name: 'B', isRoot: true, canvas: useRuntime.getState().screens as never },
    ];
    expect(screenToShow([a!, b!], 'a')?.id).toBe('a');
    expect(screenToShow([a!, b!], 'gone')?.id).toBe('b');
    expect(screenToShow([a!], 'gone')?.id).toBe('a');
    expect(screenToShow([], 'gone')).toBeUndefined();
  });
});

describe('the runtime as a kiosk (SYS-REQ-085)', () => {
  // happy-dom has no full screen: the browser's is stood in for, and says each change with
  // `fullscreenchange` as a browser does.
  let full: Element | null = null;
  const request = vi.fn(async () => {
    full = document.documentElement;
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  const leave = async () => {
    full = null;
    document.dispatchEvent(new Event('fullscreenchange'));
  };
  const stub = (enabled: boolean) => {
    Object.defineProperty(document.documentElement, 'requestFullscreen', { configurable: true, value: request });
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => full });
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => enabled });
  };
  const released = () =>
    server({ active: [screenOf('s1', 'Overview', [text('t', 'overview')], true)], draft: [] });

  beforeEach(() => {
    full = null;
    request.mockClear();
  });

  afterEach(() => {
    delete (document.documentElement as unknown as Record<string, unknown>).requestFullscreen;
    delete (document as unknown as Record<string, unknown>).fullscreenElement;
    delete (document as unknown as Record<string, unknown>).fullscreenEnabled;
  });

  it('is declared a kiosk to the workbench, and the preview is not', () => {
    expect(moduleView(useModuleUi.getState(), 'runtime')?.item.kiosk).toBe(true);
    expect(moduleView(useModuleUi.getState(), 'preview')?.item.kiosk).not.toBe(true);
  });

  it('offers the full screen again after the browser left it, and not while it fills the screen', async () => {
    stub(true);
    released();
    const container = await openRuntime();
    const offer = () => container.querySelector<HTMLButtonElement>('[data-testid="runtime-fullscreen"]');

    expect(offer()).not.toBeNull();
    act(() => offer()!.click());
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    expect(offer()).toBeNull();

    // The browser leaves it (its user pressed Escape): the runtime stays, and offers it again.
    await act(leave);
    expect(offer()).not.toBeNull();
    expect(texts(container)).toEqual(['overview']);
  });

  it('offers no full screen where the browser cannot give one', async () => {
    stub(false);
    released();
    const container = await openRuntime();
    expect(container.querySelector('[data-testid="runtime-fullscreen"]')).toBeNull();
  });

  it('is left through the workbench, which asks who leaves a session held to it', async () => {
    released();
    useSession.setState({
      phase: 'signed-in',
      user: { username: 'erin', display_name: 'Erin', role: 'operator', via: 'session', locked: true },
    });
    const container = await openRuntime();
    const exit = container.querySelector<HTMLButtonElement>('[data-testid="runtime-exit"]')!;
    expect(exit.title).toContain("engineer's or an administrator's sign-in");

    act(() => exit.click());
    expect(useKiosk.getState().asking).toBe(true);
    expect(useShell.getState().view).toBe('module');
  });

  it('is left at once on a controller without accounts', async () => {
    released();
    useSession.setState({ phase: 'open', user: null });
    const container = await openRuntime();
    const exit = container.querySelector<HTMLButtonElement>('[data-testid="runtime-exit"]')!;
    expect(exit.title).toBe('Back to the workbench');

    act(() => exit.click());
    expect(useKiosk.getState().asking).toBe(false);
    expect(useShell.getState().view).toBe('project');
  });
});
