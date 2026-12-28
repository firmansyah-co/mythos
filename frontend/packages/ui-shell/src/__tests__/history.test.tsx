import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryWorkspace } from '../editors/HistoryWorkspace';
import { stopHistoryPolling, useHistory } from '../data/history';
import { render, typeInto, unmountAll } from './harness';

const SAMPLE = {
  seq: 12,
  timestamp_ns: 1_700_000_000_000_000_000,
  uri: 'external.Plant.Unit1.speed',
  type_name: 'REAL',
  quality_code: 0x00c0,
  value: 42.5,
};

const EVENT = {
  sequence: 9,
  id: 'high-speed',
  event: 'ACTIVATED',
  at_unix_ms: 1_700_000_000_000,
};

function controller(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    calls.push(path);
    if (path.startsWith('/api/v1/history?')) return Response.json(overrides.history ?? [SAMPLE]);
    if (path === '/api/v1/alarm-events') return Response.json(overrides.events ?? [EVENT]);
    if (path === '/api/v1/history/status') return Response.json(overrides.status ?? {
      accepted: 12,
      dropped_batches: 0,
      write_errors: 0,
      available: true,
    });
    return Response.json({ error: `unexpected route ${path}` }, { status: 404 });
  }));
  return calls;
}

const settle = () => act(async () => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
});

beforeEach(() => {
  stopHistoryPolling();
  useHistory.setState({ samples: [], events: [], status: null, error: null });
});

afterEach(() => {
  stopHistoryPolling();
  unmountAll();
  vi.unstubAllGlobals();
});

describe('history workspace', () => {
  it('marks samples without a numeric value explicitly in the trend', async () => {
    controller({ history: [{ ...SAMPLE, seq: 13, value: null, quality_code: 0x0080 }] });
    const container = render(<HistoryWorkspace />);
    await settle();

    expect(container.querySelector('.history-chart__point.is-no-value')?.textContent).toBe('NO VALUE');
  });

  it('clears samples from the previous URI while a new query is pending', async () => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    useHistory.setState({ uri: SAMPLE.uri, samples: [SAMPLE] });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.startsWith('/api/v1/history?')) return pending;
      if (path === '/api/v1/alarm-events') return Response.json([]);
      if (path === '/api/v1/history/status') return Response.json({ accepted: 0, dropped_batches: 0, write_errors: 0, available: true });
      return new Response('unexpected', { status: 404 });
    }));

    const request = useHistory.getState().refresh('external.Plant.Unit2.speed');
    expect(useHistory.getState().uri).toBe('external.Plant.Unit2.speed');
    expect(useHistory.getState().samples).toEqual([]);

    release(Response.json([]));
    await request;
  });

  it('renders scanner samples, availability, and alarm records', async () => {
    const calls = controller();
    const container = render(<HistoryWorkspace />);
    await settle();

    expect(container.querySelector('[data-testid="history-workspace"]')).not.toBeNull();
    expect(container.textContent).toContain('AVAILABLE');
    expect(container.textContent).toContain('12 samples persisted');
    expect(container.textContent).toContain(SAMPLE.uri);
    expect(container.textContent).toContain('42.5');
    expect(container.textContent).toContain('high-speed');
    expect(container.textContent).toContain('ACTIVATED');
    expect(container.querySelector('[role="img"][aria-label="Trend preview with 1 historian samples"]')).not.toBeNull();
    expect(calls.some((path) => path.startsWith('/api/v1/history?limit=300'))).toBe(true);
  });

  it('sends a tag URI filter when the operator refreshes', async () => {
    const calls = controller();
    const container = render(<HistoryWorkspace />);
    await settle();
    const input = container.querySelector('input[placeholder="external.Area.Tag.pv"]');
    typeInto(input, 'external.Plant.Unit1.speed');
    const button = [...container.querySelectorAll('button')].find((item) => item.textContent?.includes('Refresh'));
    act(() => button?.click());
    await settle();

    expect(calls).toContain('/api/v1/history?uri=external.Plant.Unit1.speed&limit=300');
  });

  it('keeps successful data visible and reports a failed endpoint explicitly', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.startsWith('/api/v1/history?')) return Response.json([SAMPLE]);
      if (path === '/api/v1/alarm-events') return Response.json({ error: 'alarm store offline' }, { status: 503 });
      if (path === '/api/v1/history/status') return Response.json({ accepted: 12, dropped_batches: 2, write_errors: 1, available: false });
      return Response.json({ error: 'unexpected route' }, { status: 404 });
    }));
    const container = render(<HistoryWorkspace />);
    await settle();

    expect(container.textContent).toContain(SAMPLE.uri);
    expect(container.textContent).toContain('DEGRADED');
    expect(container.textContent).toContain('2 batches dropped');
    expect(container.textContent).toContain('1 write errors');
    expect(container.textContent).toContain('Partial history data. alarms: alarm store offline');
  });
});
