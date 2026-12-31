import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { api } from '../api/client';
import type { Identity, Role, UserAccount } from '../api/client';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { project, render, resetStores, typeInto, unmountAll } from './harness';

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** A controller with accounts: what `/api/v1/auth/status` says, and a few routes. */
function controller(state: { setup: boolean; user: Identity | null; users?: UserAccount[] }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, path, body });
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

      if (path === '/api/v1/auth/status') {
        return json({ auth: true, setup_required: state.setup, user: state.user });
      }
      if (path === '/api/v1/auth/login') {
        const { username, password } = body as { username: string; password: string };
        if (password !== 'right password') return json({ error: 'unknown user or wrong password' }, 401);
        state.user = { username, display_name: username, role: 'engineer', via: 'session' };
        return json(state.user);
      }
      if (path === '/api/v1/auth/setup') {
        const { username, setup_code } = body as { username: string; setup_code: string };
        if (setup_code !== 'a1b2c3d4') return json({ error: 'wrong setup code' }, 401);
        state.setup = false;
        state.user = { username, display_name: username, role: 'admin', via: 'session' };
        return json(state.user, 201);
      }
      if (path === '/api/v1/auth/logout') {
        state.user = null;
        return new Response(null, { status: 204 });
      }
      if (path === '/api/v1/auth/me/tokens') return json([]);
      if (path === '/api/v1/users' && method === 'GET') {
        return json({ users: state.users ?? [], roles: ['viewer', 'operator', 'engineer', 'admin'] });
      }
      if (path.startsWith('/api/v1/users/') && method === 'PUT') {
        return json({ ...(state.users?.[0] ?? {}), ...(body as object) });
      }
      if (!state.user) return json({ error: 'sign in first' }, 401);
      if (path === '/api/v1/projects') return json([]);
      if (path === '/api/v1/projects/active') return json({ project_id: null });
      return json({ error: 'not in this test' }, 404);
    })
  );
  return calls;
}

const who = (role: Role): Identity => ({ username: role, display_name: role, role, via: 'session' });

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function click(element: Element | null) {
  if (!(element instanceof HTMLElement)) throw new Error('nothing to click');
  act(() => element.click());
}

function button(container: HTMLElement, text: string): HTMLElement | null {
  return (
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim().includes(text)) ??
    null
  );
}

beforeEach(resetStores);
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('signing in', () => {
  it('does not let a delayed 401 from the previous session sign out a new session', async () => {
    let releaseStale!: (response: Response) => void;
    const stale = new Promise<Response>((resolve) => { releaseStale = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/api/v1/projects') return stale;
      if (path === '/api/v1/auth/login') return Response.json(who('engineer'));
      return new Response('missing', { status: 404 });
    }));
    useSession.setState({ phase: 'signed-in', user: who('viewer') });

    const oldRequest = api.listProjectIds();
    await useSession.getState().signIn('engineer', 'right password');
    releaseStale(new Response(JSON.stringify({ error: 'session ended' }), { status: 401 }));
    await expect(oldRequest).rejects.toThrow();

    expect(useSession.getState().phase).toBe('signed-in');
    expect(useSession.getState().user?.username).toBe('engineer');
  });

  it('shows nothing of the controller until it says who the user is', async () => {
    const calls = controller({ setup: false, user: null });
    const view = render(<App />);
    await settle();
    expect(view.querySelector('[data-testid="sign-in"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="portal-view"]')).toBeNull();
    expect(calls.map((c) => c.path)).toEqual(['/api/v1/auth/status']);
  });

  it('a wrong password is refused and the right one opens the workbench', async () => {
    controller({ setup: false, user: null });
    const view = render(<App />);
    await settle();
    typeInto(view.querySelector('input[autocomplete="username"]'), 'erin');
    typeInto(view.querySelector('input[type="password"]'), 'wrong');
    click(button(view, 'Sign in'));
    await settle();
    // In the controller's words, which are written for a person: no HTTP status line.
    expect(view.querySelector('[role="alert"]')?.textContent).toBe('unknown user or wrong password');

    typeInto(view.querySelector('input[type="password"]'), 'right password');
    click(button(view, 'Sign in'));
    await settle();
    expect(view.querySelector('[data-testid="portal-view"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="signed-in-as"]')?.textContent).toContain('engineer');
  });

  it('a new controller asks for its first administrator, with the setup code', async () => {
    const calls = controller({ setup: true, user: null });
    const view = render(<App />);
    await settle();
    expect(view.textContent).toContain('Create the first administrator');
    const inputs = view.querySelectorAll('input');
    typeInto(inputs[0]!, 'a1b2c3d5');
    typeInto(inputs[1]!, 'root');
    typeInto(inputs[3]!, 'a long password');
    typeInto(inputs[4]!, 'a long password');
    click(button(view, 'Create administrator'));
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe('wrong setup code');

    typeInto(inputs[0]!, 'a1b2c3d4');
    click(button(view, 'Create administrator'));
    await settle();
    const setups = calls.filter((c) => c.path === '/api/v1/auth/setup').map((c) => c.body);
    expect(setups).toMatchObject([
      { setup_code: 'a1b2c3d5', username: 'root' },
      { setup_code: 'a1b2c3d4', username: 'root' },
    ]);
    expect(view.querySelector('[data-testid="portal-view"]')).not.toBeNull();
  });

  it('a request answered 401 ends the session: back to sign-in, with the project closed', async () => {
    controller({ setup: false, user: who('engineer') });
    const view = render(<App />);
    await settle();
    act(() => useWorkbench.getState().openProject(project('plant')));
    act(() => useSession.getState().expired());
    await settle();
    expect(view.querySelector('[data-testid="sign-in"]')).not.toBeNull();
    expect(view.textContent).toContain('Your session has ended');
    expect(useWorkbench.getState().project).toBeNull();
  });
});

describe('settings', () => {
  it('a viewer sees their account, the node, the pairings, the fleet, runtimes, deployment center, versions and modules, not the accounts, and cannot create a project', async () => {
    controller({ setup: false, user: who('viewer') });
    const view = render(<App />);
    await settle();
    expect(button(view, 'Create new project')).toBeNull();
    click(button(view, 'Settings'));
    await settle();
    const nav = view.querySelector('nav[aria-label="Settings"]');
    expect(Array.from(nav?.querySelectorAll('button strong') ?? []).map((b) => b.textContent?.trim())).toEqual([
      'Account',
      'Node',
      'Pairing',
      'Fleet',
      'Deployment Center',
      'Runtime Management',
      'Device Discovery',
      'Runtimes',
      'Modules',
      'Artifact Security',
      'Updates',
    ]);
    expect(view.querySelector('[data-testid="my-role"]')?.textContent).toBe('viewer');
  });

  it('keeps the Created column stable across single- and double-digit dates and hours', async () => {
    controller({
      setup: false,
      user: who('admin'),
      users: [new Date(2026, 0, 2, 9, 5, 3), new Date(2026, 11, 31, 10, 45, 50)].map((date, i) => ({
        username: 'user' + i, display_name: 'Fixture', role: 'viewer' as const, disabled: false,
        created_unix_s: date.getTime() / 1000,
      })),
    });
    const view = render(<App />);
    await settle();
    act(() => useWorkbench.getState().showSettings('users'));
    await settle();
    const dates = Array.from(view.querySelectorAll('[data-testid="user-row"] td:nth-child(5)'), (td) => td.textContent);
    expect(dates).toHaveLength(2);
    expect(dates[0]).not.toEqual(dates[1]);
    expect(dates[0]?.length).toEqual(dates[1]?.length);
  });

  it('an administrator manages accounts: changing a role sends it to the controller', async () => {
    const calls = controller({
      setup: false,
      user: who('admin'),
      users: [{ username: 'erin', display_name: 'Erin', role: 'engineer', disabled: false, created_unix_s: 0 }],
    });
    const view = render(<App />);
    await settle();
    act(() => useWorkbench.getState().showSettings('users'));
    await settle();
    expect(view.querySelectorAll('[data-testid="user-row"]')).toHaveLength(1);
    typeInto(view.querySelector('select[aria-label="Role of erin"]'), 'viewer');
    await settle();
    expect(calls.find((c) => c.method === 'PUT')).toMatchObject({
      path: '/api/v1/users/erin',
      body: { role: 'viewer' },
    });
  });

  it('signing out returns to the sign-in page', async () => {
    controller({ setup: false, user: who('engineer') });
    const view = render(<App />);
    await settle();
    act(() => useWorkbench.getState().showSettings());
    await settle();
    click(button(view, 'Sign out'));
    await settle();
    expect(view.querySelector('[data-testid="sign-in"]')).not.toBeNull();
  });
});
