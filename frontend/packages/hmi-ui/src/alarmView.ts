// A faceplate's alarm view (M4): the alarms of the tags bound to the keys that the alarm view of
// the instance's version presents, read from the report the workbench's alarm banner shows. It
// only reads: an alarm is acknowledged in the banner, never from a faceplate.

import { alarmCounts, needsAcknowledgement, severityTone } from '@mythos/workbench-sdk/alarms';
import { formatClock } from '@mythos/workbench-sdk/quality';
import type { AlarmReport, AlarmSnapshot } from '@mythos/workbench-sdk';
import type { FaceplateBinding, ResolvedInstance } from './faceplates';
import type { RuntimeScope } from './scope';

/** One key of the alarm view: the member it presents, the tag bound to it, and that tag's alarms. */
export interface AlarmKey {
  binding: FaceplateBinding;
  /** The tag bound to the key, or `''` when it is bound to none. */
  tag: string;
  /** The report's alarms on that tag, by id; none for a key bound to no tag. */
  alarms: AlarmSnapshot[];
}

/**
 * The tone of an alarm or of the line: colour only for what is not normal (ISA-101), so a line
 * with nothing active, or an alarm in its normal state, is drawn neutral.
 */
export type AlarmTone = 'warn' | 'bad' | 'neutral';

/** What a faceplate says of its alarms, in one line. */
export interface AlarmLine {
  state: 'not-bound' | 'not-running' | 'unknown' | 'none-defined' | 'reported';
  tone: AlarmTone;
  words: string;
  /** Why it says so, when it says no count. */
  why: string | null;
}

/**
 * The keys the alarm view of the version an instance draws presents, or `null` when that version
 * presents no alarm view, or one that presents nothing (as every new type's is, until its author
 * fills it): such a faceplate draws no alarm line and offers no alarm list.
 */
export function alarmViewOf(instance: ResolvedInstance): FaceplateBinding[] | null {
  const view = instance.views?.find((candidate) => candidate.kind === 'ALARM');
  return view && view.bindings.length > 0 ? view.bindings : null;
}

/** Each key of the alarm view with the tag the instance binds to it and that tag's alarms. */
export function alarmKeys(instance: ResolvedInstance, bindings: FaceplateBinding[], report: AlarmReport): AlarmKey[] {
  return bindings.map((binding) => {
    const tag = instance.bindings.find((bound) => bound.faceplateKey === binding.faceplateKey)?.tagUri ?? '';
    const alarms = tag === '' ? [] : report.alarms.filter((alarm) => alarm.tag === tag);
    return { binding, tag, alarms: [...alarms].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
  });
}

/** The tone one alarm is drawn in: what needs an operator bad, anything else not normal warn. */
export function alarmTone(alarm: AlarmSnapshot): AlarmTone {
  if (needsAcknowledgement(alarm) || alarm.quality.startsWith('BAD')) return 'bad';
  if (alarm.state === 'Active') return severityTone(alarm.severity) === 'bad' ? 'bad' : 'warn';
  if (alarm.state !== 'Normal' || alarm.quality !== 'GOOD') return 'warn';
  return 'neutral';
}

/** When the report was last current, for a line that shows what it last knew. */
export function lastKnownAt(report: AlarmReport): string {
  return report.receivedAtMs === null ? 'never' : formatClock(report.receivedAtMs);
}

/**
 * Why no alarm of the controller's report is this faceplate's, or `null` when they are: the
 * controller runs one project, and its alarms watch that project's tags. Another project's
 * faceplate is shown none, as it is shown no value (`scope.ts`).
 */
export function alarmsWithheld(scope: RuntimeScope): { state: 'not-running' | 'unknown'; words: string; why: string } | null {
  switch (scope.kind) {
    case 'active':
      return null;
    case 'not-active':
      return {
        state: 'not-running',
        words: 'NOT RUNNING',
        why: scope.activeProjectId
          ? `The controller is running “${scope.activeProjectId}”, not this project. No alarms are shown.`
          : 'The controller is running no project. No alarms are shown.',
      };
    case 'unreachable':
      return { state: 'unknown', words: 'UNKNOWN', why: `The controller cannot be reached. ${scope.error}` };
    case 'unknown':
      return { state: 'unknown', words: 'UNKNOWN', why: 'The controller has not said which project it runs.' };
  }
}

/**
 * The faceplate's alarm line: its alarms counted as the banner counts them (an alarm on a tag bound
 * to two keys once), or why there is nothing to count. A report that is no longer current is shown
 * as LAST KNOWN, and one never received as UNKNOWN: no count is said that the controller did not.
 */
export function alarmLine(keys: AlarmKey[], report: AlarmReport, scope: RuntimeScope): AlarmLine {
  if (keys.every((key) => key.tag === '')) {
    return { state: 'not-bound', tone: 'neutral', words: 'NOT BOUND', why: 'No tag is bound to a key of its alarm view.' };
  }
  const withheld = alarmsWithheld(scope);
  if (withheld) return { ...withheld, tone: 'neutral' };
  if (report.receivedAtMs === null) {
    const why = report.error === null ? 'The alarm feed has not answered yet.' : `The alarm feed has not answered. ${report.error}`;
    return { state: 'unknown', tone: 'neutral', words: 'UNKNOWN', why };
  }
  const alarms = [...new Map(keys.flatMap((key) => key.alarms).map((alarm) => [alarm.id, alarm])).values()];
  const marks = [...(report.current ? [] : ['LAST KNOWN']), ...(report.degraded ? ['DEGRADED'] : [])];
  if (alarms.length === 0) {
    return {
      state: 'none-defined',
      tone: marks.length > 0 ? 'warn' : 'neutral',
      words: [...marks, 'NONE DEFINED'].join(' · '),
      why: 'The controller defines no alarm on a tag bound to its alarm view.',
    };
  }
  const counts = alarmCounts(alarms);
  const parts = [
    counts.active > 0 && `${counts.active} ACTIVE`,
    counts.unacknowledged > 0 && `${counts.unacknowledged} UNACKNOWLEDGED`,
    counts.shelved > 0 && `${counts.shelved} SHELVED`,
    counts.bad > 0 && `${counts.bad} BAD QUALITY`,
    counts.uncertain > 0 && `${counts.uncertain} UNCERTAIN OR UNKNOWN`,
  ].filter((part): part is string => part !== false);
  const tones = alarms.map(alarmTone);
  const tone: AlarmTone = tones.includes('bad')
    ? 'bad'
    : tones.includes('warn') || marks.length > 0
      ? 'warn'
      : 'neutral';
  return { state: 'reported', tone, words: [...marks, ...(parts.length > 0 ? parts : ['NONE ACTIVE'])].join(' · '), why: null };
}
