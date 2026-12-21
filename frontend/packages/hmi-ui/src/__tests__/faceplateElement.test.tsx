import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatClock, formatTimestampNs } from '@mythos/workbench-sdk/quality';
import type { AlarmSnapshot } from '../../../ui-shell/src/api/client';
import { useWorkbench } from '../bridge';
import { useFaceplates } from '../faceplates';
import { PreviewView } from '../PreviewView';
import { RuntimeView } from '../RuntimeView';
import { parseCanvas, serializeCanvas } from '../screenModel';
import { ScreenEditor } from '../ScreenEditor';
import { useScreens } from '../screens';
import {
  Inspector,
  connection,
  goOffline,
  ioStatus,
  loadedIoConfig,
  modbusConnection,
  project,
  render,
  resetStores,
  sample,
  typeInto,
  unmountAll,
  useAlarms,
  useController,
  useShell,
  useTelemetry,
} from './harness';

const BASE = '/api/v1/projects/plant/hmi';
const TAG = 'external.BoilerHouse.Unit1.steam_temp';

const UDT = {
  name: 'UDT_Pump',
  kind: 'STRUCT',
  members: [
    { name: 'Temperature', dataType: 'REAL' },
    { name: 'Speed', dataType: 'REAL' },
  ],
  enumConstants: [],
};
const CARD = {
  kind: 'SUMMARY_CARD',
  bindings: [
    { faceplateKey: 'temperature', udtProperty: 'Temperature', access: 'READ_ONLY', unit: '°C' },
    { faceplateKey: 'speed', udtProperty: 'Speed', access: 'READ_ONLY', unit: 'rpm' },
  ],
};
/** Follows v1 of Pump, which presents a summary card only: temperature is bound, speed is not. */
const PUMP_1 = {
  id: 'inst_p1',
  name: 'Feed pump 1',
  typeId: 'fp_pump',
  typeVersion: null,
  resolvedVersion: 1,
  frozen: false,
  udt: UDT,
  views: [CARD],
  bindings: [
    { faceplateKey: 'temperature', tagUri: TAG },
    { faceplateKey: 'speed', tagUri: '' },
  ],
  warnings: [],
};
/** An instance of a type never released: the module resolves no views for it. */
const VALVE_1 = {
  id: 'inst_v1',
  name: 'Valve 1',
  typeId: 'fp_valve',
  typeVersion: null,
  resolvedVersion: null,
  frozen: false,
  udt: null,
  views: null,
  bindings: [],
  warnings: ["type 'fp_valve' has never been released; no active definition"],
};
/** PUMP_1 with no tag bound to any key: as it reads once saved so in another workbench. */
const PUMP_1_UNBOUND = {
  ...PUMP_1,
  bindings: [
    { faceplateKey: 'temperature', tagUri: '' },
    { faceplateKey: 'speed', tagUri: '' },
  ],
};
/** The details opened from the card: one key it reads only, one its type reads and writes. */
const POPUP = {
  kind: 'DIAGNOSTIC_POPUP',
  bindings: [
    { faceplateKey: 'temperature', udtProperty: 'Temperature', access: 'READ_ONLY', unit: '°C' },
    { faceplateKey: 'speed', udtProperty: 'Speed', access: 'READ_WRITE', unit: 'rpm' },
  ],
};
/** PUMP_1 at a version that presents a diagnostic popup as well. */
const PUMP_1_POPUP = { ...PUMP_1, views: [CARD, POPUP] };
const TYPES = [
  { id: 'fp_pump', name: 'Pump', activeVersion: 1, hasDraft: false, udtName: 'UDT_Pump', instanceCount: 1 },
  { id: 'fp_valve', name: 'Valve', activeVersion: null, hasDraft: true, udtName: 'UDT_Valve', instanceCount: 1 },
];

const placed = (id: string, instance: string, view = 'SUMMARY_CARD') => ({
  id,
  type: 'faceplate',
  x: 40,
  y: 80,
  width: 240,
  height: 144,
  instance,
  view,
});
const screenOf = (components: unknown[]) => ({
  id: 's1',
  name: 'Overview',
  is_root: true,
  canvasData: { width: 1280, height: 720, components },
});

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** The faceplate library the module answers with. A test changes it while a runtime is open. */
const library: { readable: boolean; instances: unknown[] } = { readable: true, instances: [] };

/** The HMI module: one screen, released and drafted alike, and a faceplate library. */
function server(components: unknown[], state: 'readable' | 'fails' = 'readable') {
  library.readable = state === 'readable';
  library.instances = [PUMP_1, VALVE_1];
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, path, body });
      if (method !== 'GET') return new Response(null, { status: 204 });
      if (path.startsWith(`${BASE}/faceplates/`)) {
        if (!library.readable) return new Response('{"error":"disk"}', { status: 500, statusText: 'Internal Server Error' });
        if (path === `${BASE}/faceplates/types`) return Response.json({ types: TYPES });
        if (path.startsWith(`${BASE}/faceplates/instances?stage=`)) return Response.json({ instances: library.instances });
      }
      if (path.endsWith('view=active') || path.endsWith('view=draft')) return Response.json([screenOf(components)]);
      return new Response('{}', { status: 404 });
    })
  );
  return calls;
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** The controller runs `plant`; the open project is `plant`. */
function runningProject(view: 'project' | 'module') {
  useShell.setState({
    project: project('plant', 'Boiler House'),
    view,
    ...(view === 'module' ? { moduleView: { id: 'runtime' } } : {}),
  });
  useController.setState({ activeProjectId: 'plant', io: ioStatus([connection('plc1', [TAG])]) });
  loadedIoConfig('plant', { connections: [modbusConnection('plc1', [TAG])] });
}

const online = (value = sample(TAG, { type: 'REAL', value: 56.25 })) =>
  act(() => useTelemetry.setState({ tags: new Map([[TAG, value]]), stream: 'OPEN', lastBatchAtMs: 1 }));

/** Each faceplate drawn, as an operator reads it. */
function faceplates(container: HTMLElement) {
  return [...container.querySelectorAll('[data-testid="faceplate"]')].map((element) => ({
    state: element.getAttribute('data-state'),
    name: element.querySelector('.faceplate__name')?.textContent ?? null,
    word: element.querySelector(':scope > .faceplate__state')?.textContent ?? null,
    why: element.querySelector('[data-testid="faceplate-why"]')?.textContent ?? null,
    rows: [...element.querySelectorAll('[data-testid="faceplate-reading"]')].map((row) => ({
      state: row.getAttribute('data-state'),
      text: row.textContent ?? '',
    })),
  }));
}

/** The telemetry stream the workbench opens. A test announces the controller's events on it. */
class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Array<(event: { data: string }) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(name: string, listener: (event: { data: string }) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  removeEventListener(name: string, listener: (event: { data: string }) => void) {
    this.listeners.set(
      name,
      (this.listeners.get(name) ?? []).filter((candidate) => candidate !== listener)
    );
  }
  close() {}
  emit(name: string, data: unknown) {
    for (const listener of this.listeners.get(name) ?? []) listener({ data: JSON.stringify(data) });
  }
}

/** The controller says an instance was saved, as it does whoever saved it. */
const instanceSaved = () =>
  act(() => FakeEventSource.last!.emit('FACEPLATE_INSTANCE_SAVED', { project_id: 'plant', instanceId: 'inst_p1', atMs: 1 }));

beforeEach(() => {
  FakeEventSource.last = null;
  vi.stubGlobal('EventSource', FakeEventSource);
  resetStores();
});

afterEach(() => {
  unmountAll();
  goOffline();
  vi.unstubAllGlobals();
});

describe('a faceplate as a screen stores it', () => {
  it('is its box, its instance and its view, read back from that form', () => {
    const stored = placed('fp1', 'inst_p1', 'PID_SYMBOL');
    const canvas = parseCanvas({ components: [stored] });
    expect(canvas.elements).toEqual([stored]);
    expect(serializeCanvas(canvas).components).toEqual([stored]);
  });

  it('is kept as it was stored, not drawn, with a view a screen does not place or no instance', () => {
    const popup = placed('fp1', 'inst_p1', 'DIAGNOSTIC_POPUP');
    const { instance: _instance, ...nameless } = placed('fp2', 'inst_p1');
    const canvas = parseCanvas({ components: [popup, nameless] });
    expect(canvas.elements.map((element) => element.type)).toEqual(['unknown', 'unknown']);
    expect(serializeCanvas(canvas).components).toEqual([popup, nameless]);
  });
});

describe('a faceplate in the operator runtime', () => {
  it('draws its view from the live values of the tags bound to the instance’s keys', async () => {
    server([placed('fp1', 'inst_p1')]);
    runningProject('module');
    const container = render(<RuntimeView />);
    await settle();
    online();

    const [card] = faceplates(container);
    expect(card).toMatchObject({ state: 'drawn', name: 'Feed pump 1' });
    expect(card!.rows.map((row) => row.state)).toEqual(['live', 'not-bound']);
    expect(card!.rows[0]!.text).toMatch(/^Temperature/);
    expect(card!.rows[0]!.text).toContain('56.25');
    expect(card!.rows[0]!.text).toContain('°C');
    expect(card!.rows[1]!.text).toBe('SpeedNOT BOUND');
    // It only reads: a faceplate offers no write.
    expect(container.querySelector('[data-testid="faceplate"] button')).toBeNull();
  });

  it('shows a value the controller cannot read as stale, with the fault and without the unit', async () => {
    server([placed('fp1', 'inst_p1')]);
    runningProject('module');
    const container = render(<RuntimeView />);
    await settle();
    online(sample(TAG, { type: 'REAL', value: 56.25, qualityName: 'BAD_COMM_FAILURE', qualityCode: 0x18 }));

    const [reading] = faceplates(container)[0]!.rows;
    expect(reading!.state).toBe('stale');
    expect(reading!.text).toContain('BAD COMM FAILURE');
    expect(reading!.text).not.toContain('°C');

    act(() => useTelemetry.setState({ stream: 'CLOSED' }));
    expect(faceplates(container)[0]!.rows[0]).toMatchObject({ state: 'offline' });
    expect(faceplates(container)[0]!.rows[0]!.text).not.toContain('56.25');
  });

  it('says why it draws nothing, instead of drawing a guess', async () => {
    server([
      placed('none', ''),
      placed('gone', 'inst_gone'),
      placed('valve', 'inst_v1'),
      placed('symbol', 'inst_p1', 'PID_SYMBOL'),
    ]);
    runningProject('module');
    const container = render(<RuntimeView />);
    await settle();
    online();

    expect(faceplates(container)).toEqual([
      { state: 'not-bound', name: 'Faceplate', word: 'NOT BOUND', why: 'No faceplate instance is chosen.', rows: [] },
      {
        state: 'missing',
        name: 'Faceplate',
        word: 'UNKNOWN',
        why: 'This project has no faceplate instance inst_gone.',
        rows: [],
      },
      {
        state: 'not-released',
        name: 'Valve 1',
        word: 'NOT RELEASED',
        why: "type 'fp_valve' has never been released; no active definition",
        rows: [],
      },
      {
        state: 'no-view',
        name: 'Feed pump 1',
        word: 'NOT PRESENTED',
        why: 'v1 of its type has no P&ID symbol view.',
        rows: [],
      },
    ]);
  });

  it('draws at once the bindings of an instance saved elsewhere, with no reload', async () => {
    server([placed('fp1', 'inst_p1')]);
    runningProject('module');
    const container = render(<RuntimeView />);
    await settle();
    online();
    await settle();
    expect(faceplates(container)[0]!.rows.map((row) => row.state)).toEqual(['live', 'not-bound']);

    // An engineer takes the tag off the temperature in another workbench.
    library.instances = [PUMP_1_UNBOUND, VALVE_1];
    instanceSaved();
    await settle();
    expect(faceplates(container)[0]!.rows.map((row) => row.text)).toEqual(['TemperatureNOT BOUND', 'SpeedNOT BOUND']);
  });

  it('draws nothing from a library it could not read again, until it reads it', async () => {
    server([placed('fp1', 'inst_p1')]);
    runningProject('module');
    const container = render(<RuntimeView />);
    await settle();
    online();
    await settle();
    expect(faceplates(container)[0]).toMatchObject({ state: 'drawn' });

    // The instance changed, and what it is now cannot be read: the bindings held may be the old ones.
    library.readable = false;
    library.instances = [PUMP_1_UNBOUND, VALVE_1];
    instanceSaved();
    await settle();
    expect(faceplates(container)).toEqual([
      { state: 'unreadable', name: 'Faceplate', word: 'UNKNOWN', why: 'The faceplate library could not be read.', rows: [] },
    ]);

    library.readable = true;
    instanceSaved();
    await settle();
    expect(faceplates(container)[0]).toMatchObject({ state: 'drawn', name: 'Feed pump 1' });
    expect(faceplates(container)[0]!.rows.map((row) => row.state)).toEqual(['not-bound', 'not-bound']);
  });

  it('reads the library again when the stream comes back, as a save announced while it was down was missed', async () => {
    server([placed('fp1', 'inst_p1')]);
    runningProject('module');
    const container = render(<RuntimeView />);
    await settle();
    online();
    await settle();
    expect(faceplates(container)[0]!.rows.map((row) => row.state)).toEqual(['live', 'not-bound']);

    act(() => useTelemetry.setState({ stream: 'CLOSED' }));
    library.instances = [PUMP_1_UNBOUND, VALVE_1];
    online();
    await settle();
    expect(faceplates(container)[0]!.rows.map((row) => row.state)).toEqual(['not-bound', 'not-bound']);
  });

  it('says the library could not be read, and shows no value', async () => {
    server([placed('fp1', 'inst_p1')], 'fails');
    runningProject('module');
    const container = render(<RuntimeView />);
    await settle();
    online();

    expect(faceplates(container)).toEqual([
      {
        state: 'unreadable',
        name: 'Faceplate',
        word: 'UNKNOWN',
        why: 'The faceplate library could not be read.',
        rows: [],
      },
    ]);
  });
});

describe('a faceplate in the screen editor', () => {
  async function selectedIn(components: unknown[]) {
    const calls = server(components);
    runningProject('project');
    await settle();
    act(() => useWorkbench.getState().select({ kind: 'element', screenId: 's1', elementId: 'fp1' }));
    const editor = render(<ScreenEditor screenId="s1" />);
    const inspector = render(<Inspector collapsed={false} />);
    await settle();
    return { calls, editor, inspector };
  }
  const stored = () =>
    useScreens.getState().screens.find((screen) => screen.id === 's1')?.canvas.elements[0] as unknown as Record<string, unknown>;

  it('is bound to nothing until an instance is chosen, and offers the instances of the project', async () => {
    const { editor, inspector } = await selectedIn([placed('fp1', '')]);
    expect(faceplates(editor)[0]).toMatchObject({ state: 'not-bound', word: 'NOT BOUND' });

    const options = [...inspector.querySelectorAll('select[aria-label="Faceplate instance"] option')].map(
      (option) => option.textContent
    );
    expect(options).toEqual(['(none)', 'Feed pump 1 — Pump', 'Valve 1 — Valve']);
    typeInto(inspector.querySelector('select[aria-label="Faceplate instance"]'), 'inst_p1');
    online();
    expect(stored()).toMatchObject({ type: 'faceplate', instance: 'inst_p1', view: 'SUMMARY_CARD' });
    expect(faceplates(editor)[0]).toMatchObject({ state: 'drawn', name: 'Feed pump 1' });
  });

  it('names the views a screen places, and the one the version does not present', async () => {
    const { inspector } = await selectedIn([placed('fp1', 'inst_p1')]);
    const options = [...inspector.querySelectorAll('select[aria-label="Faceplate view"] option')].map(
      (option) => option.textContent
    );
    expect(options).toEqual(['Summary card', 'P&ID symbol — not presented by v1']);
    typeInto(inspector.querySelector('select[aria-label="Faceplate view"]'), 'PID_SYMBOL');
    expect(stored()).toMatchObject({ view: 'PID_SYMBOL' });
  });

  it('offers no instance from a library it could not read again, and shows the one chosen as it is', async () => {
    const { editor, inspector } = await selectedIn([placed('fp1', 'inst_p1')]);
    library.readable = false;
    await act(() => useFaceplates.getState().refresh());

    const select = inspector.querySelector('select[aria-label="Faceplate instance"]') as HTMLSelectElement;
    expect([...select.options].map((option) => option.textContent)).toEqual(['(none)', 'inst_p1']);
    expect(select.value).toBe('inst_p1');
    expect(inspector.querySelector('[data-testid="faceplate-library-unreadable"]')?.textContent).toBe(
      'The faceplate library could not be read, so no instance is offered.'
    );
    expect(inspector.querySelector('[data-testid="faceplate-instance-missing"]')).toBeNull();
    expect(faceplates(editor)[0]).toMatchObject({ state: 'unreadable', word: 'UNKNOWN' });
  });

  it('says when the instance it was placed with is not in the project', async () => {
    const { inspector } = await selectedIn([placed('fp1', 'inst_gone')]);
    expect(inspector.querySelector('[data-testid="faceplate-instance-missing"]')?.textContent).toBe(
      'This project has no faceplate instance with this id.'
    );
    expect(
      (inspector.querySelector('select[aria-label="Faceplate instance"]') as HTMLSelectElement).value
    ).toBe('inst_gone');
  });
});

describe("a faceplate's diagnostic popup", () => {
  /** The popup open in `container`, as an operator reads it; null when none is open. */
  function popup(container: HTMLElement) {
    const dialog = container.querySelector('[data-testid="faceplate-popup"]');
    if (!dialog) return null;
    return {
      state: dialog.getAttribute('data-state'),
      title: dialog.querySelector('h2')?.textContent ?? null,
      version: dialog.querySelector('[data-testid="faceplate-popup-version"]')?.textContent ?? null,
      why: dialog.querySelector('[data-testid="faceplate-popup-why"]')?.textContent ?? null,
      readOnly: dialog.querySelector('[data-testid="faceplate-popup-read-only"]')?.textContent ?? null,
      rows: [...dialog.querySelectorAll('[data-testid="faceplate-popup-row"]')].map((row) => ({
        key: row.getAttribute('data-key'),
        state: row.getAttribute('data-state'),
        cells: [...row.children].map((cell) => cell.textContent ?? ''),
      })),
    };
  }
  const details = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('[data-testid="faceplate-details"]');

  /** The runtime with Feed pump 1 placed as a card, its version presenting a popup, online. */
  async function runtimeWithPopup() {
    const calls = server([placed('fp1', 'inst_p1')]);
    library.instances = [PUMP_1_POPUP, VALVE_1];
    runningProject('module');
    const container = render(<RuntimeView />);
    await settle();
    online();
    await settle();
    return { calls, container };
  }

  it('opens from its faceplate in the runtime and presents each key of its popup view, reading only', async () => {
    const { calls, container } = await runtimeWithPopup();
    const trigger = details(container)!;
    expect(trigger.getAttribute('aria-label')).toBe('Details of Feed pump 1');
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    // The faceplate's own reading is unchanged by it.
    expect(faceplates(container)[0]).toMatchObject({ state: 'drawn', name: 'Feed pump 1' });

    act(() => trigger.click());

    // Outside the scaled canvas, as the write dialog is.
    const dialog = container.querySelector('[data-testid="faceplate-popup"]')!;
    expect(dialog.closest('[data-testid="runtime-canvas"]')).toBeNull();
    expect(popup(container)).toEqual({
      state: 'drawn',
      title: 'Feed pump 1',
      version: 'Diagnostic popup of Pump v1, the released version.',
      why: null,
      readOnly: 'Nothing is written from a faceplate: a key its type reads and writes is shown here, not set.',
      rows: [
        {
          key: 'temperature',
          state: 'live',
          cells: ['Temperature', '56.25°C', 'GOOD', formatTimestampNs(1_700_000_000_000_000_000), TAG, 'Read only'],
        },
        { key: 'speed', state: 'not-bound', cells: ['Speed', 'NOT BOUND', '', '', 'none', 'Read and write'] },
      ],
    });
    expect(document.activeElement).toBe(container.querySelector('[data-testid="faceplate-popup-close"]'));
    // Opening it asked the controller for nothing, and wrote nothing.
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);
  });

  it('closes with Close or with Escape, and gives focus back to the faceplate', async () => {
    const { container } = await runtimeWithPopup();
    const trigger = details(container)!;

    act(() => trigger.click());
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="faceplate-popup-close"]')!.click());
    expect(popup(container)).toBeNull();
    expect(document.activeElement).toBe(trigger);

    act(() => trigger.click());
    const close = container.querySelector<HTMLButtonElement>('[data-testid="faceplate-popup-close"]')!;
    act(() => {
      close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(popup(container)).toBeNull();
    expect(document.activeElement).toBe(trigger);
    // Escape closed the popup only: the runtime is still on screen.
    expect(container.querySelector('[data-testid="runtime-canvas"]')).not.toBeNull();
  });

  it('follows the library while it is open, and draws nothing from a library it could not read again', async () => {
    const { container } = await runtimeWithPopup();
    act(() => details(container)!.click());
    expect(popup(container)!.rows.map((row) => row.state)).toEqual(['live', 'not-bound']);

    // An engineer binds the speed in another workbench: the open popup draws it at once.
    const SPEED = 'external.BoilerHouse.Unit1.feed_speed';
    library.instances = [
      { ...PUMP_1_POPUP, bindings: [{ faceplateKey: 'temperature', tagUri: TAG }, { faceplateKey: 'speed', tagUri: SPEED }] },
      VALVE_1,
    ];
    instanceSaved();
    await settle();
    expect(popup(container)!.rows[1]).toMatchObject({ key: 'speed', state: 'no-data' });
    expect(popup(container)!.rows[1]!.cells[4]).toBe(SPEED);

    // Then the library cannot be read again: what the popup held may be out of date.
    library.readable = false;
    instanceSaved();
    await settle();
    expect(popup(container)).toMatchObject({
      state: 'unreadable',
      why: 'UNKNOWN The faceplate library could not be read.',
      rows: [],
    });
  });

  it('dates only a value it shows: with the stream closed a key is OFFLINE and has no time', async () => {
    const { container } = await runtimeWithPopup();
    act(() => details(container)!.click());
    expect(popup(container)!.rows[0]!.cells[3]).toBe(formatTimestampNs(1_700_000_000_000_000_000));

    act(() => useTelemetry.setState({ stream: 'CLOSED' }));
    expect(popup(container)!.rows[0]).toEqual({
      key: 'temperature',
      state: 'offline',
      cells: ['Temperature', '—', 'OFFLINE', '', TAG, 'Read only'],
    });
  });

  it('says when the version it draws presents no popup, and the faceplate then offers none', async () => {
    const { container } = await runtimeWithPopup();
    act(() => details(container)!.click());

    // Frozen to the version it draws: the popup says so.
    library.instances = [{ ...PUMP_1_POPUP, typeVersion: 1, frozen: true }, VALVE_1];
    instanceSaved();
    await settle();
    expect(popup(container)!.version).toBe('Diagnostic popup of Pump v1, to which this instance is frozen.');

    // The instance is frozen to a version without the popup view.
    library.instances = [{ ...PUMP_1, typeVersion: 1, frozen: true }, VALVE_1];
    instanceSaved();
    await settle();
    expect(popup(container)).toMatchObject({
      state: 'no-view',
      why: 'NOT PRESENTED v1 of its type has no Diagnostic popup view.',
      rows: [],
    });
    expect(details(container)).toBeNull();
  });

  it('is offered only by a version that presents one, and never in the screen editor', async () => {
    server([placed('fp1', 'inst_p1')]);
    runningProject('module');
    const runtime = render(<RuntimeView />);
    await settle();
    // PUMP_1's version presents a summary card only.
    expect(faceplates(runtime)[0]).toMatchObject({ state: 'drawn' });
    expect(details(runtime)).toBeNull();
    unmountAll();

    server([placed('fp1', 'inst_p1')]);
    library.instances = [PUMP_1_POPUP, VALVE_1];
    runningProject('project');
    await act(async () => {
      await useScreens.getState().load('plant');
      await useFaceplates.getState().load('plant');
    });
    const editor = render(<ScreenEditor screenId="s1" />);
    await settle();
    // A click on the editor's canvas chooses the element: nothing there opens a popup.
    expect(faceplates(editor)[0]).toMatchObject({ state: 'drawn', name: 'Feed pump 1' });
    expect(details(editor)).toBeNull();
  });

  it('is not offered by a version whose popup presents nothing, as a new type’s does', async () => {
    server([placed('fp1', 'inst_p1')]);
    // The controller starts every type with a diagnostic popup that presents nothing.
    library.instances = [{ ...PUMP_1, views: [CARD, { kind: 'DIAGNOSTIC_POPUP', bindings: [] }] }, VALVE_1];
    runningProject('module');
    const runtime = render(<RuntimeView />);
    await settle();
    expect(faceplates(runtime)[0]).toMatchObject({ state: 'drawn', name: 'Feed pump 1' });
    expect(details(runtime)).toBeNull();
  });

  it('opens in the draft preview too, where Escape closes it and leaves the preview open', async () => {
    const calls = server([placed('fp1', 'inst_p1')]);
    library.instances = [PUMP_1_POPUP, VALVE_1];
    runningProject('project');
    await act(async () => {
      await useScreens.getState().load('plant');
      await useFaceplates.getState().load('plant');
    });
    act(() => useShell.getState().showModuleView('preview', 's1'));
    const preview = render(<PreviewView screenId="s1" />);
    await settle();
    online();

    act(() => details(preview)!.click());
    expect(popup(preview)).toMatchObject({ state: 'drawn', title: 'Feed pump 1' });
    expect(popup(preview)!.rows.map((row) => row.key)).toEqual(['temperature', 'speed']);

    const close = preview.querySelector<HTMLButtonElement>('[data-testid="faceplate-popup-close"]')!;
    act(() => {
      close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(popup(preview)).toBeNull();
    expect(useShell.getState().moduleView).toEqual({ id: 'preview', target: 's1' });
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);
  });
});

describe("a faceplate's alarm view", () => {
  const SPEED = 'external.BoilerHouse.Unit1.feed_speed';
  /** The alarm view: the temperature, and the speed, which PUMP_1 binds to no tag. */
  const ALARM_VIEW = {
    kind: 'ALARM',
    bindings: [
      { faceplateKey: 'temperature', udtProperty: 'Temperature', access: 'READ_ONLY' },
      { faceplateKey: 'speed', udtProperty: 'Speed', access: 'READ_ONLY' },
    ],
  };
  /** PUMP_1 at a version that presents an alarm view as well. */
  const PUMP_1_ALARMS = { ...PUMP_1, views: [CARD, ALARM_VIEW] };
  const healthy = { accepted: 1, dropped: 0, observe_errors: 0, task_failures: 0 };
  const CHANGED_AT = 1_700_000_000_000;

  /** An alarm on the steam temperature, active and not acknowledged unless changed. */
  const alarmOf = (id: string, change: Partial<AlarmSnapshot> = {}): AlarmSnapshot => ({
    id,
    tag: TAG,
    severity: 'MAJOR',
    trigger: 'HIGH',
    state: 'Active',
    acknowledged: false,
    condition_active: true,
    quality: 'GOOD',
    value: 90,
    last_event: 'Activated',
    updated_unix_ms: CHANGED_AT,
    ...change,
  });
  /** The controller's alarms, as the workbench's banner received them `ageMs` ago. */
  const reported = (alarms: AlarmSnapshot[], { ageMs = 0, error = null as string | null, degraded = false } = {}) =>
    act(() =>
      useAlarms.setState({ alarms, error, runtimeStatus: { ...healthy, degraded }, receivedAtMs: Date.now() - ageMs })
    );

  /** The alarm line of each faceplate drawn in `container`. */
  const alarmLines = (container: HTMLElement) =>
    [...container.querySelectorAll('[data-testid="faceplate-alarms"]')].map((line) => ({
      state: line.getAttribute('data-state'),
      tone: line.getAttribute('data-tone'),
      text: line.textContent,
      title: line.getAttribute('title'),
    }));
  const opener = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('[data-testid="faceplate-alarms-open"]');

  /** The alarm list open in `container`, as an operator reads it; null when none is open. */
  function list(container: HTMLElement) {
    const dialog = container.querySelector('[data-testid="faceplate-alarms-popup"]');
    if (!dialog) return null;
    const text = (testId: string) => dialog.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;
    return {
      state: dialog.getAttribute('data-state'),
      title: dialog.querySelector('h2')?.textContent ?? null,
      version: text('faceplate-alarms-version'),
      feed: text('faceplate-alarms-feed'),
      why: text('faceplate-alarms-why'),
      withheld: text('faceplate-alarms-withheld'),
      degraded: text('faceplate-alarms-degraded'),
      readOnly: text('faceplate-alarms-read-only'),
      controls: [...dialog.querySelectorAll('button, input, select, textarea')].map(
        (control) => control.getAttribute('data-testid') ?? control.tagName
      ),
      rows: [...dialog.querySelectorAll('[data-testid="faceplate-alarms-row"]')].map((row) => ({
        key: row.getAttribute('data-key'),
        state: row.getAttribute('data-state'),
        cells: [...row.children].map((cell) => cell.textContent ?? ''),
      })),
    };
  }

  /** The runtime with Feed pump 1 placed as a card, its version presenting `views`, online. */
  async function runtimeWith(instance: Record<string, unknown> = PUMP_1_ALARMS) {
    const calls = server([placed('fp1', 'inst_p1')]);
    library.instances = [instance, VALVE_1];
    runningProject('module');
    const container = render(<RuntimeView />);
    await settle();
    online();
    await settle();
    return { calls, container };
  }

  it('counts the alarms of the tags bound to its alarm view, as the alarm banner counts them', async () => {
    const { container } = await runtimeWith();
    const temperatureHigh = alarmOf('temp-high');
    const temperatureLow = alarmOf('temp-low', { state: 'Normal', condition_active: false });
    // An alarm on a tag the faceplate does not bind is not its alarm.
    reported([temperatureHigh, temperatureLow, alarmOf('speed-high', { tag: SPEED })]);
    expect(alarmLines(container)).toEqual([
      { state: 'reported', tone: 'bad', text: 'Alarms1 ACTIVE · 1 UNACKNOWLEDGED', title: 'As the alarm feed reports them now.' },
    ]);

    // Acknowledged in the banner: still active, and MAJOR, so still drawn bad.
    reported([{ ...temperatureHigh, acknowledged: true }, temperatureLow]);
    expect(alarmLines(container)[0]).toMatchObject({ tone: 'bad', text: 'Alarms1 ACTIVE' });
    // A WARNING that is active and acknowledged is drawn warn.
    reported([{ ...temperatureHigh, acknowledged: true, severity: 'WARNING' }, temperatureLow]);
    expect(alarmLines(container)[0]).toMatchObject({ tone: 'warn', text: 'Alarms1 ACTIVE' });
    reported([{ ...temperatureHigh, state: 'Shelved' }, temperatureLow]);
    expect(alarmLines(container)[0]).toMatchObject({ tone: 'warn', text: 'Alarms1 SHELVED' });
    reported([{ ...temperatureHigh, state: 'Normal', quality: 'BAD_NOT_CONNECTED' }, temperatureLow]);
    expect(alarmLines(container)[0]).toMatchObject({ tone: 'bad', text: 'Alarms1 BAD QUALITY' });
    reported([{ ...temperatureHigh, state: 'Normal', quality: 'UNKNOWN' }, temperatureLow]);
    expect(alarmLines(container)[0]).toMatchObject({ tone: 'warn', text: 'Alarms1 UNCERTAIN OR UNKNOWN' });
    reported([{ ...temperatureHigh, state: 'Normal' }, temperatureLow]);
    // Nothing is active: no colour (ISA-101), the words say it.
    expect(alarmLines(container)[0]).toMatchObject({ state: 'reported', tone: 'neutral', text: 'AlarmsNONE ACTIVE' });

    // No alarm is defined on its tag.
    reported([alarmOf('speed-high', { tag: SPEED })]);
    expect(alarmLines(container)).toEqual([
      {
        state: 'none-defined',
        tone: 'neutral',
        text: 'AlarmsNONE DEFINED',
        title: 'The controller defines no alarm on a tag bound to its alarm view.',
      },
    ]);
  });

  it('counts an alarm once, when its tag is bound to two keys of its alarm view', async () => {
    const { container } = await runtimeWith({
      ...PUMP_1_ALARMS,
      bindings: [
        { faceplateKey: 'temperature', tagUri: TAG },
        { faceplateKey: 'speed', tagUri: TAG },
      ],
    });
    reported([alarmOf('temp-high')]);
    expect(alarmLines(container)[0]!.text).toBe('Alarms1 ACTIVE · 1 UNACKNOWLEDGED');
  });

  it('says UNKNOWN before the feed answered and LAST KNOWN after it stopped, never a count it was not given', async () => {
    const { container } = await runtimeWith();
    expect(alarmLines(container)).toEqual([
      { state: 'unknown', tone: 'neutral', text: 'AlarmsUNKNOWN', title: 'The alarm feed has not answered yet.' },
    ]);
    act(() => useAlarms.setState({ error: 'network unavailable' }));
    expect(alarmLines(container)[0]).toMatchObject({
      text: 'AlarmsUNKNOWN',
      title: 'The alarm feed has not answered. network unavailable',
    });

    // The report is older than the banner allows: what it says is what it last knew.
    reported([alarmOf('temp-high')], { ageMs: 10_000 });
    const lastKnown = alarmLines(container)[0]!;
    expect(lastKnown).toMatchObject({ state: 'reported', tone: 'bad', text: 'AlarmsLAST KNOWN · 1 ACTIVE · 1 UNACKNOWLEDGED' });
    expect(lastKnown.title).toMatch(/^As the alarm feed last reported them, at \d\d:\d\d:\d\d\.\d{3}\.$/);
    reported([alarmOf('temp-high', { state: 'Normal' })], { ageMs: 10_000 });
    expect(alarmLines(container)[0]).toMatchObject({ tone: 'warn', text: 'AlarmsLAST KNOWN · NONE ACTIVE' });
    reported([], { ageMs: 10_000 });
    expect(alarmLines(container)[0]).toMatchObject({ tone: 'warn', text: 'AlarmsLAST KNOWN · NONE DEFINED' });

    // The alarm runtime lost observations: its alarms may be behind their tags.
    reported([alarmOf('temp-high', { state: 'Normal' })], { degraded: true });
    expect(alarmLines(container)[0]).toMatchObject({ tone: 'warn', text: 'AlarmsDEGRADED · NONE ACTIVE' });
  });

  it('shows another project no alarm of the controller, and says when its keys are bound to nothing', async () => {
    const { container } = await runtimeWith();
    reported([alarmOf('temp-high')]);
    act(() => useController.setState({ activeProjectId: 'other' }));
    expect(alarmLines(container)).toEqual([
      {
        state: 'not-running',
        tone: 'neutral',
        text: 'AlarmsNOT RUNNING',
        title: 'The controller is running “other”, not this project. No alarms are shown.',
      },
    ]);

    act(() => useController.setState({ activeProjectId: 'plant' }));
    library.instances = [PUMP_1_UNBOUND_ALARMS, VALVE_1];
    instanceSaved();
    await settle();
    expect(alarmLines(container)).toEqual([
      { state: 'not-bound', tone: 'neutral', text: 'AlarmsNOT BOUND', title: 'No tag is bound to a key of its alarm view.' },
    ]);
  });
  const PUMP_1_UNBOUND_ALARMS = { ...PUMP_1_UNBOUND, views: [CARD, ALARM_VIEW] };

  it('draws no alarm line and offers no alarm list when its version’s alarm view presents nothing', async () => {
    const { container } = await runtimeWith(PUMP_1);
    reported([alarmOf('temp-high')]);
    expect(alarmLines(container)).toEqual([]);
    expect(opener(container)).toBeNull();
    unmountAll();

    // The type's author added an alarm view and left it empty.
    const { container: again } = await runtimeWith({ ...PUMP_1, views: [CARD, { kind: 'ALARM', bindings: [] }] });
    expect(alarmLines(again)).toEqual([]);
    expect(opener(again)).toBeNull();
  });

  it('draws its alarm line in the screen editor too, where it offers no alarm list', async () => {
    server([placed('fp1', 'inst_p1')]);
    library.instances = [PUMP_1_ALARMS, VALVE_1];
    runningProject('project');
    await act(async () => {
      await useScreens.getState().load('plant');
      await useFaceplates.getState().load('plant');
    });
    const editor = render(<ScreenEditor screenId="s1" />);
    await settle();
    reported([alarmOf('temp-high')]);
    expect(alarmLines(editor)[0]).toMatchObject({ state: 'reported', text: 'Alarms1 ACTIVE · 1 UNACKNOWLEDGED' });
    expect(opener(editor)).toBeNull();
  });

  it('lists, for each key of its alarm view, the alarms of the tag bound to it, reading only', async () => {
    const { calls, container } = await runtimeWith();
    reported([alarmOf('temp-low', { state: 'Normal', condition_active: false }), alarmOf('temp-high')]);
    const trigger = opener(container)!;
    expect(trigger.getAttribute('aria-label')).toBe('Alarms of Feed pump 1');
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');

    act(() => trigger.click());

    // Outside the scaled canvas, as the diagnostic popup is.
    expect(container.querySelector('[data-testid="faceplate-alarms-popup"]')!.closest('[data-testid="runtime-canvas"]')).toBeNull();
    const changedAt = formatClock(CHANGED_AT);
    expect(list(container)).toEqual({
      state: 'drawn',
      title: 'Alarms of Feed pump 1',
      version: 'Alarm view of Pump v1, the released version.',
      feed: 'Alarm feed LIVE. The alarms below are as the controller reports them now.',
      why: null,
      withheld: null,
      degraded: null,
      readOnly: 'An alarm is acknowledged in the controller’s alarm banner: nothing is written from a faceplate.',
      controls: ['faceplate-alarms-close'],
      rows: [
        {
          key: 'temperature',
          state: 'Active',
          cells: ['Temperature', TAG, 'temp-high', 'MAJOR', 'Active · unacknowledged', 'GOOD', changedAt],
        },
        { key: 'temperature', state: 'Normal', cells: ['Temperature', TAG, 'temp-low', 'MAJOR', 'Normal', 'GOOD', changedAt] },
        { key: 'speed', state: 'not-bound', cells: ['Speed', 'NOT BOUND'] },
      ],
    });
    expect(document.activeElement).toBe(container.querySelector('[data-testid="faceplate-alarms-close"]'));
    // Opening it asked the controller for nothing, and wrote nothing.
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);
  });

  it('follows the report while it is open, and marks what it shows once the report is no longer current', async () => {
    const { container } = await runtimeWith();
    reported([alarmOf('temp-high')]);
    act(() => opener(container)!.click());

    // Acknowledged in the banner.
    reported([alarmOf('temp-high', { acknowledged: true })]);
    expect(list(container)!.rows[0]!.cells[4]).toBe('Active · acknowledged');

    // The next poll fails: the report is kept, and marked as last known.
    act(() => useAlarms.setState({ error: 'network unavailable', receivedAtMs: Date.now() - 10_000 }));
    const stale = list(container)!;
    expect(stale.feed).toMatch(
      /^Alarm feed STALE\. The alarms below are as the controller last reported them, at \d\d:\d\d:\d\d\.\d{3}\. network unavailable$/
    );
    expect(stale.rows[0]!.cells[5]).toBe('Last known GOOD');

    // The alarm runtime lost observations.
    reported([alarmOf('temp-high')], { degraded: true });
    expect(list(container)!.degraded).toBe(
      'The alarm runtime is degraded: it did not accept some observations of the tags, so an alarm may be behind its tag.'
    );
  });

  it('says when a tag has no alarm defined, and lists none before the feed answered', async () => {
    const { container } = await runtimeWith();
    act(() => opener(container)!.click());
    expect(list(container)).toMatchObject({ feed: 'Alarm feed CONNECTING. No alarm is known yet.', rows: [] });
    act(() => useAlarms.setState({ error: 'network unavailable' }));
    expect(list(container)).toMatchObject({
      feed: 'Alarm feed OFFLINE. No alarm is known: the controller has not answered. network unavailable',
      rows: [],
    });

    reported([]);
    expect(list(container)!.rows).toEqual([
      { key: 'temperature', state: 'none-defined', cells: ['Temperature', TAG, 'No alarm is defined on this tag.'] },
      { key: 'speed', state: 'not-bound', cells: ['Speed', 'NOT BOUND'] },
    ]);
  });

  it('closes with Close or with Escape, and gives focus back to Alarms', async () => {
    const { container } = await runtimeWith();
    reported([alarmOf('temp-high')]);
    const trigger = opener(container)!;

    act(() => trigger.click());
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="faceplate-alarms-close"]')!.click());
    expect(list(container)).toBeNull();
    expect(document.activeElement).toBe(trigger);

    act(() => trigger.click());
    const close = container.querySelector<HTMLButtonElement>('[data-testid="faceplate-alarms-close"]')!;
    act(() => {
      close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(list(container)).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(container.querySelector('[data-testid="runtime-canvas"]')).not.toBeNull();
  });

  it('shows no alarm to a project the controller does not run, and says when its version presents no alarm view', async () => {
    const { container } = await runtimeWith();
    reported([alarmOf('temp-high')]);
    act(() => opener(container)!.click());

    act(() => useController.setState({ activeProjectId: 'other' }));
    expect(list(container)).toMatchObject({
      state: 'drawn',
      withheld: 'NOT RUNNING The controller is running “other”, not this project. No alarms are shown.',
      feed: null,
      rows: [],
    });

    // The instance is frozen to a version without an alarm view.
    act(() => useController.setState({ activeProjectId: 'plant' }));
    library.instances = [{ ...PUMP_1, typeVersion: 1, frozen: true }, VALVE_1];
    instanceSaved();
    await settle();
    expect(list(container)).toMatchObject({
      state: 'no-view',
      why: 'NOT PRESENTED v1 of its type has no Alarm view.',
      rows: [],
    });
    expect(opener(container)).toBeNull();
  });
});
