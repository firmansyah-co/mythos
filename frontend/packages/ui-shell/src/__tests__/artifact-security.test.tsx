import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { ArtifactSecuritySettings } from '../shell/settings/ArtifactSecuritySettings';
import { project, render, resetStores, typeInto, unmountAll } from './harness';

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function click(view: HTMLElement, text: string) {
  const button = Array.from(view.querySelectorAll('button')).find((item) => item.textContent?.includes(text)) as HTMLButtonElement | undefined;
  if (!button) throw new Error(`button ${text} not found`);
  act(() => button.click());
}

beforeEach(() => {
  resetStores();
  useSession.setState({ phase: 'signed-in', user: { username: 'admin', display_name: 'Admin', role: 'admin', via: 'session' } });
  useWorkbench.setState({ project: project('plant', 'Plant') });
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('Settings → Artifact Security', () => {
  it('reads the trust policy and toggles signed-only activation', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, path, body });
      const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (path === '/api/v1/system/artifact-security' && method === 'GET') return response({ version: 1, require_signatures: false, keys: [] });
      if (path === '/api/v1/system/artifact-security') return response({ operation: 'set_policy', security: { version: 1, require_signatures: true, keys: [] } });
      return response({ error: 'unexpected route' });
    }));
    const view = render(<ArtifactSecuritySettings />);
    await settle();
    expect(view.textContent).toContain('Allow unsigned');
    click(view, 'Allow unsigned');
    await settle();
    expect(calls).toContainEqual({ method: 'POST', path: '/api/v1/system/artifact-security', body: { operation: 'set_policy', require_signatures: true } });
    expect(view.textContent).toContain('Required');
  });

  it('generates a key once and signs the open project through the API', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, path, body });
      const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (path === '/api/v1/system/artifact-security' && method === 'GET') return response({ version: 1, require_signatures: false, keys: [] });
      if (path === '/api/v1/system/artifact-security') return response({ operation: 'generate_key', key_id: 'release', warning: 'save it', private_key_pkcs8_b64: 'private-once', security: { version: 1, require_signatures: false, keys: [{ key_id: 'release', public_key_b64: 'public', revoked: false }] } });
      if (path === '/api/v1/projects/plant/runtimes/sign') return response({ config: {}, revision: 'signed-revision', applied: false });
      return response({ error: 'unexpected route' });
    }));
    const view = render(<ArtifactSecuritySettings />);
    await settle();
    click(view, 'Generate producer key');
    typeInto(view.querySelector('input[aria-label="Artifact key ID"]') as HTMLInputElement, 'release');
    act(() => (view.querySelector('[data-testid="artifact-security-drawer"] button.btn--primary') as HTMLButtonElement).click());
    await settle();
    expect((view.querySelector('textarea[aria-label="Generated private key"]') as HTMLTextAreaElement).value).toBe('private-once');
    click(view, 'Close');
    act(() => (Array.from(view.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Sign runtimes') as HTMLButtonElement).click());
    expect(view.textContent).toContain('Sign project runtimes');
    // Keep the drawer lookup scoped so the background page never supplies an old field.
    const drawer = view.querySelector('[data-testid="artifact-security-drawer"]') as HTMLElement;
    typeInto(view.querySelector('input[aria-label="Artifact key ID"]') as HTMLInputElement, 'release');
    const privateField = drawer.querySelector('textarea[aria-label="Artifact private key"]');
    typeInto(privateField, 'private-once');
    click(view, 'Sign and save');
    await settle();
    expect(calls.find((call) => call.path === '/api/v1/projects/plant/runtimes/sign')).toMatchObject({
      method: 'POST',
      body: { key_id: 'release', private_key_pkcs8_b64: 'private-once', artifact_revision: 1 },
    });
    expect(view.textContent).toContain('signed-revision');
  });
});

describe('Embedded program trials', () => {
  const staged = {
    highest_revision: 7,
    active: { bank: 'A', revision: 5, verified: true, key_id: 'release', program: 'Run', budget: 30 },
    other: { bank: 'B', revision: 7, phase: 'staged', verified: true, key_id: 'release', program: 'Next', budget: 1 },
  };
  function setup() {
    const actions: unknown[] = [];
    const paths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      paths.push(path);
      if (path === '/api/v1/system/artifact-security') return Response.json({ version: 1, keys: [], require_signatures: false });
      if (init?.method === 'POST') {
        actions.push(JSON.parse(String(init.body)));
        return Response.json({ error: 'trial rejected: BudgetExceeded' }, { status: 422 });
      }
      return Response.json(path.endsWith('/esp32') ? { highest_revision: 0, active: null, other: null }
        : actions.length ? { ...staged, other: null } : staged);
    }));
    return { view: render(<ArtifactSecuritySettings />), actions, paths };
  }

  it('refreshes the confirmed slot after a failed trial and only sends the reviewed revision', async () => {
    const { view, actions, paths } = setup();
    await settle();
    click(view, 'Open trials');
    await settle();
    const drawer = view.querySelector('[data-testid="embedded-trials"]') as HTMLElement;
    click(drawer, 'Test & activate');
    expect(drawer.textContent).toContain('RP2040 · Revision 7');
    click(drawer, 'Cancel');
    expect(actions).toEqual([]);
    click(drawer, 'Test & activate');
    click(drawer, 'Confirm activate');
    await settle();
    expect(actions).toEqual([{ operation: 'activate', revision: 7 }]);
    expect(paths.slice(-3)).toEqual(Array(3).fill('/api/v1/projects/plant/embedded/rp2040'));
    expect(drawer.textContent).toContain('BudgetExceeded');
    expect(drawer.querySelector('[data-testid="slot-A"]')?.textContent).toContain('Revision 5');
    expect(drawer.querySelector('[data-testid="slot-B"]')?.textContent).toContain('Empty');
    typeInto(drawer.querySelector('[aria-label="Target profile"]'), 'esp32');
    await settle();
    expect(paths.at(-1)).toBe('/api/v1/projects/plant/embedded/esp32');
    expect(drawer.textContent).not.toContain('BudgetExceeded');
    expect(drawer.textContent).not.toContain('Revision 5');
  });

  it('lets viewers inspect the slots without mutation controls', async () => {
    useSession.setState({ user: { username: 'read', display_name: 'Viewer', role: 'viewer', via: 'session' } });
    const { view, actions } = setup();
    await settle();
    click(view, 'Open trials');
    await settle();
    const drawer = view.querySelector('[data-testid="embedded-trials"]') as HTMLElement;
    expect(drawer.textContent).toContain('Revision 7');
    expect(drawer.textContent).toContain('Only engineers');
    expect(drawer.textContent).not.toMatch(/Test & activate|Test boot|Discard|Build & sign/);
    expect(actions).toEqual([]);
  });

  it('requires a project before querying a target', async () => {
    useWorkbench.setState({ project: null });
    const { view, paths } = setup();
    await settle();
    expect(view.textContent).toContain('Open a project to test');
    click(view, 'Open trials');
    expect(paths).toEqual(['/api/v1/system/artifact-security']);
  });
});
