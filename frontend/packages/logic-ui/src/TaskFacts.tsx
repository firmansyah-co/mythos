// What a runtime says of one of its tasks (ADR-013 §2.19, C8d-2), shown alike in the program
// editor's Runtime panel and the runtime card: exactly the figures the runtime sent, and words in
// place of any it did not send. A time not measured is NOT MEASURED and a count not sent is
// UNKNOWN, never 0: an operator cannot tell a figure made up here from one the runtime measured.

import type { TaskState } from './bridge';
import { describeKind, type TaskKind } from './runtimes';

/** Said of a runtime listed with no task while nothing is known of it (unreachable, or no exchange yet). */
export const TASKS_UNKNOWN = "What each task does is UNKNOWN: the runtime's module says nothing of it now.";

const isAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const millis = (us: number) => `${(us / 1000).toFixed(3).replace(/\.?0+$/, '')} ms`;

/** The kind of a task as the runtime said it, when it is one this editor knows; `null` otherwise. */
function kindOf(kind: unknown): TaskKind | null {
  if (kind === null || typeof kind !== 'object') return null;
  const said = kind as Record<string, unknown>;
  switch (said.type) {
    case 'cycle':
      // Its shortest cycle is always sent: without it, what the task waits for is not known.
      return isAmount(said.min_cycle_ms) ? { type: 'cycle', min_cycle_ms: said.min_cycle_ms } : null;
    case 'cyclic':
      return {
        type: 'cyclic',
        interval_ms: isAmount(said.interval_ms) ? said.interval_ms : null,
        phase_ms: isAmount(said.phase_ms) ? said.phase_ms : null,
      };
    case 'startup':
      return { type: 'startup' };
    case 'event':
      return typeof said.tag === 'string' ? { type: 'event', tag: said.tag } : null;
    default:
      return null;
  }
}

/** One figure: what was sent, or `missing` marked as such. */
function Fact({ testid, value, missing }: { testid: string; value: string | null; missing: string }) {
  return value === null ? (
    <dd className="mono" data-testid={testid} data-missing="true">
      {missing}
    </dd>
  ) : (
    <dd className="mono" data-testid={testid}>
      {value}
    </dd>
  );
}

/**
 * Each figure of `task` as the runtime last reported it, always in this order whatever the order of
 * the runtime's answer: what the task is (kind, priority, programs), what it did (runs, overruns,
 * preemptions, its last and longest run, how long ago its last run ended), then its watchdog.
 */
export function TaskFacts({ task }: { task: TaskState }) {
  const programs: unknown = task.programs;
  return (
    <dl className="logic-facts" data-testid="task-facts">
      <dt>Kind</dt>
      <dd className="mono" data-testid="task-state-kind">
        {describeKind(kindOf(task.kind))}
      </dd>
      <dt>Priority</dt>
      <Fact testid="task-state-priority" value={isAmount(task.priority) ? String(task.priority) : null} missing="UNKNOWN" />
      <dt>Programs</dt>
      <Fact
        testid="task-state-programs"
        value={Array.isArray(programs) ? (programs.length === 0 ? 'none' : programs.join(', ')) : null}
        missing="UNKNOWN"
      />
      <dt>Runs</dt>
      <Fact testid="task-runs" value={isAmount(task.runs) ? String(task.runs) : null} missing="UNKNOWN" />
      <dt title="Runs not made because the task was due or triggered again before its last run ended">Overruns</dt>
      <Fact testid="task-overruns" value={isAmount(task.overruns) ? String(task.overruns) : null} missing="UNKNOWN" />
      <dt title="Times a task of higher priority began while this one ran">Preempted</dt>
      <Fact testid="task-preemptions" value={isAmount(task.preemptions) ? `${task.preemptions} times` : null} missing="UNKNOWN" />
      <dt>Last run</dt>
      <Fact testid="task-last-run" value={isAmount(task.last_run_us) ? `${task.last_run_us} µs` : null} missing="NOT MEASURED" />
      <dt>Longest run</dt>
      <Fact testid="task-longest-run" value={isAmount(task.longest_run_us) ? `${task.longest_run_us} µs` : null} missing="NOT MEASURED" />
      <dt>Last ended</dt>
      <Fact
        testid="task-run-age"
        value={isAmount(task.run_age_us) ? `${millis(task.run_age_us)} before the controller's report` : null}
        missing="NOT MEASURED"
      />
      <dt>Watchdog</dt>
      <Fact testid="task-state-watchdog" value={isAmount(task.watchdog_ms) ? `${task.watchdog_ms} ms` : null} missing="UNKNOWN" />
    </dl>
  );
}
