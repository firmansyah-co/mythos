// Which names the live values of a data block ask a runtime for (D4b, R5, R7, R10): the copy each
// member is read from, the name the VM takes for it, what is not asked and why. The names are
// put to a fake that resolves them as the VM does (harness `vmWatch`), so a name the VM would
// not read, or would read from another program's copy, fails here.

import { describe, expect, it } from 'vitest';
import type { LoadedMember, LoadedRuntime } from '../bridge';
import { blockWatch, heldBlock, memberName, NOBODY_WRITES, PAST_THE_BOUND, programsOf, WATCH_BOUND } from '../live';
import { vmWatch, type Copy } from './harness';

const member = (name: string, type: string, writer: string | null): LoadedMember => ({ name, type, writer });

const runtime = (members: LoadedMember[], programs: string[] = ['Writer', 'Reader'], over: Partial<LoadedRuntime> = {}): LoadedRuntime => ({
  id: 'line1',
  program: programs.join(', '),
  version: programs.map(() => 'v1').join(', '),
  interval_ms: 100,
  mode: 'run',
  ...(programs.length > 1 ? { programs: programs.map((name) => ({ name, version: 'v1' })) } : {}),
  data: [{ name: 'Line', type: 'LineT', layout: '00000000000000aa', retain: false, members }],
  ...over,
});

/** The value each asked name reads, by row, from a VM holding `copies`. */
function read(r: LoadedRuntime, copies: Record<string, Copy>) {
  const { names, rows } = blockWatch(r, 'line');
  const answer = vmWatch(copies)(names, r.id);
  return rows.map((row) => {
    const found = answer.values.find((v) => v.variable === row.asked);
    return found === undefined ? null : found.error ?? found.value;
  });
}

describe('which copy a member of a data block is read from', () => {
  it("a member is read from its writer's copy", () => {
    const r = runtime([member('n', 'DINT', 'Writer'), member('m', 'DINT', 'Reader')]);
    const { names, rows } = blockWatch(r, 'Line');
    expect(names).toEqual(['Writer.Line.n', 'Reader.Line.m']);
    expect(rows.map((row) => row.readFrom)).toEqual(['Writer', 'Reader']);
    // Each copy holds another value for each member: only the writer's is the value every program takes.
    const copies = {
      Writer: { 'Line.n': { type: 'DINT', value: 7 }, 'Line.m': { type: 'DINT', value: 0 } },
      Reader: { 'Line.n': { type: 'DINT', value: 5 }, 'Line.m': { type: 'DINT', value: 3 } },
    };
    expect(read(r, copies)).toEqual([7, 3]);
  });

  it('a runtime of several programs is asked for each member with its program first; a runtime of one by the bare path', () => {
    const two = runtime([member('n', 'DINT', 'Writer')]);
    expect(blockWatch(two, 'Line').names).toEqual(['Writer.Line.n']);
    // Without `programs` (an older core), the runtime's `program` says how many it runs.
    const { programs: _left, ...older } = two;
    expect(programsOf(older)).toEqual(['Writer', 'Reader']);
    expect(blockWatch(older, 'Line').names).toEqual(['Writer.Line.n']);
    const one = runtime([member('n', 'DINT', 'Counter')], ['Counter']);
    expect(blockWatch(one, 'Line').names).toEqual(['Line.n']);
    expect(read(one, { Counter: { 'Line.n': { type: 'DINT', value: 4 } } })).toEqual([4]);
    // The names are spelled as the runtime's status gives them, whatever the editor was opened on.
    expect(memberName(true, 'Writer', 'Line', 'n')).toBe('Writer.Line.n');
    expect(blockWatch(two, 'LINE').rows[0]?.asked).toBe('Writer.Line.n');
  });

  it('a member no program writes is read from a program that declares the block', () => {
    // The first member (in member order) with a writer names a program that declares it.
    const r = runtime([member('ok', 'BOOL', null), member('n', 'DINT', 'Writer'), member('m', 'INT', 'Reader')]);
    const { names, rows } = blockWatch(r, 'Line');
    expect(rows[0]).toEqual({ member: 'ok', type: 'BOOL', writer: null, asked: 'Writer.Line.ok', readFrom: 'Writer', why: null });
    expect(names).toEqual(['Writer.Line.ok', 'Writer.Line.n', 'Reader.Line.m']);
    // A runtime of one program: that program.
    const one = runtime([member('ok', 'BOOL', null)], ['Counter']);
    expect(blockWatch(one, 'Line').rows[0]).toMatchObject({ asked: 'Line.ok', readFrom: 'Counter' });
    // Several programs and nobody writes any member: not asked, and said why.
    const nobody = runtime([member('ok', 'BOOL', null), member('n', 'DINT', null)]);
    const unread = blockWatch(nobody, 'Line');
    expect(unread.names).toEqual([]);
    expect(unread.rows.map((row) => [row.asked, row.why])).toEqual([
      [null, NOBODY_WRITES],
      [null, NOBODY_WRITES],
    ]);
    expect(NOBODY_WRITES).toBe('No program writes any member of this block, and the runtime does not say which program declares it.');
  });
});

describe('what is asked of a member by its type, and the bound of a watch', () => {
  it('asks only for a member with one value: a structure or an array member is said, not asked', () => {
    const r = runtime([member('rec', 'Recipe', 'Writer'), member('arr', 'ARRAY[0..3] OF INT', 'Writer'), member('w', 'WORD', 'Writer'), member('s', 'STRING[8]', 'Writer')]);
    const { names, rows } = blockWatch(r, 'Line');
    expect(names).toEqual(['Writer.Line.s']);
    expect(rows.map((row) => row.why)).toEqual([
      'A Recipe has no single value to show; its members are not listed here.',
      'A ARRAY[0..3] OF INT has no single value to show; its members are not listed here.',
      'A WORD has no single value to show; its members are not listed here.',
      null,
    ]);
  });

  it(`asks at most ${WATCH_BOUND} names, and counts the members with a value past them`, () => {
    const members = Array.from({ length: 300 }, (_, i) => member(`m${i}`, i === 0 ? 'Recipe' : 'INT', 'Writer'));
    const { names, rows, unread } = blockWatch(runtime(members), 'Line');
    expect(names).toHaveLength(256);
    expect(names[255]).toBe('Writer.Line.m256');
    // 299 members have a value; 256 are asked.
    expect(unread).toBe(43);
    expect(rows[257]).toMatchObject({ member: 'm257', asked: null, why: PAST_THE_BOUND });
    expect(rows.filter((row) => row.why === PAST_THE_BOUND)).toHaveLength(43);
  });

  it('reads the runtime’s own members and no block it does not hold; a member of another shape is left out', () => {
    expect(heldBlock(runtime([]), 'Other')).toBeNull();
    expect(blockWatch(runtime([]), 'Other')).toEqual({ names: [], rows: [], unread: 0 });
    expect(heldBlock({ ...runtime([]), data: undefined }, 'Line')).toBeNull();
    const odd = runtime([member('n', 'DINT', 'Writer'), { name: 'x', type: 'INT' } as unknown as LoadedMember]);
    expect(blockWatch(odd, 'Line').rows.map((row) => row.member)).toEqual(['n']);
  });
});
