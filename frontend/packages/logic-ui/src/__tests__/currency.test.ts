// When a watch answer's values are the program's current ones (ADR-013 §2.8): the exact edges
// of both bounds, at a given instant, and what is not said made not current, never current.
// The views' own tests (ladder, fbd, sfc, programs) prove each draws what this decides.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, useController, type TaskState, type WatchAnswer } from '../bridge';
import { currencyOf, taskCurrencyOf, usePrograms, WATCH_POLL_MS, watchKey } from '../programs';
import { runtimeOf, watchOf, type Ages } from './harness';

const runtime = runtimeOf('Tank', { interval_ms: 100 });
const answer = (ages: Ages = {}, mode = 'run') => watchOf({}, mode, ages)(['x']);
const at = (ages: Ages, nowMs: number, mode = 'run') => currencyOf(answer(ages, mode), 10_000, runtime, 10_000 + nowMs);

describe('whether watched values are current', () => {
  it('holds a read for its freshness and one interval of asking, and not a millisecond longer', () => {
    expect(WATCH_POLL_MS).toBe(500);
    // 1000 ms old when it came, fresh for 1000: current until 500 ms after it came.
    expect(at({ age_ms: 1000 }, 500)).toEqual({ current: true, untilMs: 10_500 });
    const late = at({ age_ms: 1000 }, 501);
    expect(late.current).toBe(false);
    expect(!late.current && late.why).toBe(
      'They were read 1501 ms ago and no newer answer has come: an answer is current for 1000 ms, and one is asked for every 500 ms.'
    );
    // The bound is the route's fresh_ms, not a number of this view's.
    expect(at({ age_ms: 1000, fresh_ms: 2000 }, 1500).current).toBe(true);
    expect(at({ age_ms: 1000, fresh_ms: 2000 }, 1501).current).toBe(false);
  });

  it('holds a program in RUN scanning while its last scan is within two intervals and its longest scan', () => {
    expect(at({ scan_age_us: 200_019, max_scan_us: 19 }, 0).current).toBe(true);
    const stalled = at({ scan_age_us: 200_020, max_scan_us: 19 }, 0);
    expect(!stalled.current && stalled.why).toBe(
      'When read, the program had completed no scan for 200.02 ms, past the 200.019 ms within which a program scanning every 100 ms completes one (two intervals and its longest scan): it is not scanning on time.'
    );
    // A slower program, a longer scan: the bound is the program's own.
    const slow = runtimeOf('Tank', { interval_ms: 1000 });
    expect(currencyOf(answer({ scan_age_us: 2_500_000, max_scan_us: 500_000 }), 0, slow, 0).current).toBe(true);
    expect(currencyOf(answer({ scan_age_us: 2_500_001, max_scan_us: 500_000 }), 0, slow, 0).current).toBe(false);
  });

  it('makes values whose age is not said not current, never current', () => {
    const why = (ages: Ages, mode = 'run', of = runtime) => {
      const verdict = currencyOf(answer(ages, mode), 0, of, 0);
      return verdict.current ? 'current' : verdict.why;
    };
    expect(why({ age_ms: undefined })).toBe('The controller does not say how old these values are.');
    expect(why({ fresh_ms: undefined })).toBe('The controller does not say for how long its values are current.');
    expect(why({ scan_age_us: undefined })).toBe('The runtime does not say when the program last completed a scan.');
    expect(why({ scan_age_us: null })).toBe('The runtime does not say when the program last completed a scan.');
    expect(why({ max_scan_us: undefined })).toBe('The runtime does not say how long the program’s longest scan took.');
    expect(why({}, 'run', runtimeOf('Tank', { interval_ms: 0 }))).toBe('The program’s interval is not known.');
    expect(why({ age_ms: -1 })).toBe('The controller does not say how old these values are.');
    // STOP is not scanning: only the read's age counts for what it stopped with.
    expect(why({ scan_age_us: undefined }, 'stop')).toBe('current');
    expect(why({ age_ms: undefined }, 'stop')).toBe('The controller does not say how old these values are.');
  });

  it('takes the interval only from the runtimes of the version that answered', () => {
    // The list still names version 1, every second; version 2, loaded since, scans every 10 ms
    // and has completed no scan for 1.5 s: against the old interval that would pass.
    const listed = runtimeOf('Tank', { version: '1', interval_ms: 1000 });
    const v2 = answer({ age_ms: 0, scan_age_us: 1_500_000 });
    v2.state.version = '2';
    const verdict = currencyOf(v2, 0, listed, 0);
    expect(verdict.current).toBe(false);
    expect(!verdict.current && verdict.why).toBe(
      'The runtimes were read of version 1 and the values are of version 2: the interval of the version that answered is not known yet.'
    );
  });
});

describe('whether the values of a program in a runtime with tasks are current (R9)', () => {
  /** Tank in task `fast`, Pump in task `slow`; each its own figures. */
  const task = (over: Partial<TaskState> = {}): TaskState => ({
    name: 'fast',
    kind: { type: 'cyclic', interval_ms: 10, phase_ms: 0 },
    priority: 1,
    programs: ['Tank'],
    watchdog_ms: 100,
    runs: 5,
    overruns: 0,
    preemptions: 0,
    last_run_us: 5,
    longest_run_us: 9,
    run_age_us: 3000,
    ...over,
  });
  const withTasks = (tasks: TaskState[], mode = 'run', ages: Ages = {}): WatchAnswer => {
    const a = watchOf({}, mode, { scan_age_us: undefined, ...ages })(['Tank.x']);
    // A runtime of two tasks sends no `scan_age_us`: only each task's own.
    return { ...a, state: { ...a.state, tasks } };
  };
  const judge = (tasks: TaskState[], program = 'Tank', mode = 'run', ages: Ages = {}) => {
    const verdict = taskCurrencyOf(withTasks(tasks, mode, ages), program, 0, 0);
    return verdict.current ? 'current' : verdict.why;
  };
  const slow = task({ name: 'slow', programs: ['Pump'], run_age_us: 9_000_000 });

  it('judges the program by its own task, found without case, not by another task', () => {
    expect(judge([task(), slow])).toBe('current');
    expect(judge([task(), slow], 'tank')).toBe('current');
    expect(judge([task(), slow], 'Pump')).toContain('When read, task slow had ended no run for 9000 ms');
  });

  it('no such task: the runtime does not say which of its tasks runs the program', () => {
    expect(judge([slow])).toBe('The runtime does not say which of its tasks runs Tank.');
    expect(judge([])).toBe('The runtime does not say which of its tasks runs Tank.');
  });

  it('run_age_us absent: the task has not ended a run since the runtime was put in RUN', () => {
    expect(judge([task({ run_age_us: undefined })])).toBe('Task fast has not ended a run since the runtime was put in RUN.');
    expect(judge([task({ run_age_us: null })])).toBe('Task fast has not ended a run since the runtime was put in RUN.');
  });

  it("longest_run_us absent: the runtime does not say how long the task's longest run took", () => {
    expect(judge([task({ longest_run_us: undefined })])).toBe("The runtime does not say how long task fast's longest run took.");
  });

  it('cyclic: not running on time past two intervals and its longest run, and not a microsecond sooner', () => {
    expect(judge([task({ run_age_us: 20_009 })])).toBe('current');
    expect(judge([task({ run_age_us: 20_010 })])).toBe(
      'When read, task fast had ended no run for 20.01 ms, past the 20.009 ms within which a task run every 10 ms ends one (two intervals and its longest run): it is not running on time.'
    );
  });

  it('cycle: not running on time past its watchdog and its longest run', () => {
    const cycle = (age: number) => task({ kind: { type: 'cycle', min_cycle_ms: 0 }, watchdog_ms: 50, run_age_us: age });
    expect(judge([cycle(50_009)])).toBe('current');
    expect(judge([cycle(50_010)])).toBe(
      'When read, task fast had ended no run for 50.01 ms, past the 50.009 ms within which a cycle task under a watchdog of 50 ms ends one (its watchdog and its longest run): it is not running on time.'
    );
  });

  it('startup and event: no bound is invented; current while the read is recent, with the last run said', () => {
    const startup = task({ name: 'init', kind: { type: 'startup' }, run_age_us: 3_600_000_000 });
    const verdict = taskCurrencyOf(withTasks([startup]), 'Tank', 0, 0);
    expect(verdict).toEqual({
      current: true,
      untilMs: 1488,
      note: 'Task init last ended a run 3600000 ms before the read; it runs startup, once when the runtime starts.',
    });
    const event = task({ name: 'onDoor', kind: { type: 'event', tag: 'external.Plant.door' }, run_age_us: 2_000 });
    const said = taskCurrencyOf(withTasks([event]), 'Tank', 0, 0);
    expect(said.current && said.note).toBe('Task onDoor last ended a run 2 ms before the read; it runs event, at each rising edge of external.Plant.door.');
    // The read's age still counts.
    expect(judge([event], 'Tank', 'run', { age_ms: 1501 })).toContain('no newer answer has come');
    // A kind it does not know is not judged current.
    expect(judge([task({ kind: { type: 'sometimes' } })])).toBe('The runtime does not say what kind of task fast is.');
  });

  it('STOP is judged by the read alone, as for a program alone', () => {
    expect(judge([], 'Tank', 'stop')).toBe('current');
  });
});

describe('what the editor keeps of a watch', () => {
  let clock = 1_000_000;
  const held = () => usePrograms.getState().watches[watchKey('Tank', ['x'])];
  const valueOf = (value: number, ages: Ages = {}) => watchOf({ x: { type: 'INT', value } }, 'run', { age_ms: 0, ...ages })(['x']);
  /** Each next call of `api.watch` answers when the returned function is called with an answer, or an error. */
  const pending = () => {
    const answers: Array<(a: WatchAnswer | Error) => void> = [];
    vi.spyOn(api, 'watch').mockImplementation(
      () =>
        new Promise<WatchAnswer>((resolve, reject) => {
          answers.push((a) => (a instanceof Error ? reject(a) : resolve(a)));
        })
    );
    return answers;
  };

  beforeEach(() => {
    clock = 1_000_000;
    // One clock for both, so that what is measured does not depend on which one the store reads.
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    usePrograms.getState().reset();
    // A watch is read only of a runtime of the project the controller is known to run.
    usePrograms.setState({ projectId: 'plant' });
    useController.setState({ activeProjectId: 'plant' });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    usePrograms.getState().reset();
  });

  it('counts the time an answer spent coming back: a read is as old as when it was asked', async () => {
    const answers = pending();
    const reading = usePrograms.getState().readWatch('Tank', ['x']);
    // Composed at once (age 0), then held five seconds on its way back.
    clock += 5_000;
    answers[0]?.(valueOf(1));
    await reading;
    const watch = held();
    expect(watch?.answer?.values[0]?.value).toBe(1);
    const verdict = currencyOf(watch!.answer!, watch!.sentAtMs!, runtimeOf('Tank'), clock + 100);
    expect(verdict.current).toBe(false);
    expect(!verdict.current && verdict.why).toContain('They were read 5100 ms ago');
  });

  it('applies only the newest answer: one asked earlier that comes back later is dropped, and so is one after a drop', async () => {
    const answers = pending();
    const read = usePrograms.getState().readWatch;
    const release = usePrograms.getState().holdWatch('Tank', ['x']);
    const first = read('Tank', ['x']);
    clock += 100;
    const second = read('Tank', ['x']);
    answers[1]?.(valueOf(2));
    await second;
    answers[0]?.(valueOf(1));
    await first;
    expect(held()?.answer?.values[0]?.value).toBe(2);
    expect(held()?.sentAtMs).toBe(1_000_100);

    // An earlier request that fails after a later one answered does not take its values away.
    const third = read('Tank', ['x']);
    const fourth = read('Tank', ['x']);
    answers[3]?.(valueOf(4));
    await fourth;
    answers[2]?.(new Error('the runtime’s module does not answer'));
    await third;
    expect(held()?.answer?.values[0]?.value).toBe(4);

    // Nothing asked before a drop is shown after it.
    const fifth = read('Tank', ['x']);
    release();
    answers[4]?.(valueOf(5));
    await fifth;
    expect(held()).toBeUndefined();
  });
});

