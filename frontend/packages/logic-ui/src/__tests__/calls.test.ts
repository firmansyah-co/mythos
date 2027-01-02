import { describe, expect, it } from 'vitest';
import { catalog, category, instanceName, makeCall } from '../calls';
import { findBox, type BoxDef } from '../ldcatalog';

const timer = findBox('TON', [])!;
const scale: BoxDef = {
  kind: 'function',
  group: 'Library',
  name: 'PumpScale',
  inputs: [{ name: 'VAL', type: 'INT' }],
  outputs: [{ name: 'OUT', type: 'REAL' }],
};

describe('the shared Fn catalogue', () => {
  it('keeps compatible state and rejects name collisions case-insensitively', () => {
    const vars = [
      { name: 'Ton1', type: 'TON' },
      { name: 'ton2', type: 'BOOL' },
    ];
    expect(instanceName('TON', vars)).toBe('ton3');
    expect(makeCall(timer, 'ld', vars, 'ton1', [], '')).toMatchObject({ declare: false, instance: 'Ton1' });
    expect(makeCall(timer, 'fbd', vars, 'TON2', [], '')).toContain('BOOL');
    expect(makeCall(timer, 'st', vars, 'ton3', ['go', 'T#5s'], '')).toMatchObject({ declare: true, text: 'ton3(IN := go, PT := T#5s);' });
  });
  it('filters by language, names, package and the transition result', () => {
    const all = catalog('st', [scale, { ...scale, name: 'PumpScale' }, { ...scale, name: 'Self' }], 'self');
    expect(all.filter((d) => d.group === 'Library')).toEqual([scale]);
    expect(catalog('ld', [scale, timer], 'Another', true).every(d => d.kind === 'function')).toBe(true);
    expect(category(scale)).toBe('Project');
    expect(category({ ...scale, package: 'pkg' })).toBe('Packages');
    expect(catalog('fbd', []).some((d) => d.name === 'AND')).toBe(true);
    const conditions = catalog('expression', [scale, timer]);
    expect(conditions.every((d) => d.kind === 'function' && d.outputs[0]?.type === 'BOOL')).toBe(true);
    expect(conditions.some((d) => d.name === 'GT')).toBe(true);
  });
  it('requires all inputs and an assignment in action statement context', () => {
    expect(makeCall(scale, 'st', [], '', [], '')).toContain('expression');
    expect(makeCall(scale, 'action', [], '', ['raw'], '')).toContain('result');
    expect(makeCall(scale, 'action', [], '', ['raw'], 'scaled')).toMatchObject({ text: 'scaled := PumpScale(raw);', declare: false });
  });
});
