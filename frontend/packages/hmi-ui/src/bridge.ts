// The HMI UI's view of the workbench, through the `WorkbenchHost` it was activated with
// (ADR-011 §2.3). The stores here mirror what the host reports, under the names the HMI code
// used when it was part of the workbench, so that code reads the same as it did.

import { create } from 'zustand';
import type {
  AlarmReport,
  ControllerView,
  Dispose,
  Project,
  TelemetrySnapshot,
  WorkbenchHost,
} from '@mythos/workbench-sdk';
import type {
  FaceplateReleaseResult,
  FaceplateType,
  FaceplateTypeSummary,
  InstanceBinding,
  ResolvedInstance,
  UdtDefinition,
} from './faceplates';

let current: WorkbenchHost | null = null;

/** The host the module was activated with. */
export function host(): WorkbenchHost {
  if (!current) throw new Error('the HMI UI is not activated');
  return current;
}

const EMPTY_TELEMETRY: TelemetrySnapshot = { tags: new Map(), stream: 'IDLE', lastBatchAtMs: null };
const EMPTY_CONTROLLER: ControllerView = {
  activeProjectId: undefined,
  io: null,
  error: null,
  configuredTags: [],
  forcedTags: null,
  tagMeta: new Map(),
};

const EMPTY_ALARMS: AlarmReport = { alarms: [], error: null, degraded: null, receivedAtMs: null, current: false };

/** The live tag cache and the stream's state, as the workbench holds them. */
export const useTelemetry = create<TelemetrySnapshot>(() => EMPTY_TELEMETRY);
/** The controller, as the workbench polls it. */
export const useController = create<ControllerView>(() => EMPTY_CONTROLLER);
/** The controller's alarms, as the workbench polls them for its alarm banner. */
export const useAlarmReport = create<AlarmReport>(() => EMPTY_ALARMS);

/**
 * What is selected on a screen being edited. `elementId` is the element the inspector shows.
 * `others` are further elements selected with it (Shift-click, Ctrl+A): moves, alignment,
 * copies and removal apply to all of them.
 */
export type Selection = { kind: 'element'; screenId: string; elementId: string; others?: string[] } | null;

export interface WorkbenchState {
  project: Project | null;
  activeScreenId: string | null;
  selection: Selection;
  select: (selection: Selection) => void;
  closeEditor: (id: string) => void;
  /** The screen the operator runtime was asked for (its address's target). */
  runtimeScreenId: string | null;
  startRuntime: (screenId?: string) => void;
  exitRuntime: () => void;
  /** Show the open project's drafts as the runtime draws them, starting on `screenId`. */
  startPreview: (screenId: string) => void;
  exitPreview: () => void;
}

/** Set by `entry.tsx`: what the inspector shows for a selected element. */
let onSelect: (selection: Selection) => void = () => undefined;
export function whenSelected(handler: (selection: Selection) => void): void {
  onSelect = handler;
}

export const useWorkbench = create<WorkbenchState>((set) => ({
  project: null,
  activeScreenId: null,
  selection: null,
  select: (selection) => {
    set({ selection });
    onSelect(selection);
  },
  closeEditor: (id) => {
    const [kind, ...rest] = id.split(':');
    host().closeEditor(kind ?? id, rest.length ? rest.join(':') : undefined);
  },
  runtimeScreenId: null,
  startRuntime: (screenId) => {
    set({ runtimeScreenId: screenId ?? null });
    host().showView('runtime', screenId);
  },
  exitRuntime: () => host().exitView(),
  startPreview: (screenId) => host().showView('preview', screenId),
  exitPreview: () => host().exitView(),
}));

/** The id the workbench gives an editor of `kind` on `target`. */
export function editorId(kind: string, target?: string): string {
  return target ? `${kind}:${target}` : kind;
}

export function goOnline(): void {
  host().telemetry.goOnline();
}

export function onStreamEvent(name: string, handler: (data: unknown) => void): Dispose {
  return host().events.subscribe(name, handler);
}

/** Execute a portable HMI write intent through the controller-owned authorization boundary. */
export function writeHmiTag(
  uri: string,
  value: boolean | number,
  elementId: string,
  reason: string,
  projectId: string,
  screenId: string
): Promise<unknown> {
  return host().api(`/api/v1/hmi/tags/${encodeURIComponent(uri)}/value`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value, element_id: elementId, reason, project_id: projectId, screen_id: screenId }),
  });
}

export const log = {
  info: (text: string) => current?.log.info(text),
  warn: (text: string) => current?.log.info(text),
  error: (text: string) => current?.log.error(text),
};

/** An HMI screen as the module stores it. `canvasData` is the workbench's own format. */
export interface StoredScreen {
  id: string;
  name: string;
  is_root: boolean;
  canvasData: unknown;
}

export type ScreenSource = 'active' | 'draft';
export interface CompiledScreen {
  format: 'MHMI';
  version: 1;
  project: string;
  id: string;
  name: string;
  view: ScreenSource;
  width: number;
  height: number;
  elements: number;
  fields: number;
  faceplates: number;
  unbound: number;
  unresolved: string[];
  bytes: number;
  crc32: string;
  artifact_b64: string;
}

const screensOf = (projectId: string) => `/api/v1/projects/${encodeURIComponent(projectId)}/hmi`;
const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** The HMI module's routes. */
export const api = {
  listScreens: (projectId: string, view: 'draft' | 'active') =>
    host().api<StoredScreen[]>(`${screensOf(projectId)}/screens?view=${view}`),
  compileScreen: (projectId: string, screenId: string, view: ScreenSource) =>
    host().api<CompiledScreen>(
      `${screensOf(projectId)}/screens/${encodeURIComponent(screenId)}/compile`,
      json('POST', { view })
    ),
  createScreen: (projectId: string, name: string) =>
    host().api<StoredScreen>(`${screensOf(projectId)}/screens`, json('POST', { name, is_root: false })),
  saveScreenDraft: async (projectId: string, screenId: string, canvas: unknown) => {
    await host().api(
      `${screensOf(projectId)}/screens/${encodeURIComponent(screenId)}/draft`,
      json('PUT', canvas)
    );
  },
  deleteScreen: async (projectId: string, screenId: string) => {
    await host().api(`${screensOf(projectId)}/screens/${encodeURIComponent(screenId)}`, {
      method: 'DELETE',
    });
  },
  /** Release every screen's draft: what operators see becomes what was last saved. */
  releaseScreens: (projectId: string) =>
    host().api<Record<string, unknown>>(`${screensOf(projectId)}/commit`, { method: 'POST' }),
};

/** Whether the account may change the project: an engineer, an administrator, or no accounts at all. */
export function mayEngineer(): boolean {
  const user = host().user();
  return user === null || user.role === 'engineer' || user.role === 'admin';
}

const faceplatesOf = (projectId: string) => `${screensOf(projectId)}/faceplates`;

/** The HMI module's faceplate routes. */
export const faceplateApi = {
  listTypes: (projectId: string) =>
    host().api<{ types: FaceplateTypeSummary[] }>(`${faceplatesOf(projectId)}/types`),
  createType: (projectId: string, name: string, udt: UdtDefinition) =>
    host().api<FaceplateType>(`${faceplatesOf(projectId)}/types`, json('POST', { name, udt })),
  readType: (projectId: string, typeId: string, view: 'draft' | 'active') =>
    host().api<FaceplateType>(`${faceplatesOf(projectId)}/types/${encodeURIComponent(typeId)}?view=${view}`),
  saveTypeDraft: async (projectId: string, type: FaceplateType) => {
    await host().api(`${faceplatesOf(projectId)}/types/${encodeURIComponent(type.id)}/draft`, json('PUT', type));
  },
  releaseType: (projectId: string, typeId: string) =>
    host().api<FaceplateReleaseResult>(`${faceplatesOf(projectId)}/types/${encodeURIComponent(typeId)}/release`, {
      method: 'POST',
    }),
  listInstances: (projectId: string, stage: 'active' | 'draft') =>
    host().api<{ instances: ResolvedInstance[] }>(`${faceplatesOf(projectId)}/instances?stage=${stage}`),
  createInstance: (projectId: string, name: string, typeId: string) =>
    host().api<{ id: string }>(`${faceplatesOf(projectId)}/instances`, json('POST', { name, typeId, bindings: [] })),
  updateInstance: (
    projectId: string,
    instanceId: string,
    change: { typeVersion?: number | null; bindings?: InstanceBinding[] }
  ) => host().api<unknown>(`${faceplatesOf(projectId)}/instances/${encodeURIComponent(instanceId)}`, json('PUT', change)),
};

/**
 * Follow `next` from now on: mirror its project, telemetry and controller into the stores
 * above. Returns what stops it. Called by `activate`, and by tests with a host of their own.
 */
export function bind(next: WorkbenchHost): Dispose {
  current = next;
  useTelemetry.setState(next.telemetry.snapshot(), true);
  useController.setState(next.controller.get(), true);
  useAlarmReport.setState(next.alarms.get(), true);
  useWorkbench.setState({ project: next.project(), selection: null, activeScreenId: null });
  const stops = [
    next.telemetry.subscribe(() => useTelemetry.setState(next.telemetry.snapshot(), true)),
    next.controller.subscribe(() => useController.setState(next.controller.get(), true)),
    next.alarms.subscribe(() => useAlarmReport.setState(next.alarms.get(), true)),
    next.onProject((project) => useWorkbench.setState({ project, selection: null })),
  ];
  return () => {
    for (const stop of stops) stop();
    if (current === next) current = null;
    useTelemetry.setState(EMPTY_TELEMETRY, true);
    useController.setState(EMPTY_CONTROLLER, true);
    useAlarmReport.setState(EMPTY_ALARMS, true);
    useWorkbench.setState({ project: null, selection: null, runtimeScreenId: null, activeScreenId: null });
  };
}
