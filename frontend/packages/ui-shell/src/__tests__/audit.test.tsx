import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditWorkspace } from '../editors/AuditWorkspace';
import { render, unmountAll } from './harness';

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
});
