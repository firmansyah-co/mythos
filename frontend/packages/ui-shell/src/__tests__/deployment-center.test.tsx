import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentDiscovery, DeploymentProfile, ModuleList, RuntimeList } from '../api/client';
import { useSession } from '../data/session';
import { DeploymentCenterSettings } from '../shell/settings/DeploymentCenterSettings';
import { render, resetStores, typeInto, unmountAll } from './harness';

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

const PROFILES: DeploymentProfile[] = [
  {
    id: 'logic-runtime',
    title: 'Logic Runtime',
    description: 'Headless PLC execution and retained state.',
    kind: 'runtime',
    support: 'ready',
    components: ['mythos-server', 'mythos-module-logic'],
    targets: ['linux'],
  },
  {
    id: 'connector-mqtt',
    title: 'MQTT Connector',
    description: 'MQTT 5 connector capability.',
    kind: 'connector',
    support: 'planned',
    components: [],
    targets: ['linux'],
  },
];

const DISCOVERY: DeploymentDiscovery = {
  target: { id: 'node-01', name: 'Engineering PC', role: 'workstation', version: '0.9.0', platform: 'linux', architecture: 'x86_64', reachable: true },
  node: { id: 'node-01', name: 'Engineering PC', role: 'workstation', version: '0.9.0', site: '', module_protocol: 1, listening: null, listen_address: null, restart_required: false, field_io: { on: false, from_role: false }, announce: { on: false, from_role: false }, field_io_off: null, http_on_network: false, https: { listening: null, listen_address: null, fingerprint: null, fingerprint_spoken: null } },
  modules: [{ id: 'logic-01', name: 'PLC runtime', version: '0.9.0', kind: 'runtime', provides: 'logic', description: '', path: '', enabled: true, removable: false }],
  drivers: ['modbus-01'],
  connections: [],
  io: {},
  profiles: PROFILES,
  runtimes: [{ id: 'logic-01', name: 'PLC runtime', version: '0.9.0', state: 'run' }],
  connectors: [{ id: 'modbus-01', name: 'Modbus TCP', version: '0.9.0', state: 'enabled', protocol: 'modbus-tcp' }],
  capabilities: ['local_inventory'],
  problem: null,
  discovery: { local: true, network: 'unsupported', protocol: 'mdns_dns_sd', reason: null },
};

const MODULES: ModuleList = {
  modules: [], drivers: [], services: [], problems: [], target: 'x86_64-unknown-linux-gnu',
};
const RUNTIMES: RuntimeList = { runtimes: [], modules: [], problem: null };

function controller({ deployment = true }: { deployment?: boolean } = {}) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    if (path === '/api/v1/deployment/profiles') return deployment ? json({ profiles: PROFILES }) : json({ error: 'route not found' }, 404);
    if (path === '/api/v1/deployment/discovery') return deployment ? json(DISCOVERY) : json({ error: 'route not found' }, 404);
    if (path === '/api/v1/deployment/install') return json({ profile: 'logic-runtime', target: 'node-01', status: 'installed', version: '0.9.0', message: 'Logic Runtime installed.' }, 201);
    if (path === '/api/v1/modules') return json(MODULES);
    if (path === '/api/v1/runtimes') return json(RUNTIMES);
    if (path === '/api/v1/node') return json({ id: 'node-01', name: 'Engineering PC', role: 'workstation', site: '', version: '0.9.0', module_protocol: 1, listening: null, listen_address: null, restart_required: false, field_io: { on: false, from_role: false }, announce: { on: false, from_role: false }, field_io_off: null, http_on_network: false, https: { listening: null, listen_address: null, fingerprint: null, fingerprint_spoken: null } });
    return json({ error: 'not in test' }, 404);
  }));
  return calls;
}

beforeEach(() => {
  resetStores();
  useSession.setState({ phase: 'signed-in', user: { username: 'admin', display_name: 'Admin', role: 'admin', via: 'session' } });
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('Settings → Deployment Center', () => {
  it('shows discovered target, profile statuses, and runtime/connector inventory', async () => {
    controller();
    const view = render(<DeploymentCenterSettings />);
    await settle();
    expect(view.textContent).toContain('Engineering PC');
    expect(view.textContent).toContain('Logic Runtime');
    expect(view.textContent).toContain('MQTT Connector');
    expect(view.textContent).toContain('Unsupported');
    expect(view.textContent).toContain('PLC runtime');
    expect(view.textContent).toContain('linux');
    expect(view.textContent).toContain('x86_64');
    expect(view.textContent).toContain('modbus-01');
    expect(view.querySelectorAll('[data-testid="deployment-profile-card"]')).toHaveLength(2);
  });

  it('installs an available profile through the deployment API', async () => {
    const calls = controller();
    const view = render(<DeploymentCenterSettings />);
    await settle();
    const install = Array.from(view.querySelectorAll('button')).find((button) => button.textContent?.includes('Install')) as HTMLButtonElement;
    act(() => install.click());
    const source = view.querySelector('input[aria-label="Signed artifact URL"]') as HTMLInputElement;
    typeInto(source, 'https://example.invalid/logic-runtime.zip');
    const checksum = view.querySelector('input[aria-label="Deployment artifact SHA-256"]') as HTMLInputElement;
    typeInto(checksum, 'a'.repeat(64));
    act(() => (view.querySelector('[data-testid="deployment-install-drawer"] button.btn--primary') as HTMLButtonElement).click());
    await settle();
    expect(calls.find((call) => call.path === '/api/v1/deployment/install')).toMatchObject({
      method: 'POST',
      body: { profile: 'logic-runtime', target: 'node-01', source: 'https://example.invalid/logic-runtime.zip', sha256: 'a'.repeat(64) },
    });
    expect(view.textContent).toContain('Profile installation completed');
  });

  it('states clearly when the deployment profile API is unavailable', async () => {
    controller({ deployment: false });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    expect(view.textContent).toContain('The controller did not expose a Deployment profile catalog');
    expect(view.textContent).toContain('Profiles: route not found');
  });
});
