import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PANES, ProgramEditor } from '../ProgramEditor';
import { LibraryVariablesPanel } from '../LibraryVariablesPanel';
import { usePrograms } from '../programs';
import {
  byTestId,
  click,
  endTest,
  entryOf,
  paneOf,
  project,
  render,
  resetStores,
  server,
  settle,
  typeInto,
  unmountAll,
  until,
  useController,
  useSession,
  useShell,
} from './harness';
import { parseStDeclarations, parseStInterface, serializeStDeclarations } from '../stinterface';
import { composePlcopenInterface, parsePlcopenInterface } from '../pouinterface';
import { libraryBoxes, pinProblems } from '../libraryblocks';
import type { BoxDef } from '../ldcatalog';
import {
  idsFor as ldIdsFor,
  open as openLd,
  paramsOfInstance,
  write as writeLd,
} from '../ldmodel';
import {
  addNetwork as ldAddNetwork,
  canHidePin as ldCanHidePin,
  check as ldCheck,
  declareVariable as ldDeclareVariable,
  findEl,
  hiddenPinsOf as ldHiddenPinsOf,
  hidePin as ldHidePin,
  hideUnusedPins as ldHideUnusedPins,
  insert as ldInsert,
  setInstance as ldSetInstance,
  setInstanceParam as ldSetInstanceParam,
  setPin as ldSetPin,
  showAllPins as ldShowAllPins,
  showPin as ldShowPin,
} from '../ldedit';
import { open as openFbd, write as writeFbd } from '../fbdmodel';
import {
  addNetwork as fbdAddNetwork,
  canHidePin as fbdCanHidePin,
  check as fbdCheck,
  declareVariable as fbdDeclareVariable,
  findBoxIn,
  hiddenPinsOf as fbdHiddenPinsOf,
  hidePin as fbdHidePin,
  hideUnusedPins as fbdHideUnusedPins,
  insert as fbdInsert,
  setInstance as fbdSetInstance,
  setInstanceParam as fbdSetInstanceParam,
  setPinOperand as fbdSetPinOperand,
  setSinkText as fbdSetSinkText,
  showAllPins as fbdShowAllPins,
  showPin as fbdShowPin,
} from '../fbdedit';

const MOTOR_DRIVE: BoxDef = {
  name: 'MotorDrive',
  kind: 'functionBlock',
  group: 'Library',
  inputs: [
    { name: 'ENABLE', type: 'BOOL' },
    { name: 'SETPOINT', type: 'INT' },
    { name: 'BOOST', type: 'INT' },
  ],
  outputs: [
    { name: 'RUNNING', type: 'BOOL' },
    { name: 'SPEED', type: 'INT' },
    { name: 'CLAMPED', type: 'BOOL' },
  ],
  parameters: [
    { name: 'MaxSpeed', type: 'INT', default: '100' },
    { name: 'RampTime', type: 'TIME', default: 'T#2s' },
  ],
};

const LD_TEMPLATE = `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><dataTypes/><pous>
    <pou name="Main" pouType="program">
      <interface>
        <inputVars>
          <variable name="go"><type><BOOL/></type></variable>
          <variable name="sp"><type><INT/></type></variable>
        </inputVars>
        <outputVars>
          <variable name="out_speed"><type><INT/></type></variable>
        </outputVars>
        <localVars>
          <variable name="m1"><type><derived name="MotorDrive"/></type></variable>
        </localVars>
      </interface>
      <body><LD><leftPowerRail localId="1"><position x="0" y="0"/><connectionPointOut formalParameter=""/></leftPowerRail><rightPowerRail localId="2"><position x="400" y="0"/></rightPowerRail></LD></body>
    </pou>
  </pous></types>
</project>`;

const FBD_TEMPLATE = `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><dataTypes/><pous>
    <pou name="Main" pouType="program">
      <interface>
        <inputVars>
          <variable name="go"><type><BOOL/></type></variable>
          <variable name="sp"><type><INT/></type></variable>
        </inputVars>
        <outputVars>
          <variable name="out_speed"><type><INT/></type></variable>
        </outputVars>
        <localVars>
          <variable name="m1"><type><derived name="MotorDrive"/></type></variable>
        </localVars>
      </interface>
      <body><FBD/></body>
    </pou>
  </pous></types>
</project>`;

describe('VAR_INPUT CONSTANT interface round-trips', () => {
  it('parses and serializes VAR_INPUT CONSTANT in ST without combining RETAIN', () => {
    const src = `FUNCTION_BLOCK MotorDrive
VAR_INPUT CONSTANT
  MaxSpeed : INT := 100;
  RampTime : TIME := T#2s;
END_VAR
VAR_INPUT
  Enable : BOOL;
END_VAR
VAR_OUTPUT
  Running : BOOL;
END_VAR
  Running := Enable;
END_FUNCTION_BLOCK
`;
    const parsed = parseStInterface(src);
    expect(parsed.rows).toEqual([
      { name: 'MaxSpeed', type: 'INT', initial: '100', section: 'VAR_INPUT CONSTANT', retain: false },
      { name: 'RampTime', type: 'TIME', initial: 'T#2s', section: 'VAR_INPUT CONSTANT', retain: false },
      { name: 'Enable', type: 'BOOL', initial: '', section: 'VAR_INPUT', retain: false },
      { name: 'Running', type: 'BOOL', initial: '', section: 'VAR_OUTPUT', retain: false },
    ]);
    const serialized = serializeStDeclarations([
      { name: 'MaxSpeed', type: 'INT', initial: '100', section: 'VAR_INPUT CONSTANT', retain: true },
    ]);
    expect(serialized).toBe('VAR_INPUT CONSTANT\n  MaxSpeed : INT := 100;\nEND_VAR');
    expect(parseStDeclarations(serialized)[0]?.section).toBe('VAR_INPUT CONSTANT');
  });

  it('round-trips <inputVars constant="true"> and <structValue> in PLCopen TC6 interfaces', () => {
    const tc6 = `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><dataTypes/><pous>
    <pou name="MotorDrive" pouType="functionBlock">
      <interface>
        <inputVars constant="true">
          <variable name="MaxSpeed"><type><INT/></type><initialValue><simpleValue value="120"/></initialValue></variable>
        </inputVars>
        <inputVars>
          <variable name="Enable"><type><BOOL/></type></variable>
        </inputVars>
        <localVars>
          <variable name="sub">
            <type><derived name="InnerFb"/></type>
            <initialValue><structValue><value member="Gain"><simpleValue value="2.5"/></value></structValue></initialValue>
          </variable>
        </localVars>
      </interface>
      <body><FBD/></body>
    </pou>
  </pous></types>
</project>`;
    const parsed = parsePlcopenInterface(tc6);
    expect(parsed.error).toBeNull();
    expect(parsed.rows).toEqual([
      { name: 'MaxSpeed', type: 'INT', initial: '120', section: 'VAR_INPUT CONSTANT', retain: false },
      { name: 'Enable', type: 'BOOL', initial: '', section: 'VAR_INPUT', retain: false },
      { name: 'sub', type: 'InnerFb', initial: '(Gain := 2.5)', section: 'VAR', retain: false },
    ]);
    const rewritten = composePlcopenInterface(tc6, parsed.rows);
    expect(rewritten).toContain('constant="true"');
    expect(rewritten).toContain('<structValue>');
    expect(parsePlcopenInterface(rewritten).rows).toEqual(parsed.rows);
  });

  it('maps library parameters and respects intentionally hidden inputs in pinProblems', () => {
    const boxes = libraryBoxes({
      answer: {
        ok: true,
        diagnostics: [],
        blocks: [
          {
            name: 'MotorDrive',
            kind: 'function_block',
            inputs: [
              { name: 'Enable', type: 'BOOL' },
              { name: 'Setpoint', type: 'INT' },
              { name: 'Boost', type: 'INT' },
            ],
            parameters: [
              { name: 'MaxSpeed', type: 'INT', default: '100' },
              { name: 'RampTime', type: 'TIME', default: 'T#2s' },
            ],
            outputs: [{ name: 'Running', type: 'BOOL' }],
            result: null,
          },
        ],
      },
      error: null,
    });
    expect(boxes.why).toBeNull();
    expect(boxes.boxes?.[0]?.parameters).toEqual([
      { name: 'MaxSpeed', type: 'INT', default: '100' },
      { name: 'RampTime', type: 'TIME', default: 'T#2s' },
    ]);
    const def = boxes.boxes![0]!;
    // Without hiddenInputs, omitting BOOST warns as drift; when intentionally hidden, it stays silent.
    expect(pinProblems([{ formal: 'ENABLE' }, { formal: 'SETPOINT' }], [{ formal: 'RUNNING' }], def)).toEqual([
      'MotorDrive declares the input BOOST, which this box does not have.',
    ]);
    expect(pinProblems([{ formal: 'ENABLE' }, { formal: 'SETPOINT' }], [{ formal: 'RUNNING' }], def, ['BOOST'])).toEqual([]);
  });
});

describe('LD hide/show unused pins and FB parameters', () => {
  it('hides unused optional pins, protects wired/power pins, restores in declaration order, and persists <structValue>', () => {
    const opened = openLd(LD_TEMPLATE);
    if (!opened.ok) throw new Error(opened.error);
    const ids = ldIdsFor(opened.source);
    const own = [MOTOR_DRIVE];
    let m = opened.model;
    const step = (res: ReturnType<typeof ldAddNetwork>) => {
      if (!res.ok) throw new Error(res.error);
      m = res.model;
      return res;
    };
    step(ldAddNetwork(m, 0, 0));
    const ins = step(ldInsert(m, ids, { kind: 'network', pou: 0, net: 0 }, { kind: 'box', type: 'MotorDrive' }, own));
    const boxId = ins.sel?.kind === 'element' ? ins.sel.id : -1;
    step(ldSetInstance(m, ids, 0, boxId, 'm1'));
    step(ldSetPin(m, ids, 0, boxId, 'inputs', 'SETPOINT', 'sp'));
    step(ldSetPin(m, ids, 0, boxId, 'outputs', 'SPEED', 'out_speed'));

    const el = findEl(m, 0, boxId)!.el;
    expect(ldCanHidePin(el, 'inputs', 'ENABLE', MOTOR_DRIVE)).toBe(false); // powerIn
    expect(ldCanHidePin(el, 'inputs', 'SETPOINT', MOTOR_DRIVE)).toBe(false); // has operand
    expect(ldCanHidePin(el, 'inputs', 'BOOST', MOTOR_DRIVE)).toBe(true); // unused
    expect(ldCanHidePin(el, 'outputs', 'RUNNING', MOTOR_DRIVE)).toBe(false); // powerOut
    expect(ldCanHidePin(el, 'outputs', 'SPEED', MOTOR_DRIVE)).toBe(false); // has operand
    expect(ldCanHidePin(el, 'outputs', 'CLAMPED', MOTOR_DRIVE)).toBe(true); // unused

    // Hide all unused pins (BOOST and CLAMPED) in one edit
    step(ldHideUnusedPins(m, ids, 0, boxId, own));
    const afterHide = findEl(m, 0, boxId)!.el;
    expect(afterHide.inputs.map((p) => p.formal)).toEqual(['ENABLE', 'SETPOINT']);
    expect(afterHide.outputs.map((p) => p.formal)).toEqual(['RUNNING', 'SPEED']);
    expect(ldHiddenPinsOf(afterHide, MOTOR_DRIVE)).toEqual({
      inputs: [{ name: 'BOOST', type: 'INT' }],
      outputs: [{ name: 'CLAMPED', type: 'BOOL' }],
    });
    // Editor check must NOT produce false missing-pin warnings for intentionally hidden pins
    expect(ldCheck(m.pous[0]!, opened.source.pous[0]!.vars, own).elements.get(boxId)).toBeUndefined();

    // Customize VAR_INPUT CONSTANT parameter on local instance m1
    step(ldSetInstanceParam(m, 0, 'm1', 'MaxSpeed', '150'));
    step(ldSetInstanceParam(m, 0, 'm1', 'RampTime', 'T#500ms'));
    expect(paramsOfInstance(opened.source.pous[0]!.vars, m.pous[0], 'm1')).toEqual({
      MaxSpeed: '150',
      RampTime: 'T#500ms',
    });

    // Write XML & re-open: hiddenPins and <structValue> must survive round-trip cleanly!
    const written = writeLd(opened.source, m, ids).text;
    expect(written).toContain('urn:mythos:logic:hidden-pins');
    expect(written).toContain('<structValue><value member="MaxSpeed"><simpleValue value="150"/></value><value member="RampTime"><simpleValue value="T#500ms"/></value></structValue>');
    const reopened = openLd(written);
    if (!reopened.ok) throw new Error(reopened.error);
    expect(paramsOfInstance(reopened.source.pous[0]!.vars, reopened.model.pous[0], 'm1')).toEqual({
      MaxSpeed: '150',
      RampTime: 'T#500ms',
    });
    const reEl = findEl(reopened.model, 0, boxId)!.el;
    expect(reEl.inputs.map((p) => p.formal)).toEqual(['ENABLE', 'SETPOINT']);
    expect(reEl.outputs.map((p) => p.formal)).toEqual(['RUNNING', 'SPEED']);

    // Restore one pin and verify declaration order, then restore all and clear parameter back to default
    const ids2 = ldIdsFor(reopened.source);
    let m2 = reopened.model;
    const rShow = ldShowPin(m2, ids2, 0, boxId, 'inputs', 'BOOST', own);
    if (!rShow.ok) throw new Error(rShow.error);
    m2 = rShow.model;
    expect(findEl(m2, 0, boxId)!.el.inputs.map((p) => p.formal)).toEqual(['ENABLE', 'SETPOINT', 'BOOST']);
    const rAll = ldShowAllPins(m2, ids2, 0, boxId, own);
    if (!rAll.ok) throw new Error(rAll.error);
    m2 = rAll.model;
    expect(findEl(m2, 0, boxId)!.el.outputs.map((p) => p.formal)).toEqual(['RUNNING', 'SPEED', 'CLAMPED']);

    // Reset parameters back to defaults removes <initialValue>
    const c1 = ldSetInstanceParam(m2, 0, 'm1', 'MaxSpeed', '');
    if (!c1.ok) throw new Error(c1.error);
    const c2 = ldSetInstanceParam(c1.model, 0, 'm1', 'RampTime', '');
    if (!c2.ok) throw new Error(c2.error);
    const cleaned = writeLd(reopened.source, c2.model, ids2).text;
    expect(cleaned).not.toContain('<structValue>');
    expect(cleaned).not.toContain('urn:mythos:logic:hidden-pins');

    // Newly declared local instance in the same session can also receive parameter overrides
    const d1 = ldDeclareVariable(c2.model, 0, { name: 'm2', type: 'MotorDrive', section: 'localVars' }, reopened.source.pous[0]!.vars);
    if (!d1.ok) throw new Error(d1.error);
    const d2 = ldSetInstanceParam(d1.model, 0, 'm2', 'MaxSpeed', '80');
    if (!d2.ok) throw new Error(d2.error);
    expect(writeLd(reopened.source, d2.model, ids2).text).toContain(
      '<variable name="m2"><type><derived name="MotorDrive"/></type><initialValue><structValue><value member="MaxSpeed"><simpleValue value="80"/></value></structValue></initialValue></variable>'
    );

    // Refuses hiding a pin that has an operand
    expect(ldHidePin(m2, ids2, 0, boxId, 'inputs', 'SETPOINT', own).ok).toBe(false);
  });
});

describe('FBD hide/show unused pins and FB parameters', () => {
  it('hides unused FB pins in FBD, preserves connected pins & sole output, restores in order, and writes <structValue>', () => {
    const opened = openFbd(FBD_TEMPLATE);
    if (!opened.ok) throw new Error(opened.error);
    const ids = { next: opened.source.firstFree, used: new Set<number>() };
    const own = [MOTOR_DRIVE];
    let m = opened.model;
    const step = (res: ReturnType<typeof fbdAddNetwork>) => {
      if (!res.ok) throw new Error(res.error);
      m = res.model;
      return res;
    };
    step(fbdAddNetwork(m, 0, 0));
    const ins = step(fbdInsert(m, ids, { kind: 'network', pou: 0, net: 0 }, { kind: 'box', type: 'MotorDrive' }, own));
    const boxId = ins.sel?.kind === 'element' ? ins.sel.id : -1;
    step(fbdSetInstance(m, ids, 0, 0, boxId, 'm1'));
    step(fbdSetPinOperand(m, ids, { kind: 'pin', pou: 0, net: 0, box: boxId, formal: 'ENABLE' }, 'go'));
    step(fbdSetPinOperand(m, ids, { kind: 'pin', pou: 0, net: 0, box: boxId, formal: 'SETPOINT' }, 'sp'));
    const sink = step(fbdInsert(m, ids, { kind: 'element', pou: 0, net: 0, id: boxId }, { kind: 'assign' }, own));
    const sinkId = sink.sel?.kind === 'element' ? sink.sel.id : -1;
    step(fbdSetSinkText(m, ids, 0, 0, sinkId, 'out_speed'));

    const root = m.pous[0]!.networks[0]!.root!;
    const box = findBoxIn(root, boxId)!;
    expect(fbdCanHidePin(root, box, 'inputs', 'ENABLE', MOTOR_DRIVE)).toBe(false);
    expect(fbdCanHidePin(root, box, 'inputs', 'BOOST', MOTOR_DRIVE)).toBe(true);
    expect(fbdCanHidePin(root, box, 'outputs', 'RUNNING', MOTOR_DRIVE)).toBe(false); // has sink
    expect(fbdCanHidePin(root, box, 'outputs', 'SPEED', MOTOR_DRIVE)).toBe(true);
    expect(fbdCanHidePin(root, box, 'outputs', 'CLAMPED', MOTOR_DRIVE)).toBe(true);

    // Hide all unused pins in one edit
    step(fbdHideUnusedPins(m, ids, 0, 0, boxId, own));
    const afterHide = findBoxIn(m.pous[0]!.networks[0]!.root, boxId)!;
    expect(afterHide.inputs.map((p) => p.formal)).toEqual(['ENABLE', 'SETPOINT']);
    expect(afterHide.outputs.map((o) => o.formal)).toEqual(['RUNNING']);
    expect(fbdHiddenPinsOf(afterHide, MOTOR_DRIVE)).toEqual({
      inputs: [{ name: 'BOOST', type: 'INT' }],
      outputs: [
        { name: 'SPEED', type: 'INT' },
        { name: 'CLAMPED', type: 'BOOL' },
      ],
    });
    expect(fbdCheck(m.pous[0]!, opened.source.pous[0]!.vars, own).elements.get(boxId)).toBeUndefined();

    // Set FB parameter override & round-trip XML
    step(fbdSetInstanceParam(m, 0, 'm1', 'MaxSpeed', '220'));
    const written = writeFbd(opened.source, m, ids).text;
    expect(written).toContain('<value member="MaxSpeed"><simpleValue value="220"/></value>');
    expect(written).toContain('urn:mythos:logic:hidden-pins');
    const reopened = openFbd(written);
    if (!reopened.ok) throw new Error(reopened.error);
    const reBox = findBoxIn(reopened.model.pous[0]!.networks[0]!.root, boxId)!;
    expect(reBox.inputs.map((p) => p.formal)).toEqual(['ENABLE', 'SETPOINT']);
    expect(reBox.outputs.map((o) => o.formal)).toEqual(['RUNNING']);

    // Restore SPEED individually and check order, then Show all
    const ids2 = { next: reopened.source.firstFree, used: new Set<number>() };
    const s1 = fbdShowPin(reopened.model, ids2, 0, 0, boxId, 'outputs', 'CLAMPED', own);
    if (!s1.ok) throw new Error(s1.error);
    const s2 = fbdShowPin(s1.model, ids2, 0, 0, boxId, 'outputs', 'SPEED', own);
    if (!s2.ok) throw new Error(s2.error);
    expect(findBoxIn(s2.model.pous[0]!.networks[0]!.root, boxId)!.outputs.map((o) => o.formal)).toEqual([
      'RUNNING',
      'SPEED',
      'CLAMPED',
    ]);
    const sAll = fbdShowAllPins(s2.model, ids2, 0, 0, boxId, own);
    if (!sAll.ok) throw new Error(sAll.error);
    expect(findBoxIn(sAll.model.pous[0]!.networks[0]!.root, boxId)!.inputs.map((p) => p.formal)).toEqual([
      'ENABLE',
      'SETPOINT',
      'BOOST',
    ]);

    // Refuses hiding wired pin & refuses hiding the sole remaining output
    expect(fbdHidePin(sAll.model, ids2, 0, 0, boxId, 'inputs', 'ENABLE', own).ok).toBe(false);
    const d1 = fbdDeclareVariable(sAll.model, 0, { name: 'ext', type: 'MotorDrive', section: 'externalVars' }, reopened.source.pous[0]!.vars);
    if (!d1.ok) throw new Error(d1.error);
    expect(fbdSetInstanceParam(d1.model, 0, 'ext', 'MaxSpeed', '50').ok).toBe(false);
  });
});

describe('Clean canvas + Inspector Properties + Popovers (LD & FBD interactive DOM)', () => {
  beforeEach(() => {
    resetStores();
    useSession.setState({ phase: 'signed-in', user: { username: 'eng', display_name: 'Eng', role: 'engineer', via: 'session' } });
  });
  afterEach(() => {
    unmountAll();
    vi.unstubAllGlobals();
    endTest();
  });

  const LD_WITH_FB = `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><dataTypes/><pous><pou name="DriveLd" pouType="program">
    <interface><localVars>
      <variable name="start"><type><BOOL/></type></variable>
      <variable name="sp"><type><INT/></type></variable>
      <variable name="motor_run"><type><BOOL/></type></variable>
      <variable name="motor_rpm"><type><INT/></type></variable>
      <variable name="drv1">
        <type><derived name="MotorDrive"/></type>
        <initialValue><structValue><value member="MaxSpeed"><simpleValue value="180"/></value></structValue></initialValue>
      </variable>
    </localVars></interface>
    <body><LD>
      <leftPowerRail localId="1"><position x="0" y="0"/><connectionPointOut formalParameter=""/></leftPowerRail>
      <contact localId="4" width="30" height="20"><position x="50" y="60"/><connectionPointIn><relPosition x="0" y="10"/><connection refLocalId="1"/></connectionPointIn><connectionPointOut><relPosition x="30" y="10"/></connectionPointOut><variable>start</variable></contact>
      <block localId="5" width="140" height="100" typeName="MotorDrive" instanceName="drv1"><position x="120" y="40"/>
        <inputVariables>
          <variable formalParameter="ENABLE"><connectionPointIn><relPosition x="0" y="30"/><connection refLocalId="4"/></connectionPointIn></variable>
          <variable formalParameter="SETPOINT"><connectionPointIn><relPosition x="0" y="60"/><expression>sp</expression></connectionPointIn></variable>
          <variable formalParameter="BOOST"><connectionPointIn><relPosition x="0" y="80"/></connectionPointIn></variable>
        </inputVariables><inOutVariables/>
        <outputVariables>
          <variable formalParameter="RUNNING"><connectionPointOut><relPosition x="140" y="30"/></connectionPointOut></variable>
          <variable formalParameter="SPEED"><connectionPointOut><relPosition x="140" y="60"/></connectionPointOut></variable>
          <variable formalParameter="CLAMPED"><connectionPointOut><relPosition x="140" y="80"/></connectionPointOut></variable>
        </outputVariables>
      </block>
      <outVariable localId="6" width="90" height="20"><position x="280" y="90"/><connectionPointIn><relPosition x="0" y="10"/><connection refLocalId="5" formalParameter="SPEED"/></connectionPointIn><expression>motor_rpm</expression></outVariable>
      <coil localId="7" width="30" height="20"><position x="410" y="60"/><connectionPointIn><relPosition x="0" y="10"/><connection refLocalId="5" formalParameter="RUNNING"/></connectionPointIn><connectionPointOut><relPosition x="30" y="10"/></connectionPointOut><variable>motor_run</variable></coil>
      <rightPowerRail localId="2"><position x="480" y="0"/><connectionPointIn><connection refLocalId="7"/></connectionPointIn></rightPowerRail>
    </LD></body>
  </pou></pous></types>
</project>`;

  it('keeps LD network canvas clean, portals block properties to Inspector, and drives floating P and +N popovers with Undo', async () => {
    const libraryBlock = {
      name: 'MotorDrive',
      kind: 'function_block' as const,
      inputs: [
        { name: 'Enable', type: 'BOOL' },
        { name: 'Setpoint', type: 'INT' },
        { name: 'Boost', type: 'INT' },
      ],
      parameters: [
        { name: 'MaxSpeed', type: 'INT', default: '100' },
        { name: 'RampTime', type: 'TIME', default: 'T#2s' },
      ],
      outputs: [
        { name: 'Running', type: 'BOOL' },
        { name: 'Speed', type: 'INT' },
        { name: 'Clamped', type: 'BOOL' },
      ],
      result: null,
      source: 'logic/library/MotorDrive.st',
    };
    server({
      programs: [{ entry: entryOf('DriveLd', { language: 'ld' }), source: LD_WITH_FB }],
      library: { MotorDrive: 'FUNCTION_BLOCK MotorDrive END_FUNCTION_BLOCK' },
      compileLibrary: () => ({ ok: true, diagnostics: [], blocks: [libraryBlock] }),
    });
    useShell.setState({ project: project('plant'), view: 'project' });
    useController.setState({ activeProjectId: 'plant' });
    await settle();
    const container = render(<ProgramEditor name="DriveLd" />);
    await settle();
    await until('LD editor and P1 badge render', () => byTestId(container, 'block-param-badge'));

    // Click the P1 badge -> opens floating Parameters popover AND portals properties into Inspector (never under the network!).
    act(() => {
      byTestId(container, 'block-param-badge')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    expect(byTestId(container, 'box-params-popover')).not.toBeNull();
    const netEl = byTestId(container, 'ld-network')!;
    expect(netEl.querySelector('[data-testid="ld-fields"]')).toBeNull();
    expect(netEl.querySelector('.ld-selection-tools')).toBeNull();
    const insp = paneOf(container, 'inspector', PANES.program)!;
    expect(insp.querySelector('[data-testid="ld-fields"]')).not.toBeNull();

    // Edit MaxSpeed in the floating popover & verify XML updates
    const maxInput = byTestId(container, 'box-params-popover')!.querySelector<HTMLInputElement>('[data-testid="box-param-input"][data-param="MaxSpeed"]')!;
    typeInto(maxInput, '240');
    act(() => {
      maxInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    expect(usePrograms.getState().programs[0]?.source).toContain('value="240"');

    // Hide unused pins from Inspector -> +2 badge appears on canvas
    click(byTestId(insp, 'box-hide-unused-pins'));
    await settle();
    const plusBadge = byTestId(container, 'block-hidden-pins-badge');
    expect(plusBadge?.querySelector('text')?.textContent).toBe('+2');

    // Click +2 canvas badge -> opens CODESYS pin checklist popover, toggle BOOST back on, then Undo
    act(() => {
      plusBadge?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    const pinsPopover = byTestId(container, 'block-pins-popover');
    expect(pinsPopover).not.toBeNull();
    const boostToggle = pinsPopover!.querySelector<HTMLInputElement>('[data-testid="popover-pin-toggle"][data-pin="BOOST"]')!;
    expect(boostToggle.checked).toBe(false);
    click(boostToggle);
    await settle();
    expect(byTestId(container, 'block-hidden-pins-badge')?.querySelector('text')?.textContent).toBe('+1');

    // Undo restores +2 hidden state cleanly
    click(byTestId(container, 'ld-undo'));
    await settle();
    expect(byTestId(container, 'block-hidden-pins-badge')?.querySelector('text')?.textContent).toBe('+2');

    // Double-click the start contact -> opens floating on-canvas inline operand input
    const contact = container.querySelector('[data-testid="ld-element"][data-kind="contact"]')!;
    act(() => {
      contact.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await settle();
    expect(byTestId(container, 'ld-inline-operand')).not.toBeNull();
  });

  it('offers VAR_INPUT CONSTANT (Parameters) in LibraryVariablesPanel with RETAIN disabled', () => {
    const onChange = vi.fn();
    const container = render(
      <LibraryVariablesPanel
        readOnly={false}
        graphical={false}
        pouType="FUNCTION_BLOCK"
        rows={[
          { name: 'MaxSpeed', type: 'INT', initial: '100', section: 'VAR_INPUT CONSTANT', retain: false },
          { name: 'Enable', type: 'BOOL', initial: '', section: 'VAR_INPUT', retain: false },
        ]}
        script=""
        onChange={onChange}
      />
    );
    const toggle = container.querySelector<HTMLButtonElement>('.variable-toggle');
    if (toggle && toggle.getAttribute('aria-expanded') !== 'true') click(toggle);
    const selects = [...container.querySelectorAll<HTMLSelectElement>('select[aria-label*="section"]')];
    expect(selects.length).toBeGreaterThan(0);
    expect([...selects[0]!.options].some((o) => o.value === 'VAR_INPUT CONSTANT')).toBe(true);
    const retainBoxes = [...container.querySelectorAll<HTMLInputElement>('input[aria-label^="Retain"]')];
    expect(retainBoxes[0]?.disabled).toBe(true);
    expect(retainBoxes[1]?.disabled).toBe(false);
  });
});
