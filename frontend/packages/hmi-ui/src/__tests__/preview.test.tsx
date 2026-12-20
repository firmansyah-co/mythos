import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PreviewView } from '../PreviewView';
import { RuntimeView } from '../RuntimeView';
import { ScreenEditor } from '../ScreenEditor';
import { useScreens } from '../screens';
import {
  connection,
  goOffline,
  ioStatus,
  project,
  render,
  resetStores,
  sample,
  unmountAll,
  useController,
  useSession,
  useShell,
  useTelemetry,
} from './harness';

const TAG = 'external.BoilerHouse.Unit1.steam_temp';
const FIELD = { id: 'f1', type: 'io_field', x: 40, y: 80, width: 200, height: 56, tag: TAG, label: 'Steam', unit: '°C' };
const text = (id: string, value: string) => ({ id, type: 'text', x: 8, y: 16, width: 160, height: 32, text: value });
const MOTOR = { id: 'm1', type: 'motor', props: { speed: 1450 } };
const screenOf = (id: string, name: string, components: unknown[]) => ({
  id,
  name,
  is_root: false,
  canvasData: { width: 1280, height: 720, components },
});

/** A stand-in for the browser's EventSource: going online opens one. */
class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  addEventListener() {}
  close() {}
}

function server(backend: { draft: unknown[] | 'fails'; active: unknown[] }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('view=draft')) {
        return backend.draft === 'fails'
          ? new Response('{"error":"disk"}', { status: 500, statusText: 'Internal Server Error' })
          : Response.json(backend.draft);
      }
      if (path.endsWith('view=active')) return Response.json(backend.active);
      if (path.endsWith('/value')) return Response.json({ written: true });
      return new Response('{}', { status: 404 });
    })
  );
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

/** The workbench has `plant` open, the controller runs it, and its drafts are read. */
async function openProject(backend: { draft: unknown[] | 'fails'; active: unknown[] }, running = true) {
  server(backend);
  useShell.setState({ project: project('plant', 'Boiler House'), view: 'project' });
  useController.setState({
    activeProjectId: running ? 'plant' : 'other_project',
    io: ioStatus([connection('plc1', [TAG])]),
  });
  await act(async () => useScreens.getState().load('plant'));
}

async function openPreview(screenId: string | null = 's1') {
  act(() => useShell.getState().showModuleView('preview', screenId ?? undefined));
  const container = render(<PreviewView screenId={screenId} />);
  await flush();
  return container;
}

const texts = (container: HTMLElement) =>
  [...container.querySelectorAll('.textfield')].map((el) => el.textContent);
const testId = (container: HTMLElement, id: string) => container.querySelector(`[data-testid="${id}"]`);

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  resetStores();
});

afterEach(() => {
  unmountAll();
  goOffline();
  vi.unstubAllGlobals();
});

describe('what the preview shows', () => {
  it('shows the draft with its unsaved edits, never the release, and says so', async () => {
    await openProject({
      draft: [screenOf('s1', 'Overview', [text('t', 'saved draft')])],
      active: [screenOf('s1', 'Overview', [text('t', 'released text')])],
    });
    act(() => useScreens.getState().updateElement('s1', 't', { text: 'edited, not saved' }));
    const container = await openPreview();

    expect(texts(container)).toEqual(['edited, not saved']);
    expect(container.querySelector('.rt__mode')?.textContent).toBe('PREVIEW');
    expect(testId(container, 'preview-banner')?.textContent).toContain('PREVIEW OF THE DRAFT — NON-ACTUATING');
    expect(testId(container, 'preview-unsaved')?.textContent).toBe('UNSAVED CHANGES');
    expect(testId(container, 'preview-release-state')?.textContent).toBe('RELEASED VERSION DIFFERS');
  });

  it('says a saved, unreleased draft is not released, and claims no unsaved changes', async () => {
    await openProject({ draft: [screenOf('s1', 'Overview', [text('t', 'new')])], active: [] });
    const container = await openPreview();

    expect(testId(container, 'preview-unsaved')).toBeNull();
    expect(testId(container, 'preview-release-state')?.textContent).toBe('NOT RELEASED');
  });

  it('uses the runtime words for the link and the controller', async () => {
    await openProject({ draft: [screenOf('s1', 'Overview', [FIELD])], active: [] }, false);
    const container = await openPreview();

    expect(testId(container, 'runtime-stream')?.textContent).toBe('OFFLINE — VALUES ARE NOT BEING READ');
    expect(testId(container, 'runtime-not-active')?.textContent).toBe(
      'The controller is running “other_project”, not this project. No values are shown.'
    );
  });

  it('says how many elements it cannot draw', async () => {
    await openProject({ draft: [screenOf('s1', 'Overview', [text('t', 'a'), MOTOR])], active: [] });
    const container = await openPreview();

    expect(testId(container, 'runtime-incomplete')?.textContent).toBe(
      'This screen is incomplete: 1 element cannot be shown.'
    );
    expect(container.querySelectorAll('[data-testid="runtime-element"]')).toHaveLength(1);
  });

  it('opens on the first screen when the one asked for is not there', async () => {
    await openProject({
      draft: [screenOf('s1', 'Overview', [text('t', 'first')]), screenOf('s2', 'Detail', [text('t', 'second')])],
      active: [],
    });
    const container = await openPreview('gone');

    expect(texts(container)).toEqual(['first']);
  });

  it('says the drafts could not be read instead of drawing nothing', async () => {
    await openProject({ draft: 'fails', active: [] });
    const container = await openPreview();

    expect(testId(container, 'preview-unreadable')?.textContent).toContain('The draft screens could not be read');
    // The module's words, not the status line.
    expect(testId(container, 'preview-unreadable')?.querySelector('p')?.textContent).toBe('disk');
    expect(testId(container, 'runtime-canvas')).toBeNull();
  });

  it('shows no drafts that belong to another project', async () => {
    await openProject({ draft: [screenOf('s1', 'Overview', [text('t', 'plant draft')])], active: [] });
    act(() => useScreens.setState({ projectId: 'elsewhere' }));
    const container = await openPreview();

    expect(testId(container, 'runtime-canvas')).toBeNull();
    expect(container.textContent).toContain('Reading the draft screens…');
  });
});

describe('nothing in the preview acts', () => {
  it('offers no write where the runtime, on the same screen and tag, does', async () => {
    const screen = screenOf('s1', 'Overview', [FIELD]);
    await openProject({ draft: [screen], active: [screen] });
    useSession.setState({
      phase: 'signed-in',
      user: { username: 'operator', display_name: 'operator', role: 'operator', via: 'session' },
    });
    useController.setState({
      tagMeta: new Map([
        [TAG, { uri: TAG, slot_id: 1, description: 'Steam', engineering_units: '°C', access_mode: 'READ_WRITE' }],
      ]),
      forcedTags: [],
      forceReportComplete: true,
    });
    act(() => useShell.getState().showModuleView('runtime'));
    const runtime = render(<RuntimeView />);
    const preview = render(<PreviewView screenId="s1" />);
    await flush();
    act(() =>
      useTelemetry.setState({
        tags: new Map([[TAG, sample(TAG, { type: 'REAL', value: 56.25 })]]),
        stream: 'OPEN',
        lastBatchAtMs: 1_700_000_000_000,
      })
    );
    await flush();

    expect(testId(runtime, 'io-field-write')).not.toBeNull();
    expect(testId(preview, 'io-field')?.getAttribute('data-state')).toBe('live');
    expect(testId(preview, 'io-field-write')).toBeNull();
  });
});

describe('going in and out', () => {
  it('opens from the editor on the screen being edited', async () => {
    await openProject({ draft: [screenOf('s1', 'Overview', [text('t', 'a')])], active: [] });
    const editor = render(<ScreenEditor screenId="s1" />);
    await flush();

    act(() => (testId(editor, 'preview-screens') as HTMLButtonElement).click());

    expect(useShell.getState().view).toBe('module');
    expect(useShell.getState().moduleView).toEqual({ id: 'preview', target: 's1' });
  });

  it('moves between the draft screens, and stays a preview', async () => {
    await openProject({
      draft: [screenOf('s1', 'Overview', [text('t', 'first')]), screenOf('s2', 'Detail', [text('t', 'second')])],
      active: [],
    });
    const container = await openPreview('s1');
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('.rt__screen')];
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Overview', 'Detail']);

    act(() => tabs[1]!.click());

    expect(useShell.getState().moduleView).toEqual({ id: 'preview', target: 's2' });
  });

  it.each([
    ['Exit preview', (container: HTMLElement) => container.querySelector<HTMLButtonElement>('.rt__exit')!.click()],
    ['Escape', () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))],
  ])('%s goes back to the project', async (_how, leave) => {
    await openProject({ draft: [screenOf('s1', 'Overview', [text('t', 'a')])], active: [] });
    const container = await openPreview();
    expect(useShell.getState().view).toBe('module');

    act(() => leave(container));

    expect(useShell.getState().view).toBe('project');
    expect(useShell.getState().moduleView).toBeNull();
  });
});
