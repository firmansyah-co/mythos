import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import * as ld from '../ldmodel';
import * as sfc from '../sfcmodel';

// Generated and checked in plugins/logic/src/diagram/tests.rs.
const fixture = (name: string) =>
  readFileSync(resolve(__dirname, '../../../../../plugins/logic/tests/diagrams', name + '.xml'), 'utf8').replaceAll('\r\n', '\n');

it.each(['parallel', 'timer'])('opens the MCP %s as editable ladder and keeps the saved XML', (name) => {
  const text = fixture(name);
  const read = ld.open(text);
  if (!read.ok) throw new Error(read.error);
  const nets = read.model.pous[0]!.networks;
  expect(nets).toHaveLength(1);
  expect(nets[0]!.rung, nets[0]!.why ?? '').toBeTruthy();
  expect(ld.write(read.source, read.model, ld.idsFor(read.source)).text).toBe(text);
});

it.each(['alternative', 'simultaneous'])('opens the MCP %s fork as an editable chart and keeps the saved XML', (name) => {
  const text = fixture(name);
  const read = sfc.open(text);
  if (!read.ok) throw new Error(read.error);
  const pou = read.model.pous[0]!;
  expect(pou.why).toBeNull();
  expect(pou.charts).toHaveLength(1);
  expect(sfc.write(read.source, read.model, { next: read.source.firstFree, used: new Set() })).toBe(text);
});
