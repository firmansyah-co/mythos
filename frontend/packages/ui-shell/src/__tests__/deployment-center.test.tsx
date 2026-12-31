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

function controller({ deployment = true, local = DISCOVERY, remote }: {
  deployment?: boolean; local?: DeploymentDiscovery; remote?: DeploymentDiscovery;
} = {}) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    if (path === '/api/v1/deployment/profiles') return deployment ? json({ profiles: PROFILES }) : json({ error: 'route not found' }, 404);
    if (path === '/api/v1/deployment/discovery') return deployment ? json(local) : json({ error: 'route not found' }, 404);
    if (path === '/api/v1/deployment/peer' || path === '/api/v1/deployment/runtime') {
      const input = JSON.parse(String(init?.body));
      if (input.action === 'status') return remote ? json(remote) : json({ error: 'peer offline' }, 502);
      if (input.action === 'install') return json({ status: 'installed', profile: input.profile, target: input.target });
      return json({ ...input, runtime: { state: 'running', endpoint: { https_port: 8443 } }, setup_code: 'one-use' });
    }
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
    const source = view.querySelector('input[aria-label="Package source"]') as HTMLInputElement;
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


const PAIRED: DeploymentDiscovery = {
  ...DISCOVERY,
  peers: [{ id: 'other', address: 'localhost:8443', name: 'Cell 2', role: 'edge', granted: 'viewer',
    paired_unix_s: 1, last_seen_unix_s: null, fingerprint: 'b'.repeat(64), call_home: false }],
};

const REMOTE: DeploymentDiscovery = {
  ...DISCOVERY,
  target: { ...DISCOVERY.target!, id: 'other', name: 'Cell 2' },
  managed: [{ profile: 'logic-runtime', version: '1.1', state: 'stopped', previous: '1.0' }],
};

function clickButton(view: HTMLElement, label: string) {
  const button = Array.from(view.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  act(() => button!.click());
}

function choosePeer(view: HTMLElement) {
  const select = view.querySelector('select[aria-label="Deployment node"]') as HTMLSelectElement;
  act(() => {
    select.value = 'other';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('Deployment Center management', () => {
  it('keeps an mDNS candidate untrusted until an admin verifies the fingerprint', async () => {
    const calls = controller({ local: { ...DISCOVERY, discovery: { ...DISCOVERY.discovery, network: 'listening',
      nodes: [{ id: 'untrusted', name: 'New edge', role: 'edge', version: '1.0', addresses: ['::1'],
        https_port: 8443, fingerprint: 'a'.repeat(64), last_heard_ms: 5 }] } } });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    expect(view.textContent).toContain('Unverified candidate');
    expect(view.querySelector('option[value="untrusted"]')).toBeNull();
    clickButton(view, 'Review & pair');
    expect((view.querySelector('input[aria-label="Address"]') as HTMLInputElement).value).toBe('[::1]:8443');
    typeInto(view.querySelector('input[aria-label="Pairing code"]') as HTMLInputElement, 'ABCDEFGH');
    expect((view.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(calls.some((c) => c.path === '/api/v1/pairings')).toBe(false);
  });

  it('never falls back to local controls after losing a peer', async () => {
    controller({ local: PAIRED });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    choosePeer(view);
    await settle();
    expect(view.textContent).toContain('peer offline');
    expect(view.querySelector('[data-testid="deployment-profile-card"]')).toBeNull();
    expect(view.textContent).not.toContain('PLC runtime');
  });

  it('confirms and starts on the selected paired controller only', async () => {
    const calls = controller({ local: PAIRED, remote: REMOTE });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    choosePeer(view);
    await settle();
    clickButton(view, 'Start');
    expect(calls.some((c) => (c.body as { action?: string })?.action === 'start')).toBe(false);
    clickButton(view, 'Confirm Start');
    await settle();
    expect(calls).toContainEqual({ method: 'POST', path: '/api/v1/deployment/peer',
      body: { action: 'start', target: 'other', profile: 'logic-runtime' } });
    expect(view.textContent).toContain('one-use');
    clickButton(view, 'Close');
    expect(view.textContent).not.toContain('one-use');
  });

  it('restricts remote updates to a URL and valid hash', async () => {
    const calls = controller({ local: PAIRED, remote: REMOTE });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    choosePeer(view);
    await settle();
    clickButton(view, 'Update');
    const input = view.querySelector('input[aria-label="Package source"]') as HTMLInputElement;
    typeInto(input, '/tmp/local.zip');
    typeInto(view.querySelector('input[aria-label="Deployment artifact SHA-256"]') as HTMLInputElement, 'a'.repeat(64));
    const send = view.querySelector('[data-testid="deployment-install-drawer"] button.btn--primary') as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    typeInto(input, 'https://example.invalid/runtime.zip');
    act(() => send.click());
    await settle();
    expect(calls).toContainEqual({ method: 'POST', path: '/api/v1/deployment/peer',
      body: { target: 'other', profile: 'logic-runtime', action: 'install',
        source: 'https://example.invalid/runtime.zip', sha256: 'a'.repeat(64) } });
  });

  it.each(['Start', 'Roll back', 'Uninstall', 'Stop', 'Restart'])('sends %s only after confirmation', async (label) => {
    const running = label === 'Stop' || label === 'Restart';
    const calls = controller({ local: { ...DISCOVERY, managed: [
      { profile: 'logic-runtime', version: '1.1', previous: '1.0', state: running ? 'running' : 'stopped' },
    ] } });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    clickButton(view, label);
    expect(calls.some((c) => c.path === '/api/v1/deployment/runtime')).toBe(false);
    clickButton(view, 'Confirm ' + label);
    await settle();
    expect(calls.find((c) => c.path === '/api/v1/deployment/runtime')?.body).toEqual({
      target: 'node-01', profile: 'logic-runtime', action: label.toLowerCase().replace(' ', ''),
    });
  });

  it('hides runtime mutations from viewers', async () => {
    controller({ local: REMOTE });
    useSession.setState({ user: { username: 'v', display_name: 'Viewer', role: 'viewer', via: 'session' } });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    expect(view.textContent).toContain('stopped');
    expect(view.textContent).not.toContain('Uninstall');
  });
});
