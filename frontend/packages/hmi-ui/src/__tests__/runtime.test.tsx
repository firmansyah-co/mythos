import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatLocation, parseLocation } from '../../../ui-shell/src/data/location';
import { screenToShow, useRuntime } from '../runtime';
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

const TAG = 'external.BoilerHouse.Unit1.steam_temp';
const FIELD = { id: 'f1', type: 'io_field', x: 40, y: 80, width: 200, height: 56, tag: TAG, label: 'Steam', unit: '°C' };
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
  const writableMetadata = () =>
    new Map([[TAG, { uri: TAG, slot_id: 1, description: 'Steam setpoint', engineering_units: '°C', access_mode: 'READ_WRITE' }]]);
  const goodSample = () =>
    act(() =>
      useTelemetry.setState({
        tags: new Map([[TAG, sample(TAG, { type: 'REAL', value: 56.25 })]]),
        stream: 'OPEN',
        lastBatchAtMs: 1_700_000_000_000,
      })
    );

  async function openWritableRuntime(response: Response, role: 'viewer' | 'operator' = 'operator') {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.endsWith('view=active')) return Response.json([screenOf('s1', 'Overview', [FIELD])]);
        if (path.endsWith('view=draft')) return Response.json([]);
        if (path.endsWith('/value')) return response;
        throw new Error(`unexpected request ${path} ${init?.method ?? 'GET'}`);
      })
    );
    useSession.setState({ phase: 'signed-in', user: { username: role, display_name: role, role, via: 'session' } });
    useController.setState({
      activeProjectId: 'plant',
      io: ioStatus([connection('plc1', [TAG])]),
      tagMeta: writableMetadata(),
    });
    const container = await openRuntime();
    goodSample();
    return container;
  }

  it('does not offer a write to a viewer', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }), 'viewer');
    expect(container.querySelector('[data-testid="io-field-write"]')).toBeNull();
  });

  it('confirms a good read-write tag and never changes telemetry optimistically', async () => {
    const container = await openWritableRuntime(Response.json({ written: true }));
    act(() => (container.querySelector('[data-testid="io-field-write"]') as HTMLButtonElement).click());
    const input = container.querySelector('[data-testid="io-field-input"]') as HTMLInputElement;
    typeInto(input, '77.5');
    await act(async () => (container.querySelector('[data-testid="io-field-confirm"]') as HTMLButtonElement).click());
    const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const write = calls.find(([path]) => String(path).endsWith('/value'));
    expect(write?.[1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ value: 77.5 }) });
    expect(container.querySelector('[data-testid="io-field-written"]')?.textContent).toContain('WRITTEN');
    expect(container.querySelector('[data-testid="io-field"]')?.textContent).toContain('56.25');
  });

  it('states unknown confirmation and refused writes explicitly', async () => {
    const unknown = await openWritableRuntime(new Response(JSON.stringify({ written: 'unknown' }), { status: 502 }));
    act(() => (unknown.querySelector('[data-testid="io-field-write"]') as HTMLButtonElement).click());
    await act(async () => (unknown.querySelector('[data-testid="io-field-confirm"]') as HTMLButtonElement).click());
    expect(unknown.querySelector('[data-testid="io-field-unknown"]')).not.toBeNull();

    unmountAll();
    const refused = await openWritableRuntime(new Response(JSON.stringify({ written: false, error: 'read-only' }), { status: 409 }));
    act(() => (refused.querySelector('[data-testid="io-field-write"]') as HTMLButtonElement).click());
    await act(async () => (refused.querySelector('[data-testid="io-field-confirm"]') as HTMLButtonElement).click());
    expect(refused.querySelector('[data-testid="io-field-refused"]')?.textContent).toContain('read-only');
  });
});

describe('a forced value on the operator\'s screen', () => {
  const OTHER = 'external.BoilerHouse.Unit1.feed_flow';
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
    act(() => useController.setState({ forcedTags: [OTHER] }));
    expect(mark(container)).toBeNull();
    act(() => useController.setState({ forcedTags: [] }));
    expect(mark(container)).toBeNull();
  });

  it('is not marked while the forced tags are not known', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime();
    good();
    act(() => useController.setState({ forcedTags: null }));
    expect(mark(container)).toBeNull();
  });

  it('is not marked on a screen of a project the controller does not run', async () => {
    server({ active: [screenOf('s1', 'Overview', [FIELD])], draft: [] });
    const container = await openRuntime(false);
    good();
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
