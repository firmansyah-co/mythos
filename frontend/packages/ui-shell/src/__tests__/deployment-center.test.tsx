import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentDiscovery, DeploymentProfile, ModuleList, RuntimeList } from '../api/client';
import { useWorkbench } from '../data/workbench';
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
    return new Response(JSON.stringify({ error: 'not in test' }), { status: 404 });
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
    expect(view.querySelectorAll('[data-testid="deployment-profile-card"]')).toHaveLength(1);
    expect(view.textContent).not.toContain('PLC runtime');
    expect(view.querySelector('section[aria-label="Managed runtimes"]')).toBeNull();
    clickButton(view, 'Inventory');
    await settle();
    expect(view.textContent).toContain('PLC runtime');
    expect(view.textContent).toContain('linux');
    expect(view.textContent).toContain('x86_64');
    expect(view.textContent).toContain('modbus-01');
    expect(view.querySelector('[data-testid="deployment-profile-card"]')).toBeNull();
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
  beforeEach(() => {
    useWorkbench.setState({ settingsSection: 'runtime-management' });
  });

  it('keeps an mDNS candidate untrusted until an admin verifies the fingerprint', async () => {
    useWorkbench.setState({ settingsSection: 'device-discovery' });
    const calls = controller({ local: { ...DISCOVERY, discovery: { ...DISCOVERY.discovery, network: 'listening',
      nodes: [{ id: 'untrusted', name: 'New edge', role: 'edge', version: '1.0', addresses: ['::1', '192.168.1.20'],
        https_port: 8443, fingerprint: 'a'.repeat(64), last_heard_ms: 5 }] } } });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    expect(view.textContent).toContain('Unverified candidate');
    expect(view.querySelector('option[value="untrusted"]')).toBeNull();
    expect(calls.map((c) => c.path)).toEqual(['/api/v1/deployment/discovery']);
    const search = view.querySelector('input[type="search"]') as HTMLInputElement;
    typeInto(search, 'no-match');
    expect(view.textContent).not.toContain('New edge');
    typeInto(search, '192.168.1.20');
    clickButton(view, 'Review & pair');
    expect((view.querySelector('input[aria-label="Address"]') as HTMLInputElement).value).toBe('[::1]:8443');
    typeInto(view.querySelector('input[aria-label="Pairing code"]') as HTMLInputElement, 'ABCDEFGH');
    expect((view.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    const verified = view.querySelector('input[type="checkbox"]') as HTMLInputElement;
    act(() => verified.click());
    expect((view.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(false);
    typeInto(view.querySelector('input[aria-label="Address"]') as HTMLInputElement, '192.168.1.20:8443');
    expect(verified.checked).toBe(false);
    expect(calls.some((c) => c.path === '/api/v1/pairings')).toBe(false);
  });

  it('never falls back to local controls after losing a peer', async () => {
    useWorkbench.setState({ settingsSection: 'deployment' });
    controller({ local: PAIRED });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    choosePeer(view);
    await settle();
    expect(view.textContent).toContain('peer offline');
    expect(view.querySelector('[data-testid="deployment-profile-card"]')).toBeNull();
    expect(view.textContent).not.toContain('PLC runtime');
  });

  it('opens a paired service target from discovery and keeps its identity in Packages', async () => {
    useWorkbench.setState({ settingsSection: 'device-discovery' });
    const calls = controller({ local: PAIRED, remote: REMOTE });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    clickButton(view, 'Manage services');
    await settle();
    expect(view.querySelector('[data-testid="runtime-management"]')).toBeTruthy();
    expect(view.textContent).toContain('Version 1.1');
    clickButton(view, 'Install runtime');
    await settle();
    expect(view.querySelector('[data-testid="deployment-center"]')).toBeTruthy();
    expect(view.querySelector<HTMLSelectElement>('select')?.value).toBe('other');
    expect(view.textContent).toContain('Installed');
    expect(calls.every((c) => c.path === '/api/v1/deployment/discovery' || c.path === '/api/v1/deployment/peer')).toBe(true);
  });

  it('flags a new certificate for a known node and never offers to pair it as a candidate', async () => {
    useWorkbench.setState({ settingsSection: 'device-discovery' });
    controller({ local: { ...PAIRED, discovery: { ...PAIRED.discovery, network: 'listening', nodes: [
      { id: 'other', name: 'New certificate', role: 'edge', version: '1.0', addresses: ['::1'],
        https_port: 8443, fingerprint: 'c'.repeat(64), last_heard_ms: 5 },
    ] } } });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    expect(view.textContent).toContain('Certificate mismatch');
    expect(view.textContent).not.toContain('Review & pair');
  });

  it('refuses controls for a peer answering under a different identity', async () => {
    controller({ local: PAIRED, remote: { ...REMOTE, target: DISCOVERY.target } });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    choosePeer(view);
    await settle();
    expect(view.textContent).toContain('identity differs');
    expect(view.querySelector('.deploy-service')).toBeNull();
  });

  it('clears a revoked service target on refresh even if the remote status still answers', async () => {
    const local = { ...PAIRED };
    controller({ local, remote: REMOTE });
    const view = render(<DeploymentCenterSettings />);
    await settle();
    choosePeer(view);
    await settle();
    expect(view.querySelector('.deploy-service')).toBeTruthy();
    local.peers = [];
    clickButton(view, 'Refresh');
    await settle();
    expect(view.textContent).toContain('pairing could not be verified');
    expect(view.querySelector('.deploy-service')).toBeNull();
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

describe('Recovery', () => {
  const entry = { id: 'f'.repeat(64), project: 'Line', created_unix_ms: 12000, source: 'plant-node', host_version: '1.0', key_id: 'k'.repeat(64) };

  function recoveryController() {
    const calls: Record<string, unknown>[] = [];
    const kit = { public: { recipient: 'recipient', signer: 'pin' }, identity: 'offline-test-identity' };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const json = (value: unknown) => new Response(JSON.stringify(value));
      if (path === '/api/v1/projects') return json(['Line']);
      if (path === '/api/v1/pairings') return json({ peers: [{ id: 'peer', name: 'Spare' }] });
      if (path !== '/api/v1/recovery') return json({});
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (body.action === 'list') return json({ archives: [entry] });
      if (body.action === 'restore') return json({ archive: entry, revision: 'reviewed', restored: body.confirm,
        projects: [{ source: 'Line', destination: body.destination, version: '1', files: 3, stopped: ['VM'] }], devices: [] });
      return json(null);
    }));
    return {
      calls,
      selectKit(view: HTMLElement) {
        const input = view.querySelector('input[aria-label="Recovery kit"]')!;
        Object.defineProperty(input, 'files', { value: [new File([JSON.stringify(kit)], 'kit.json')] });
        act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
      },
    };
  }

  it('filters archives without changing the source or submitting a restore', async () => {
    const { calls } = recoveryController();
    const view = render(<DeploymentCenterSettings />);
    clickButton(view, 'Recovery');
    await settle();
    expect(view.querySelector('[aria-label="Git repository path"]')).toBeNull();
    typeInto(view.querySelector('[aria-label="Search archives"]'), 'unknown');
    expect(view.textContent).toContain('No matching archives');
    clickButton(view, 'Clear search');
    expect(view.querySelector('.recovery-entry')?.textContent).toContain('Line');
    expect(calls.filter((call) => call.action === 'restore')).toHaveLength(0);
  });

  it('can set a policy without sending private key material', async () => {
    const { calls, selectKit } = recoveryController();
    const view = render(<DeploymentCenterSettings />);
    clickButton(view, 'Recovery');
    await settle();
    clickButton(view, 'Configure');
    selectKit(view);
    clickButton(view, 'Save policy');
    await settle();
    expect(calls.find((c) => c.action === 'configure')).toEqual({
      action: 'configure', project: 'Line', policy: { mode: 'replicated', peers: [], before_deploy: true,
        public: { recipient: 'recipient', signer: 'pin' } },
    });
    expect(JSON.stringify(calls)).not.toContain('offline-test-identity');
  });

  it('previews without an open project, invalidates edits and confirms only the reviewed copy', async () => {
    const { calls, selectKit } = recoveryController();
    const view = render(<DeploymentCenterSettings />);
    clickButton(view, 'Recovery');
    await settle();
    clickButton(view, 'Restore');
    selectKit(view);
    typeInto(view.querySelector('[aria-label="New project ID"]'), 'First');
    clickButton(view, 'Verify and preview');
    await settle();
    expect(view.textContent).toContain('Automatic RUN disabled for VM');
    typeInto(view.querySelector('[aria-label="New project ID"]'), 'New');
    expect(view.textContent).not.toContain('Restore inactive copy');
    clickButton(view, 'Verify and preview');
    await settle();
    clickButton(view, 'Restore inactive copy');
    await settle();
    expect(calls.filter((c) => c.action === 'restore').map((c) => [c.destination, c.confirm, c.revision]))
      .toEqual([['First', false, undefined], ['New', false, undefined], ['New', true, 'reviewed']]);
    expect(view.textContent).toContain('Restored New as an inactive copy');
  });
});

describe('Git recovery', () => {
  it('requires a fresh inspection when the reviewed branch moves before preview', async () => {
    const commit = '1'.repeat(40);
    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const json = (value: unknown) => new Response(JSON.stringify(value));
      if (String(input) === '/api/v1/projects') return json(['Line']);
      if (String(input) === '/api/v1/pairings') return json({ peers: [] });
      if (String(input) === '/api/v1/recovery') return json(JSON.parse(String(init?.body)).action === 'list' ? { archives: [] } : null);
      if (String(input) !== '/api/v1/recovery/git') return json({});
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (body.action === 'fetch') return json({ commit, reference: 'fetched/' + commit, fetched: true });
      if (body.action === 'inspect') return json({ commit, xml: { safe: true, files: [] } });
      return json({ commit: '2'.repeat(40), revision: 'changed', restored: false, projects: [
        { source: 'Line', destination: 'New', stopped: [], files: 1 },
      ] });
    }));
    const view = render(<DeploymentCenterSettings />);
    clickButton(view, 'Recovery');
    await settle();
    clickButton(view, 'Git / GitHub');
    typeInto(view.querySelector('[aria-label="Git repository path"]'), '/tmp/line');
    clickButton(view, 'Fetch origin');
    await settle();
    expect((view.querySelector('[aria-label="Git reference"]') as HTMLInputElement).value).toBe('fetched/' + commit);
    typeInto(view.querySelector('[aria-label="Git reference"]'), 'main');
    clickButton(view, 'Inspect');
    await settle();
    clickButton(view, 'Restore a copy');
    typeInto(view.querySelector('[aria-label="Git restore destination"]'), 'New');
    clickButton(view, 'Preview Git restore');
    await settle();
    expect(view.textContent).toContain('The source commit changed');
    expect(view.textContent).not.toContain('Restore inactive copy');
    expect(calls.map((body) => body.action)).toEqual(['fetch', 'inspect', 'restore']);
    expect(calls.at(-1)).toMatchObject({ reference: 'main', confirm: false });
  });


  it('escapes XML, clears stale previews and distinguishes preview from publication', async () => {
    const commit = 'a'.repeat(40);
    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const json = (value: unknown) => new Response(JSON.stringify(value));
      if (path === '/api/v1/projects') return json(['Line']);
      if (path === '/api/v1/pairings') return json({ peers: [] });
      if (path === '/api/v1/recovery') return json(JSON.parse(String(init?.body)).action === 'list' ? { archives: [] } : null);
      if (path === '/api/v1/recovery/git') {
        const body = JSON.parse(String(init?.body));
        calls.push(body);
        const result = { commit, xml: { safe: true, files: ['logic/ladder.xml'] } };
        if (body.action === 'inspect') return json({ ...result, github_url: 'https://github.com/acme/line/commit/' + commit });
        if (body.action === 'diff') return json({ ...result, github_url: 'https://example.invalid/commit/' + commit,
          diff: 'diff --git a/Line/a.xml b/Line/a.xml\n@@ -1 +1 @@\n-<project/>\n+<project><rung/></project>\ndiff --git a/Line/b.st b/Line/b.st\n@@ -1 +1 @@\n-x := 1;\n+x := 2;', worktree: true });
        return json({ ...result, restored: body.confirm, destination: body.destination, revision: 'reviewed',
          projects: [{ source: 'Line', destination: body.destination, stopped: ['Vm'], files: 4 }] });
      }
      return json({});
    }));
    const view = render(<DeploymentCenterSettings />);
    clickButton(view, 'Recovery');
    await settle();
    clickButton(view, 'Git / GitHub');
    expect(view.querySelector('[aria-label="Backup policy"]')).toBeNull();
    typeInto(view.querySelector('[aria-label="Git repository path"]'), '/tmp/line');
    clickButton(view, 'Inspect');
    await settle();
    expect(view.textContent).toContain('XML syntax checked');
    expect(view.textContent).toContain('Checkout branch UNKNOWN');
    expect(view.textContent).toContain('Open GitHub');
    clickButton(view, 'Show diff');
    await settle();
    expect(view.textContent).not.toContain('Open GitHub');
    expect(view.querySelector('.git-diff__add')?.textContent).toContain('<rung/>');
    expect(view.querySelector('.git-diff__remove')?.textContent).toContain('<project/>');
    expect(view.querySelector('.git-diff rung')).toBeNull();
    expect(view.querySelectorAll('.git-changes nav button')).toHaveLength(2);
    act(() => view.querySelectorAll<HTMLButtonElement>('.git-changes nav button')[1]!.click());
    expect(view.querySelector('.git-diff__add')?.textContent).toContain('x := 2;');
    clickButton(view, 'Restore a copy');
    typeInto(view.querySelector('[aria-label="Git restore destination"]'), 'New');
    clickButton(view, 'Preview Git restore');
    await settle();
    expect(view.textContent).toContain('RUN disabled for Vm');
    typeInto(view.querySelector('[aria-label="Git restore destination"]'), 'Edited');
    expect(view.textContent).not.toContain('Restore inactive copy');
    clickButton(view, 'Cancel');
    clickButton(view, 'Change source');
    typeInto(view.querySelector('[aria-label="Git reference"]'), 'main');
    expect(view.textContent).not.toContain('Restore inactive copy');
    clickButton(view, 'Inspect');
    await settle();
    clickButton(view, 'Restore a copy');
    typeInto(view.querySelector('[aria-label="Git restore destination"]'), 'New');
    clickButton(view, 'Preview Git restore');
    await settle();
    clickButton(view, 'Restore inactive copy');
    await settle();
    expect(calls.at(-1)).toMatchObject({ reference: 'main', confirm: true, revision: 'reviewed' });
    expect(view.textContent).toContain('Restored New as an inactive copy');
    expect(view.textContent).not.toContain('Restore inactive copy');
  });
});
