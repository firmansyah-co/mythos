// The operator runtime as a kiosk (SYS-REQ-085): a module's `kiosk` view takes the full screen
// and holds the session to it; leaving takes an engineer's or an administrator's sign-in.

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchHost, WorkbenchModule } from '@mythos/workbench-sdk';
import { App } from '../App';
import type { Identity } from '../api/client';
import { LOCK_RETRY_MS, useKiosk } from '../data/kiosk';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { loadModuleUis } from '../modules/loader';
import { ModuleViewHost } from '../modules/ModuleViewHost';
import { MODULES, project, render, resetStores, typeInto, unmountAll } from './harness';

interface Call {
  method: string;
  path: string;
  body: unknown;
}

const ERIN: Identity = { username: 'erin', display_name: 'Erin', role: 'engineer', via: 'session', locked: false };

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * A controller with accounts. `erin` is an engineer and `otto` an operator, both with the
 * password "right password". The first `lockFailures` locks are answered 503.
 */
function controller(options: { status?: Identity | null; lockFailures?: number; lockAnswersAfter?: Promise<void> } = {}) {
  const calls: Call[] = [];
  let lockFailures = options.lockFailures ?? 0;
  let user: Identity | null = options.status ?? null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, path, body });
      if (path === '/api/v1/auth/status') return json({ auth: true, setup_required: false, user });
      if (path === '/api/v1/modules') {
        return json({
          ...MODULES,
          modules: [
            {
              id: 'org.example.plant',
              name: 'plant',
              version: '1.0.0',
              kind: 'service',
              provides: 'plant',
              description: '',
              path: '/opt/mythos/bin/mythos-module-plant',
              enabled: true,
              removable: false,
              ui: '/plant.js',
            },
          ],
        });
      }
      if (path === '/api/v1/auth/lock') {
        await options.lockAnswersAfter;
        if (lockFailures > 0) {
          lockFailures -= 1;
          return json({ error: 'the controller is restarting' }, 503);
        }
        return json({ ...ERIN, role: 'operator', locked: true });
      }
      if (path === '/api/v1/auth/login') {
        const asked = body as { username: string; password: string; at_least?: string };
        if (asked.password !== 'right password') return json({ error: 'unknown user or wrong password' }, 401);
        const role = asked.username === 'otto' ? 'operator' : 'engineer';
        if (asked.at_least === 'engineer' && role === 'operator') {
          return json({ error: `the account '${asked.username}' has the operator role; this needs engineer or higher` }, 403);
        }
        user = { username: asked.username, display_name: asked.username, role, via: 'session', locked: false };
        return json(user);
      }
      if (path === '/api/v1/auth/logout') {
        user = null;
        return new Response(null, { status: 204 });
      }
      if (path === '/api/v1/projects') return json([]);
      return json({ error: 'not in this test' }, 404);
    })
  );
  return calls;
}

/** A module with an operator runtime (a kiosk) and a preview (not one). */
async function loadPlant() {
  const record: { host?: WorkbenchHost } = {};
  const plant: WorkbenchModule = {
    id: 'org.example.plant',
    activate(host) {
      record.host = host;
      host.register.view({
        id: 'runtime',
        launch: 'Start runtime',
        kiosk: true,
        mount(container, { target }) {
          const name = document.createElement('p');
          name.textContent = `runtime ${target ?? 'first'}`;
          const exit = document.createElement('button');
          exit.textContent = 'Exit runtime';
          exit.dataset.testid = 'fake-runtime-exit';
          exit.onclick = () => host.exitView();
          container.append(name, exit);
        },
      });
      host.register.view({
        id: 'preview',
        mount(container) {
          container.textContent = 'preview of the draft';
        },
      });
    },
  };
  await loadModuleUis(async () => ({ default: plant }));
  return () => record.host!;
}

/** The browser's full screen, as happy-dom has none: asked for, left, and said with `fullscreenchange`. */
function stubFullscreen() {
  let element: Element | null = null;
  const root = document.documentElement;
  const request = vi.fn(async () => {
    element = root;
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  const exit = vi.fn(async () => {
    element = null;
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  Object.defineProperty(root, 'requestFullscreen', { configurable: true, value: request });
  Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit });
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => element });
  Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => true });
  return { request, exit };
}

function unstubFullscreen() {
  const own = (target: object, name: string) => {
    if (Object.prototype.hasOwnProperty.call(target, name)) delete (target as Record<string, unknown>)[name];
  };
  own(document.documentElement, 'requestFullscreen');
  for (const name of ['exitFullscreen', 'fullscreenElement', 'fullscreenEnabled']) own(document, name);
}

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

function byText(container: HTMLElement, text: string): HTMLElement | null {
  return Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === text) ?? null;
}

async function leaveAs(view: HTMLElement, username: string, password: string) {
  typeInto(view.querySelector('[data-testid="leave-runtime-username"]'), username);
  typeInto(view.querySelector('[data-testid="leave-runtime-password"]'), password);
  click(view.querySelector('[data-testid="leave-runtime-submit"]'));
  await settle();
}

const locks = (calls: Call[]) => calls.filter((call) => call.path === '/api/v1/auth/lock');

beforeEach(() => {
  resetStores();
  useSession.setState({ phase: 'signed-in', user: ERIN });
  useWorkbench.getState().openProject(project('plant', 'Plant A'));
});

afterEach(() => {
  unmountAll();
  unstubFullscreen();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the operator runtime as a kiosk', () => {
  it('takes the full screen and locks the session when it is shown, once', async () => {
    const calls = controller();
    const screen = stubFullscreen();
    await loadPlant();
    const view = render(<ModuleViewHost />);

    act(() => useWorkbench.getState().showModuleView('runtime', 's1'));
    await settle();
    expect(view.querySelector('[data-testid="module-view-runtime"]')?.querySelector('p')?.textContent).toBe('runtime s1');
    expect(screen.request).toHaveBeenCalledTimes(1);
    expect(locks(calls)).toHaveLength(1);
    expect(useSession.getState().user).toMatchObject({ username: 'erin', role: 'operator', locked: true });

    // Its user left the full screen (Escape). Another screen of the runtime asks for neither
    // again: the runtime offers the full screen, it does not take it back.
    await act(() => document.exitFullscreen());
    act(() => useWorkbench.getState().showModuleView('runtime', 's2'));
    await settle();
    expect(view.querySelector('[data-testid="module-view-runtime"]')?.querySelector('p')?.textContent).toBe('runtime s2');
    expect(screen.request).toHaveBeenCalledTimes(1);
    expect(locks(calls)).toHaveLength(1);
  });

  it('asks for an engineer to leave, and stays while that is cancelled or refused', async () => {
    const calls = controller();
    stubFullscreen();
    const host = await loadPlant();
    const view = render(<ModuleViewHost />);
    act(() => useWorkbench.getState().showModuleView('runtime'));
    await settle();

    act(() => host().exitView());
    expect(view.querySelector('[data-testid="leave-runtime"]')).not.toBeNull();
    expect(useWorkbench.getState().view).toBe('module');
    click(byText(view, 'Cancel'));
    expect(view.querySelector('[data-testid="leave-runtime"]')).toBeNull();
    expect(useWorkbench.getState().view).toBe('module');

    act(() => host().exitView());
    await leaveAs(view, 'otto', 'right password');
    // A refusal is said in the controller's words, without the HTTP status line.
    expect(view.querySelector('[data-testid="leave-runtime-error"]')?.textContent).toBe(
      "the account 'otto' has the operator role; this needs engineer or higher"
    );
    await leaveAs(view, 'erin', 'not it');
    expect(view.querySelector('[data-testid="leave-runtime-error"]')?.textContent).toBe('unknown user or wrong password');

    expect(useWorkbench.getState().view).toBe('module');
    expect(view.querySelector('[data-testid="module-view-runtime"]')).not.toBeNull();
    expect(useSession.getState().user).toMatchObject({ username: 'erin', role: 'operator', locked: true });
    expect(calls.filter((call) => call.path === '/api/v1/auth/login').map((call) => call.body)).toEqual([
      { username: 'otto', password: 'right password', at_least: 'engineer' },
      { username: 'erin', password: 'not it', at_least: 'engineer' },
    ]);
  });

  it('leaves for the workbench as the engineer who signed in, out of the full screen', async () => {
    controller();
    const screen = stubFullscreen();
    const host = await loadPlant();
    const view = render(<ModuleViewHost />);
    act(() => useWorkbench.getState().showModuleView('runtime'));
    await settle();
    expect(document.fullscreenElement).not.toBeNull();

    act(() => host().exitView());
    await leaveAs(view, 'erin', 'right password');
    expect(useWorkbench.getState().view).toBe('project');
    expect(useSession.getState().user).toMatchObject({ username: 'erin', role: 'engineer', locked: false });
    expect(screen.exit).toHaveBeenCalledTimes(1);
    expect(document.fullscreenElement).toBeNull();
    expect(useKiosk.getState()).toMatchObject({ engaged: false, asking: false });
  });

  it('shows a session held to the runtime no other view, and takes it back to the runtime', async () => {
    controller();
    stubFullscreen();
    const host = await loadPlant();
    const view = render(<ModuleViewHost />);
    act(() => useWorkbench.getState().showModuleView('runtime', 's1'));
    await settle();

    act(() => host().showView('preview', 's1'));
    expect(view.querySelector('[data-testid="locked-screen"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="module-view-preview"]')).toBeNull();

    click(view.querySelector('[data-testid="locked-back-to-runtime"]'));
    expect(view.querySelector('[data-testid="module-view-runtime"]')?.querySelector('p')?.textContent).toBe('runtime s1');
  });

  it('leaves at once, out of the full screen, on a controller without accounts', async () => {
    const calls = controller();
    const screen = stubFullscreen();
    useSession.setState({ phase: 'open', user: null });
    const host = await loadPlant();
    const view = render(<ModuleViewHost />);
    act(() => useWorkbench.getState().showModuleView('runtime'));
    await settle();
    expect(screen.request).toHaveBeenCalledTimes(1);

    act(() => host().exitView());
    expect(view.querySelector('[data-testid="leave-runtime"]')).toBeNull();
    expect(useWorkbench.getState().view).toBe('project');
    expect(screen.exit).toHaveBeenCalledTimes(1);
    expect(locks(calls)).toHaveLength(0);
  });

  it('gives the focus back to the exit when leaving is cancelled', async () => {
    controller();
    stubFullscreen();
    await loadPlant();
    const view = render(<ModuleViewHost />);
    act(() => useWorkbench.getState().showModuleView('runtime'));
    await settle();
    const exit = view.querySelector<HTMLButtonElement>('[data-testid="fake-runtime-exit"]')!;
    exit.focus();
    click(exit);
    expect(view.querySelector('[data-testid="leave-runtime"]')).not.toBeNull();
    click(byText(view, 'Cancel'));
    expect(document.activeElement).toBe(exit);
  });

  it('keeps the session of someone who signed in while the lock was on its way', async () => {
    let answer: () => void = () => undefined;
    controller({ lockAnswersAfter: new Promise<void>((resolve) => (answer = resolve)) });
    stubFullscreen();
    await loadPlant();
    render(<ModuleViewHost />);
    act(() => useWorkbench.getState().showModuleView('runtime'));
    await settle();
    await act(() => useSession.getState().signIn('erin', 'right password', 'engineer'));
    answer();
    await settle();
    expect(useSession.getState().user).toMatchObject({ username: 'erin', role: 'engineer', locked: false });
  });

  it('is forgotten when the session ends, so whoever signs in next starts from their own rights', async () => {
    controller();
    stubFullscreen();
    const host = await loadPlant();
    render(<ModuleViewHost />);
    act(() => useWorkbench.getState().showModuleView('runtime'));
    await settle();
    act(() => host().exitView());
    expect(useKiosk.getState()).toMatchObject({ engaged: true, asking: true });

    act(() => useSession.getState().expired());
    expect(useKiosk.getState()).toMatchObject({ engaged: false, asking: false, lockError: null, last: null });
  });

  it('says so while the controller has not locked the session, still asks who leaves, and asks again', async () => {
    const calls = controller({ lockFailures: 1 });
    stubFullscreen();
    const host = await loadPlant();
    vi.useFakeTimers();
    const view = render(<ModuleViewHost />);
    act(() => useWorkbench.getState().showModuleView('runtime'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const warning = () => view.querySelector('[data-testid="kiosk-not-locked"]')?.textContent ?? null;
    expect(warning()).toContain('still acts as engineer');
    expect(warning()).toContain('the controller is restarting');

    act(() => host().exitView());
    expect(view.querySelector('[data-testid="leave-runtime"]')).not.toBeNull();
    click(byText(view, 'Cancel'));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOCK_RETRY_MS);
    });
    expect(locks(calls)).toHaveLength(2);
    expect(warning()).toBeNull();
    expect(useSession.getState().user).toMatchObject({ role: 'operator', locked: true });
  });
});

describe('a session locked to the runtime, elsewhere', () => {
  it('sees the locked screen and never the workbench, until an engineer signs in', async () => {
    const calls = controller({ status: { ...ERIN, role: 'operator', locked: true } });
    resetStores();
    const view = render(<App />);
    await settle();
    expect(view.querySelector('[data-testid="locked-screen"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="portal-view"]')).toBeNull();
    expect(calls.some((call) => call.path === '/api/v1/projects')).toBe(false);

    typeInto(view.querySelector('[data-testid="leave-runtime-username"]'), 'otto');
    typeInto(view.querySelector('[data-testid="leave-runtime-password"]'), 'right password');
    click(view.querySelector('[data-testid="leave-runtime-submit"]'));
    await settle();
    expect(view.querySelector('[data-testid="locked-screen"]')).not.toBeNull();

    typeInto(view.querySelector('[data-testid="leave-runtime-username"]'), 'erin');
    typeInto(view.querySelector('[data-testid="leave-runtime-password"]'), 'right password');
    click(view.querySelector('[data-testid="leave-runtime-submit"]'));
    await settle();
    expect(view.querySelector('[data-testid="locked-screen"]')).toBeNull();
    expect(view.querySelector('[data-testid="portal-view"]')).not.toBeNull();
  });

  it('can sign out instead', async () => {
    controller({ status: { ...ERIN, role: 'operator', locked: true } });
    resetStores();
    const view = render(<App />);
    await settle();
    click(view.querySelector('[data-testid="locked-sign-out"]'));
    await settle();
    expect(view.querySelector('[data-testid="sign-in"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="locked-screen"]')).toBeNull();
  });
});
