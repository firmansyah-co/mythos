import { create } from 'zustand';
import { api, type AlarmRuntimeStatus, type AlarmSnapshot } from '../api/client';

const POLL_INTERVAL_MS = 2000;
const REQUEST_TIMEOUT_MS = 2000;

export interface AlarmState {
  alarms: AlarmSnapshot[];
  error: string | null;
  runtimeStatus: AlarmRuntimeStatus | null;
  /** Browser time of the last complete pair of responses, independent of alarm event times. */
  receivedAtMs: number | null;
  refresh: () => Promise<void>;
}

const EMPTY = { alarms: [], error: null, runtimeStatus: null, receivedAtMs: null };
let pending: AbortController | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

export const useAlarms = create<AlarmState>((set) => ({
  ...EMPTY,
  refresh: async () => {
    // A refresh after acknowledgement supersedes any older read. A project change also
    // invalidates this request, even if the browser already received the response.
    pending?.abort();
    const read = new AbortController();
    pending = read;
    const deadline = setTimeout(() => {
      if (pending !== read) return;
      pending = null;
      read.abort();
      set({ error: 'The controller did not answer the alarm poll within 2 seconds.' });
    }, REQUEST_TIMEOUT_MS);
    try {
      const [alarms, runtimeStatus] = await Promise.all([
        api.listAlarms(read.signal),
        api.alarmRuntimeStatus(read.signal),
      ]);
      if (pending !== read) return;
      if (!Array.isArray(alarms) || typeof runtimeStatus?.degraded !== 'boolean' ||
          alarms.some((alarm) => typeof alarm?.id !== 'string' || typeof alarm.tag !== 'string' ||
            typeof alarm.state !== 'string' || typeof alarm.quality !== 'string' ||
            typeof alarm.severity !== 'string' || typeof alarm.acknowledged !== 'boolean')) {
        throw new Error('The controller returned an incomplete alarm report.');
      }
      set({ alarms, runtimeStatus, error: null, receivedAtMs: Date.now() });
    } catch (cause) {
      if (pending === read) {
        read.abort();
        set({ error: cause instanceof Error ? cause.message : String(cause) });
      }
    } finally {
      clearTimeout(deadline);
      if (pending === read) pending = null;
    }
  },
}));

export function startAlarmPolling(): void {
  if (timer !== null) return;
  void useAlarms.getState().refresh();
  timer = setInterval(() => {
    if (!pending) void useAlarms.getState().refresh();
  }, POLL_INTERVAL_MS);
}

export function stopAlarmPolling(): void {
  if (timer !== null) clearInterval(timer);
  timer = null;
  pending?.abort();
  pending = null;
  useAlarms.setState(EMPTY);
}

/** Also check age at dispatch in case a background tab delayed both timers. */
export function currentAlarmReport(state: AlarmState): boolean {
  if (state.error !== null || state.receivedAtMs === null) return false;
  const age = Date.now() - state.receivedAtMs;
  return age >= 0 && age < POLL_INTERVAL_MS + REQUEST_TIMEOUT_MS;
}
