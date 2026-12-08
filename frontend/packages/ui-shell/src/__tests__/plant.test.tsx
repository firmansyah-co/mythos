import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../api/client';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { PlantEditor } from '../editors/PlantEditor';
import { project, render, resetStores, typeInto, unmountAll } from './harness';

const THIS = 'aaaa1111-0000-4000-8000-000000000001';
const EDGE = 'bbbb2222-0000-4000-8000-000000000002';

interface Answers {
  /** What a single download answers. */
  one?: unknown;
  /** What a download-all answers. */
  all?: unknown;
  /** The plant as read, when not the two devices below. */
  plant?: unknown;
  /** This node's id as `/node` says it. */
  nodeId?: string;
}

function controller(states: Record<string, string>, remote: unknown[] | 'fails' = [], answers: Answers = {}) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, path, body });
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
      if (path === '/api/v1/projects/plant_a/plant') {
        if (answers.plant) return json(answers.plant);
        return json({
          implicit: false,
          devices: [
            { id: 'this', name: 'This controller', project: 'plant_a', node: { id: THIS, name: 'laptop', this: true } },
            { id: 'edge1', name: 'Boiler edge 1', project: 'plant_a--edge1', node: { id: EDGE, name: 'boiler-edge-1', paired: true } },
          ],
        });
      }
      const compared = path.match(/plant\/devices\/([^/]+)\/compare$/);
      if (compared) return json({ device: compared[1], state: states[compared[1]!], error: 'connection refused' });
      if (path === '/api/v1/pairings') return json({ peers: [{ id: EDGE, name: 'boiler-edge-1', role: 'edge', address: '10.0.0.5:8443', fingerprint: 'ab', granted: 'viewer', paired_unix_s: 1, last_seen_unix_s: null }] });
      if (path === '/api/v1/node') return json({ id: answers.nodeId ?? THIS, name: 'laptop' });
      if (path === '/api/v1/remote') return remote === 'fails' ? json({ error: 'down' }, 500) : json({ devices: remote });
      if (path.endsWith('/download') && path.includes('/devices/')) return json(answers.one ?? { device: 'edge1', state: 'done' });
      if (path.endsWith('/plant/download') && answers.all) return json(answers.all);
      if (path.endsWith('/plant/download')) return json({ complete: false, devices: [{ device: 'this', state: 'done' }, { device: 'edge1', state: 'unreachable', error: 'no route' }] });
      if (method === 'PUT') return json({ id: 'edge1' });
      return json({ error: 'not in this test' }, 404);
    })
  );
  return calls;
}

const signedIn = (role: Role) =>
  useSession.setState({ phase: 'signed-in', user: { username: role, display_name: role, role, via: 'session' } });
const settle = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const button = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);

beforeEach(() => {
  resetStores();
  useWorkbench.getState().openProject(project('plant_a', 'Boiler House'));
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('the plant', () => {
  it('shows each device, its node, and what comparing it says; unreachable is never the same', async () => {
    controller({ this: 'same', edge1: 'unreachable' });
    signedIn('engineer');
    const view = render(<PlantEditor />);
    await settle();
    const rows = [...view.querySelectorAll('[data-testid="plant-device"]')];
    expect(rows.map((r) => r.querySelector('strong')?.textContent)).toEqual(['This controller', 'Boiler edge 1']);
    expect([...view.querySelectorAll('[data-testid="plant-device-state"]')].map((b) => b.textContent)).toEqual([
      'SAME AS PROJECT',
      'UNREACHABLE',
    ]);
    expect((view.querySelector('select[aria-label="Node of Boiler edge 1"]') as HTMLSelectElement).value).toBe(EDGE);
  });

  it('downloads only when it is confirmed, and says what each device of a download-all did', async () => {
    const calls = controller({ this: 'same', edge1: 'differs' });
    signedIn('engineer');
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const view = render(<PlantEditor />);
    await settle();
    const rowButtons = (name: string) =>
      [...view.querySelectorAll('[data-testid="plant-device"]')].find((r) => r.textContent?.includes(name))!;
    act(() => (button(rowButtons('Boiler edge 1') as HTMLElement, 'Download') as HTMLButtonElement).click());
    await settle();
    expect(confirm).toHaveBeenCalled();
    expect(calls.some((c) => c.path.endsWith('/download'))).toBe(false);

    confirm.mockReturnValue(true);
    act(() => (button(view, 'Download all') as HTMLButtonElement).click());
    await settle();
    expect(calls.find((c) => c.path.endsWith('/plant/download'))?.body).toEqual({ confirm: true });
    expect(view.querySelector('[data-testid="plant-notice"]')?.textContent).toContain('edge1: unreachable (no route)');
  });

  it('assigns a device to a paired node', async () => {
    const calls = controller({ this: 'same', edge1: 'not_assigned' });
    signedIn('engineer');
    const view = render(<PlantEditor />);
    await settle();
    typeInto(view.querySelector('select[aria-label="Node of Boiler edge 1"]'), '');
    await settle();
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ name: 'Boiler edge 1', node: null });
  });

  it('a viewer sees the plant but downloads nothing', async () => {
    controller({ this: 'same', edge1: 'same' });
    signedIn('viewer');
    const view = render(<PlantEditor />);
    await settle();
    expect(button(view, 'Download all')).toBeUndefined();
    expect(button(view, 'Download')).toBeUndefined();
  });

  it("says whether another device's tags are read here, and never a lost link as live", async () => {
    const link = (state: string, reason: string | null, tags: number) => ({
      device: 'edge1', name: 'Boiler edge 1', node: EDGE, state, reason, since_unix_s: 1, tags,
    });
    const cells = (view: HTMLElement) =>
      [...view.querySelectorAll('[data-testid="plant-device"]')].map((row) => row.children[3]?.textContent);

    controller({ this: 'same', edge1: 'same' }, [link('lost', 'nothing heard for 3 s', 4)]);
    signedIn('viewer');
    let view = render(<PlantEditor />);
    await settle();
    expect(cells(view)).toEqual(['not read here', 'CONNECTION LOST — NOT CURRENT']);
    expect(view.querySelector('[data-testid="plant-device-link"]')?.getAttribute('title')).toBe('nothing heard for 3 s');
    unmountAll();

    controller({ this: 'same', edge1: 'same' }, [link('connected', null, 3)]);
    view = render(<PlantEditor />);
    await settle();
    expect(cells(view)).toEqual(['not read here', 'LIVE · 3 tags']);
    unmountAll();

    // When the links cannot be read, nothing is said of them: not "not read here", not live.
    controller({ this: 'same', edge1: 'same' }, 'fails');
    view = render(<PlantEditor />);
    await settle();
    expect(cells(view)).toEqual(['unknown', 'unknown']);
  });

  const downloadEdge = async (view: HTMLElement) => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    await settle();
    const row = [...view.querySelectorAll('[data-testid="plant-device"]')].find((r) => r.textContent?.includes('Boiler edge 1'))!;
    act(() => (button(row as HTMLElement, 'Download') as HTMLButtonElement).click());
    await settle();
    return view.querySelector('[data-testid="plant-notice"]');
  };

  it('a device installed but not running is never said to be downloaded', async () => {
    controller({ this: 'same', edge1: 'differs' }, [], {
      one: {
        device: 'edge1', state: 'not_in_force', node: 'boiler-edge-1', in_force: false,
        why_not_in_force: 'field I/O is off on this node',
        error: 'installed and made active, but nothing of it runs: field I/O is off on this node',
      },
    });
    signedIn('engineer');
    const notice = await downloadEdge(render(<PlantEditor />));
    expect(notice?.textContent).toBe('Boiler edge 1: installed on boiler-edge-1 but NOT RUNNING: field I/O is off on this node.');
    expect(notice?.getAttribute('data-tone')).toBe('bad');
    expect(notice?.getAttribute('role')).toBe('alert');
    expect(notice?.className).toBe('notice notice--bad');
  });

  it('running is said only when the node said so', async () => {
    controller({ this: 'same', edge1: 'differs' }, [], {
      one: { device: 'edge1', state: 'done', node: 'boiler-edge-1', in_force: true },
    });
    signedIn('engineer');
    let notice = await downloadEdge(render(<PlantEditor />));
    expect(notice?.textContent).toBe('Boiler edge 1: downloaded, and boiler-edge-1 runs it.');
    expect(notice?.getAttribute('data-tone')).toBe('good');
    expect(notice?.className).toBe('notice');
    unmountAll();

    // A node of an earlier version answers only that it installed it.
    controller({ this: 'same', edge1: 'differs' }, [], {
      one: { device: 'edge1', state: 'done', node: 'boiler-edge-1', in_force: null },
    });
    notice = await downloadEdge(render(<PlantEditor />));
    expect(notice?.textContent).toBe('Boiler edge 1: downloaded to boiler-edge-1, which did not say whether it runs it.');
    expect(notice?.getAttribute('data-tone')).toBe('warn');
    unmountAll();

    // A state this page does not know is shown as it came, and not as a success.
    controller({ this: 'same', edge1: 'differs' }, [], { one: { device: 'edge1', state: 'half_done' } });
    notice = await downloadEdge(render(<PlantEditor />));
    expect(notice?.textContent).toBe('Boiler edge 1: half_done.');
    expect(notice?.getAttribute('data-tone')).toBe('bad');
  });

  it('a download-all says which device is installed but not running, and is good only when every one runs', async () => {
    const all = async (answer: unknown) => {
      controller({ this: 'same', edge1: 'differs' }, [], { all: answer });
      signedIn('engineer');
      vi.stubGlobal('confirm', vi.fn(() => true));
      const view = render(<PlantEditor />);
      await settle();
      act(() => (button(view, 'Download all') as HTMLButtonElement).click());
      await settle();
      const notice = view.querySelector('[data-testid="plant-notice"]');
      const seen = { text: notice?.textContent, tone: notice?.getAttribute('data-tone') };
      unmountAll();
      return seen;
    };
    const ran = { device: 'this', state: 'done', node: 'this', in_force: true };

    expect(
      await all({
        complete: false,
        devices: [ran, { device: 'edge1', state: 'not_in_force', node: 'boiler-edge-1', in_force: false, why_not_in_force: 'the tag bus is unavailable' }],
      })
    ).toEqual({
      text: 'Not every device downloaded and running: this: downloaded, and this node runs it; edge1: installed on boiler-edge-1 but NOT RUNNING: the tag bus is unavailable',
      tone: 'bad',
    });
    expect(await all({ complete: true, devices: [ran, { device: 'edge1', state: 'done', node: 'boiler-edge-1', in_force: true }] })).toEqual({
      text: 'Every device downloaded and running. this: downloaded, and this node runs it; edge1: downloaded, and boiler-edge-1 runs it',
      tone: 'good',
    });
    // Complete by the controller's count, but one node did not say and one device went nowhere.
    expect(
      await all({ complete: true, devices: [{ device: 'this', state: 'done', node: 'this', in_force: null }, { device: 'edge1', state: 'skipped', error: 'assigned to no node' }] })
    ).toEqual({
      text: 'Not every device is confirmed running: this: downloaded to this node, which did not say whether it runs it; edge1: skipped (assigned to no node)',
      tone: 'warn',
    });
    // The controller's verdict is not softened by what each row says.
    expect((await all({ complete: false, devices: [ran] })).tone).toBe('warn');
    expect((await all({ complete: true, devices: [] })).tone).toBe('warn');
  });

  it('this node without an id of its own is shown as this node, not as not assigned', async () => {
    controller({ this: 'same' }, [], {
      nodeId: '',
      plant: { implicit: true, devices: [{ id: 'this', name: 'This controller', project: 'plant_a', node: { id: null, name: 'laptop', this: true } }] },
    });
    signedIn('engineer');
    const view = render(<PlantEditor />);
    await settle();
    const select = view.querySelector('select[aria-label="Node of This controller"]') as HTMLSelectElement;
    expect(select.selectedOptions[0]?.textContent).toBe('this node (laptop), its id NOT KNOWN');
    expect([...select.options].map((o) => o.textContent)).toEqual([
      'not assigned',
      'this node (laptop), its id NOT KNOWN',
      'boiler-edge-1 (edge)',
    ]);
    // A node with no id is not offered as a node to assign a device to.
    expect([...select.options].some((o) => o.value === '' && o.textContent !== 'not assigned')).toBe(false);
  });
});
