import { create } from 'zustand';
import { api, type AlarmSnapshot } from '../api/client';

const POLL_INTERVAL_MS = 2000;

export interface AlarmState {
  alarms: AlarmSnapshot[];
  error: string | null;
  refresh: () => Promise<void>;
}

export const useAlarms = create<AlarmState>((set) => ({
  alarms: [],
  error: null,
  refresh: async () => {
    try {
      set({ alarms: await api.listAlarms(), error: null });
    } catch (cause) {
      set({
        alarms: [],
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  },
}));

let timer: ReturnType<typeof setInterval> | null = null;

export function startAlarmPolling(): void {
  if (timer !== null) return;
  void useAlarms.getState().refresh();
  timer = setInterval(() => void useAlarms.getState().refresh(), POLL_INTERVAL_MS);
}

export function stopAlarmPolling(): void {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
  useAlarms.setState({ alarms: [], error: null });
}
