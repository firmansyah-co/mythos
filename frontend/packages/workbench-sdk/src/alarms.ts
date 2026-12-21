// What the workbench and a module UI both say of the controller's alarms, said one way: which
// alarm waits for an acknowledgement, what its state reads as, and how a report is counted. The
// alarm banner and a faceplate's alarm view count the same alarms alike.

import type { AlarmSnapshot } from './index';

/** The tone a severity is drawn in: CRITICAL and MAJOR bad, WARNING warn, anything else neutral. */
export function severityTone(severity: string): 'bad' | 'warn' | 'neutral' {
  if (severity === 'CRITICAL' || severity === 'MAJOR') return 'bad';
  if (severity === 'WARNING') return 'warn';
  return 'neutral';
}

/** Whether an alarm waits for an operator's acknowledgement: active or cleared, not acknowledged. */
export function needsAcknowledgement(alarm: Pick<AlarmSnapshot, 'acknowledged' | 'state'>): boolean {
  return !alarm.acknowledged && (alarm.state === 'Active' || alarm.state === 'ClearedUnacknowledged');
}

/**
 * An alarm's state in words. Cleared but not acknowledged reads `Cleared · unacknowledged`, and an
 * active alarm says whether it was acknowledged; any other state (`Normal`, `Pending`, `Shelved`)
 * reads as the controller names it.
 */
export function alarmStateWords(alarm: Pick<AlarmSnapshot, 'acknowledged' | 'state'>): string {
  if (alarm.state === 'ClearedUnacknowledged') return 'Cleared · unacknowledged';
  if (alarm.state === 'Active') return alarm.acknowledged ? 'Active · acknowledged' : 'Active · unacknowledged';
  return alarm.state;
}

/** How many alarms of a report are in each condition the banner counts. */
export interface AlarmCounts {
  /** In the state `Active`. */
  active: number;
  /** Waiting for an acknowledgement ({@link needsAcknowledgement}). */
  unacknowledged: number;
  shelved: number;
  /** Observed with a quality that starts with `BAD`. */
  bad: number;
  /** Observed with any other quality but `GOOD`, `UNKNOWN` included. */
  uncertain: number;
}

export function alarmCounts(alarms: readonly Pick<AlarmSnapshot, 'acknowledged' | 'state' | 'quality'>[]): AlarmCounts {
  const bad = alarms.filter((alarm) => alarm.quality.startsWith('BAD')).length;
  return {
    active: alarms.filter((alarm) => alarm.state === 'Active').length,
    unacknowledged: alarms.filter(needsAcknowledgement).length,
    shelved: alarms.filter((alarm) => alarm.state === 'Shelved').length,
    bad,
    uncertain: alarms.filter((alarm) => alarm.quality !== 'GOOD').length - bad,
  };
}
