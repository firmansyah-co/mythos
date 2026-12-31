import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { LockOpen, Play, RotateCcw, Square } from 'lucide-react';
import {
  api,
  hasRole,
  type RuntimeCommandAnswer,
  type RuntimeList,
  type RuntimeModule,
  type RuntimeOutput,
  type RuntimeStatus,
  type TaskStatus,
} from '../../api/client';
import { useSession } from '../../data/session';
import { useConfirmDialog } from '../ConfirmDialog';
import { describeError } from './format';

/** How often the list is read while the page is shown. */
export const RUNTIMES_EVERY_MS = 1000;
/**
 * An answer older than this is not the current state, whatever the reason no newer one came: a
 * read that failed, or one that was never answered.
 */
export const RUNTIMES_STALE_AFTER_MS = 3000;
/** A read not answered for this long is given up, so that the next one can be made. */
export const RUNTIMES_READ_GIVEN_UP_AFTER_MS = 5000;

// What stands where the controller sent no value. Never a number, a name or a mode of our own.
const UNKNOWN = 'UNKNOWN';
const NOT_MEASURED = 'NOT MEASURED';

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** A value as the controller sent it. Only called with a value that was sent. */
function shown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.length === 0 ? 'none' : value.map(shown).join(', ');
  return JSON.stringify(value);
}

const sent = (value: unknown) => value !== null && value !== undefined;

function Missing({ word = UNKNOWN, testId }: { word?: string; testId?: string }) {
  return (
    <span className="muted settings__whole" data-missing="true" data-testid={testId}>
      {word}
    </span>
  );
}

/** A name the controller sent, or UNKNOWN. */
function Name({ value, testId, mono = false }: { value: unknown; testId: string; mono?: boolean }) {
  if (!isText(value)) return <Missing testId={testId} />;
  return (
    <span className={mono ? 'mono' : undefined} data-testid={testId}>
      {value}
    </span>
  );
}

/** The badge class of a mode. A mode this page does not know is never shown as a healthy one. */
function modeClass(mode: unknown): string {
  if (mode === 'run') return 'badge--good';
  if (mode === 'stop') return 'badge--neutral';
  if (mode === 'fault' || mode === 'unreachable') return 'badge--bad';
  return 'badge--warn';
}

/** The mode exactly as reported, and why, when the controller said why. */
function Mode({ runtime, stale }: { runtime: RuntimeStatus; stale: boolean }) {
  const mode: unknown = runtime.mode;
  const reason: unknown = runtime.reason;
  return (
    <>
      {/* A colour says what a runtime is doing now. A last known state makes no such claim. */}
      <span
        className={`badge ${stale ? 'badge--neutral' : modeClass(mode)}`}
        data-testid="runtime-mode"
        data-mode={isText(mode) ? mode : 'unknown'}
      >
        {isText(mode) ? mode : UNKNOWN}
      </span>
      {isText(reason) ? (
        <div className="settings__said" data-testid="runtime-reason">
          {reason}
        </div>
      ) : (
        // A program that runs needs no reason, and a stop need not have one: the controller gave
        // none, and that is what is said. A fault, a module that does not answer, or a mode this
        // page does not know has a cause, and it is not known here.
        mode !== 'run' && (
          <div className="muted" data-testid="runtime-reason" data-missing="true">
            {mode === 'stop' ? 'no reason given' : `reason ${UNKNOWN}`}
          </div>
        )
      )}
    </>
  );
}

/**
 * The scan figures. The controller sends zeros when it holds no state of the program (its module
 * does not answer, or no exchange happened yet), so a figure is shown only when it was measured:
 * nothing while `unreachable`, and no scan time or overrun count before the first scan.
 */
function Scan({ runtime }: { runtime: RuntimeStatus }) {
  const answered = runtime.mode !== 'unreachable';
  const scans: unknown = runtime.scans;
  const scanned = answered && isNumber(scans) && scans > 0;
  // With tasks, the figures are the runtime's own sums over them: runs and overruns added, the
  // longest run of any task (what the module sends at its top level).
  const tasked = hasTasks(runtime);
  const micros = (value: unknown, testId: string) =>
    scanned && isNumber(value) ? (
      <span className="settings__whole" data-testid={testId}>
        <span className="mono">{value}</span> µs
      </span>
    ) : (
      <Missing word={NOT_MEASURED} testId={testId} />
    );
  return (
    <>
      <div>
        {isNumber(runtime.interval_ms) ? (
          <>
            {/* With tasks, interval_ms is the smallest interval of its cyclic tasks, not the rate of
                the whole runtime. */}
            {tasked ? 'shortest interval' : 'every'}{' '}
            <span className="settings__whole" data-testid="runtime-interval">
              <span className="mono">{runtime.interval_ms}</span> ms
            </span>
          </>
        ) : runtime.interval_ms === null ? (
          // The controller says so: none of its tasks runs at an interval.
          <span data-testid="runtime-interval">no cyclic task</span>
        ) : (
          <>
            every <Missing testId="runtime-interval" />
          </>
        )}
      </div>
      {!tasked && (!answered || !isNumber(scans)) && (
        // The controller leaves out the tasks of a runtime it knows nothing of now: whether it has
        // any is not known, so this is not "none".
        <div className="muted" data-testid="runtime-tasks-unknown" data-missing="true">
          tasks {UNKNOWN}
        </div>
      )}
      <div className="muted">
        {tasked ? 'all tasks: runs' : 'scans'}{' '}
        {answered && isNumber(scans) ? (
          <span className="mono" data-testid="runtime-scans">
            {scans}
          </span>
        ) : (
          <Missing word={NOT_MEASURED} testId="runtime-scans" />
        )}
        {' · '}overruns{' '}
        {scanned && isNumber(runtime.overruns) ? (
          <span className="mono" data-testid="runtime-overruns">
            {runtime.overruns}
          </span>
        ) : (
          <Missing word={NOT_MEASURED} testId="runtime-overruns" />
        )}
      </div>
      <div className="muted">
        last {micros(runtime.last_scan_us, 'runtime-last-scan')}
        {' · '}
        {tasked ? 'longest' : 'max'} {micros(runtime.max_scan_us, 'runtime-max-scan')}
      </div>
    </>
  );
}

/** Whether the controller sent this runtime's tasks: a runtime it configures with tasks, and knows of now. */
const hasTasks = (runtime: RuntimeStatus): boolean => Array.isArray(runtime.tasks) && runtime.tasks.length > 0;

/** A task's kind in words, from what the runtime sent; a kind this page does not know is UNKNOWN. */
function kindWords(kind: unknown): string | null {
  if (typeof kind !== 'object' || kind === null) return null;
  const k = kind as { type?: unknown; min_cycle_ms?: unknown; interval_ms?: unknown; phase_ms?: unknown; tag?: unknown };
  switch (k.type) {
    case 'cycle':
      return isNumber(k.min_cycle_ms) && k.min_cycle_ms > 0 ? `cycle, at least ${k.min_cycle_ms} ms` : 'cycle';
    case 'cyclic':
      if (!isNumber(k.interval_ms)) return null;
      return `cyclic every ${k.interval_ms} ms${isNumber(k.phase_ms) && k.phase_ms > 0 ? `, phase ${k.phase_ms} ms` : ''}`;
    case 'startup':
      return 'startup';
    case 'event':
      return isText(k.tag) ? `event on ${k.tag}` : null;
    default:
      return null;
  }
}

const OVERRUNS = 'Runs not made because the task was due or triggered again before its last run ended';

/** A count the runtime sent, or UNKNOWN. */
function Count({ value, testId, unit = '', title }: { value: unknown; testId: string; unit?: string; title?: string }) {
  if (!isNumber(value)) return <Missing testId={testId} />;
  return (
    <span className="settings__whole" data-testid={testId} title={title}>
      <span className="mono">{value}</span>
      {unit}
    </span>
  );
}

/** A time the runtime measured, or NOT MEASURED: before a task's first run ended there is none, and it is never 0. */
function Measured({ value, testId, words }: { value: unknown; testId: string; words: (value: number) => string }) {
  if (!isNumber(value)) return <Missing word={NOT_MEASURED} testId={testId} />;
  return (
    <span className="settings__whole" data-testid={testId}>
      {words(value)}
    </span>
  );
}

/**
 * The tasks of a runtime, each as the runtime last said, under its row. A last known reading is
 * marked so here too: no task figure is shown as what the task is doing now.
 */
function Tasks({ runtime, stale, age }: { runtime: RuntimeStatus; stale: boolean; age: string }) {
  const id = isText(runtime.id) ? runtime.id : UNKNOWN;
  const tasks = (runtime.tasks ?? []) as unknown[];
  // The row's own rule for an answer: a runtime whose module did not answer is not doing what
  // its tasks last said, whatever figures came with it.
  const answered = runtime.mode !== 'unreachable';
  const old = stale || !answered;
  return (
    <tr data-testid="runtime-tasks" data-stale={old ? 'true' : 'false'}>
      <td colSpan={6}>
        {old && (
          <span className="tagvalue__flag" data-testid="runtime-tasks-stale">
            {stale ? `LAST KNOWN · ${age} ago` : 'LAST KNOWN'}
          </span>
        )}
        {/* Eleven columns that do not wrap: they scroll sideways here, and never widen the
            runtimes table so that its commands leave the panel. */}
        <div
          className="settings__tasks"
          data-testid="runtime-tasks-scroll"
          role="region"
          aria-label={`Tasks of ${id}, scrolled sideways`}
          tabIndex={0}
        >
          <table className="grid" aria-label={`Tasks of ${id}`}>
            <thead>
              <tr>
                <th>Task</th>
                <th>Kind</th>
                <th>Priority</th>
                <th>Programs</th>
                <th>Runs</th>
                <th title={OVERRUNS}>Overruns</th>
                <th>Preempted</th>
                <th>Last run</th>
                <th>Longest run</th>
                <th>Last ended</th>
                <th>Watchdog</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((entry, index) => {
                const task = (typeof entry === 'object' && entry !== null ? entry : {}) as Partial<Record<keyof TaskStatus, unknown>>;
                const name = isText(task.name) ? task.name : undefined;
                const kind = kindWords(task.kind);
                const programs: unknown = task.programs;
                return (
                  <tr
                    key={`${index}:${name ?? ''}`}
                    data-testid="runtime-task"
                    data-task={name ?? 'unknown'}
                    data-stale={old ? 'true' : 'false'}
                  >
                    <th scope="row">
                      <Name value={task.name} testId="task-name" mono />
                    </th>
                    <td>{kind === null ? <Missing testId="task-kind" /> : <span data-testid="task-kind">{kind}</span>}</td>
                    <td>
                      <Count value={task.priority} testId="task-priority" />
                    </td>
                    <td>
                      {Array.isArray(programs) && programs.every(isText) ? (
                        <span className="mono" data-testid="task-programs">
                          {shown(programs)}
                        </span>
                      ) : (
                        <Missing testId="task-programs" />
                      )}
                    </td>
                    <td>
                      <Count value={task.runs} testId="task-runs" />
                    </td>
                    <td>
                      <Count
                        value={task.overruns}
                        testId="task-overruns"
                        title={OVERRUNS}
                      />
                    </td>
                    <td>
                      <Count value={task.preemptions} testId="task-preemptions" unit=" times" />
                    </td>
                    <td>
                      <Measured value={task.last_run_us} testId="task-last-run" words={(us) => `${us} µs`} />
                    </td>
                    <td>
                      <Measured value={task.longest_run_us} testId="task-longest-run" words={(us) => `${us} µs`} />
                    </td>
                    <td>
                      <Measured
                        value={task.run_age_us}
                        testId="task-run-age"
                        words={(us) => `${us / 1000} ms before the controller's report`}
                      />
                    </td>
                    <td>
                      <Count value={task.watchdog_ms} testId="task-watchdog" unit=" ms" />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </td>
    </tr>
  );
}

/**
 * The variables an engineer holds at a value, as the controller last said. A server that does
 * not say (an older one, or a module that does not answer) leaves it UNKNOWN, never "none".
 */
function Forced({ runtime, stale }: { runtime: RuntimeStatus; stale: boolean }) {
  const forced: unknown = runtime.forced;
  if (!Array.isArray(forced)) {
    return (
      <div className="muted" data-testid="runtime-forced" data-missing="true">
        forced {UNKNOWN}
      </div>
    );
  }
  if (forced.length === 0) {
    return (
      <div className="muted" data-testid="runtime-forced" data-count="0">
        nothing forced
      </div>
    );
  }
  return (
    <div data-testid="runtime-forced" data-count={forced.length}>
      <span
        className={`badge ${stale ? 'badge--neutral' : 'badge--warn'} settings__whole`}
        title="An engineer holds these variables at a value: they are not what the program computes. Stopping the program or loading it again releases every one."
      >
        FORCED {forced.length}
      </span>
      {(forced as unknown[]).map((entry, index) => {
        const f = (typeof entry === 'object' && entry !== null ? entry : {}) as { variable?: unknown; value?: unknown };
        return (
          <div key={index} className="muted" data-testid="runtime-forced-variable">
            <Name value={f.variable} testId="runtime-forced-name" mono /> ={' '}
            {sent(f.value) ? <span className="mono">{shown(f.value)}</span> : <Missing />}
          </div>
        );
      })}
    </div>
  );
}

/** Whether the outputs are at their safe values, as the controller says, and only that. */
function OutputsSafe({ runtime, stale }: { runtime: RuntimeStatus; stale: boolean }) {
  const safe: unknown = runtime.outputs_safe;
  if (typeof safe !== 'boolean') return <Missing testId="runtime-outputs-safe" />;
  if (safe) {
    return (
      <span className="badge badge--neutral settings__whole" data-testid="runtime-outputs-safe" data-safe="true">
        AT SAFE VALUES
      </span>
    );
  }
  // Not at their safe values is what a running program is for. For any other mode it means the
  // device has not confirmed them, which is what an operator must see.
  if (runtime.mode === 'run') {
    return (
      <span className="muted" data-testid="runtime-outputs-safe" data-safe="false">
        written by the program
      </span>
    );
  }
  return (
    <span className={`badge ${stale ? 'badge--neutral' : 'badge--bad'}`} data-testid="runtime-outputs-safe" data-safe="false">
      NOT CONFIRMED SAFE
    </span>
  );
}

function Output({ output }: { output: RuntimeOutput }) {
  return (
    <div data-testid="runtime-output">
      <Name value={output.tag} testId="runtime-output-tag" mono />{' '}
      <span className="muted">
        from <Name value={output.variable} testId="runtime-output-variable" mono />
      </span>
      <div className="muted">
        safe value{' '}
        {sent(output.safe) ? (
          <span className="mono" data-testid="runtime-output-safe">
            {shown(output.safe)}
          </span>
        ) : (
          <Missing testId="runtime-output-safe" />
        )}
        {' · '}last confirmed{' '}
        {sent(output.written) ? (
          <span className="mono" data-testid="runtime-output-written">
            {shown(output.written)}
          </span>
        ) : (
          // Nothing the device confirmed: not the safe value, not zero, not the last request.
          <>
            <span data-testid="runtime-output-written" data-missing="true">
              {UNKNOWN}
            </span>
            {output.written === null && ' (the device has confirmed no write yet)'}
          </>
        )}
      </div>
      {isText(output.error) && (
        <div className="settings__said" data-testid="runtime-output-error">
          <span className="tagvalue__flag">NOT CONFIRMED</span> {output.error}
        </div>
      )}
    </div>
  );
}

function Outputs({ runtime, stale }: { runtime: RuntimeStatus; stale: boolean }) {
  const outputs: unknown = runtime.outputs;
  if (!Array.isArray(outputs)) return <Missing testId="runtime-outputs" />;
  if (outputs.length === 0) {
    return (
      <span className="muted" data-testid="runtime-outputs">
        writes no field tag
      </span>
    );
  }
  return (
    <div data-testid="runtime-outputs">
      <OutputsSafe runtime={runtime} stale={stale} />
      {(outputs as unknown[]).map((output, index) =>
        // An entry that is not an output is not skipped: something is there, and it is not known.
        typeof output === 'object' && output !== null ? (
          <Output key={index} output={output as RuntimeOutput} />
        ) : (
          <div key={index} data-testid="runtime-output">
            <Missing />
          </div>
        )
      )}
    </div>
  );
}

/** A module's profile: data the module defines, shown as it declared it. */
function Profile({ profile }: { profile: unknown }) {
  if (!sent(profile)) {
    return (
      <span data-testid="runtime-module-profile" data-missing="true">
        <span className="muted">{UNKNOWN}</span> <span className="muted">(the module declares no profile)</span>
      </span>
    );
  }
  if (typeof profile !== 'object' || Array.isArray(profile)) {
    return (
      <span className="mono" data-testid="runtime-module-profile">
        {shown(profile)}
      </span>
    );
  }
  return (
    <div data-testid="runtime-module-profile">
      {Object.entries(profile as Record<string, unknown>).map(([key, value]) => (
        <div key={key}>
          <span className="muted mono">{key}</span> <span className="mono">{sent(value) ? shown(value) : UNKNOWN}</span>
        </div>
      ))}
    </div>
  );
}

function Modules({ modules }: { modules: RuntimeModule[] }) {
  return (
    <section className="settings__block" aria-label="Runtime modules">
      <h3>Runtime modules</h3>
      {modules.length === 0 ? (
        <p className="muted" data-testid="runtime-modules-empty">
          No runtime module is installed.
        </p>
      ) : (
        <table className="grid settings__users settings__tall" aria-label="Runtime modules">
          <thead>
            <tr>
              <th>Module</th>
              <th>Runs</th>
              <th>Version</th>
              <th>Profile</th>
            </tr>
          </thead>
          <tbody>
            {modules.map((module, index) => (
              <tr key={isText(module.id) ? module.id : index} data-testid="runtime-module">
                <td>
                  <strong>
                    <Name value={module.name} testId="runtime-module-name" />
                  </strong>
                  <div className="muted">
                    <Name value={module.id} testId="runtime-module-id" mono />
                  </div>
                </td>
                <td>
                  <Name value={module.provides} testId="runtime-module-provides" mono />
                </td>
                <td>
                  <Name value={module.version} testId="runtime-module-version" mono />
                </td>
                <td>
                  <Profile profile={module.profile} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** The last answer of the controller, and when it arrived. */
interface Reading {
  list: RuntimeList;
  atMs: number;
}

const actionLabel = { run: 'Run', stop: 'Stop', release: 'Release', 'cold start': 'Cold start' };
type Verb = keyof typeof actionLabel;

function canColdStart(runtime: RuntimeStatus) {
  return isText(runtime.project) && ['run', 'stop', 'fault'].includes(runtime.mode);
}
type Commanded = { id: string; verb: Verb } & (
  | { answer: RuntimeCommandAnswer }
  | { released: { state?: { forced?: unknown } } }
  | { error: string }
);

/**
 * Every runtime of this node (ADR-013 §2.5): the program each executes, what it is doing, its scan
 * figures and its outputs; run and stop for an engineer; and the runtime modules that could run one.
 *
 * The list is read about once a second. What is shown is the controller's last answer and nothing
 * else: a value it did not send is UNKNOWN or NOT MEASURED, and an answer that is no longer fresh
 * (the read failed, or was never answered) is marked as the last known state with its age.
 */
export function RuntimesSettings() {
  const user = useSession((state) => state.user);
  // Without accounts (a server built without them) everything is open. The controller enforces
  // the same on its routes; this only saves a refused request.
  const mayCommand = !user || hasRole(user.role, 'engineer');

  const [reading, setReading] = useState<Reading | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [asking, setAsking] = useState<{ id: string; verb: Verb } | null>(null);
  const [commanded, setCommanded] = useState<Commanded | null>(null);

  const { ask, dialog } = useConfirmDialog();
  const latest = useRef<Reading | null>(null);
  const alive = useRef(false);
  const pending = useRef<{ controller: AbortController; startedMs: number } | null>(null);
  const issued = useRef(0);
  const applied = useRef(0);
  const commands = useRef(0);

  const read = useCallback(async () => {
    const sequence = ++issued.current;
    const controller = new AbortController();
    pending.current = { controller, startedMs: Date.now() };
    try {
      const list = await api.listRuntimes(controller.signal);
      // An answer that arrives after a later one is not the newer state.
      if (!alive.current || sequence < applied.current) return;
      applied.current = sequence;
      latest.current = { list, atMs: Date.now() };
      setReading(latest.current);
      setReadError(null);
    } catch (cause) {
      if (!alive.current || sequence < applied.current) return;
      applied.current = sequence;
      // The last answer stays, to be shown as the last known state: it is not replaced, and it
      // is not presented as current.
      latest.current = null;
      setReadError(describeError(cause));
    } finally {
      if (pending.current?.controller === controller) pending.current = null;
      if (alive.current) setNowMs(Date.now());
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void read();
    const timer = setInterval(() => {
      const now = Date.now();
      // The clock moves whether or not the controller answers: an answer ages by itself.
      setNowMs(now);
      const waiting = pending.current;
      if (waiting) {
        if (now - waiting.startedMs < RUNTIMES_READ_GIVEN_UP_AFTER_MS) return;
        waiting.controller.abort(
          new Error(`no answer within ${Math.round(RUNTIMES_READ_GIVEN_UP_AFTER_MS / 1000)} s`)
        );
      }
      void read();
    }, RUNTIMES_EVERY_MS);
    return () => {
      alive.current = false;
      clearInterval(timer);
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [read]);

  /**
   * Ask runtime `id` to `verb`. Here a command acts on whatever the node runs: it names `project`
   * only when the controller listed the runtime's project, so the core refuses it (409, its
   * words) if the runtime was replaced by another project's since that read.
   */
  const command = async (id: string, ...action: ['cold start', string] | [Exclude<Verb, 'cold start'>, string | null]) => {
    const [verb, project] = action;
    const sequence = ++commands.current;
    setAsking({ id, verb });
    setCommanded(null);
    let result: Commanded;
    try {
      if (verb === 'cold start') {
        result = { id, verb, answer: await api.coldStartRuntime(id, project) };
      } else if (verb === 'release') {
        result = { id, verb, released: (await api.releaseRuntimeForces(id, project)) as { state?: { forced?: unknown } } };
      } else {
        result = { id, verb, answer: await (verb === 'run' ? api.runRuntime(id, project) : api.stopRuntime(id, project)) };
      }
    } catch (cause) {
      result = { id, verb, error: describeError(cause) };
    }
    if (!alive.current) return;
    // An earlier Run or Cold start must never replace the answer to a later Stop.
    if (sequence === commands.current) {
      setCommanded(result);
      setAsking(null);
    }
    // What the runtime does now is the controller's to say, not the command's.
    await read();
  };

  const coldStart = async (runtime: RuntimeStatus, project: string) => {
    const { id } = runtime;
    if (!await ask({
      title: `Cold start ${id}?`,
      message: `This restarts ${id} in project ${project}, resets all variables including RETAIN and releases all forces. Field outputs may change immediately.`,
      confirmLabel: 'Cold start',
    })) return;
    // The list keeps refreshing while the dialog is open. Review a replacement separately.
    const current = latest.current;
    const target = current?.list.runtimes.find((row) => row.id === id);
    if (!current || Date.now() - current.atMs > RUNTIMES_STALE_AFTER_MS || !target ||
        !canColdStart(target) || target.project !== project || target.version !== runtime.version ||
        target.program !== runtime.program || target.module !== runtime.module) {
      setCommanded({ id, verb: 'cold start', error: 'Runtime changed or unavailable. Review its current state and try again.' });
      return;
    }
    await command(id, 'cold start', project);
  };

  const ageMs = reading ? Math.max(0, nowMs - reading.atMs) : 0;
  const stale = reading !== null && (readError !== null || ageMs > RUNTIMES_STALE_AFTER_MS);
  const age = `${Math.floor(ageMs / 1000)} s`;
  const list = reading?.list ?? null;
  const problem: unknown = list?.problem;

  return (
    <>
      {dialog}
      <div className="settings__heading">
        <h2>Runtimes</h2>
      </div>
      <p className="muted">
        The control programs this node executes, each in a runtime module process. Whenever a program is not running
        (stopped, faulted, its module not answering) the controller writes every output its safe value until the
        device confirms it. This is not a safety system: if the controller itself stops, nothing writes anything.
      </p>
      {!mayCommand && (
        <p className="muted" data-testid="runtimes-who-may">
          Only an engineer or an administrator runs or stops a program, or releases its forced variables.
        </p>
      )}

      {readError !== null && (
        <p className="form__error" role="alert" data-testid="runtimes-read-error">
          The runtimes could not be read: {readError}
        </p>
      )}
      {stale && (
        <p className="form__error" role="alert" data-testid="runtimes-stale">
          What is shown below is the last known state, read {age} ago. It is not what the runtimes are doing now.
        </p>
      )}

      {asking && (
        <p className="muted" data-testid="runtime-command-asking">
          Asked the controller to {asking.verb} <span className="mono">{asking.id}</span>; it has not answered yet.
        </p>
      )}
      {commanded && 'answer' in commanded && (
        <div className="notice" data-testid="runtime-command-answer">
          <p>
            The controller answered for <span className="mono">{isText(commanded.answer?.id) ? commanded.answer.id : commanded.id}</span>
            : asked <strong>{isText(commanded.answer?.asked) ? commanded.answer.asked : UNKNOWN}</strong>
            {isText(commanded.answer?.note) && <>; {commanded.answer.note}</>}
          </p>
        </div>
      )}
      {commanded && 'released' in commanded && (
        <div className="notice" data-testid="runtime-release-answer">
          <p>
            The controller released the forces of <span className="mono">{commanded.id}</span>
            {Array.isArray(commanded.released?.state?.forced)
              ? commanded.released.state.forced.length === 0
                ? '; nothing is forced now.'
                : `; ${commanded.released.state.forced.length} still forced.`
              : `; it did not say what is forced now (${UNKNOWN}).`}
          </p>
        </div>
      )}
      {commanded && 'error' in commanded && (
        <p className="form__error" role="alert" data-testid="runtime-command-error">
          {actionLabel[commanded.verb]} was not taken for <span className="mono">{commanded.id}</span>:{' '}
          {commanded.error}
        </p>
      )}

      {list === null ? (
        readError === null && <p className="muted">Reading the runtimes…</p>
      ) : (
        <div data-testid="runtimes" data-stale={stale ? 'true' : 'false'}>
          {isText(problem) && (
            <div className="notice notice--bad" data-testid="runtimes-problem">
              <p>The runtimes are not as the project configures them: {problem}</p>
            </div>
          )}
          {list.runtimes.length === 0 ? (
            list.modules.length === 0 ? (
              <p className="muted" data-testid="runtimes-no-module">
                {stale ? 'When last read, no runtime was loaded and' : 'No runtime is loaded, and'} no runtime module
                {stale ? ' was' : ' is'} installed, so this node can run no program.
              </p>
            ) : (
              <p className="muted" data-testid="runtimes-empty">
                {stale ? 'When last read, no runtime was loaded.' : 'No runtime is loaded.'} A program can be loaded
                into: <span className="mono">{list.modules.map((m) => (isText(m.provides) ? m.provides : UNKNOWN)).join(', ')}</span>{' '}
                (a project's <span className="mono">runtimes.json</span>, over the API).
              </p>
            )
          ) : (
            <table className="grid settings__users settings__tall" aria-label="Runtimes">
              <thead>
                <tr>
                  <th>Runtime</th>
                  <th>Program</th>
                  <th>State</th>
                  <th>Scan</th>
                  <th>Outputs</th>
                  <th>Command</th>
                </tr>
              </thead>
              <tbody>
                {list.runtimes.map((runtime, index) => {
                  const id: unknown = runtime.id;
                  const named = isText(id);
                  const project = isText(runtime.project) ? runtime.project : null;
                  return (
                    <Fragment key={`${index}:${named ? id : ''}`}>
                      <tr data-testid="runtime-row" data-stale={stale ? 'true' : 'false'}>
                        <td>
                          <strong>
                            <Name value={id} testId="runtime-id" mono />
                          </strong>
                          {stale && (
                            <span className="tagvalue__flag" data-testid="runtime-stale">
                              LAST KNOWN · {age} ago
                            </span>
                          )}
                          <div className="muted">
                            in <Name value={runtime.module} testId="runtime-module-of" mono />
                          </div>
                          <div className="muted">
                            project <Name value={runtime.project} testId="runtime-project" mono />
                          </div>
                          <div className="muted">
                            process{' '}
                            {isNumber(runtime.pid) ? (
                              <span className="mono" data-testid="runtime-pid">
                                {runtime.pid}
                              </span>
                            ) : runtime.pid === null ? (
                              // The controller says its module has no process now.
                              <span data-testid="runtime-pid">no process</span>
                            ) : (
                              <Missing testId="runtime-pid" />
                            )}
                            {' · '}restarts{' '}
                            {isNumber(runtime.restarts) ? (
                              <span className="mono" data-testid="runtime-restarts">
                                {runtime.restarts}
                              </span>
                            ) : (
                              <Missing testId="runtime-restarts" />
                            )}
                          </div>
                        </td>
                        <td>
                          <Name value={runtime.program} testId="runtime-program" />
                          <div className="muted">
                            version <Name value={runtime.version} testId="runtime-version" mono />
                          </div>
                        </td>
                        <td>
                          <Mode runtime={runtime} stale={stale} />
                          <Forced runtime={runtime} stale={stale} />
                        </td>
                        <td>
                          <Scan runtime={runtime} />
                        </td>
                        <td>
                          <Outputs runtime={runtime} stale={stale} />
                        </td>
                        <td>
                          {/* A runtime the controller did not name cannot be commanded by name. Stop is
                              never held back by a command still unanswered: it is the safe direction. */}
                          <div className="settings__runtime-actions">
                            <button
                              type="button"
                              className="btn"
                              disabled={!mayCommand || !named || asking?.id === id}
                              aria-label={`Run ${named ? id : UNKNOWN}`}
                              title="Put the program in RUN. From STOP or FAULT that is a warm restart: its RETAIN variables keep their values, the others take their initial values."
                              onClick={async () => {
                                if (named && await ask({
                                  title: `Run ${id}?`,
                                  message: `Put ${id} in RUN? From STOP or FAULT this performs a warm restart. RETAIN variables keep their values. The program writes its outputs.`,
                                  confirmLabel: 'Run',
                                })) void command(id, 'run', project);
                              }}
                            >
                              <Play size={13} aria-hidden /> Run
                            </button>
                            <button
                              type="button"
                              className="btn"
                              disabled={!mayCommand || !named}
                              aria-label={`Stop ${named ? id : UNKNOWN}`}
                              title="Put the program in STOP. Its outputs are written their safe values."
                              onClick={() => named && void command(id, 'stop', project)}
                            >
                              <Square size={13} aria-hidden /> Stop
                            </button>
                            <button
                              type="button"
                              className="btn"
                              disabled={!mayCommand || !named || stale || !canColdStart(runtime) || asking?.id === id}
                              aria-label={`Cold start ${named ? id : UNKNOWN}`}
                              title="Reset all variables including RETAIN and run. Requires a current reading and a known project."
                              onClick={() => named && project && void coldStart(runtime, project)}
                            >
                              <RotateCcw size={13} aria-hidden /> Cold start
                            </button>
                            {Array.isArray(runtime.forced) && runtime.forced.length > 0 && (
                              <button
                                type="button"
                                className="btn"
                                disabled={!mayCommand || !named || stale || asking?.id === id}
                                aria-label={`Release the forces of ${named ? id : UNKNOWN}`}
                                title="Release every forced variable: the program decides their values again from its next scan."
                                onClick={async () => {
                                  if (named && await ask({
                                    title: `Release every force on ${id}?`,
                                    message: 'The program decides these values again on its next scan. Outputs may change immediately.',
                                    confirmLabel: 'Release all',
                                  })) void command(id, 'release', project);
                                }}
                              >
                                <LockOpen size={13} aria-hidden /> Release all
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {hasTasks(runtime) && <Tasks runtime={runtime} stale={stale} age={age} />}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
          <Modules modules={list.modules} />
        </div>
      )}
    </>
  );
}
