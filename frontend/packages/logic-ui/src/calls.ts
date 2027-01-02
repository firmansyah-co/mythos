import { STANDARD, type BoxDef } from './ldcatalog';
import { FBD_STANDARD } from './fbdcatalog';
import { LIBRARY_GROUP } from './libraryblocks';
import type { VarInfo } from './ldmodel';

export type CallSite = 'ld' | 'fbd' | 'expression' | 'action' | 'st';
export type CallVariable = Pick<VarInfo, 'name' | 'type'>;
export interface CallChoice {
  def: BoxDef;
  instance?: string;
  declare: boolean;
  text: string;
}

export function instanceName(type: string, vars: readonly CallVariable[]): string {
  const base = type
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+$/, '');
  for (let n = 1; ; n += 1) {
    const name = `${base}${n}`;
    if (!vars.some((v) => v.name.toLowerCase() === name)) return name;
  }
}

export const signature = (def: BoxDef) =>
  `${def.name}(${def.inputs.map((p) => `${p.name}: ${p.type}`).join(', ')})${def.outputs.length ? ' → ' + def.outputs.map((p) => (def.kind === 'function' ? p.type : `${p.name}: ${p.type}`)).join(', ') : ''}`;

export function catalog(site: CallSite, own: readonly BoxDef[], exclude?: string, stateless = false): BoxDef[] {
  const names = new Set([exclude?.toUpperCase()]);
  return [...own, ...(site === 'fbd' ? FBD_STANDARD : STANDARD)].filter((def) => {
    const key = def.name.toUpperCase();
    if (names.has(key) || (stateless && def.kind === 'functionBlock')) return false;
    names.add(key);
    return site !== 'expression' || (def.kind === 'function' && def.outputs[0]?.type === 'BOOL');
  });
}
export function category(def: BoxDef) {
  if (def.group === LIBRARY_GROUP) return def.package ? 'Packages' : 'Project';
  if (['Compare', 'Math', 'Bit logic', 'Move'].includes(def.group)) return 'Math & logic';
  return def.group === 'This document' ? 'Project' : 'Standard';
}

export function makeCall(
  def: BoxDef,
  site: CallSite,
  vars: readonly CallVariable[],
  instance: string,
  inputs: string[],
  target: string
): CallChoice | string {
  const fb = def.kind === 'functionBlock';
  const existing = fb && vars.find((v) => v.name.toLowerCase() === instance.toLowerCase());
  if (fb && (!/^[a-z_]\w*$/i.test(instance) || instance.includes('__') || instance.endsWith('_'))) return 'Choose an IEC instance name.';
  if (existing && existing.type.toLowerCase() !== def.name.toLowerCase())
    return `${existing.name} is already declared as ${existing.type}.`;
  const callName = fb ? (existing ? existing.name : instance) : def.name;
  const result: CallChoice = { def, declare: fb && !existing, ...(fb ? { instance: callName } : {}), text: '' };
  if (site === 'ld' || site === 'fbd') return result;
  const args = def.inputs.map((p, i) => {
    const value = inputs[i]?.trim();
    if (!value) return '';
    return fb ? `${p.name} := ${value}` : value;
  });
  if (args.includes('')) return 'Enter an expression for each input.';
  if (!fb && site === 'action' && !target.trim()) return 'Choose a variable for the result.';
  const call = `${callName}(${args.join(', ')})`;
  result.text = fb ? call + ';' : site === 'action' ? `${target.trim()} := ${call};` : call;
  return result;
}
