import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditWorkspace } from '../editors/AuditWorkspace';
import { useSession } from '../data/session';
import { render, resetStores, typeInto, unmountAll } from './harness';

const RECORD = {
  seq: 4,
  timestamp_ms: 1_700_000_000_000,
  actor: 'alice',
  action: 'tag_write_result',
  target: 'external.Plant.Unit1.speed',
  value: 42,
  outcome: 'confirmed',
  previous_hash: 'prev',
  hash: 'abcdef1234567890',
};

const settle = () => act(async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
});

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    expect(String(input)).toBe('/api/v1/system/audit?limit=200');
    return Response.json([RECORD]);
  }));
});

afterEach(() => {
  unmountAll();
  resetStores();
  vi.unstubAllGlobals();
});

describe('audit workspace', () => {
  it('renders durable records and the unsigned integrity disclosure', async () => {
    const container = render(<AuditWorkspace />);
    await settle();
    expect(container.querySelector('[data-testid="audit-workspace"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="audit-records"]')).not.toBeNull();
    expect(container.textContent).toContain('alice');
    expect(container.textContent).toContain('tag_write_result');
    expect(container.textContent).toContain('not cryptographically signed');
  });

  it.each(['viewer', 'operator'] as const)('keeps records read-only for %s', async (role) => {
    useSession.setState({ phase: 'signed-in', user: { role, username: role, display_name: role, via: 'session' } });
    const container = render(<AuditWorkspace />);
    await settle();
    expect(container.textContent).toContain('tag_write_result');
    expect(container.querySelector('form')).toBeNull();
  });

  it('reviews the controller-wide operation, handles cancellation and shows the continuity record', async () => {
    useSession.setState({ phase: 'signed-in', user: { role: 'engineer', username: 'alice', display_name: 'Alice', via: 'session' } });
    const archive = 'audit-123.jsonl';
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const post = vi.fn();
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        post(url, JSON.parse(String(init.body)));
        return Response.json({ archive });
      }
      return Response.json(post.mock.calls.length === 0 ? [RECORD] : [{
        ...RECORD, seq: 0, action: 'audit_rotate', target: archive, outcome: 'completed',
        value: { reason: 'shift change', previous_hash: RECORD.hash, previous_seq: RECORD.seq },
      }]);
    });
    const container = render(<AuditWorkspace />);
    await settle();
    const button = container.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(button.disabled).toBe(true);
    typeInto(container.querySelector('input'), '   ');
    expect(button.disabled).toBe(true);
    typeInto(container.querySelector('input'), ' shift change ');
    await act(async () => button.click());
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('across all projects'));
    expect(post).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await act(async () => button.click());
    await settle();
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/v1/system/audit/rotate', { expected_hash: RECORD.hash, reason: 'shift change' });
    expect(container.textContent).toContain('.mythos-system/audit-archives/' + archive);
    expect(container.querySelector('details')?.textContent).toContain(RECORD.hash);
    expect(container.querySelector('form')).toBeNull();
  });

  it('requires a new read after a conflicting rotation and preserves the reason', async () => {
    useSession.setState({ phase: 'signed-in', user: { role: 'admin', username: 'alice', display_name: 'Alice', via: 'session' } });
    vi.stubGlobal('confirm', () => true);
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => init?.method === 'POST'
      ? Response.json({ error: 'the ledger changed' }, { status: 409 })
      : Response.json([RECORD]));
    const container = render(<AuditWorkspace />);
    await settle();
    const button = container.querySelector<HTMLButtonElement>('button[type=submit]')!;
    typeInto(container.querySelector('input'), 'shift change');
    await act(async () => button.click());
    await settle();
    expect(button.disabled).toBe(true);
    // The controller's words, not "409 : the ledger changed".
    expect(container.querySelector('[role=alert]')?.textContent?.trim()).toBe(
      'Rotation unconfirmed: the ledger changed. Refresh and review the newest record before retrying.'
    );
    await act(async () => container.querySelector<HTMLButtonElement>('header button')!.click());
    await settle();
    expect(button.disabled).toBe(false);
    expect(container.querySelector('input')?.value).toBe('shift change');
  });
});
