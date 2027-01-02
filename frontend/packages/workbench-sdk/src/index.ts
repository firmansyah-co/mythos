// The contract between the MythOS workbench and the workbench UI of a module (ADR-011 §2.3).
//
// A module's UI is an ES module, `entry.js`, served by the controller and imported by the
// workbench after sign-in. Its default export is a `WorkbenchModule`: the workbench calls
// `activate(host)` once, and the module registers what it contributes through `host.register`.
//
// Every contribution is a `mount`: the workbench gives it an element to draw into and gets back
// a function that takes it down. A module brings whatever it draws with (React, plain DOM, …);
// nothing of the workbench's own code is shared at run time, so a module built against this
// contract keeps working when the workbench is rebuilt. The workbench's CSS is shared: using its
// class names (`tree__row`, `btn`, `grid`, …) makes a module look like the rest of it.

/** Stop something: an unsubscribe, an unregister, an unmount. */
export type Dispose = () => void;

/** Draw into `container`; return what takes it down again. */
export type Mount<Context> = (container: HTMLElement, context: Context) => Dispose | void;

export interface Project {
  id: string;
  name: string;
}

import type { StreamState, TagSample } from './quality';
export type { StreamState, TagSample, TagView, QualityTone } from './quality';

export interface TelemetrySnapshot {
  tags: ReadonlyMap<string, TagSample>;
  stream: StreamState;
  lastBatchAtMs: number | null;
}

/** One connection of the running project, as the controller reports it. */
export interface ConnectionStatus {
  id: string;
  /** Source of samples. Controllers predating manual simulation omit this field. */
  mode?: 'physical_hardware' | 'manual_simulation';
  driver: string;
  /** `RUNNING`, `CONFIG_ERROR` or `STOPPED`. */
  state: string;
  /** The URIs of the tags it provides. */
  tags: string[];
}

/** The running project's field I/O. */
export interface IoStatus {
  connections: ConnectionStatus[];
}

/** What the workbench knows of the controller, as it last polled it. */
export interface ControllerView {
  /** The project the controller runs; `null` when none, `undefined` before it has answered. */
  activeProjectId: string | null | undefined;
  /** The running project's connections; `null` until known. */
  io: IoStatus | null;
  /** Why the controller cannot be reached, when it cannot. */
  error: string | null;
  /**
   * What a binding may name, whether or not the project runs: the tag URIs the open project's
   * I/O configuration provides, as the engineer is editing it, and the tags its
   * control programs publish, as its runtimes configuration says.
   */
  configuredTags: string[];
  projectSymbols?: { name: string; uri: string; type: string | null }[];
  /**
   * Every tag bound to a variable an engineer forces (ADR-013 §2.5), as the controller's
   * runtimes last said: an input the program no longer takes, an output written the forced
   * value, a published tag giving it. A tag here shows a value that is neither the program's
   * nor the field's, and is marked so wherever it is shown. `null` when not known (the
   * runtimes could not be read): nothing is then marked, and nothing is claimed unforced.
   * A runtime whose module does not answer contributes none, because the controller knows
   * none of its forces.
   */
  forcedTags: string[] | null;
  /** Only true when every runtime reported its forces and the controller reports no problem.
   * Earlier hosts omit this. Known forced tags remain useful for display even if incomplete. */
  forceReportComplete?: boolean;
  /** Catalog metadata used to decide whether an HMI control may offer a write affordance. */
  tagMeta: ReadonlyMap<string, TagMetadata>;
}

/** The controller's authoritative metadata for one tag. */
export interface TagMetadata {
  runtime_source?: boolean;
  uri: string;
  slot_id: number;
  description: string;
  engineering_units: string;
  access_mode: string;
}

/**
 * One alarm as the controller reports it (`GET /api/v1/alarms`): its definition's id, severity and
 * tag, and what it is now. `state` is the alarm core's: `Normal`, `Pending`, `Active`,
 * `ClearedUnacknowledged` or `Shelved`. `@mythos/workbench-sdk/alarms` says what each means.
 */
export interface AlarmSnapshot {
  id: string;
  tag: string;
  /** `INFO`, `WARNING`, `MAJOR` or `CRITICAL`. */
  severity: string;
  state: string;
  acknowledged: boolean;
  /** The tag's quality when the alarm last observed it: `UNKNOWN` before it observed one. */
  quality: string;
  /** When the alarm last changed, in milliseconds since the Unix epoch, as the controller tells time. */
  updated_unix_ms: number;
}

/**
 * The controller's alarms as the workbench polls them for its alarm banner, every two seconds. A
 * module shows this report and polls none of its own, so it never says what the banner contradicts.
 */
export interface AlarmReport {
  /** The last complete report: empty before the first. */
  alarms: readonly AlarmSnapshot[];
  /** Why the last poll failed, or `null`. */
  error: string | null;
  /**
   * The controller's alarm runtime reported observations it did not accept or could not make:
   * alarms may then be behind the tags they watch. `null` before a report.
   */
  degraded: boolean | null;
  /** When the last complete report arrived, in the browser's time; `null` before the first. */
  receivedAtMs: number | null;
  /**
   * Whether the last complete report is current: the last poll did not fail, and the report is
   * less than four seconds old. Decided when the report last changed: a poll that fails, or takes
   * longer than two seconds, changes it.
   */
  current: boolean;
}

export interface Identity {
  username: string;
  display_name: string;
  /** The role requests act with: at most `operator` while the session is `locked`. */
  role: 'viewer' | 'operator' | 'engineer' | 'admin';
  /**
   * The browser session is locked to the operator runtime (a `kiosk` view): it acts as an
   * operator at most, whatever the account's role, until an engineer or an administrator signs
   * in to leave the runtime.
   */
  locked?: boolean;
}

export interface EditorContext {
  project: Project;
  /** What the editor was opened on (a screen id, …), if anything. */
  target?: string;
}

/** Optional contributions to the mixed project tree. UI state stays with the owning module. */
export interface ProjectObjectSource {
  subscribe(refresh: () => void): Dispose;
  editors: Record<string, string>;
  notes(): string[];
  read(): { key: string; name: string; dirty: boolean; draft: boolean; folder?: string; type?: string }[];
}

export interface TreeContext {
  /** Toolbar outside the ARIA tree for controls such as filters. */
  tools?: HTMLElement;
  objectSources?: ProjectObjectSource[];
  /** Open the workbench drawer with a module's object type preselected. */
  addItem?: (type: string, folder?: string) => void;
  project: Project;
}

export interface ViewContext {
  project: Project;
  /** What the view was shown with (a screen id, …), if anything. */
  target?: string;
}

/** A request from the shell's project-item creation flow to the owning module. */
export interface ProjectItemRequest {
  /** Report the key once the new object has actually been saved. */
  placement?: { folder: string; saved(key: string): void };
  category: string;
  type: string;
  name: string;
  language?: string;
  source?: string;
}

/** The result a module gives after it handles a project-item creation request. */
export interface ProjectItemCreationResult {
  created: boolean;
  /** Human-facing refusal or validation words, when the module could not create it. */
  message?: string;
}

/** A module-owned project-item creation command exposed to the central shell drawer. */
export interface ProjectItemCommand {
  id: string;
  canHandle(request: ProjectItemRequest): boolean;
  create(request: ProjectItemRequest): Promise<ProjectItemCreationResult> | ProjectItemCreationResult;
}

/** A section of the project tree. */
export type TreeView = 'devices' | 'pous' | 'hmi';

export interface TreeSection {
  /** Participating POUs sections retain their own mount when there is no organizer. */
  organized?: true | ProjectObjectSource;
  organizer?: {
    mount: Mount<TreeContext>;
    paths(): string[];
    place(project: string, key: string, folder: string): void;
  };
  /** Omit for the default Devices view. Only loaded sections contribute tabs. */
  view?: TreeView;
  id: string;
  /** Sections within a view are drawn in this order; lower first. */
  order?: number;
  mount: Mount<TreeContext>;
}

/** An editor in the work area, opened with `host.openEditor(kind, target)`. */
export interface Editor {
  kind: string;
  /**
   * Where the editor is, after the project's name: one segment (`"Pumps"`) or several
   * (`["HMI screens", "Pumps"]`). Asked again on every render and after `host.titlesChanged()`.
   */
  title: (target?: string) => string | string[];
  /** Whether it shows live values, which makes its header say ONLINE while the stream is open. */
  live?: boolean;
  /** Opt in to the canvas workspace with its own Inspector height and compact tool panes. */
  layout?: 'canvas';
  /** Optional read-only comparison of complete source revisions. Null means the
   * file is absent on that side. Decline unsupported inputs for a text fallback. */
  compareXml?: (before: string | null, after: string | null) => Mount<void> | undefined;
  /** Candidate saved files, relative to the current project. Shared files may cover several objects. */
  versionFiles?: (target?: string) => string[];
  mount: Mount<EditorContext>;
}

/** A page of the Portal, the start page shown before a project is open. */
export interface PortalSection {
  id: string;
  /** Its entry in the Portal's navigation. */
  label: string;
  mount: Mount<Record<string, never>>;
}

/** A full-window view (an operator runtime), shown with `host.showView(id, target)`. */
export interface View {
  /** Also the first word of its address: `#/<id>/<project>[/<target>]`. */
  id: string;
  /** When set, the project toolbar has a button with this label that shows the view. */
  launch?: string;
  /**
   * An operator runtime. Shown, it asks the browser for the full screen, and on a controller
   * with accounts the session is locked to operator actions. Leaving it with `host.exitView()`
   * then asks for an engineer's or an administrator's sign-in, which the workbench runs as
   * afterwards. A view that only previews (nothing it shows is released) is not a kiosk.
   */
  kiosk?: boolean;
  mount: Mount<ViewContext>;
}

/** A panel for the inspector or the task cards, set by an editor while it wants it shown. */
export interface Panel {
  title: string;
  mount: Mount<{ project: Project }>;
}

/** What a module says is wrong with the work open in it, for the inspector's Diagnostics tab. */
export interface DiagnosticsPanel extends Panel {
  /**
   * How many problems it shows, added to the count on the tab. `null` when it does not know
   * (nothing was checked yet): nothing is added, and nothing is claimed to be fine.
   */
  count: number | null;
}

/**
 * What `host.api` throws when the controller refused a request or could not be reached: an
 * `Error` whose message says what was answered, with the answer itself beside it.
 */
export interface ApiRefusal extends Error {
  /**
   * The HTTP status of the answer (a 2xx too, when its body could not be read or is not JSON);
   * `null` when there was no answer (the controller was not reached).
   */
  status: number | null;
  /** The answer's body as JSON (`{ error, … }` from a module); `null` when it was not JSON, or there was none. */
  body: unknown;
}

/**
 * What a person is told of a request that failed: the module's own words (the answer's `error`),
 * which are written for a person, without the HTTP status line; the whole message when it gave
 * none (a proxy's page, an answer that is not JSON) or nothing answered.
 */
export function refusalText(cause: unknown): string {
  const body = (cause as Partial<ApiRefusal> | null | undefined)?.body;
  const words = body !== null && typeof body === 'object' ? (body as Record<string, unknown>).error : undefined;
  if (typeof words === 'string' && words !== '') return words;
  return cause instanceof Error ? cause.message : String(cause);
}

/** One entry per physical source line. Null means saved but uncommitted. */
export interface FileBlame {
  source: string;
  lines: (string | null)[];
  commits: Record<string, { id: string; author: string; timestamp: number; message: string }>;
}

export interface WorkbenchHost {
  /** Optional host service for read-only inline history in module editors. */
  versions?: {
    subscribe(listener: () => void): Dispose;
    revision(): string | undefined;
    blame(relative: string): Promise<FileBlame>;
    inspect(relative: string): void;
  };
  /** The version of this contract the workbench speaks. */
  readonly sdk: 1;

  /** The open project, if any, and changes to it. */
  project(): Project | null;
  onProject(listener: (project: Project | null) => void): Dispose;

  /** Who is signed in, if the controller has accounts. */
  user(): Identity | null;

  /**
   * A request to the controller, as the signed-in user. Resolves with the JSON body; throws an
   * `Error` whose message says what the controller answered, and ends the session on a 401.
   * What it throws is an {@link ApiRefusal}: the answer's status and its body, so a module UI can
   * show why its own module refused (the diagnostics of a refused save, …).
   */
  api<T = unknown>(path: string, init?: RequestInit): Promise<T>;

  /** Live tag values from the workbench's one telemetry stream. */
  telemetry: {
    get(uri: string): TagSample | undefined;
    /** Called after every batch, and when the stream opens or closes. */
    subscribe(listener: () => void): Dispose;
    /** Whether the stream is open now: a value is only live while it is. */
    online(): boolean;
    /** The stream's state, for saying why there is no value. */
    stream(): StreamState;
    /**
     * Everything at once: the last batch by tag URI, the stream's state, and the controller's
     * time of the last batch. The same object until one of them changes.
     */
    snapshot(): TelemetrySnapshot;
    /** Open the stream (go online), as the engineer's Go online does. */
    goOnline(): void;
  };

  /** The controller's state as the workbench polls it, and when it changes. */
  controller: {
    get(): ControllerView;
    subscribe(listener: () => void): Dispose;
  };

  /**
   * The controller's alarms, as the workbench polls them for its alarm banner, and when the report
   * changes. `get()` gives the same object until it does.
   */
  alarms: {
    get(): AlarmReport;
    subscribe(listener: () => void): Dispose;
  };

  /** Named events the controller sends on the stream (a module's own included). */
  events: {
    subscribe(name: string, listener: (data: unknown) => void): Dispose;
  };

  /** The session log at the bottom of the workbench. */
  log: { info(message: string): void; error(message: string): void };

  /** Check for an optional module's editor before offering cross-module navigation. */
  hasModuleEditor?(kind: string): boolean;
  openEditor(kind: string, target?: string): void;
  /** Close the editor of `kind` on `target`, if it is open (the thing it edits was deleted). */
  closeEditor(kind: string, target?: string): void;
  /** The module's editor titles changed (something was renamed); the workbench redraws them. */
  titlesChanged(): void;
  showView(id: string, target?: string): void;
  /**
   * Go back from the full-window view to the project. From a `kiosk` view on a controller with
   * accounts the workbench first asks for an engineer's or an administrator's sign-in, and
   * stays in the view while that is cancelled or refused.
   */
  exitView(): void;

  /**
   * Show `panel` in the inspector's Properties tab (or take it away, with `null`) on behalf of
   * `owner`. Setting a panel selects it: selecting anything else in the workbench (a tag, a
   * connection) hides it until it is set again.
   */
  setInspector(owner: string, panel: Panel | null): void;
  /**
   * Say whether `owner` holds changes not yet saved; closing the project asks first while any
   * owner does.
   */
  setUnsaved(owner: string, unsaved: boolean): void;
  /** Cross-module operations must leave other modules' unsaved documents alone. */
  hasUnsavedChanges?(): boolean;

  /** Show `panel` above the workbench's own task cards (or take it away, with `null`). */
  setTaskCard(owner: string, panel: Panel | null): void;

  /**
   * Show `panel` in the inspector's Diagnostics tab, above the controller's I/O problems (or
   * take it away, with `null`) on behalf of `owner`. Set again with the same `mount` and another
   * `count`, only the count on the tab changes: what is drawn is not drawn again.
   */
  setDiagnostics(owner: string, panel: DiagnosticsPanel | null): void;
  /** Bring the Diagnostics tab forward, opening the inspector if it is collapsed, as a compile does. */
  showDiagnostics(): void;
  /**
   * Bring the Properties tab forward (and open the inspector when `expand` is true), as selecting
   * a diagram element or opening its properties does.
   */
  showProperties?(expand?: boolean): void;

  register: {
    treeSection(section: TreeSection): Dispose;
    editor(editor: Editor): Dispose;
    view(view: View): Dispose;
    portalSection(section: PortalSection): Dispose;
    projectItemCommand(command: ProjectItemCommand): Dispose;
  };
}

/** What a module's `entry.js` exports by default. */
export interface WorkbenchModule {
  /** The module's manifest id. */
  id: string;
  /** Called once, after sign-in. May return what undoes it. */
  activate(host: WorkbenchHost): Dispose | void;
}

/** Type-checks a module's default export. */
export function defineModule(module: WorkbenchModule): WorkbenchModule {
  return module;
}

export {
  currencyOf,
  describeKind,
  formatVariable,
  hasOneValue,
  INTEGER_TYPES,
  monotonicNow,
  readIsRecent,
  taskCurrencyOf,
  WATCH_POLL_MS,
  type Currency,
  type RuntimeTiming,
  type TaskKind,
  type TaskState,
  type WatchAnswer,
  type WatchedValue,
} from './watch';
