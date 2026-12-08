// The rules a module UI judges a watch answer by, from the SDK itself: the logic UI's own tests
// (currency.test.ts, values.test.ts) run them through its re-exports; these pin the same edges
// here, where the data UI imports them, so that neither package can change them alone.

import { describe, expect, it } from 'vitest';
import {
  currencyOf,
  describeKind,
  formatVariable,
  hasOneValue,
  readIsRecent,
  taskCurrencyOf,
  WATCH_POLL_MS,
  type TaskState,
  type WatchAnswer,
} from '../index';

const answer = (over: Partial<WatchAnswer['state']> = {}, ages: { age_ms?: number; fresh_ms?: number } = {}): WatchAnswer => ({
  state: { mode: 'run', version: 'v1', scan_age_us: 1000, max_scan_us: 19, ...over },
  values: [],
  age_ms: ages.age_ms ?? 0,
  ...('fresh_ms' in ages ? (ages.fresh_ms === undefined ? {} : { fresh_ms: ages.fresh_ms }) : { fresh_ms: 1000 }),
});

const task = (name: string, programs: string[], over: Partial<TaskState> = {}): TaskState => ({
  name,
  kind: { type: 'cyclic', interval_ms: 100 },
  priority: 1,
  programs,
  watchdog_ms: 500,
  runs: 10,
  overruns: 0,
  preemptions: 0,
  run_age_us: 1000,
  longest_run_us: 19,
  ...over,
});

const why = (c: ReturnType<typeof readIsRecent>) => (c.current ? 'current' : c.why);

describe('whether watched values are current, as the SDK judges them', () => {
  it('holds a read for its freshness and one interval of asking, and not a millisecond longer', () => {
    expect(WATCH_POLL_MS).toBe(500);
    expect(readIsRecent(answer({}, { age_ms: 1000 }), 10_000, 10_500)).toEqual({ current: true, untilMs: 10_500 });
    expect(why(readIsRecent(answer({}, { age_ms: 1000 }), 10_000, 10_501))).toBe(
      'They were read 1501 ms ago and no newer answer has come: an answer is current for 1000 ms, and one is asked for every 500 ms.'
    );
    expect(why(readIsRecent(answer({}, { fresh_ms: undefined }), 0, 0))).toBe(
      'The controller does not say for how long its values are current.'
    );
  });

  it('judges a program alone by its scan, and only against the interval of the version that answered', () => {
    const runtime = { version: 'v1', interval_ms: 100 };
    expect(currencyOf(answer({ scan_age_us: 200_019 }), 0, runtime, 0).current).toBe(true);
    expect(why(currencyOf(answer({ scan_age_us: 200_020 }), 0, runtime, 0))).toBe(
      'When read, the program had completed no scan for 200.02 ms, past the 200.019 ms within which a program scanning every 100 ms completes one (two intervals and its longest scan): it is not scanning on time.'
    );
    expect(why(currencyOf(answer(), 0, { version: 'v0', interval_ms: 100 }, 0))).toBe(
      'The runtimes were read of version v0 and the values are of version v1: the interval of the version that answered is not known yet.'
    );
    // Not scanning is not judged by a scan: STOP by the read alone.
    expect(currencyOf(answer({ mode: 'stop', scan_age_us: undefined }), 0, runtime, 0).current).toBe(true);
  });

  it('judges a program of a runtime with tasks by its own task, each kind by its own bound', () => {
    const cyclic = (age: number) => answer({ tasks: [task('fast', ['A'], { run_age_us: age })] });
    expect(taskCurrencyOf(cyclic(200_019), 'a', 0, 0).current).toBe(true);
    expect(why(taskCurrencyOf(cyclic(200_020), 'A', 0, 0))).toBe(
      'When read, task fast had ended no run for 200.02 ms, past the 200.019 ms within which a task run every 100 ms ends one (two intervals and its longest run): it is not running on time.'
    );
    const cycle = answer({ tasks: [task('loop', ['B'], { kind: { type: 'cycle' }, run_age_us: 500_020 })] });
    expect(why(taskCurrencyOf(cycle, 'B', 0, 0))).toBe(
      'When read, task loop had ended no run for 500.02 ms, past the 500.019 ms within which a cycle task under a watchdog of 500 ms ends one (its watchdog and its longest run): it is not running on time.'
    );
    const startup = taskCurrencyOf(answer({ tasks: [task('init', ['C'], { kind: { type: 'startup' }, run_age_us: 9_000_000 })] }), 'C', 0, 0);
    expect(startup).toEqual({
      current: true,
      untilMs: 1500,
      note: 'Task init last ended a run 9000 ms before the read; it runs startup, once when the runtime starts.',
    });
    expect(why(taskCurrencyOf(answer({ tasks: [task('fast', ['A'])] }), 'Other', 0, 0))).toBe(
      'The runtime does not say which of its tasks runs Other.'
    );
    expect(describeKind({ type: 'cyclic', interval_ms: 10, phase_ms: 2 })).toBe('cyclic, every 10 ms, phase 2 ms');
  });
});

describe('a watched value as text, as the SDK writes it', () => {
  it('has one value for a BOOL, a number, a TIME or a STRING, and none for anything else', () => {
    for (const type of ['BOOL', 'SINT', 'INT', 'DINT', 'LINT', 'REAL', 'LREAL', 'TIME', 'STRING[8]']) expect(hasOneValue(type)).toBe(true);
    for (const type of ['UINT', 'BYTE', 'WORD', 'Recipe', 'ARRAY[0..3] OF INT', 'STRING']) expect(hasOneValue(type)).toBe(false);
  });

  it('writes each in its type, and nothing that is not a value of its type', () => {
    expect(formatVariable('BOOL', true)).toBe('TRUE');
    expect(formatVariable('DINT', 42)).toBe('42');
    expect(formatVariable('REAL', 0.1 + 0.2)).toBe('0.3');
    expect(formatVariable('TIME', 1_500_000)).toBe('1.5 ms');
    expect(formatVariable('STRING[4]', "a'b")).toBe("'a$'b'");
    expect(formatVariable('BOOL', 1)).toBeNull();
    expect(formatVariable('INT', 1.5)).toBeNull();
    expect(formatVariable('REAL', Number.NaN)).toBeNull();
    expect(formatVariable('STRING[1]', 'ab')).toBeNull();
  });
});
