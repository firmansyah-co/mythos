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

  it('maps the first visible instruction back to its physical line for diagnostics and blame', () => {
    expect(parseStInterface('PROGRAM Main\nstep();\nEND_PROGRAM').bodyLine).toBe(2);
    expect(parseStInterface('PROGRAM Main\r\nVAR n : INT; END_VAR\r\n\r\nstep();\r\nEND_PROGRAM').bodyLine).toBe(4);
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

  it('reads a declaration that shares a line with the POU header and body', () => {
    const model = parseStInterface('PROGRAM Main VAR drive : Drive; END_VAR drive(Enable:=TRUE); END_PROGRAM');
    expect(model.header).toBe('PROGRAM Main');
    expect(model.rows.map((r) => r.name)).toEqual(['drive']);
    expect(model.body.trim()).toBe('drive(Enable:=TRUE);');
    expect(model.bodyLine).toBe(1);
    expect(model.footer).toBe('END_PROGRAM');
    expect(composeStInterface(model, model.rows, model.script, model.body).match(/END_PROGRAM/g)).toHaveLength(1);
  });

  it('supports compact declarations used by older sources', () => {
    const model = parseStInterface('FUNCTION_BLOCK Valve\nVAR_INPUT Run : BOOL; Stop : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n');
    expect(model.rows.map((row) => row.name)).toEqual(['Run', 'Stop']);
    expect(model.body).toBe('');
  });
});

describe('standalone named declarations', () => {
  it('keeps GVL identity and list-wide retention across Table and Script', () => {
    const input = 'VAR_GLOBAL Production RETAIN\n  Count : DINT := 4;\nEND_VAR\n';
    const model = parseStInterface(input);
    expect(model.rows).toEqual([{ name: 'Count', section: 'VAR_GLOBAL', type: 'DINT', initial: '4', retain: true }]);
    expect(composeStInterface(model, model.rows, serializeStDeclarations(model.rows), '')).toBe(input);
    expect(composeStInterface(model, [], '', '')).toBe('VAR_GLOBAL Production\nEND_VAR\n');
  });

  it('keeps interface headers and dotted FB names intact', () => {
    const model = parseStInterface('INTERFACE IDrive\nVAR_INPUT\n Enable : BOOL;\nEND_VAR\nEND_INTERFACE');
    expect(model.rows[0]?.section).toBe('VAR_INPUT');
    const updated = composeStInterface(model, model.rows, model.script, '');
    expect(updated).toMatch(/^INTERFACE IDrive/);
    expect(updated.trimEnd()).toMatch(/END_INTERFACE$/);
    const fb = parseStInterface('FUNCTION_BLOCK Valve IMPLEMENTS IDrive\nVAR\n m : Cell.Line.Motor;\nEND_VAR\nEND_FUNCTION_BLOCK');
    expect(fb.header).toBe('FUNCTION_BLOCK Valve IMPLEMENTS IDrive');
    expect(fb.rows[0]?.type).toBe('Cell.Line.Motor');
  });
});
