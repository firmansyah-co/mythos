import { describe, expect, it } from 'vitest';
import { composePlcopenInterface, declarationScriptOf, parsePlcopenInterface, rowsFromDeclarationScript } from '../pouinterface';

const SOURCE = `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201"><types><pous><pou name="Motor" pouType="functionBlock">
  <interface>
    <inputVars><variable name="Enable"><type><BOOL/></type></variable></inputVars>
    <localVars><variable name="Latched"><type><BOOL/></type></variable></localVars>
    <inOutVars><variable name="Legacy"><type><BOOL/></type></variable></inOutVars>
    <tempVars><variable name="Scratch"><type><INT/></type></variable></tempVars>
  </interface>
  <body><FBD><inVariable localId="1"><position x="0" y="0"/><expression>Enable</expression></inVariable></FBD></body>
</pou></pous></types></project>`;

describe('PLCopen POU declaration interface', () => {
  it('reads supported rows and reports unsupported sections without inventing them', () => {
    const parsed = parsePlcopenInterface(SOURCE);
    expect(parsed.pouType).toBe('functionBlock');
    expect(parsed.rows.map((row) => `${row.section}:${row.name}`)).toEqual(['VAR_INPUT:Enable', 'VAR:Latched']);
    expect(parsed.unsupported).toEqual(['inOutVars', 'tempVars']);
  });

  it('preserves unsupported sections and the body while editing supported rows', () => {
    const parsed = parsePlcopenInterface(SOURCE);
    const next = composePlcopenInterface(SOURCE, [...parsed.rows, { name: 'Done', type: 'BOOL', initial: '', section: 'VAR_OUTPUT', retain: false }]);
    expect(next).toContain('name="Legacy"');
    expect(next).toContain('name="Scratch"');
    expect(next).toContain('name="Done"');
    expect(next).toContain('<FBD>');
  });

  it('round-trips an FC return in declaration Script mode without turning it into an output', () => {
    const script = declarationScriptOf([{ name: 'RETURN', type: 'BOOL', initial: '', section: 'RETURN', retain: false }, { name: 'Enable', type: 'BOOL', initial: '', section: 'VAR_INPUT', retain: false }]);
    const rows = rowsFromDeclarationScript(script);
    expect(script).toContain('RETURN : BOOL;');
    expect(rows.map((row) => row.section)).toEqual(['RETURN', 'VAR_INPUT']);
  });

  it('writes a derived FC return using the PLCopen derived type form', () => {
    const parsed = parsePlcopenInterface(SOURCE);
    const next = composePlcopenInterface(SOURCE, [{ name: 'RETURN', type: 'SpeedType', initial: '', section: 'RETURN', retain: false }, ...parsed.rows]);
    expect(next).toContain('<returnType><derived name="SpeedType"/></returnType>');
  });
});
