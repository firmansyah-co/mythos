import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Workspace } from '../editors/vcs/VersionControl';
import { render, resetStores, typeInto, unmountAll } from './harness';

const binding = { repository: 'dev/line', visibility: 'private', branch: 'main', remote_head: 'abcdef' };
const signedIn = { state: 'signed_in', login: 'dev' };
const signedOut = { state: 'signed_out', configured: false };

function button(name: string) {
  const found = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === name);
  if (!found) throw new Error('Missing button ' + name);
  return found;
}

async function click(target: string | HTMLElement) {
  await act(async () => { (typeof target === 'string' ? button(target) : target).click(); });
}

function input(name: string) {
  return document.querySelector('[aria-label="' + name + '"]');
}

const pending = { state: 'pending', user_code: 'ABCD-EFGH', interval: 10 };
async function github(auth: object, linked = false, failedPush = false, login: object = pending) {
  const calls: Record<string, unknown>[] = [];
  let remote = linked;
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    expect(String(path)).toContain('/api/v1/vcs');
    const body = JSON.parse(String(init.body));
    calls.push(body);
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    switch (body.action) {
      case 'status':
        return json({ enabled: true, project: 'line', head: '0123456789', branch: 'main',
          binding: remote ? binding : null, changes: [], files: 2, excluded: [] });
      case 'log': return json({ commits: [] });
      case 'auth':
        if (body.command === 'login') return json(login);
        if (body.command === 'logout') return json(signedOut);
        return json(auth);
      case 'repositories': return json({ repositories: [{ ...binding, branch: 'factory' }], more: false });
      case 'publish':
        if (!body.confirm) return json({ binding: { ...binding, visibility: body.visibility },
          revision: 'reviewed', historical_paths: ['line/notes/removed.txt'], outgoing: ['0123456789'] });
        remote = true;
        return failedPush ? json({ error: 'Push refused' }, 400) : json({ pushed: true });
      case 'link':
        if (!body.confirm) return json({ revision: 'link-review', binding: { ...binding, branch: 'factory' } });
        remote = true;
        return json({ linked: true });
      case 'request':
        if (!body.confirm) return json({ revision: 'request-review', binding });
        return json({ url: 'https://github.com/dev/line/pull/1' });
      default: throw new Error('Unexpected VCS operation');
    }
  }));
  await act(async () => { render(<Workspace project="line" />); });
  await click('GitHub');
  return calls;
}

describe('project version control', () => {
  beforeEach(() => {
    resetStores();
    vi.spyOn(window, 'open').mockReturnValue(null);
  });
  afterEach(() => { unmountAll(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.removeItem('mythos.github.profile'); });

  it('starts and cancels device authorization with only a public client ID', async () => {
    const calls = await github(signedOut);
    expect(button('Sign in to GitHub').disabled).toBe(false);
    expect(input('GitHub App client ID')).toBeNull();
    await click('Advanced');
    expect(button('Publish to GitHub').disabled).toBe(true);
    typeInto(input('GitHub App client ID'), ' ID-for-device-flow ');
    await click('Sign in to GitHub');
    expect(calls.at(-1)).toEqual({ action: 'auth', command: 'login', client_id: 'ID-for-device-flow' });
    expect(document.body.textContent).toContain('ABCD-EFGH');
    expect(document.querySelector('a')?.getAttribute('href')).toBe('https://github.com/login/device');
    await click('Cancel login');
    expect(calls.at(-1)).toEqual({ action: 'auth', command: 'logout' });
    expect(document.body.textContent).not.toContain('ABCD-EFGH');
  });

  it('opens device login without asking for a client ID', async () => {
    const calls = await github(signedOut);
    await click('Sign in to GitHub');
    expect(calls.at(-1)).toEqual({ action: 'auth', command: 'login' });
    expect(document.querySelector('a')?.href).toBe('https://github.com/login/device');
    await click('Cancel login');
    expect(calls.at(-1)).toEqual({ action: 'auth', command: 'logout' });
  });

  it('offers the official repository access page for the bundled app', async () => {
    const url = 'https://github.com/apps/firmansyahco-mythos/installations/new';
    await github({ ...signedIn, installation_uri: url });
    expect(document.querySelector('a')?.href).toBe(url);
  });

  it('ignores untrusted installation links', async () => {
    await github({ ...signedIn, installation_uri: 'https://other.invalid/' });
    expect(document.querySelector('a')).toBeNull();
  });

  it('opens the verified browser authorization URL when the host supports it', async () => {
    const replace = vi.fn();
    const popup = { document: { body: { textContent: '' } }, location: { replace }, close: vi.fn(), opener: window };
    vi.mocked(window.open).mockReturnValue(popup as unknown as Window);
    const authorization = 'https://github.com/login/oauth/authorize?client_id=public-id&state=state&code_challenge=hash&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fhost';
    const calls = await github(signedOut, false, false, { state: 'pending', flow: 'browser', authorization_uri: authorization, interval: 2 });
    await click('Sign in to GitHub');
    expect(calls.at(-1)).toEqual({ action: 'auth', command: 'login' });
    expect(popup.opener).toBeNull();
    expect(replace).toHaveBeenCalledWith(authorization);
    expect(document.body.textContent).toContain('Approve the request');
    expect(document.body.textContent).not.toContain('Enter this code');
    await click('Cancel login');
  });

  it('keeps a manual GitHub link for blocked popups and refuses an untrusted origin', async () => {
    await github(signedOut, false, false, {
      state: 'pending', flow: 'browser', authorization_uri: 'https://github.com.attacker.invalid/login/oauth/authorize', interval: 2,
    });
    await click('Sign in to GitHub');
    expect(document.querySelector('a')).toBeNull();
    expect(document.body.textContent).toContain('invalid GitHub sign-in URL');
    await click('Cancel login');
  });

  it('only requests credential storage when opted in and keeps tokens out of browser storage', async () => {
    const calls = await github(signedOut);
    expect(localStorage.getItem('mythos.github.profile')).toBeNull();
    await click(document.querySelector<HTMLInputElement>('.vcs-remember input')!);
    await click('Sign in to GitHub');
    expect(calls.at(-1)).toMatchObject({ remember: true, profile: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(localStorage.getItem('mythos.github.profile')).toBe(calls.at(-1)?.profile);
    await click('Cancel login');
  });

  it('uses host configuration without requesting another ID', async () => {
    const calls = await github({ ...signedOut, configured: true });
    expect(input('GitHub App client ID')).toBeNull();
    await click('Sign in to GitHub');
    expect(calls.at(-1)).toEqual({ action: 'auth', command: 'login' });
  });

  it('defaults to private and requires a fresh, exact public confirmation including historic files', async () => {
    const calls = await github(signedIn);
    await click('Publish to GitHub');
    const choices = document.querySelectorAll<HTMLInputElement>('input[name="visibility"]');
    expect(choices[0]!.checked).toBe(true);
    await click(choices[1]!);
    await click('Review');
    expect(calls.at(-1)).toEqual({ action: 'publish', project: 'line', repository: 'dev/line',
      branch: 'main', visibility: 'public' });
    expect(document.body.textContent).toContain('line/notes/removed.txt');
    typeInto(input('Confirm public repository'), 'dev/LINE');
    expect(button('Create repository and push').disabled).toBe(true);
    typeInto(input('Confirm public repository'), 'dev/line');
    await click('Edit');
    await click('Review');
    expect(button('Create repository and push').disabled).toBe(true);
    typeInto(input('Confirm public repository'), 'dev/line');
    await click('Create repository and push');
    expect(calls.filter((v) => v.action === 'publish').at(-1))
      .toMatchObject({ visibility: 'public', confirm: 'reviewed', confirm_public: 'dev/line' });
    expect(document.body.textContent).toContain('Published the reviewed commits');
  });

  it('offers a push retry if creation succeeded but the first upload failed', async () => {
    const calls = await github(signedIn, false, true);
    await click('Publish to GitHub');
    await click('Review');
    await click('Create repository and push');
    expect(document.body.textContent).toContain('use Push to retry');
    await click('Close');
    expect(button('Push').disabled).toBe(false);
    expect(calls.filter((v) => v.action === 'publish' && v.confirm)).toHaveLength(1);
  });

  it('takes the branch from the picker and reviews a link without pushing', async () => {
    const calls = await github(signedIn);
    await click('Link existing');
    typeInto(input('Your repositories'), 'dev/line');
    await click('Review');
    expect(calls.at(-1)).toEqual({ action: 'link', project: 'line', repository: 'dev/line', branch: 'factory' });
    await click('Link repository');
    expect(calls.filter((v) => v.action === 'link').at(-1)).toMatchObject({ confirm: 'link-review' });
    expect(calls.some((v) => v.action === 'push')).toBe(false);
  });

  it('reviews a work branch separately from the base and links the resulting PR', async () => {
    const calls = await github(signedIn, true);
    await click('Pull request');
    typeInto(input('GitHub branch'), 'review/logic');
    typeInto(input('Pull request title'), 'Review interlocks');
    await click('Review');
    await click('Push branch and open PR');
    expect(calls.filter((v) => v.action === 'request').at(-1)).toEqual({
      action: 'request', project: 'line', branch: 'review/logic', title: 'Review interlocks', confirm: 'request-review',
    });
    expect(document.querySelector('a')?.getAttribute('href')).toBe('https://github.com/dev/line/pull/1');
  });
});
