import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { useController } from '../data/controller';
import { useSession } from '../data/session';
import { useTelemetry } from '../data/telemetry';
import { useWorkbench } from '../data/workbench';
import GlobalTagBrowser from '../editors/GlobalTagBrowser';
import { ProjectDeployment } from '../shell/settings/ProjectDeployment';
import { ioStatus, project, render, resetStores, sample, typeInto, unmountAll } from './harness';

const local = 'internal.Line.Counter.count';
const remote = 'pump:internal.Line.Motor.speed';
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });

beforeEach(() => {
  resetStores();
  useWorkbench.getState().openProject(project('line'));
  useController.setState({ activeProjectId: 'line', io: ioStatus([]) });
  useTelemetry.setState({ stream: 'OPEN', tags: new Map([
    [local, sample(local, { value: 123 })], [remote, sample(remote, { value: 456 })],
  ]) });
  vi.spyOn(api, 'getGlobalTags').mockResolvedValue({
    project_id: 'line',
    links: [{ device: 'pump', name: 'Pump', node: 'edge', state: 'connected', reason: null, since_unix_s: 1, tags: 1 }],
    tags: [{ uri: local, access_mode: 'READ_WRITE', source_ms: 50 }, { uri: remote, access_mode: 'READ_ONLY' }],
  });
  vi.spyOn(api, 'getPlant').mockResolvedValue({ implicit: false, devices: [
    { id: 'this', name: 'Controller', project: 'line', node: { id: 'main', name: 'Local', this: true } },
    { id: 'pump', name: 'Pump', project: 'line--pump', node: { id: 'edge', name: 'Remote', paired: true } },
  ] });
  vi.spyOn(api, 'getIoConfig').mockResolvedValue(null);
  vi.spyOn(api, 'getRuntimesConfig').mockImplementation(async (name) => ({
    instances: [{ id: 'task1', programs: [{ published: [{ variable: 'counter', tag: name === 'line' ? local : remote.split(':')[1]! }] }] }],
  }));
  vi.spyOn(api, 'getTagExports').mockResolvedValue({});
  vi.spyOn(api, 'setTagExport').mockResolvedValue({});
});
afterEach(() => { unmountAll(); vi.restoreAllMocks(); });

describe('Global Tag Browser', () => {
  it('joins the saved device catalog to live telemetry, with a distinct address per owner', async () => {
    const view = render(<GlobalTagBrowser />);
    await settle();
    expect(view.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(view.textContent).toContain('connected');
    expect(view.textContent).toContain('123');
    expect(view.textContent).toContain('456');
    typeInto(view.querySelector('input[type="search"]')!, 'pump');
    expect(view.textContent).not.toContain(local);
    expect(view.textContent).toContain(remote);
    act(() => useTelemetry.setState({ stream: 'IDLE' }));
    expect(view.textContent).not.toContain('456');
    expect(view.textContent).toContain(remote);
  });

  it('does not bind the current stream to a different project, even with matching URIs', async () => {
    useController.setState({ activeProjectId: 'other' });
    const view = render(<GlobalTagBrowser />);
    await settle();
    expect(api.getGlobalTags).not.toHaveBeenCalled();
    expect(view.textContent).toContain(local);
    expect(view.textContent).not.toContain('123');
    expect(view.textContent).not.toContain('456');
  });

  it('saves one export rule on the owning device project and validates the interval', async () => {
    const view = render(<GlobalTagBrowser />);
    await settle();
    act(() => view.querySelector<HTMLButtonElement>(`[aria-label^="Configure OPC UA ${remote}"]`)!.click());
    const dialog = view.querySelector('[role="dialog"]')!;
    const select = dialog.querySelector('select')!;
    act(() => { select.value = 'R'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const input = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
    const save = dialog.querySelector<HTMLButtonElement>('button.btn--primary')!;
    typeInto(input, '99');
    expect(save.disabled).toBe(true);
    typeInto(input, '250');
    act(() => save.click());
    await settle();
    expect(api.setTagExport).toHaveBeenCalledWith('line--pump', 'internal.Line.Motor.speed', { access: 'R', interval_ms: 250 });
    expect(view.querySelector('[role="dialog"]')).toBeNull();
  });

  it('does not allow a viewer to edit exports', async () => {
    useSession.setState({ user: { username: 'v', display_name: 'V', role: 'viewer', via: 'session' } });
    const view = render(<GlobalTagBrowser />);
    await settle();
    expect(view.querySelector<HTMLButtonElement>(`[aria-label^="Configure OPC UA ${local}"]`)?.disabled).toBe(true);
  });
});

describe('Connect Logic and HMI on deployment', () => {
  it.each([true, false])('requires consent and confirmation from both runtimes (HMI active = %s)', async (active) => {
    const managed = ['logic-runtime', 'hmi-runtime'].map((profile, index) => ({
      profile, state: 'running' as const, endpoint: {
        id: ['logic', 'panel'][index]!, http_port: 8100 + index, https_port: 8200 + index, fingerprint: 'test',
      },
    }));
    vi.mocked(api.getPlant).mockResolvedValue({ implicit: false, devices: managed.map(({ endpoint: { id } }) => ({
      id, project: id, name: id, node: { id, name: id, paired: true },
    })) });
    vi.spyOn(api, 'compareDevice').mockImplementation(async (_, device) => ({ device, state: 'differs' as const }));
    vi.spyOn(api, 'getDeploymentDiscovery').mockResolvedValue({
      node: null, modules: [], drivers: [], profiles: [], connections: [], io: null, managed,
      discovery: { local: true, network: '', protocol: '', reason: null },
    });
    vi.spyOn(api, 'downloadPlant').mockResolvedValue({ complete: active, devices: [
      { device: 'logic', state: 'done', in_force: true },
      { device: 'panel', state: 'done', in_force: active },
    ] });
    const connect = vi.spyOn(api, 'connectRuntimes').mockResolvedValue({ logic: 'logic', hmi: 'panel', existing: false });
    const view = render(<ProjectDeployment project={project('line')} />);
    await settle();
    const click = (name: string) => act(() => [...view.querySelectorAll('button')].find((b) => b.textContent === name)!.click());
    click('Deploy all');
    await settle();
    const consent = view.querySelector<HTMLInputElement>('[type="checkbox"]')!;
    expect(consent.checked).toBe(false);
    act(() => consent.click());
    click('Deploy to 2 devices');
    await settle();
    if (active) expect(connect).toHaveBeenCalledWith('line', 'logic', 'panel');
    else {
      expect(connect).not.toHaveBeenCalled();
      expect(view.textContent).toContain('Pairing skipped');
    }
  });
});
