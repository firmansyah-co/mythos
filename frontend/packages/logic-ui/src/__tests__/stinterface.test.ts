import { describe, expect, it } from 'vitest';
import { composeStInterface, parseStDeclarations, parseStInterface, serializeStDeclarations } from '../stinterface';

describe('Structured Text variable interface', () => {
  it('splits declarations from executable body and composes them back', () => {
    const source = 'PROGRAM Mixer\nVAR_INPUT\n  Enable : BOOL;\nEND_VAR\nVAR_OUTPUT\n  Speed : INT := 10;\nEND_VAR\n  Speed := Enable;\nEND_PROGRAM\n';
    const model = parseStInterface(source);
    expect(model.rows).toEqual([
      { name: 'Enable', type: 'BOOL', initial: '', section: 'VAR_INPUT', retain: false },
      { name: 'Speed', type: 'INT', initial: '10', section: 'VAR_OUTPUT', retain: false },
    ]);
    expect(model.body).toBe('  Speed := Enable;');
    expect(composeStInterface(model, model.rows, model.script, model.body)).toContain('VAR_INPUT');
    expect(composeStInterface(model, model.rows, model.script, model.body)).toContain('Speed := Enable;');
  });

  it('keeps declaration section and retain metadata in table serialization', () => {
    const rows = parseStDeclarations('VAR_INPUT RETAIN\n  A : BOOL;\nEND_VAR\nVAR\n  Count : DINT := 2;\nEND_VAR');
    expect(rows).toEqual([
      { name: 'A', type: 'BOOL', initial: '', section: 'VAR_INPUT', retain: true },
      { name: 'Count', type: 'DINT', initial: '2', section: 'VAR', retain: false },
    ]);
    expect(serializeStDeclarations(rows)).toContain('VAR_INPUT RETAIN');
    expect(serializeStDeclarations(rows)).toContain('Count : DINT := 2;');
  });

  it('supports compact declarations used by older sources', () => {
    const model = parseStInterface('FUNCTION_BLOCK Valve\nVAR_INPUT Run : BOOL; Stop : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n');
    expect(model.rows.map((row) => row.name)).toEqual(['Run', 'Stop']);
    expect(model.body).toBe('');
  });
});
