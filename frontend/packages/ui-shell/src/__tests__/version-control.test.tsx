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

async function github(auth: object, linked = false, failedPush = false) {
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
        if (body.command === 'login') return json({ state: 'pending', user_code: 'ABCD-EFGH', interval: 10 });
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
  beforeEach(() => resetStores());
  afterEach(() => { unmountAll(); vi.unstubAllGlobals(); });

  it('starts and cancels device authorization with only a public client ID', async () => {
    const calls = await github(signedOut);
    expect(button('Sign in to GitHub').disabled).toBe(true);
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
