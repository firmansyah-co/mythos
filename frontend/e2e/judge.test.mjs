// The predicates of judge.mjs, fed samples: each passes what the page shows when the behaviour is
// right, and fails each way the behaviour can be wrong. Run with the workbench's tests (`pnpm test`, from frontend/), so CI and scripts/check.sh
// run it: a predicate weakened here turns the gate red.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { busyFollowsRun, stepMs, taskHasRun } from './judge.mjs';

const sample = (step, ms, busy) => ({
  start: step === 'start' ? 'active' : 'inactive',
  run: step === 'run' ? 'active' : 'inactive',
  pause: step === 'pause' ? 'active' : 'inactive',
  startT: step === 'start' ? ms : null,
  runT: step === 'run' ? ms : null,
  pauseT: step === 'pause' ? ms : null,
  busy,
});

// One turn of the chart sampled every 500 ms, with the sample the old check failed on: Pause
// read after the scan that activated it (0 ms), busy still TRUE from Run's last scan.
const right = [
  sample('start', 450, 'FALSE'), sample('run', 0, 'FALSE'), sample('run', 500, 'TRUE'),
  sample('pause', 0, 'TRUE'), sample('pause', 500, 'FALSE'), sample('start', 50, 'FALSE'),
];

test('the step time is read from what the step shows, and nothing else', () => {
  assert.equal(stepMs('T 0 ms'), 0);
  assert.equal(stepMs('T 1000.25 ms'), 1000.25);
  for (const other of ['T UNKNOWN', 'UNKNOWN', '', null, undefined, '0 ms']) assert.equal(stepMs(other), null, String(other));
});

test('busy following Run passes, the sample of the scan that activated Pause included', () => {
  assert.equal(busyFollowsRun(right), true);
  // The check before this change failed on it.
  const old = (seen) => seen.filter((s) => s.pause === 'active').every((s) => s.busy === 'FALSE')
    && seen.some((s) => s.run === 'active' && s.busy === 'TRUE');
  assert.equal(old(right), false);
});

test('busy on while Pause has been active fails', () => {
  assert.equal(busyFollowsRun([...right, sample('pause', 450, 'TRUE')]), false);
  assert.equal(busyFollowsRun(right.map((s) => (s.pause === 'active' ? { ...s, busy: 'TRUE' } : s))), false);
});

test('busy never on while Run is active fails', () => {
  assert.equal(busyFollowsRun(right.map((s) => (s.run === 'active' ? { ...s, busy: 'FALSE' } : s))), false);
  // TRUE only in Run's first scan, when it still shows Start's Q, is not busy following Run.
  assert.equal(busyFollowsRun(right.map((s) => (s.run === 'active' ? { ...s, busy: s.runT === 0 ? 'TRUE' : 'FALSE' } : s))), false);
});

test('busy unreadable fails', () => {
  assert.equal(busyFollowsRun(right.map((s) => ({ ...s, busy: null }))), false);
  assert.equal(busyFollowsRun(right.map((s) => ({ ...s, busy: 'UNKNOWN' }))), false);
});

test('with no settled Pause, or no step time to read, nothing is judged and it fails', () => {
  assert.equal(busyFollowsRun(right.filter((s) => !(s.pause === 'active' && s.pauseT > 0))), false);
  assert.equal(busyFollowsRun(right.map((s) => ({ ...s, runT: null, pauseT: null }))), false);
  assert.equal(busyFollowsRun([]), false);
});

test('a task row has run only when its count is above 0', () => {
  for (const runs of ['1', '42']) assert.equal(taskHasRun({ runs }), true, runs);
  for (const runs of ['0', '', 'UNKNOWN', '-1', '1.5', null, undefined]) assert.equal(taskHasRun({ runs }), false, String(runs));
  assert.equal(taskHasRun(null), false);
});
