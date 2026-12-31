import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../api/client';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { PlantEditor } from '../editors/PlantEditor';
import { DeploymentCenterSettings } from '../shell/settings/DeploymentCenterSettings';
import { useModuleUi } from '../modules/registry';
import { project, render, resetStores, typeInto, unmountAll } from './harness';

const THIS = 'aaaa1111-0000-4000-8000-000000000001';
const EDGE = 'bbbb2222-0000-4000-8000-000000000002';

const reviewed = {
  confirm: true,
  expected_devices: [
    { id: 'this', name: 'This controller', project: 'plant_a', node: THIS },
    { id: 'edge1', name: 'Boiler edge 1', project: 'plant_a--edge1', node: EDGE },
  ],
};

interface Answers {
  /** What a single download answers, and with which status (the controller: 200 only for `done`). */
  one?: unknown;
  oneStatus?: number;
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
      if (path.endsWith('/download') && path.includes('/devices/')) return json(answers.one ?? { device: 'edge1', state: 'done' }, answers.oneStatus ?? 200);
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
    expect(calls.find((c) => c.path.endsWith('/plant/download'))?.body).toEqual(reviewed);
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
    // As the controller answers it: 502 with the report (crates/mythos-core/src/api/plant.rs).
    controller({ this: 'same', edge1: 'differs' }, [], {
      oneStatus: 502,
      one: {
        device: 'edge1', state: 'not_in_force', node: 'boiler-edge-1', in_force: false,
        why_not_in_force: 'field I/O is off on this node',
        error: 'installed and made active, but nothing of it runs: field I/O is off on this node',
      },
    });
    signedIn('engineer');
    let view = render(<PlantEditor />);
    let notice = await downloadEdge(view);
    expect(notice?.textContent).toBe('Boiler edge 1: installed on boiler-edge-1 but NOT RUNNING: field I/O is off on this node.');
    expect(notice?.getAttribute('data-tone')).toBe('bad');
    expect(notice?.getAttribute('role')).toBe('alert');
    expect(notice?.className).toBe('notice notice--bad');
    expect(view.querySelector('.form__error')).toBeNull();
    unmountAll();

    // A device refused is worded from the same report, not from the status line.
    controller({ this: 'same', edge1: 'differs' }, [], {
      oneStatus: 502,
      one: { device: 'edge1', state: 'refused', error: 'two devices share a project' },
    });
    view = render(<PlantEditor />);
    notice = await downloadEdge(view);
    expect(notice?.textContent).toBe('Boiler edge 1: refused (two devices share a project).');
    expect(notice?.getAttribute('data-tone')).toBe('bad');
    unmountAll();

    // A 502 is never a success, whatever its body says; one without a report is the error it is.
    controller({ this: 'same', edge1: 'differs' }, [], {
      oneStatus: 502,
      one: { device: 'edge1', state: 'done', in_force: true, node: 'boiler-edge-1' },
    });
    view = render(<PlantEditor />);
    expect(await downloadEdge(view)).toBeNull();
    expect(view.querySelector('.form__error')?.textContent).toBe(
      'Boiler edge 1: 502: the controller answered a failure whose report says done, so nothing is known of the download'
    );
    unmountAll();
    // A body naming a state but no device is not a report of one.
    controller({ this: 'same', edge1: 'differs' }, [], { oneStatus: 502, one: { state: 'refused', error: 'x' } });
    view = render(<PlantEditor />);
    expect(await downloadEdge(view)).toBeNull();
    expect(view.querySelector('.form__error')?.textContent).toBe('Boiler edge 1: x');
    unmountAll();
    controller({ this: 'same', edge1: 'differs' }, [], { oneStatus: 502, one: { error: 'the plant could not be read' } });
    view = render(<PlantEditor />);
    expect(await downloadEdge(view)).toBeNull();
    expect(view.querySelector('.form__error')?.textContent).toBe('Boiler edge 1: the plant could not be read');
    unmountAll();
    // A 200 that reports no device is not worded as anything the node said.
    controller({ this: 'same', edge1: 'differs' }, [], { one: { ok: true } });
    view = render(<PlantEditor />);
    expect(await downloadEdge(view)).toBeNull();
    expect(view.querySelector('.form__error')?.textContent).toContain('no report of the device');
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

    // A node that says it does not run what it calls done is not worded as one that did not say.
    controller({ this: 'same', edge1: 'differs' }, [], {
      one: { device: 'edge1', state: 'done', node: 'boiler-edge-1', in_force: false },
    });
    notice = await downloadEdge(render(<PlantEditor />));
    expect(notice?.textContent).toBe('Boiler edge 1: downloaded to boiler-edge-1, which says it does NOT run it.');
    expect(notice?.getAttribute('data-tone')).toBe('bad');
    unmountAll();

    // A problem said beside a success is not shown in the tone of a success.
    controller({ this: 'same', edge1: 'differs' }, [], {
      one: { device: 'edge1', state: 'done', node: 'boiler-edge-1', in_force: true, id_problem: 'the file says plant_b' },
    });
    notice = await downloadEdge(render(<PlantEditor />));
    expect(notice?.textContent).toBe('Boiler edge 1: downloaded, and boiler-edge-1 runs it (the file says plant_b).');
    expect(notice?.getAttribute('data-tone')).toBe('warn');
    unmountAll();

    // A peer named "this" is not this node: the plant says which device is here, not the answer.
    controller({ this: 'same', edge1: 'differs' }, [], {
      one: { device: 'edge1', state: 'done', node: 'this', in_force: true },
    });
    notice = await downloadEdge(render(<PlantEditor />));
    expect(notice?.textContent).toBe('Boiler edge 1: downloaded, and this runs it.');
    unmountAll();

    // A state this page does not know is shown as it came, and not as a success.
    for (const oneStatus of [200, 502]) {
      controller({ this: 'same', edge1: 'differs' }, [], { oneStatus, one: { device: 'edge1', state: 'half_done' } });
      notice = await downloadEdge(render(<PlantEditor />));
      expect(notice?.textContent).toBe('Boiler edge 1: half_done.');
      expect(notice?.getAttribute('data-tone')).toBe('bad');
      unmountAll();
    }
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
      text: 'The controller says the download is not complete: this: downloaded, and this node runs it; edge1: installed on boiler-edge-1 but NOT RUNNING: the tag bus is unavailable',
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
      text: 'Not every device is confirmed downloaded and running: this: downloaded to this node, which did not say whether it runs it; edge1: skipped (assigned to no node)',
      tone: 'warn',
    });
    // One device runs and one went nowhere: not every device, so not good.
    expect(await all({ complete: true, devices: [ran, { device: 'edge1', state: 'skipped' }] })).toEqual({
      text: 'Not every device is confirmed downloaded and running: this: downloaded, and this node runs it; edge1: skipped',
      tone: 'warn',
    });
    // The controller's verdict is not softened by what each row says, in tone or in words.
    expect(await all({ complete: false, devices: [ran] })).toEqual({
      text: 'The controller says the download is not complete: this: downloaded, and this node runs it',
      tone: 'warn',
    });
    expect((await all({ devices: [ran] })).tone).toBe('warn');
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
    expect(select.selectedOptions[0]?.disabled).toBe(true);
    unmountAll();

    // A node without an id that the plant does not call this node is not called this node.
    controller({ this: 'same' }, [], {
      plant: { implicit: false, devices: [{ id: 'edge1', name: 'Boiler edge 1', project: 'plant_a--edge1', node: { id: null, name: 'boiler-edge-1' } }] },
    });
    const other = render(<PlantEditor />);
    await settle();
    expect((other.querySelector('select[aria-label="Node of Boiler edge 1"]') as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
      'a node (boiler-edge-1), its id NOT KNOWN'
    );
  });
});

describe('Deployment Center project devices', () => {
  function show(role: Role = 'engineer') {
    signedIn(role);
    useWorkbench.getState().showSettings('deployment');
    return render(<DeploymentCenterSettings />);
  }

  it('compares the open project and sends one confirmed deployment, with a result per target', async () => {
    const calls = controller({ this: 'same', edge1: 'differs' });
    const view = show();
    await settle();
    expect(view.textContent).toContain('2 of 2 devices assigned');
    expect(view.textContent).toContain('Matches project');
    expect(view.textContent).toContain('Changed');
    expect(calls.every((c) => c.path.startsWith('/api/v1/projects/plant_a/plant'))).toBe(true);
    act(() => button(view, 'Deploy all')!.click());
    const drawer = view.querySelector('[data-testid="project-deploy-drawer"]')!;
    expect(drawer.textContent).toContain(EDGE);
    expect(drawer.textContent).toContain(THIS);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    act(() => button(view, 'Deploy to 2 devices')!.click());
    await settle();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([{
      method: 'POST', path: '/api/v1/projects/plant_a/plant/download', body: reviewed,
    }]);
    expect(view.textContent).toContain('Not all devices confirmed');
    expect(view.textContent).toContain('did not say whether it runs it');
    expect(view.textContent).toContain('unreachable (no route)');
  });

  it('requires explicit activation reports for every device before claiming success', async () => {
    controller({ this: 'same', edge1: 'same' }, [], { all: { complete: true,
      devices: ['this', 'edge1'].map((device) => ({ device, state: 'done', in_force: true })),
    } });
    const view = show();
    await settle();
    act(() => button(view, 'Deploy all')!.click());
    act(() => button(view, 'Deploy to 2 devices')!.click());
    await settle();
    expect(view.textContent).toContain('Every device confirmed');
  });

  it('identifies skipped devices even when the controller reports completion', async () => {
    controller({ this: 'same' }, [], {
      plant: { implicit: false, devices: [
        { id: 'this', name: 'Controller', project: 'plant_a', node: { id: THIS, this: true } },
        { id: 'edge1', name: 'Edge', project: 'plant_a--edge1', node: null },
      ] },
      all: { complete: true, devices: [
        { device: 'this', state: 'done', in_force: true }, { device: 'edge1', state: 'skipped' },
      ] },
    });
    const view = show();
    await settle();
    expect(view.textContent).toContain('Will be skipped');
    act(() => button(view, 'Deploy all')!.click());
    expect(view.textContent).toContain('Unassigned devices will be skipped.');
    act(() => button(view, 'Deploy to 1 device')!.click());
    await settle();
    expect(view.textContent).toContain('Not all devices confirmed');
    expect(view.querySelector('.deploy-result[data-tone="warn"]')?.textContent).toContain('skipped');
  });

  it('aborts before posting if the assignment has changed since review', async () => {
    const answers: Answers = {};
    const calls = controller({ this: 'same', edge1: 'differs' }, [], answers);
    const view = show();
    await settle();
    act(() => button(view, 'Deploy all')!.click());
    answers.plant = { implicit: true, devices: [{ id: 'this', project: 'plant_a', node: { id: THIS, this: true } }] };
    act(() => button(view, 'Deploy to 2 devices')!.click());
    await settle();
    expect(view.textContent).toContain('target assignments changed');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it.each([
    [{ id: THIS, this: true }, 'multiple configurations'],
    [{ id: EDGE, paired: false }, 'Verify the assigned node'],
  ] as const)('blocks invalid destinations before review (%j)', async (node, error) => {
    controller({ this: 'same', edge1: 'differs' }, [], { plant: { implicit: false, devices: [
      { id: 'this', name: 'Controller', project: 'plant_a', node: { id: THIS, this: true } },
      { id: 'edge1', name: 'Edge', project: 'plant_a--edge1', node },
    ] } });
    const view = show();
    await settle();
    expect(button(view, 'Deploy all')!.disabled).toBe(true);
    expect(view.textContent).toContain(error);
  });

  it('does not offer deployment to viewers', async () => {
    controller({ this: 'same', edge1: 'same' });
    const view = show('viewer');
    await settle();
    expect(button(view, 'Deploy all')).toBeUndefined();
    expect(view.textContent).toContain('Matches project');
  });

  it('prevents sending a saved version while a module has unsaved changes', async () => {
    controller({ this: 'same', edge1: 'same' });
    const view = show();
    await settle();
    act(() => useModuleUi.setState({ unsaved: { logic: 'Main' } }));
    expect(button(view, 'Deploy all')!.disabled).toBe(true);
    act(() => useModuleUi.setState({ unsaved: {} }));
    expect(button(view, 'Deploy all')!.disabled).toBe(false);
  });
});
