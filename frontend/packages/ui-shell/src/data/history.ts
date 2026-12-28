import { create } from 'zustand';
import { api, refusalText, type AlarmEventRecord, type HistorianSample, type HistorianStatus } from '../api/client';

export interface HistoryState {
  samples: HistorianSample[];
  events: AlarmEventRecord[];
  status: HistorianStatus | null;
  uri: string;
  loading: boolean;
  lastUpdatedAtMs: number | null;
  partialErrors: string[];
  error: string | null;
  setUri: (uri: string) => void;
  refresh: (uri?: string) => Promise<void>;
}

let refreshSequence = 0;

function failureMessage(label: string, reason: unknown): string {
  return `${label}: ${refusalText(reason)}`;
}

export const useHistory = create<HistoryState>((set, get) => ({
  samples: [],
  events: [],
  status: null,
  uri: '',
  loading: false,
  lastUpdatedAtMs: null,
  partialErrors: [],
  error: null,
  setUri: (uri) => set({ uri }),
  refresh: async (uri) => {
    const requestId = ++refreshSequence;
    const previousUri = get().uri;
    const requestedUri = uri ?? previousUri;
    const changedUri = requestedUri !== previousUri;
    set({
      uri: requestedUri,
      loading: true,
      error: null,
      ...(changedUri
        ? { samples: [], events: [], status: null, lastUpdatedAtMs: null, partialErrors: [] }
        : {}),
    });
    const [samplesResult, eventsResult, statusResult] = await Promise.allSettled([
      api.queryHistory({ uri: requestedUri || undefined, limit: 300 }),
      api.listAlarmEvents(),
      api.historyStatus(),
    ]);
    if (requestId !== refreshSequence) return;

    const errors: string[] = [];
    if (samplesResult.status === 'fulfilled') set({ samples: samplesResult.value });
    else errors.push(failureMessage('samples', samplesResult.reason));
    if (eventsResult.status === 'fulfilled') set({ events: eventsResult.value });
    else errors.push(failureMessage('alarms', eventsResult.reason));
    if (statusResult.status === 'fulfilled') set({ status: statusResult.value });
    else errors.push(failureMessage('status', statusResult.reason));
    set({
      loading: false,
      lastUpdatedAtMs: Date.now(),
      partialErrors: errors,
      error: errors.length === 3 ? 'History services are unavailable' : null,
    });
  },
}));

let timer: ReturnType<typeof setInterval> | null = null;

export function startHistoryPolling(): void {
  if (timer !== null) return;
  void useHistory.getState().refresh();
  timer = setInterval(() => void useHistory.getState().refresh(), 5000);
}

export function stopHistoryPolling(): void {
  refreshSequence += 1;
  if (timer !== null) clearInterval(timer);
  timer = null;
  useHistory.setState({
    samples: [],
    events: [],
    status: null,
    uri: '',
    loading: false,
    lastUpdatedAtMs: null,
    partialErrors: [],
    error: null,
  });
}
