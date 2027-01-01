// The HTTP API of the MythOS server, as this workbench uses it.
//
// Every function either returns what the server said or throws. None substitutes a default for
// a failed request: a caller that cannot reach the controller must say so.

export interface ProjectConfig {
  /**
   * As the project file says it. The workbench addresses an open project by `project_id` when the
   * core gives it (`addressOf`), and keeps this as the file says only for a core that does not.
   */
  id: string;
  /**
   * The id every route addresses the project by: the directory it is stored as
   * (`GET /api/v1/projects/<id>`). Absent from a core older than the field.
   */
  project_id?: string;
  /** Why the file's `id` is not the one it is addressed by, in the core's words; absent when they agree. */
  id_problem?: string;
  name: string;
  version: string;
  description: string;
  author: string;
  created_at_utc: string;
  updated_at_utc: string;
}

/**
 * The project as the workbench opens it: addressed by `project_id`, the directory it is stored as,
 * when the core gives one; by the file's `id` otherwise, as before the core gave it.
 */
export function addressOf(project: ProjectConfig): ProjectConfig {
  return typeof project.project_id === 'string' && project.project_id !== '' ? { ...project, id: project.project_id } : project;
}

export type ConnectionState = 'RUNNING' | 'CONFIG_ERROR' | 'STOPPED';

export interface TagFault {
  uri: string;
  reason: string;
}

export interface ConnectionStatus {
  id: string;
  /** Source of samples. Controllers predating manual simulation omit this field. */
  mode?: 'physical_hardware' | 'manual_simulation';
  driver: string;
  state: ConnectionState;
  detail: string | null;
  tags: string[];
  poll_interval_ms: number;
  cycle_timeout_ms: number;
  cycles_completed: number;
  last_cycle_unix_ms: number | null;
  last_cycle_error: string | null;
  tags_good: number | null;
  faults: TagFault[];
}

export interface IoStatus {
  source: string | null;
  note: string | null;
  connections: ConnectionStatus[];
}

/** One connection of a project's I/O configuration, as stored. */
export interface ConnectionConfig {
  id: string;
  driver: string;
  poll_interval_ms: number;
  cycle_timeout_ms?: number;
  /** Driver-specific. Its shape is the JSON Schema in the driver module's manifest. */
  config: unknown;
}

/** What a module says about itself (`--manifest`). */
export interface ModuleManifest {
  protocol: number;
  id: string;
  name: string;
  version: string;
  kind: string;
  provides: string;
  description: string;
  capabilities: string[];
  config_schema: unknown;
}

/** One driver a connection may use, and the module executable behind it when there is one. */
export interface DriverInfo {
  name: string;
  source: 'module' | 'in_process';
  module: { path: string; manifest: ModuleManifest } | null;
}

/** One module the controller found, used or switched off (Settings → Modules). */
export interface ModuleRow {
  id: string;
  name: string;
  version: string;
  kind: 'driver' | 'service' | 'runtime';
  provides: string;
  description: string;
  path: string;
  enabled: boolean;
  /** Installed from a package, so it can be removed; otherwise it belongs to the installation. */
  removable: boolean;
  /** Where the workbench imports this module's UI from, when it is enabled and has one. */
  ui?: string | null;
}

/** A running service module (ADR-011). */
export interface ServiceStatus {
  provides: string;
  id: string;
  version: string;
  path: string;
  pid: number | null;
  starts: number;
  last_error: string | null;
}

export interface ModuleList {
  /** Absent from servers older than Settings → Modules. */
  modules?: ModuleRow[];
  drivers: DriverInfo[];
  services?: ServiceStatus[];
  /** Executables named like modules that could not be used, and why. */
  problems: { path: string; message: string }[];
  install_dir?: string | null;
  /** The platform the server runs on, which picks a package's executable. */
  target?: string;
}

export interface IoConfig {
  connections: ConnectionConfig[];
}

/** One reason the server refused a configuration. */
export interface ConfigProblem {
  connection_id: string | null;
  message: string;
}

/** A refused configuration: the server's message and every problem it named. */
export class ConfigRejected extends Error {
  constructor(
    message: string,
    readonly problems: ConfigProblem[]
  ) {
    super(message);
    this.name = 'ConfigRejected';
  }
}

/** A tag as the catalog describes it. Only the fields this workbench shows are typed. */
export interface TagMetadata {
  runtime_source?: boolean;
  uri: string;
  slot_id: number;
  description: string;
  engineering_units: string;
  access_mode: string;
}

export type AlarmSeverity = 'INFO' | 'WARNING' | 'MAJOR' | 'CRITICAL';
export type AlarmTrigger = 'HIGH' | 'LOW' | 'BOOLEAN';

/** Runtime alarm state exposed by the controller. */
export interface AlarmSnapshot {
  id: string;
  tag: string;
  severity: AlarmSeverity;
  trigger: AlarmTrigger;
  state: string;
  acknowledged: boolean;
  condition_active: boolean;
  quality: string;
  value: number | null;
  last_event: string | null;
  updated_unix_ms: number;
}

export interface AlarmEventRecord {
  sequence: number;
  id: string;
  event: string;
  at_unix_ms: number;
}

export interface AlarmRuntimeStatus {
  accepted: number;
  dropped: number;
  observe_errors: number;
  task_failures: number;
  degraded: boolean;
}

/** One durable host audit record. The hash chain is integrity-evident, not signed. */
export interface AuditRecord {
  seq: number;
  timestamp_ms: number;
  actor: string;
  action: string;
  target: string;
  value: unknown;
  outcome: string;
  previous_hash: string;
  hash: string;
}

export interface HistorianSample {
  seq: number;
  timestamp_ns: number;
  uri: string;
  type_name: string;
  quality_code: number;
  value: number | boolean | string | null;
}

export interface HistorianStatus {
  accepted: number;
  dropped_batches: number;
  write_errors: number;
  available: boolean;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** The refusal's body as JSON, when it was JSON and the request was a module UI's (`apiRequest`); otherwise `null`. */
    readonly body: unknown = null,
    /** What the controller said, in its own words, when it said anything; `null` when it did not or nothing answered. */
    readonly reason: string | null = null
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * What a person is told of a request that failed: the controller's own words when it gave any,
 * which are written for a person, without the HTTP status line; otherwise the whole message, the
 * status line or why nothing answered.
 */
export function refusalText(cause: unknown): string {
  if (cause instanceof ApiError && cause.reason) return cause.reason;
  return cause instanceof Error ? cause.message : String(cause);
}

/** Accounts are ordered: each role may do everything the one before it may. */
export type Role = 'viewer' | 'operator' | 'engineer' | 'admin';
export const ROLES: readonly Role[] = ['viewer', 'operator', 'engineer', 'admin'];

/** The account a request acts as. */
export interface Identity {
  username: string;
  display_name: string;
  role: Role;
  /** `session`, or `token:<name>`. */
  via: string;
  /**
   * The browser session is locked to the operator runtime: `role` is at most operator, whatever
   * the account's, until someone signs in again (`api.signIn(…, 'engineer')` to leave it).
   */
  locked?: boolean;
}

export interface AuthStatus {
  /** Whether this server has accounts at all. */
  auth: boolean;
  /** Whether the first administrator is still to be created. */
  setup_required: boolean;
  user: Identity | null;
}

export interface UserAccount {
  username: string;
  display_name: string;
  role: Role;
  disabled: boolean;
  created_unix_s: number;
}

export interface AccessToken {
  id: string;
  name: string;
  created_unix_s: number;
  last_used_unix_s: number | null;
}

/** What an installation follows: releases only, release candidates too, or everything. */
export type ReleaseChannel = 'release' | 'rc' | 'dev';
export const CHANNELS: readonly ReleaseChannel[] = ['release', 'rc', 'dev'];

/** A device of a plant (ADR-012 §2.4). */
export interface PlantDevice {
  id: string;
  name: string;
  /** The project holding its configuration. */
  project: string;
  /** The node it is assigned to; `null` when none yet. */
  /** `id` is `null` only for this node when it does not know its own id (`this: true`). */
  node: { id: string | null; name: string | null; this?: boolean; paired?: boolean } | null;
}

export type PublicationMode = 'cyclic' | 'on_change' | 'on_demand';
export interface ProjectSymbol {
  id: string;
  name: string;
  uri: string | null;
  source: string;
  kind: string;
  data_type: string | null;
  scope: 'private' | 'runtime' | 'public';
  consumers: string[];
  references: string[];
  mapping: string | null;
}
export type SymbolEdit =
  | { operation: 'configure'; uri: string; name: string; scope: 'public' | 'runtime'; consumers: string[] }
  | { operation: 'link'; uri: string; from: string; to: string; name: string }
  | { operation: 'unlink'; route: string };

export interface ExportRule {
  mode?: PublicationMode;
  access: 'R' | 'W' | 'RW';
  interval_ms: number;
}

export type ExportRules = Record<string, ExportRule>;

export interface GlobalTag {
  name?: string;
  uri: string;
  source?: string | null;
  source_ms?: number | null;
  access_mode: string;
  export?: ExportRule | null;
  sample?: { type: string } | null;
}

export interface GlobalTags {
  project_id: string | null;
  tags: GlobalTag[];
  links: RemoteLink[] | null;
}

/** What compare says of a device. Unreachable is never reported as the same. */
export interface DeviceComparison {
  device: string;
  state: 'same' | 'differs' | 'not_running' | 'never_downloaded' | 'unreachable' | 'not_assigned' | 'unreadable';
  error?: string;
}

/** A device of the plant this node runs whose tags are read here, and its link (ADR-012 §2.6). */
export interface RemoteLink {
  device: string;
  name: string;
  node: string;
  state: 'connecting' | 'connected' | 'lost';
  reason: string | null;
  since_unix_s: number;
  tags: number;
}

/** `value` as a download's report, when it is one: an object naming a device and a state. */
function downloadReport(value: unknown): DeviceDownload | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  return typeof record.device === 'string' && typeof record.state === 'string' ? (value as DeviceDownload) : null;
}

export interface DeviceDownload {
  device: string;
  /**
   * `done`: installed, active and (when `in_force` is true) running. `not_in_force`: installed
   * and active, but nothing of it runs on that node.
   */
  state: 'done' | 'not_in_force' | 'refused' | 'unreachable' | 'skipped';
  /** The name of the node it went to. */
  node?: string;
  hash?: string;
  /** Whether that node runs it now; `null` when the node did not say (an earlier version). */
  in_force?: boolean | null;
  why_not_in_force?: string;
  /** The project file names another id than the directory it is installed under. */
  id_problem?: string;
  error?: string;
}

/** A node this one is paired with (ADR-012 §2.3). Never a token. */
export interface PairedNode {
  id: string;
  name: string;
  role: string;
  address: string | null;
  fingerprint: string;
  /** What it may do here. */
  granted: Role;
  paired_unix_s: number;
  last_seen_unix_s: number | null;
  /** Whether this node calls it home: opens the connection and is reached over it. */
  call_home: boolean;
}

/** A paired node as the fleet asks it now (ADR-012 §2.6). */
export interface FleetMember {
  paired: PairedNode;
  /** How it is reached: directly, over its call-home connection, or not at all. */
  via: 'direct' | 'call_home' | 'none';
  /** Seconds since it last called home, when it ever did since this node started. */
  last_poll_s: number | null;
  reachable: boolean;
  error?: string;
  node?: { name: string; role: string; site: string | null; version: string };
  running?: { project: string; hash: string | null } | null;
}

/** One output of a runtime, as last handled (`OutputStatus` in `crate::runtimes`). */
export interface RuntimeOutput {
  tag: string;
  variable: string;
  /** What the tag is written whenever the program is not running. Set in the project; no default. */
  safe: unknown;
  /** What the device last confirmed, written by this runtime; `null` when nothing was confirmed yet. */
  written: unknown;
  /** Why the last write was not confirmed, when it was not. */
  error: string | null;
}

/** What a runtime instance is doing (`RuntimeStatus` in `crate::runtimes`, ADR-013 §2.4). */
export interface RuntimeStatus {
  id: string;
  /**
   * The project it was started for: `null` when the core does not know it; absent from a core
   * older than the field.
   */
  project?: string | null;
  /** The runtime module that runs it: a module's `provides`. */
  module: string;
  program: string;
  version: string;
  /** The smallest interval of its cyclic tasks; `null` when it has no cyclic task. */
  interval_ms: number | null;
  /** `run`, `stop`, `fault`, or `unreachable` when its module does not answer. As reported. */
  mode: string;
  /** Why it is in `fault`, or why it is `unreachable`. */
  reason: string | null;
  /** Scans completed since the program was last put in RUN. */
  /** `null`: nothing is known (the module does not answer). */
  scans: number | null;
  /** `null` while nothing is known, and until a scan has run. */
  last_scan_us: number | null;
  max_scan_us: number | null;
  overruns: number | null;
  /** Whether every output is confirmed at its safe value. Meaningful while not in `run`. */
  outputs_safe: boolean;
  outputs: RuntimeOutput[];
  pid: number | null;
  restarts: number;
  /**
   * The variables an engineer holds at a value, as its module last said (ADR-013 §2.5).
   * `null`: nothing is known, because its module does not answer. Absent from a server
   * without forcing.
   */
  forced?: ForcedValue[] | null;
  /**
   * Every tag bound to a forced variable. Empty, not absent, when its module does not answer
   * (`forced` is `null` then). Absent from a server without forcing.
   */
  forced_tags?: string[];
  /**
   * What it says of each of its tasks, in its order (ADR-013 §2.19). Absent for a program alone,
   * and absent too while nothing is known of it (its module does not answer, or no exchange yet).
   */
  tasks?: TaskStatus[];
  /** Its programs and the version of each that runs. Absent when `tasks` is. */
  programs?: Array<{ name: string; version: string }>;
}

/**
 * What a runtime says of one of its tasks (`TaskState` in crates/mythos-module/src/protocol.rs).
 * A time not measured is absent or `null`, never 0.
 */
export interface TaskStatus {
  name: string;
  /**
   * `{type:"cycle", min_cycle_ms}`, `{type:"cyclic", interval_ms, phase_ms}`, `{type:"startup"}`
   * or `{type:"event", tag}`; a kind this page does not know is shown UNKNOWN.
   */
  kind: unknown;
  /** 0 is the highest, 31 the lowest. */
  priority: number;
  /** Its PROGRAMs, in the order they run. */
  programs: string[];
  /** The watchdog's limit in force, in ms: the one set, or the default. */
  watchdog_ms: number;
  /** Runs ended since the runtime was last put in RUN. */
  runs: number;
  /** Runs not made because the task was due or triggered again before its last run ended. */
  overruns: number;
  /** Times a task of higher priority began while this one ran. */
  preemptions: number;
  /** Start to end of its last run, preemptions included. */
  last_run_us?: number | null;
  longest_run_us?: number | null;
  /** How long before the controller's report its last run ended. */
  run_age_us?: number | null;
}

/** A variable an engineer forces, and the value it is held at. */
export interface ForcedValue {
  variable: string;
  value: unknown;
}

/** A runtime module that could run a program, and the target profile it declares (ADR-013 §2.2). */
export interface RuntimeModule {
  id: string;
  provides: string;
  name: string;
  version: string;
  /** Module-defined data; `null` when the module declares none. */
  profile: unknown;
}

/** What `GET /api/v1/runtimes` answers. */
export interface RuntimeList {
  runtimes: RuntimeStatus[];
  modules: RuntimeModule[];
  /** Why the active project's runtimes are not as configured, when they are not. */
  problem: string | null;
}

/** Isolated controller-side trials, keyed by project and compiler profile. */
export type EmbeddedTarget = 'rp2040' | 'esp32';
export interface SignedProgram {
  key_id: string;
  message_b64: string;
  signature_b64: string;
}
export interface EmbeddedSlot {
  bank: 'A' | 'B';
  revision: number;
  verified: boolean;
  error?: string;
  key_id?: string;
  program?: string;
  version?: string;
  budget?: number;
}
export interface EmbeddedStatus {
  mode: 'host_trial';
  target: EmbeddedTarget;
  target_profile: number;
  highest_revision: number;
  limits: { memory: number; code: number; stack: number; calls: number; budget: number };
  active: EmbeddedSlot | null;
  other: (EmbeddedSlot & { phase: 'staged' | 'trial' | 'previous' }) | null;
  result?: { outcome: string; instructions?: number; reason?: string };
}
export type EmbeddedAction =
  | { operation: 'stage'; artifact: SignedProgram }
  | { operation: 'activate' | 'boot' | 'rollback' | 'discard'; revision: number };

const embeddedPath = (project: string, target: EmbeddedTarget) =>
  `/api/v1/projects/${encodeURIComponent(project)}/embedded/${target}`;

/** Public runtime artifact trust state. Private producer keys are never returned. */
export interface ArtifactKey {
  key_id: string;
  public_key_b64: string;
  revoked: boolean;
}

export interface ArtifactSecurity {
  version: number;
  require_signatures: boolean;
  keys: ArtifactKey[];
}

export interface GeneratedArtifactKey {
  security: ArtifactSecurity;
  operation: 'generate_key';
  key_id: string;
  private_key_pkcs8_b64: string;
  warning: string;
}

/** What `POST /api/v1/runtimes/<id>/run` and `/stop` answer. */
export interface RuntimeCommandAnswer {
  id: string;
  asked: string;
  note: string;
}

export type NodeRole = 'workstation' | 'edge' | 'server';
export const NODE_ROLES: readonly NodeRole[] = ['workstation', 'edge', 'server'];

/** This installation as a node (ADR-012 §2.1). */
export interface NodeInfo {
  /** Never changes: what pairing and plant projects refer to. */
  id: string;
  name: string;
  role: NodeRole;
  site: string;
  version: string;
  module_protocol: number;
  /** Where this run of the server listens; `null` when it did not say. */
  listening: string | null;
  /** Where the role (or MYTHOS_BIND) says to listen. */
  listen_address: string | null;
  /** The role's listening address differs from this run's: it applies after a restart. */
  restart_required: boolean;
  /** Whether it reads field devices, and whether that is the role's default. */
  field_io: NodeSetting;
  /** Whether it announces itself on the network, and whether that is the role's default. */
  announce: NodeSetting;
  /** Why field I/O is off, when it is. */
  field_io_off: string | null;
  /** Plain HTTP answered on the network too, not only on this computer. */
  http_on_network: boolean;
  /** Where HTTPS is answered, and this node's certificate (ADR-012 §2.3). */
  https: {
    listening: string | null;
    listen_address: string | null;
    fingerprint: string | null;
    fingerprint_spoken: string | null;
  };
}

export interface NodeSetting {
  on: boolean;
  from_role: boolean;
}

/** A node setting to send: `null` gives it back to the role. */
export type NodeSettingChange = boolean | null;

/** A profile the Deployment Center may install on a target. */
export interface DeploymentProfile {
  id: string;
  title: string;
  description: string;
  kind: string;
  /** `ready` means the release knows its components. `planned` is explicit and not installable. */
  support: 'ready' | 'planned' | (string & {});
  components: string[];
  targets: string[];
}

export interface DeploymentCatalog {
  profiles: DeploymentProfile[];
  installer?: {
    one_line: boolean;
    command: string;
    profile_flag: string;
    source: string;
  };
}

export interface NetworkCandidate {
  id: string;
  name: string;
  role: string;
  version: string;
  addresses: string[];
  https_port: number | null;
  fingerprint: string | null;
  last_heard_ms: number;
}

export interface ManagedRuntime {
  profile: string;
  version?: string;
  previous?: string | null;
  pid?: number | null;
  state: 'running' | 'stopped' | 'unhealthy' | 'failed' | 'unknown';
  problem?: string | null;
  endpoint?: { id: string; fingerprint: string; http_port: number; https_port: number } | null;
}

export type RuntimeAction = 'start' | 'stop' | 'restart' | 'rollback' | 'uninstall';
export interface RuntimeAnswer {
  target: string;
  profile: string;
  action: RuntimeAction;
  runtime: ManagedRuntime | null;
  setup_code?: string | null;
}

/** The target and capabilities discovered by the deployment service. */
export interface DeploymentDiscovery {
  /** Current target inventory. Older controllers may omit this and return `node` instead. */
  target?: {
    id: string;
    name: string;
    role: string;
    version: string | null;
    platform: string | null;
    architecture: string | null;
    reachable: boolean;
  } | null;
  node: NodeInfo | null;
  modules: ModuleRow[];
  drivers: string[];
  connections: unknown[];
  io: unknown;
  profiles: DeploymentProfile[];
  runtimes?: Array<{ id: string; name: string; version: string | null; state: string }>;
  connectors?: Array<{ id: string; name: string; version: string | null; state: string; protocol: string | null }>;
  capabilities?: string[];
  peers?: PairedNode[];
  managed?: ManagedRuntime[];
  can_manage?: boolean;
  problem?: string | null;
  discovery: {
    nodes?: NetworkCandidate[];
    local: boolean;
    network: string;
    protocol: string;
    reason: string | null;
  };
}

export interface DeploymentInstallRequest {
  profile: string;
  target: string;
  source: string;
  sha256?: string;
}

export interface DeploymentInstallResult {
  profile: string;
  target: string | null;
  target_triple?: string | null;
  status: 'installed' | 'unsupported' | 'refused' | 'unavailable';
  version?: string | null;
  directory?: string | null;
  current?: boolean;
  restart_required?: boolean;
  module_activation?: { status: string; activated?: string[]; module_uis?: string[]; error?: string };
  message?: string;
  error?: string;
  support?: string;
}

export interface UpdateStatus {
  running: { version: string; installed_version: string | null; target: string };
  /** `null` when the server runs from no installation it can update. */
  installation: {
    home: string;
    current_version: string | null;
    previous_version: string | null;
    installed: string[];
    channel: ReleaseChannel;
    pinned_version: string | null;
    feed: string;
  } | null;
  /** Why there is no installation, when there is none. */
  note: string | null;
}

export interface PublishedRelease {
  version: string;
  tag: string;
  channel: ReleaseChannel;
  name: string | null;
  /** Release notes, as published (Markdown). */
  notes: string | null;
  published_at: string | null;
  url: string | null;
  /** Whether it publishes a bundle for the platform the server runs on. */
  has_bundle: boolean;
  installed: boolean;
  current: boolean;
}

export interface ReleaseList {
  feed: string;
  fetched_unix_s: number;
  /** What the followed channel, or the pin, would install. */
  target_version: string | null;
  releases: PublishedRelease[];
}

export interface Installed {
  version: string;
  reported: string | null;
  restart_required: boolean;
  status: UpdateStatus;
}

let onUnauthorized: ((requestEpoch: number) => void) | null = null;
let authEpoch = 0;

/** Start a new authentication epoch so delayed responses from an older session cannot sign it out. */
export function advanceAuthEpoch(): number {
  authEpoch += 1;
  return authEpoch;
}

/** Called whenever the server answers 401 to a request: the session has ended. */
export function whenUnauthorized(handler: ((requestEpoch: number) => void) | null) {
  onUnauthorized = handler;
}

/** `fetch`, reporting an unanswered request as an `ApiError` and a 401 to `whenUnauthorized`. */
async function call(path: string, init?: RequestInit): Promise<Response> {
  const requestEpoch = authEpoch;
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (cause) {
    throw new ApiError(
      `The controller did not answer (${cause instanceof Error ? cause.message : 'network error'})`,
      null
    );
  }
  if (response.status === 401 && !path.startsWith('/api/v1/auth/')) onUnauthorized?.(requestEpoch);
  if (response.ok && init?.method && init.method !== 'GET' && path.startsWith('/api/v1/projects/')) {
    window.dispatchEvent(new Event('mythos-project-write'));
  }
  return response;
}

/** `?project_id=<project>` naming the project a runtime command is for; nothing when none is named. */
const projectQuery = (project: string | null) => (project === null ? '' : `?project_id=${encodeURIComponent(project)}`);

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await call(path, init);
  if (!response.ok) {
    let reason: string | null = null;
    try {
      const body: unknown = await response.json();
      if (body && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        const text = record.error ?? record.message;
        if (typeof text === 'string') reason = text;
      }
    } catch {
      // The body was not JSON; the status line is all there is to report.
    }
    throw refused(response, reason);
  }

  return (await response.json()) as T;
}

/**
 * A request on behalf of a module's UI: `request`, except that an empty body (204, or a module
 * that answers nothing) resolves to `null` rather than failing to parse.
 */
export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await call(path, init);
  if (!response.ok) {
    let reason: string | null = null;
    // Kept whole for the module UI: its own module's refusal says more than `error`.
    let refusal: unknown = null;
    try {
      const body: unknown = await response.json();
      refusal = body;
      if (body && typeof body === 'object') {
        const text = (body as Record<string, unknown>).error;
        if (typeof text === 'string') reason = text;
      }
    } catch {
      // The body was not JSON; the status line is all there is to report.
    }
    throw refused(response, reason, refusal);
  }
  // An answer that cannot be read, or is not JSON (a proxy's page), is thrown as an `ApiError`
  // like a refusal, with its status: a module UI is promised an `ApiRefusal` for anything thrown.
  let text: string;
  try {
    text = await response.text();
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    throw new ApiError(`${response.status} ${response.statusText}: the answer could not be read (${why})`, response.status);
  }
  if (text === '') return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(`${response.status} ${response.statusText}: the answer is not JSON`, response.status);
  }
}

/** A request whose success carries no body. Throws exactly as `request` does. */
async function send(path: string, init: RequestInit): Promise<void> {
  const response = await call(path, init);
  if (response.ok) return;
  let reason: string | null = null;
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object') {
      const text = (body as Record<string, unknown>).error;
      if (typeof text === 'string') reason = text;
    }
  } catch {
    // The body was not JSON; the status line is all there is to report.
  }
  throw refused(response, reason);
}

/** A refusal: its status line, followed by the controller's words when it gave any. */
function refused(response: Response, reason: string | null, body: unknown = null): ApiError {
  const words = reason === null ? '' : `: ${reason}`;
  return new ApiError(`${response.status} ${response.statusText}${words}`, response.status, body, reason);
}

function json(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export const api = {
  recovery: <T>(body: Record<string, unknown>) => request<T>('/api/v1/recovery', json('POST', body)),
  versionInfo: <T>(project: string, path?: string) => {
    const query = new URLSearchParams({ project });
    if (path) query.set('path', path);
    return request<T>('/api/v1/vcs?' + query);
  },
  vcs: <T>(body: Record<string, unknown>) => request<T>('/api/v1/vcs', json('POST', body)),
  recoveryGit: <T>(body: Record<string, unknown>) => request<T>('/api/v1/recovery/git', json('POST', body)),
  listProjectIds: () => request<string[]>('/api/v1/projects'),
  getProject: (id: string) => request<ProjectConfig>(`/api/v1/projects/${encodeURIComponent(id)}`),
  createProject: (project: Pick<ProjectConfig, 'id' | 'name' | 'description' | 'author'>) =>
    request<ProjectConfig>('/api/v1/projects', json('POST', project)),
  activateProject: (id: string) =>
    request<{ status: string; project_id: string }>(
      `/api/v1/projects/${encodeURIComponent(id)}/activate`,
      { method: 'POST' }
    ),
  getActiveProjectId: async () =>
    (await request<{ project_id: string | null }>('/api/v1/projects/active')).project_id,
  getIoStatus: () => request<IoStatus>('/api/v1/io/status'),
  listDrivers: () => request<string[]>('/api/v1/io/drivers'),
  listModules: () => request<ModuleList>('/api/v1/modules'),
  getDeploymentProfiles: () => request<DeploymentCatalog>('/api/v1/deployment/profiles'),
  getDeploymentDiscovery: () => request<DeploymentDiscovery>('/api/v1/deployment/discovery'),
  pairedDeployment: (target: string) =>
    request<DeploymentDiscovery>('/api/v1/deployment/peer', json('POST', { action: 'status', target })),
  manageRuntime: (target: string, profile: string, action: RuntimeAction, remote: boolean) =>
    request<RuntimeAnswer>(remote ? '/api/v1/deployment/peer' : '/api/v1/deployment/runtime',
      json('POST', { target, profile, action })),
  installDeploymentProfile: (input: DeploymentInstallRequest, remote = false) =>
    request<DeploymentInstallResult>(remote ? '/api/v1/deployment/peer' : '/api/v1/deployment/install',
      json('POST', remote ? { ...input, action: 'install' } : input)),
  rescanModules: () => request<unknown>('/api/v1/modules/rescan', { method: 'POST' }),
  setModuleEnabled: (id: string, enabled: boolean) =>
    request<{ modules: ModuleRow[] }>(
      `/api/v1/modules/${encodeURIComponent(id)}/enabled`,
      json('PUT', { enabled })
    ),
  /** Install a module package: the file itself is the request body. */
  installModule: (pkg: Blob) =>
    request<{ installed: string; version: string; enabled: boolean }>('/api/v1/modules/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: pkg,
    }),
  installModuleFromUrl: (url: string, sha256: string) =>
    request<{ installed: string; version: string; enabled: boolean }>(
      '/api/v1/modules/install-url',
      json('POST', { url, sha256 })
    ),
  removeModule: (id: string) =>
    request<{ removed: string }>(`/api/v1/modules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** A project's runtimes configuration (`runtimes.json`); `null` when it has none. */
  getRuntimesConfig: async (projectId: string) =>
    (
      await request<{
        config: {
          instances?: Array<{
            id: string;
            program?: { published?: Array<{ variable: string; tag: string }> };
            /** A runtime of several programs (ADR-013 §2.19): each program as `program` is. */
            programs?: Array<{ published?: Array<{ variable: string; tag: string }> }>;
          }>;
        } | null;
      }>(`/api/v1/projects/${encodeURIComponent(projectId)}/runtimes`)
    ).config,
  getIoConfig: async (projectId: string) =>
    (await request<{ config: IoConfig | null }>(`/api/v1/projects/${encodeURIComponent(projectId)}/io`))
      .config,
  /**
   * Save a project's I/O configuration. Resolves with whether the controller applied it; throws
   * `ConfigRejected` when the server refused it, with the problems it named.
   */
  saveIoConfig: async (projectId: string, config: IoConfig): Promise<{ applied: boolean }> => {
    const path = `/api/v1/projects/${encodeURIComponent(projectId)}/io`;
    const response = await call(path, json('PUT', config));
    const body: unknown = await response.json().catch(() => null);
    const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    if (response.ok) return { applied: record.applied === true };

    const message =
      typeof record.error === 'string' ? record.error : `${response.status} ${response.statusText}`;
    if (Array.isArray(record.problems)) {
      throw new ConfigRejected(message, record.problems as ConfigProblem[]);
    }
    throw new ApiError(message, response.status, null, typeof record.error === 'string' ? record.error : null);
  },
  listTags: () => request<TagMetadata[]>('/api/v1/tags'),
  listAlarms: (signal?: AbortSignal) => request<AlarmSnapshot[]>('/api/v1/alarms', { signal }),
  listAlarmEvents: () => request<AlarmEventRecord[]>('/api/v1/alarm-events'),
  alarmRuntimeStatus: (signal?: AbortSignal) => request<AlarmRuntimeStatus>('/api/v1/alarm-runtime/status', { signal }),
  listAuditRecords: (limit = 200) => request<AuditRecord[]>(`/api/v1/system/audit?limit=${encodeURIComponent(String(limit))}`),
  rotateAudit: (reason: string, expectedHash: string) =>
    request<{ archive: string }>('/api/v1/system/audit/rotate',
      json('POST', { reason, expected_hash: expectedHash })),
  queryHistory: (params: { uri?: string; fromNs?: number; toNs?: number; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.uri) query.set('uri', params.uri);
    if (params.fromNs !== undefined) query.set('from_ns', String(params.fromNs));
    if (params.toNs !== undefined) query.set('to_ns', String(params.toNs));
    query.set('limit', String(params.limit ?? 300));
    return request<HistorianSample[]>(`/api/v1/history?${query.toString()}`);
  },
  historyStatus: () => request<HistorianStatus>('/api/v1/history/status'),
  acknowledgeAlarm: (id: string) =>
    request<AlarmSnapshot>(`/api/v1/alarms/${encodeURIComponent(id)}/acknowledge`, {
      method: 'POST',
    }),

  // Updates
  getNode: () => request<NodeInfo>('/api/v1/node'),
  getPlant: (projectId: string) =>
    request<{ implicit: boolean; devices: PlantDevice[]; problems?: string[] }>(`/api/v1/projects/${encodeURIComponent(projectId)}/plant`),
  setPlantDevice: (projectId: string, deviceId: string, name: string, node: string | null) =>
    request<PlantDevice>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/plant/devices/${encodeURIComponent(deviceId)}`,
      json('PUT', { name, node })
    ),
  getSymbols: (project: string) => request<{ project: string; symbols: ProjectSymbol[] }>(`/api/v1/projects/${encodeURIComponent(project)}/symbols`),
  editSymbol: (project: string, edit: SymbolEdit) =>
    request<{ project: string; saved: boolean }>(`/api/v1/projects/${encodeURIComponent(project)}/symbols`, json('PUT', edit)),
  getGlobalTags: () => request<GlobalTags>('/api/v1/global-tags'),
  getTagExports: (project: string) => request<ExportRules>(`/api/v1/projects/${encodeURIComponent(project)}/tag-exports`),
  setTagExport: (project: string, uri: string, rule: ExportRule | null) =>
    request<ExportRules>(`/api/v1/projects/${encodeURIComponent(project)}/tag-exports`,
      json('PUT', { uri, ...(rule ?? { access: 'off' }) })),
  connectRuntimes: (project: string, logic: string, hmi: string) =>
    request<{ logic: string; hmi: string; existing: boolean }>(`/api/v1/projects/${encodeURIComponent(project)}/plant/connect`,
      json('POST', { logic, hmi, confirm: true })),
  getRemoteLinks: () => request<{ devices: RemoteLink[]; note?: string }>('/api/v1/remote'),
  compareDevice: (projectId: string, deviceId: string) =>
    request<DeviceComparison>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/plant/devices/${encodeURIComponent(deviceId)}/compare`
    ),
  /**
   * Download one device. The controller answers 200 only for `done`; a device refused,
   * unreachable or installed and not running is answered 502 with the same report, which is
   * returned here as a report (never as `done`), so the page can say what its node said.
   * Anything else that fails is thrown.
   */
  downloadDevice: async (projectId: string, deviceId: string): Promise<DeviceDownload> => {
    try {
      const answer = await apiRequest<unknown>(
        `/api/v1/projects/${encodeURIComponent(projectId)}/plant/devices/${encodeURIComponent(deviceId)}/download`,
        json('POST', { confirm: true })
      );
      const report = downloadReport(answer);
      if (!report) throw new ApiError('the controller answered the download with no report of the device', 200);
      return report;
    } catch (cause) {
      const report = cause instanceof ApiError && cause.status === 502 ? downloadReport(cause.body) : null;
      // A 502 never carries a success: one saying `done` is not taken for a report.
      if (report && report.state === 'done') {
        throw new ApiError('502: the controller answered a failure whose report says done, so nothing is known of the download', 502);
      }
      if (report) return report;
      throw cause;
    }
  },
  downloadPlant: (projectId: string, devices: PlantDevice[]) =>
    request<{ complete: boolean; devices: DeviceDownload[] }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/plant/download`,
      json('POST', {
        confirm: true,
        expected_devices: devices.map(({ id, name, project, node }) => ({ id, name, project, node: node?.id ?? null })),
      })
    ),
  makePairingCode: (role: Role) =>
    request<{ code: string; expires_unix_s: number; granted: Role }>('/api/v1/pairing/code', json('POST', { role })),
  listPairings: () => request<{ peers: PairedNode[] }>('/api/v1/pairings'),
  pairWith: (address: string, fingerprint: string, code: string, grant: Role, callHome = false) =>
    request<{ peer: PairedNode; granted_there: Role }>(
      '/api/v1/pairings',
      json('POST', { address, fingerprint, code, grant, call_home: callHome })
    ),
  setCallHome: (id: string, callHome: boolean) =>
    request<{ peer: PairedNode }>(`/api/v1/pairings/${encodeURIComponent(id)}`, json('PUT', { call_home: callHome })),
  getFleet: () => request<{ nodes: FleetMember[]; note?: string }>('/api/v1/fleet'),
  /**
   * Every runtime of this node and the runtime modules that could run one. An answer that is not
   * that (a server without the route answering something else) is a failed read, never an empty
   * list: "no runtime is loaded" is a statement only the controller can make.
   */
  listRuntimes: async (signal?: AbortSignal): Promise<RuntimeList> => {
    const body = await request<Partial<RuntimeList> | null>('/api/v1/runtimes', { signal });
    const records = (list: unknown): list is object[] =>
      Array.isArray(list) && list.every((entry) => typeof entry === 'object' && entry !== null && !Array.isArray(entry));
    if (!body || !records(body.runtimes) || !records(body.modules)) {
      throw new ApiError('The controller answered, but not with a list of runtimes', null);
    }
    return body as RuntimeList;
  },
  embeddedStatus: (project: string, target: EmbeddedTarget) =>
    request<EmbeddedStatus>(embeddedPath(project, target)),
  embeddedPrograms: (project: string) =>
    request<{ programs: { name: string }[] }>(`/api/v1/projects/${encodeURIComponent(project)}/logic/programs`),
  prepareEmbedded: (project: string, target: EmbeddedTarget, program: string, revision: number, budget: number) =>
    request<{ message_b64: string; name: string; version: string }>(
      embeddedPath(project, target), json('POST', { operation: 'prepare', program, revision, budget })
    ),
  embeddedAction: (project: string, target: EmbeddedTarget, action: EmbeddedAction) =>
    request<EmbeddedStatus>(embeddedPath(project, target), json('POST', action)),
  getArtifactSecurity: () => request<ArtifactSecurity>('/api/v1/system/artifact-security'),
  editArtifactSecurity: (change:
    | { operation: 'add_key'; key_id: string; public_key_b64: string }
    | { operation: 'generate_key'; key_id: string }
    | { operation: 'revoke_key'; key_id: string; revoked: boolean }
    | { operation: 'remove_key'; key_id: string }
    | { operation: 'set_policy'; require_signatures: boolean }
  ) => request<{ security: ArtifactSecurity; operation: string; key_id?: string; private_key_pkcs8_b64?: string; warning?: string }>(
    '/api/v1/system/artifact-security', json('POST', change)
  ),
  signProjectRuntimes: (projectId: string, body: {
    key_id: string;
    private_key_pkcs8_b64: string;
    artifact_revision: number;
    revision?: string;
    start?: 'cold';
    load?: string;
  }) => request<{ config: unknown; revision: string; applied: boolean; changes?: unknown; why_not_applied?: string }>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/runtimes/sign`, json('POST', body)
  ),
  // A command names `project` (`?project_id=`) when it is given: the core then carries it out only
  // for a runtime started for that project, and refuses it (409, its words) otherwise. Without
  // it, the command acts on whatever the runtime runs.
  /** Put a loaded program in RUN (engineer). From STOP or FAULT that is a warm restart: RETAIN variables keep their values. */
  runRuntime: (id: string, project: string | null = null) =>
    request<RuntimeCommandAnswer>(`/api/v1/runtimes/${encodeURIComponent(id)}/run${projectQuery(project)}`, { method: 'POST' }),
  /** Restart with the initial values of every variable, including RETAIN. */
  coldStartRuntime: (id: string, project: string) =>
    request<RuntimeCommandAnswer>(`/api/v1/runtimes/${encodeURIComponent(id)}/cold-start${projectQuery(project)}`, { method: 'POST' }),
  /** Put a program in STOP (engineer): its outputs are written their safe values. */
  stopRuntime: (id: string, project: string | null = null) =>
    request<RuntimeCommandAnswer>(`/api/v1/runtimes/${encodeURIComponent(id)}/stop${projectQuery(project)}`, { method: 'POST' }),
  /** Release every forced variable of a program (engineer). */
  releaseRuntimeForces: (id: string, project: string | null = null) =>
    request<{ id: string; state: unknown }>(
      `/api/v1/runtimes/${encodeURIComponent(id)}/release${projectQuery(project)}`,
      json('POST', {})
    ),
  pairedNodeStatus: (id: string) =>
    request<{ reachable: boolean; node?: { name: string; role: string; version: string }; error?: string }>(
      `/api/v1/pairings/${encodeURIComponent(id)}/status`
    ),
  unpair: (id: string) =>
    request<{ removed: string; told: boolean; told_error: string | null }>(
      `/api/v1/pairings/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
  updateNode: (
    change: Partial<Pick<NodeInfo, 'name' | 'site' | 'role'>> & {
      field_io?: NodeSettingChange;
      announce?: NodeSettingChange;
      http_on_network?: boolean;
    }
  ) =>
    request<NodeInfo>('/api/v1/node', json('PUT', change)),
  getUpdates: () => request<UpdateStatus>('/api/v1/updates'),
  listReleases: (refresh = false) =>
    request<ReleaseList>(`/api/v1/updates/releases${refresh ? '?refresh=true' : ''}`),
  setFollow: (channel: ReleaseChannel, pinnedVersion: string | null) =>
    request<UpdateStatus>('/api/v1/updates/follow', json('PUT', { channel, pinned_version: pinnedVersion })),
  installUpdate: (version?: string) =>
    request<Installed>('/api/v1/updates/install', json('POST', version ? { version } : {})),
  rollbackUpdate: () => request<Installed>('/api/v1/updates/rollback', { method: 'POST' }),

  // Accounts
  authStatus: () => request<AuthStatus>('/api/v1/auth/status'),
  setUp: (setupCode: string, username: string, displayName: string, password: string) =>
    request<Identity>(
      '/api/v1/auth/setup',
      json('POST', { setup_code: setupCode, username, display_name: displayName, password })
    ),
  /** Sign in; with `atLeast`, only an account of that role or higher (403 for a lower one). */
  signIn: (username: string, password: string, atLeast?: Role) =>
    request<Identity>(
      '/api/v1/auth/login',
      json('POST', atLeast ? { username, password, at_least: atLeast } : { username, password })
    ),
  signOut: () => send('/api/v1/auth/logout', { method: 'POST' }),
  /** Lock this browser session to the operator runtime: it acts as an operator at most. */
  lockSession: () => request<Identity>('/api/v1/auth/lock', { method: 'POST' }),
  changePassword: (currentPassword: string, newPassword: string) =>
    send(
      '/api/v1/auth/me/password',
      json('PUT', { current_password: currentPassword, new_password: newPassword })
    ),
  listTokens: () => request<AccessToken[]>('/api/v1/auth/me/tokens'),
  createToken: (name: string) =>
    request<{ token: AccessToken; secret: string }>('/api/v1/auth/me/tokens', json('POST', { name })),
  revokeToken: (id: string) =>
    send(`/api/v1/auth/me/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listUsers: () => request<{ users: UserAccount[]; roles: Role[] }>('/api/v1/users'),
  createUser: (user: { username: string; display_name: string; role: Role; password: string }) =>
    request<UserAccount>('/api/v1/users', json('POST', user)),
  updateUser: (
    username: string,
    change: { display_name?: string; role?: Role; disabled?: boolean; password?: string }
  ) => request<UserAccount>(`/api/v1/users/${encodeURIComponent(username)}`, json('PUT', change)),
  deleteUser: (username: string) =>
    send(`/api/v1/users/${encodeURIComponent(username)}`, { method: 'DELETE' }),
};

/** Whether `role` may do what `needed` may. */
export function hasRole(role: Role | undefined, needed: Role): boolean {
  return role !== undefined && ROLES.indexOf(role) >= ROLES.indexOf(needed);
}

/** The server-sent event stream of tag values. */
export const TELEMETRY_STREAM_ENDPOINT = '/api/v1/telemetry/stream';
/** The event name carrying one telemetry batch. */
export const TAG_UPDATE_EVENT = 'tag_update';
