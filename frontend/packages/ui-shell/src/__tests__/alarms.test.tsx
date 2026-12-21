import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type AlarmSnapshot } from '../api/client';
import { startAlarmPolling, stopAlarmPolling, useAlarms } from '../data/alarms';
import { useController } from '../data/controller';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { ModuleViewHost } from '../modules/ModuleViewHost';
import { createHost } from '../modules/host';
import { useModuleUi } from '../modules/registry';
import { AlarmBanner } from '../shell/AlarmBanner';
import { connection, ioStatus, project, render, resetStores, unmountAll } from './harness';

const alarm: AlarmSnapshot = {
  id: 'high-pressure',
  tag: 'external.Plant.Unit1.pressure',
  severity: 'CRITICAL',
  trigger: 'HIGH',
  state: 'Active',
  acknowledged: false,
  condition_active: true,
  quality: 'GOOD',
  value: 44,
  last_event: 'Activated',
  updated_unix_ms: 1_700_000_000_000,
};
const healthy = { accepted: 1, dropped: 0, observe_errors: 0, task_failures: 0, degraded: false };

function delayedAlarms() {
  let resolve!: (alarms: AlarmSnapshot[]) => void;
  const promise = new Promise<AlarmSnapshot[]>((done) => { resolve = done; });
  return { resolve, promise };
}

const refresh = () => act(async () => useAlarms.getState().refresh());
const expand = (root: HTMLElement) =>
  act(() => root.querySelector<HTMLButtonElement>('[aria-label="Show alarms"]')!.click());
const acknowledge = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('.alarm-banner__ack');

beforeEach(() => {
  resetStores();
  useSession.setState({ phase: 'signed-in', user: { username: 'pat', display_name: 'Pat', role: 'operator', via: 'session' } });
  useController.setState({ io: ioStatus([connection('pump', [alarm.tag])]), activeProjectId: 'plant' });
  vi.spyOn(api, 'listAlarms').mockResolvedValue([alarm]);
  vi.spyOn(api, 'alarmRuntimeStatus').mockResolvedValue(healthy);
  vi.spyOn(api, 'acknowledgeAlarm').mockResolvedValue({ ...alarm, acknowledged: true });
});

afterEach(() => {
  unmountAll();
  stopAlarmPolling();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the controller alarm banner', () => {
  it('renders over a full-window module without asking the module to mount it or reload', async () => {
    const mount = vi.fn((container: HTMLElement) => { container.textContent = 'Released screen'; });
    useModuleUi.setState({ phase: 'ready', views: [{ module: 'example', item: { id: 'runtime', mount } }] });
    useWorkbench.setState({ project: project('plant'), view: 'module', moduleView: { id: 'runtime' } });
    const view = render(<ModuleViewHost />);
    await refresh();
    expect(view.querySelector('[data-testid="module-view-runtime"]')?.textContent).toBe('Released screen');
    expect(view.querySelector('[role="status"]')?.textContent).toContain('Alarm feed LIVE');
    expect(view.querySelector('[data-testid="alarm-banner"]')?.nextElementSibling?.textContent).toBe('Released screen');
    expect(mount).toHaveBeenCalledTimes(1);
  });

  it('says OFFLINE on the first failed poll without claiming an empty alarm list', async () => {
    vi.mocked(api.listAlarms).mockRejectedValueOnce(new Error('network unavailable'));
    const root = render(<AlarmBanner />);
    await refresh();
    expect(root.textContent).toContain('OFFLINE');
    expect(root.textContent).not.toContain('0 active');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('network unavailable');
    expect(acknowledge(root)).toBeNull();
    await refresh();
    expect(root.textContent).toContain('LIVE');
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('retains the last complete pair on partial failure, disables actions and recovers', async () => {
    const root = render(<AlarmBanner />);
    await refresh();
    expand(root);
    expect(acknowledge(root)?.disabled).toBe(false);
    vi.mocked(api.listAlarms).mockResolvedValueOnce([]);
    vi.mocked(api.alarmRuntimeStatus).mockRejectedValueOnce(new Error('status unavailable'));
    await refresh();
    expect(root.textContent).toContain('STALE');
    expect(root.textContent).toContain('Last known at');
    expect(root.textContent).toContain('Last known GOOD');
    expect(root.textContent).toContain(alarm.tag);
    expect(acknowledge(root)?.disabled).toBe(true);
    act(() => acknowledge(root)?.click());
    expect(api.acknowledgeAlarm).not.toHaveBeenCalled();
    await refresh();
    expect(root.textContent).not.toContain('STALE');
    expect(acknowledge(root)?.disabled).toBe(false);
  });

  it('expires an unanswered poll and ignores replies arriving after timeout or project close', async () => {
    vi.useFakeTimers();
    await refresh();
    const root = render(<AlarmBanner />);
    const late = delayedAlarms();
    // The next scheduled poll also waits, so no successful recovery hides the timeout.
    const recovery = delayedAlarms();
    vi.mocked(api.listAlarms).mockReturnValueOnce(late.promise).mockReturnValueOnce(recovery.promise);
    act(() => startAlarmPolling());
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(root.textContent).toContain('STALE');
    expect(root.textContent).toContain('within 2 seconds');
    await act(async () => late.resolve([]));
    expect(root.textContent).toContain('STALE');
    act(() => stopAlarmPolling());
    await act(async () => recovery.resolve([alarm]));
    expect(root.querySelector('[data-testid="alarm-banner"]')).toBeNull();
  });

  it('does not show a newer empty response as a healthy list when status is malformed', async () => {
    await refresh();
    const root = render(<AlarmBanner />);
    vi.mocked(api.listAlarms).mockResolvedValueOnce([]);
    vi.mocked(api.alarmRuntimeStatus).mockResolvedValueOnce({} as typeof healthy);
    await refresh();
    expect(root.textContent).toContain('STALE');
    expect(root.textContent).toContain('1 active');
  });

  it('shows explicit simulation mode only when the controller names a simulated source', async () => {
    vi.mocked(api.listAlarms).mockResolvedValueOnce([{ ...alarm, quality: 'UNCERTAIN_SUBSTITUTE' }]);
    const root = render(<AlarmBanner />);
    await refresh();
    expand(root);
    expect(root.textContent).toContain('UNCERTAIN_SUBSTITUTE');
    expect(root.textContent).not.toContain('SIMULATION');
    expect(acknowledge(root)?.disabled).toBe(true);
    act(() => useController.setState({ io: ioStatus([connection('pump', [alarm.tag], { mode: 'manual_simulation' })]) }));
    await refresh();
    expect(root.textContent).toContain('SIMULATION · pump');
    expect(acknowledge(root)?.disabled).toBe(true);
    vi.mocked(api.listAlarms).mockResolvedValueOnce([]);
    await refresh();
    expect(root.textContent).toContain('SIMULATION · pump');
  });

  it('separates active, shelved and cleared states while retaining bad-quality warnings', async () => {
    vi.mocked(api.listAlarms).mockResolvedValueOnce([
      { ...alarm, state: 'Shelved' },
      { ...alarm, id: 'cleared', state: 'ClearedUnacknowledged' },
      { ...alarm, id: 'lost', state: 'Normal', quality: 'BAD_COMM_FAILURE' },
    ]);
    const root = render(<AlarmBanner />);
    await refresh();
    expect(root.textContent).toContain('0 active');
    expect(root.textContent).toContain('1 shelved');
    expect(root.textContent).toContain('1 unacknowledged');
    expect(root.textContent).toContain('1 BAD quality');
    expand(root);
    expect(root.textContent).toContain('BAD_COMM_FAILURE');
    expect(root.querySelectorAll('.alarm-banner__ack')).toHaveLength(1);
    expect(acknowledge(root)?.getAttribute('aria-label')).toBe('Acknowledge alarm cleared');
  });

  it('blocks acknowledgement for degraded or bad observations and unauthorized sessions', async () => {
    vi.mocked(api.alarmRuntimeStatus).mockResolvedValueOnce({ ...healthy, degraded: true });
    const root = render(<AlarmBanner />);
    await refresh();
    expand(root);
    expect(root.textContent).toContain('degraded');
    expect(acknowledge(root)?.disabled).toBe(true);
    vi.mocked(api.listAlarms).mockResolvedValueOnce([{ ...alarm, quality: 'BAD_COMM_FAILURE' }]);
    await refresh();
    expect(acknowledge(root)?.disabled).toBe(true);
    act(() => useSession.setState({ user: null }));
    await refresh();
    expect(acknowledge(root)).toBeNull();
    act(() => useSession.setState({ user: { username: 'pat', display_name: 'Pat', role: 'viewer', via: 'session' } }));
    expect(acknowledge(root)).toBeNull();
  });

  it('rechecks freshness before dispatch when browser timers are delayed', async () => {
    vi.useFakeTimers();
    const root = render(<AlarmBanner />);
    await refresh();
    expand(root);
    vi.setSystemTime(Date.now() + 5000);
    act(() => acknowledge(root)?.click());
    expect(api.acknowledgeAlarm).not.toHaveBeenCalled();
  });

  it('reports a failed acknowledgement and refreshes after a successful one', async () => {
    const root = render(<AlarmBanner />);
    await refresh();
    expand(root);
    vi.mocked(api.acknowledgeAlarm).mockRejectedValueOnce(new Error('connection lost'));
    await act(async () => acknowledge(root)!.click());
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('not confirmed');
    vi.mocked(api.listAlarms).mockResolvedValueOnce([{ ...alarm, acknowledged: true }]);
    await act(async () => { acknowledge(root)!.click(); acknowledge(root)!.click(); });
    expect(api.acknowledgeAlarm).toHaveBeenCalledTimes(2);
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(acknowledge(root)).toBeNull();
  });
});

describe('the alarm report a module is given', () => {
  it('is the report the banner shows, the same object until it changes, and heard when it does', async () => {
    const host = createHost('example');
    const heard = vi.fn();
    const stop = host.alarms.subscribe(heard);
    expect(host.alarms.get()).toEqual({ alarms: [], error: null, degraded: null, receivedAtMs: null, current: false });

    await refresh();
    const report = host.alarms.get();
    expect(report).toMatchObject({ alarms: [alarm], error: null, degraded: false, current: true });
    expect(report.receivedAtMs).toEqual(expect.any(Number));
    expect(host.alarms.get()).toBe(report);
    expect(heard).toHaveBeenCalledTimes(1);

    // A failed poll keeps the last report, which is then no longer current: the banner says STALE.
    vi.mocked(api.listAlarms).mockRejectedValueOnce(new Error('network unavailable'));
    await refresh();
    expect(host.alarms.get()).toMatchObject({ alarms: [alarm], error: 'network unavailable', current: false });
    expect(host.alarms.get().receivedAtMs).toBe(report.receivedAtMs);
    expect(heard).toHaveBeenCalledTimes(2);

    stop();
    await refresh();
    expect(host.alarms.get()).toMatchObject({ error: null, current: true });
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('says when the alarm runtime is degraded, and that a report four seconds old is not current', async () => {
    vi.mocked(api.alarmRuntimeStatus).mockResolvedValue({ ...healthy, degraded: true });
    const host = createHost('example');
    await refresh();
    expect(host.alarms.get()).toMatchObject({ degraded: true, current: true });

    act(() => useAlarms.setState({ receivedAtMs: Date.now() - 4000 }));
    expect(host.alarms.get()).toMatchObject({ degraded: true, current: false });
  });
});
