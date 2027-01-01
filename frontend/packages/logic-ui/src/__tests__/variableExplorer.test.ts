import { expect, it } from 'vitest';
import { reading } from '../VariableExplorer';
import { runtimeOf, watchOf } from './harness';

it('ages loaded readings, distinguishes forced false and never presents a skipped FC as live', () => {
  const watch = watchOf({}, 'run', { age_ms: 0, fresh_ms: 500, scan_age_us: 30, max_scan_us: 100 })(['x']);
  const page = { ...watch, system: runtimeOf('Tank', { interval_ms: 20 }), total: 1 };
  const sample = { page, sent: 5000, key: 'plant/Tank' };
  const point = { variable: 'x', value: false, type: 'BOOL', error: null };
  expect(reading(sample, point, 5050)).toEqual('Current');
  expect(reading(sample, { ...point, forced: true }, 5050)).toEqual('FORCED');
  expect(reading(sample, point, 9000)).toEqual('STALE');
  expect(reading(sample, { ...point, value: null, error: 'NOT CALLED' }, 5050)).toEqual('NOT CALLED');
  expect(reading(sample, { ...point, value: null }, 5050)).toEqual('UNKNOWN');
});
