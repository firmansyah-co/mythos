// What the controller says about itself: which project it runs, its field connections, and the
// tags it knows. Polled, because none of it is on the telemetry stream.

import { create } from 'zustand';
import { api, refusalText, type IoStatus, type RuntimeList, type TagMetadata } from '../api/client';

/** How often the controller's own state is re-read while a project is open. */
export const CONTROLLER_POLL_INTERVAL_MS = 2000;

let refreshSequence = 0;

export interface ControllerState {
  /** `undefined` until the first answer; `null` when the controller runs no project. */
  activeProjectId: string | null | undefined;
  /** `null` until the first answer, and again whenever the controller cannot be reached. */
  io: IoStatus | null;
  /** Catalog metadata by tag URI. Empty whenever the controller cannot be reached. */
  tagMeta: Map<string, TagMetadata>;
  /**
   * Every tag bound to a variable an engineer forces, sorted, as the runtimes last said.
   * `null` when not known: before the first answer, and whenever the runtimes cannot be read.
   */
  forcedTags: string[] | null;
  /** Only a complete force report can establish that an unmarked tag is unforced. */
  forceReportComplete: boolean;
  /** Why the controller's state is unknown, when it is. */
  error: string | null;

  refresh: () => Promise<void>;
}

export const useController = create<ControllerState>((set) => ({
  activeProjectId: undefined,
  io: null,
  tagMeta: new Map(),
  forcedTags: null,
  forceReportComplete: false,
  error: null,

  refresh: async () => {
    const requestId = ++refreshSequence;
    // The runtimes are read beside the rest, not with it. A failed read of them (a server
    // without the route, a runtime list that cannot be built) makes only the forced tags
    // unknown: it does not make the controller unreachable, which would put every value and
    // connection offline. It never rejects.
    const forced = readForcedTags();
    try {
      const [activeProjectId, io, tags] = await Promise.all([
        api.getActiveProjectId(),
        api.getIoStatus(),
        api.listTags(),
      ]);
      if (requestId !== refreshSequence) return;
      set({
        activeProjectId,
        io,
        tagMeta: new Map(tags.map((tag) => [tag.uri, tag])),
        error: null,
      });
      const forceReport = await forced;
      if (requestId !== refreshSequence) return;
      set(forceReport);
    } catch (cause) {
      if (requestId !== refreshSequence) return;
      // An unreachable controller is not a controller in its last known state. Drop what was
      // known so nothing goes on showing a connection as running.
      set({
        activeProjectId: undefined,
        io: null,
        tagMeta: new Map(),
        forcedTags: null,
        forceReportComplete: false,
        error: refusalText(cause),
      });
    }
  },
}));

type ForceReport = Pick<ControllerState, 'forcedTags' | 'forceReportComplete'>;

/**
 * Keep all known badges when one runtime stops answering. Even an empty forced_tags list
 * cannot establish that writes are safe when the module reports forced: null.
 */
export function forceReportOf({ runtimes, problem }: Pick<RuntimeList, 'runtimes' | 'problem'>): ForceReport {
  const tags = new Set<string>();
  let complete = problem === null;
  for (const runtime of runtimes) {
    if (!Array.isArray(runtime.forced)) complete = false;
    if (!Array.isArray(runtime.forced_tags)) {
      complete = false;
      continue;
    }
    for (const tag of runtime.forced_tags) {
      if (typeof tag === 'string' && tag.trim()) tags.add(tag);
      else complete = false;
    }
  }
  return {
    forcedTags: complete || tags.size ? [...tags].sort((a, b) => a.localeCompare(b)) : null,
    forceReportComplete: complete,
  };
}

async function readForcedTags(): Promise<ForceReport> {
  try {
    return forceReportOf(await api.listRuntimes());
  } catch {
    return { forcedTags: null, forceReportComplete: false };
  }
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

export function startControllerPolling(): void {
  if (pollTimer !== null) return;
  void useController.getState().refresh();
  pollTimer = setInterval(() => {
    void useController.getState().refresh();
  }, CONTROLLER_POLL_INTERVAL_MS);
}

export function stopControllerPolling(): void {
  if (pollTimer === null) return;
  clearInterval(pollTimer);
  pollTimer = null;
  refreshSequence += 1;
}
