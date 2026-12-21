import { describe, expect, it } from 'vitest';
import { alarmCounts, alarmStateWords, needsAcknowledgement, severityTone } from '../alarms';

const alarm = (state: string, acknowledged = false, quality = 'GOOD') => ({ state, acknowledged, quality });
const STATES = ['Normal', 'Pending', 'Active', 'ClearedUnacknowledged', 'Shelved'];

describe('what the workbench says of the controller’s alarms', () => {
  it('waits for an acknowledgement only from an active or cleared alarm not yet acknowledged', () => {
    expect(STATES.map((state) => needsAcknowledgement(alarm(state)))).toEqual([false, false, true, true, false]);
    expect(STATES.map((state) => needsAcknowledgement(alarm(state, true)))).toEqual([false, false, false, false, false]);
  });

  it('words a state, and says whether an active alarm was acknowledged', () => {
    expect(STATES.map((state) => alarmStateWords(alarm(state)))).toEqual([
      'Normal',
      'Pending',
      'Active · unacknowledged',
      'Cleared · unacknowledged',
      'Shelved',
    ]);
    expect(alarmStateWords(alarm('Active', true))).toBe('Active · acknowledged');
  });

  it('counts a report as the banner does, a BAD quality apart from any other that is not GOOD', () => {
    expect(
      alarmCounts([
        alarm('Active'),
        alarm('Active', true),
        alarm('ClearedUnacknowledged'),
        alarm('Shelved'),
        alarm('Normal', false, 'BAD_NOT_CONNECTED'),
        alarm('Normal', false, 'UNKNOWN'),
        alarm('Pending', false, 'UNCERTAIN_LAST_USABLE'),
      ])
    ).toEqual({ active: 2, unacknowledged: 2, shelved: 1, bad: 1, uncertain: 2 });
    expect(alarmCounts([])).toEqual({ active: 0, unacknowledged: 0, shelved: 0, bad: 0, uncertain: 0 });
  });

  it('draws CRITICAL and MAJOR bad, WARNING warn, and any other severity neutral', () => {
    expect(['CRITICAL', 'MAJOR', 'WARNING', 'INFO', ''].map(severityTone)).toEqual(['bad', 'bad', 'warn', 'neutral', 'neutral']);
  });
});
