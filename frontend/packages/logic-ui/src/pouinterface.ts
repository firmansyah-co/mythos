// Declaration interfaces for library POUs. Structured Text already has a declaration parser in
// stinterface.ts. PLCopen TC6 keeps the same IEC sections as XML children of a POU interface,
// which this adapter edits without touching the graphical body.
import { TC6_NAMESPACE, child, children, tc6Pous } from './ladder';
import { parseStDeclarations, serializeStDeclarations, type StSectionKind } from './stinterface';

export type PlcSection = 'VAR_INPUT' | 'VAR_INPUT CONSTANT' | 'VAR_OUTPUT' | 'VAR_IN_OUT' | 'VAR' | 'VAR_TEMP' | 'RETURN';
export interface PouVariableRow {
  name: string;
  type: string;
  initial: string;
  section: PlcSection;
  retain: boolean;
}

const SECTION_ELEMENTS: Record<Exclude<PlcSection, 'RETURN'>, string> = {
  VAR_INPUT: 'inputVars',
  'VAR_INPUT CONSTANT': 'inputVars',
  VAR_OUTPUT: 'outputVars',
  VAR_IN_OUT: 'inOutVars',
  VAR: 'localVars',
  VAR_TEMP: 'tempVars',
};
const ELEMENT_SECTIONS = new Map<string, Exclude<PlcSection, 'RETURN'>>([
  ['inputVars', 'VAR_INPUT'],
  ['outputVars', 'VAR_OUTPUT'],
  ['inOutVars', 'VAR_IN_OUT'],
  ['localVars', 'VAR'],
  ['tempVars', 'VAR_TEMP'],
]);
const UNSUPPORTED_ELEMENTS = new Set(['inOutVars', 'tempVars', 'globalVars', 'accessVars']);

const typeNameOf = (variable: Element): string => {
  const type = child(variable, 'type');
  const first = type ? [...type.children][0] : null;
  if (!first) return 'UNKNOWN';
  return first.localName === 'derived' ? first.getAttribute('name') ?? 'UNKNOWN' : first.localName.toUpperCase();
};

const initialOf = (variable: Element): string => {
  const initial = child(variable, 'initialValue');
  if (!initial) return '';
  const simple = child(initial, 'simpleValue');
  if (simple) return simple.getAttribute('value') ?? '';
  const struct = child(initial, 'structValue');
  if (struct) {
    const entries = children(struct, 'value')
      .map((entry) => {
        const member = entry.getAttribute('member')?.trim() ?? '';
        const val = child(entry, 'simpleValue')?.getAttribute('value') ?? '';
        return member && val ? `${member} := ${val}` : '';
      })
      .filter(Boolean);
    return entries.length > 0 ? `(${entries.join(', ')})` : '';
  }
  return '';
};

const variableRowsOf = (pou: Element): PouVariableRow[] => {
  const iface = child(pou, 'interface');
  if (!iface) return [];
  const rows: PouVariableRow[] = [];
  for (const section of children(iface)) {
    if (UNSUPPORTED_ELEMENTS.has(section.localName)) continue;
    const base = ELEMENT_SECTIONS.get(section.localName);
    if (!base) continue;
    const constant = section.getAttribute('constant') === 'true' || section.getAttribute('constant') === '1';
    const kind: PlcSection = base === 'VAR_INPUT' && constant ? 'VAR_INPUT CONSTANT' : base;
    const sectionRetain = section.getAttribute('retain') === 'true' || section.getAttribute('retain') === '1';
    for (const variable of children(section, 'variable')) {
      rows.push({
        name: variable.getAttribute('name') ?? '',
        type: typeNameOf(variable),
        initial: initialOf(variable),
        section: kind,
        retain: !constant && (sectionRetain || variable.getAttribute('retain') === 'true'),
      });
    }
  }
  const returnType = child(iface, 'returnType');
  const returnChild = returnType ? [...returnType.children][0] : null;
  if (returnChild) rows.unshift({ name: 'RETURN', type: returnChild.localName === 'derived' ? returnChild.getAttribute('name') ?? 'UNKNOWN' : returnChild.localName.toUpperCase(), initial: '', section: 'RETURN', retain: false });
  return rows;
};

export function parsePlcopenInterface(source: string): { rows: PouVariableRow[]; error: string | null; pouType: string; unsupported: string[] } {
  const read = tc6Pous(source);
  if (!read.ok) return { rows: [], error: read.error, pouType: '', unsupported: [] };
  const pou = read.pous[0];
  if (!pou) return { rows: [], error: 'the document has no POU', pouType: '', unsupported: [] };
  const iface = child(pou, 'interface');
  const unsupported = iface ? children(iface).filter((section) => UNSUPPORTED_ELEMENTS.has(section.localName)).map((section) => section.localName) : [];
  return { rows: variableRowsOf(pou), error: null, pouType: pou.getAttribute('pouType') ?? '', unsupported };
}

const elementNameFor = (section: PlcSection): string | null => section === 'RETURN' ? null : SECTION_ELEMENTS[section];

function setType(variable: Element, type: string): void {
  const doc = variable.ownerDocument;
  if (!doc) return;
  let typeNode = child(variable, 'type');
  if (!typeNode) {
    typeNode = doc.createElementNS(TC6_NAMESPACE, 'type');
    variable.insertBefore(typeNode, variable.firstChild);
  }
  while (typeNode.firstChild) typeNode.removeChild(typeNode.firstChild);
  typeNode.appendChild(createTypeElement(doc, type));
}

function createTypeElement(doc: Document, type: string): Element {
  const safe = type.trim().replace(/[^A-Za-z0-9_]/g, '') || 'BOOL';
  const primitive = /^(BOOL|SINT|INT|DINT|LINT|USINT|UINT|UDINT|ULINT|REAL|LREAL|TIME|DATE|TOD|DT|STRING|WSTRING|BYTE|WORD|DWORD|LWORD)$/i.test(safe);
  const typeElement = doc.createElementNS(TC6_NAMESPACE, primitive ? safe.toUpperCase() : 'derived');
  if (!primitive) typeElement.setAttribute('name', safe);
  return typeElement;
}

function parseNamedInitial(value: string): Array<[string, string]> | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return null;
  const out: Array<[string, string]> = [];
  for (const part of inner.split(',')) {
    const m = /^\s*([A-Za-z_]\w*)\s*:=\s*(.+?)\s*$/.exec(part);
    if (!m) return null;
    out.push([m[1] as string, m[2] as string]);
  }
  return out;
}

function setInitial(variable: Element, value: string): void {
  const doc = variable.ownerDocument;
  if (!doc) return;
  const old = child(variable, 'initialValue');
  if (old) variable.removeChild(old);
  if (value.trim() === '') return;
  const initial = doc.createElementNS(TC6_NAMESPACE, 'initialValue');
  const named = parseNamedInitial(value);
  if (named) {
    const struct = doc.createElementNS(TC6_NAMESPACE, 'structValue');
    for (const [member, raw] of named) {
      const entry = doc.createElementNS(TC6_NAMESPACE, 'value');
      entry.setAttribute('member', member);
      const simple = doc.createElementNS(TC6_NAMESPACE, 'simpleValue');
      simple.setAttribute('value', raw);
      entry.appendChild(simple);
      struct.appendChild(entry);
    }
    initial.appendChild(struct);
  } else {
    const simple = doc.createElementNS(TC6_NAMESPACE, 'simpleValue');
    simple.setAttribute('value', value);
    initial.appendChild(simple);
  }
  variable.appendChild(initial);
}

/** Replace only the POU interface in a PLCopen source. The body and all graphical localIds stay intact. */
export function composePlcopenInterface(source: string, rows: PouVariableRow[]): string {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(source, 'application/xml');
  } catch {
    return source;
  }
  const root = doc.documentElement;
  const types = child(root, 'types');
  const pous = types ? child(types, 'pous') : null;
  const pou = pous ? children(pous, 'pou')[0] : null;
  if (!root || !pou) return source;
  const old = child(pou, 'interface');
  const iface = old ?? doc.createElementNS(TC6_NAMESPACE, 'interface');
  if (!old) pou.insertBefore(iface, pou.firstChild);
  // Keep unsupported interface sections and metadata intact. They may be refused by the
  // compiler, but this editor must never erase a construct it does not understand.
  for (const section of [...iface.children]) {
    if (section.localName === 'inputVars' || section.localName === 'outputVars' || section.localName === 'localVars' || section.localName === 'returnType') iface.removeChild(section);
  }
  for (const row of rows) {
    if (row.section === 'RETURN') {
      const ret = doc.createElementNS(TC6_NAMESPACE, 'returnType');
      ret.appendChild(createTypeElement(doc, row.type));
      iface.appendChild(ret);
      continue;
    }
    const name = elementNameFor(row.section);
    if (!name) continue;
    const isConstant = row.section === 'VAR_INPUT CONSTANT';
    let group = children(iface, name).find((g) => {
      const gConst = g.getAttribute('constant') === 'true' || g.getAttribute('constant') === '1';
      return gConst === isConstant;
    });
    if (!group) {
      group = doc.createElementNS(TC6_NAMESPACE, name);
      if (isConstant) group.setAttribute('constant', 'true');
      iface.appendChild(group);
    }
    const variable = doc.createElementNS(TC6_NAMESPACE, 'variable');
    variable.setAttribute('name', row.name);
    if (row.retain && !isConstant) variable.setAttribute('retain', 'true');
    setType(variable, row.type);
    setInitial(variable, row.initial);
    group.appendChild(variable);
  }
  return new XMLSerializer().serializeToString(doc);
}

/** A declaration script for the same rows, useful for the Script toggle beside a graphical POU. */
export const declarationScriptOf = (rows: PouVariableRow[]): string => {
  const result = rows.find((row) => row.section === 'RETURN');
  const rest = rows.filter((row) => row.section !== 'RETURN').map((row) => ({ ...row, section: row.section as StSectionKind }));
  return [result ? `RETURN : ${result.type};` : '', serializeStDeclarations(rest)].filter(Boolean).join('\n\n');
};

export const rowsFromDeclarationScript = (script: string): PouVariableRow[] => {
  const returns: PouVariableRow[] = [];
  const rest = script.replace(/^\s*RETURN\s*:\s*([^;]+);?\s*$/gim, (_all, type: string) => {
    returns.push({ name: 'RETURN', type: type.trim(), initial: '', section: 'RETURN', retain: false });
    return '';
  });
  return [...returns, ...parseStDeclarations(rest).map((row) => ({ ...row, section: row.section as PlcSection }))];
};
