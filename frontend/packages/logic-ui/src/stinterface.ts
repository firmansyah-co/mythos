// Structured Text interface model. The workbench keeps declarations in the Variables panel and
// sends only the executable body to the program editor. The controller still stores one IEC source
// file, so this module composes the two views at the API boundary.
import { lineEnds } from './library';

export const ST_SECTIONS = ['VAR_INPUT', 'VAR_INPUT CONSTANT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR_GLOBAL', 'VAR_TEMP', 'VAR_STAT', 'VAR'] as const;
export type StSectionKind = (typeof ST_SECTIONS)[number];

export interface StVariableRow {
  name: string;
  type: string;
  initial: string;
  section: StSectionKind;
  retain: boolean;
}

export interface StInterfaceModel {
  prologue: string;
  header: string;
  footer: string;
  trailer: string;
  body: string;
  bodyLine: number;
  bodyEndLine: number;
  rows: StVariableRow[];
  script: string;
  parsed: boolean;
}

const SECTION_RE = /\b(VAR_INPUT\s+CONSTANT|VAR_INPUT|VAR_OUTPUT|VAR_IN_OUT|VAR_GLOBAL|VAR_TEMP|VAR_STAT|VAR)\b([^]*?)\bEND_VAR\b/gi;
// For compact imports a declaration may begin on the POU header line.
const INLINE_HEADER = /^(\s*(?:PROGRAM|FUNCTION_BLOCK|FUNCTION|INTERFACE)\s+[A-Za-z_]\w*(?:[ \t]+IMPLEMENTS[ \t]+[\w.]+)?(?:[ \t]*:[ \t]*[A-Za-z_]\w*)?)[ \t]+(?=VAR(?:_INPUT|_OUTPUT|_IN_OUT|_GLOBAL|_TEMP|_STAT)?\b)/i;
const HEADER_RE = /^(\s*(?:PROGRAM|FUNCTION_BLOCK|FUNCTION|INTERFACE)\b[^\r\n]*)(?:\r?\n|$)/i;
const FOOTER_RE = /^\s*END_(?:PROGRAM|FUNCTION_BLOCK|FUNCTION|INTERFACE)\s*$/im;
const NAME_RE = /^[A-Za-z_]\w*$/;

function sectionOf(value: string): StSectionKind {
  const candidate = value.trim().replace(/\s+/g, ' ').toUpperCase() as StSectionKind;
  return ST_SECTIONS.includes(candidate) ? candidate : 'VAR';
}

function parseRows(section: string, body: string): StVariableRow[] {
  const rows: StVariableRow[] = [];
  for (const statement of body.split(';')) {
    const clean = statement.replace(/\/\*[^]*?\*\//g, '').replace(/\/\/.*$/gm, '').trim();
    if (!clean) continue;
    const match = /^(.*?)(?:\s*:\s*)([^:=]+?)(?:\s*:=\s*([^]*))?$/.exec(clean);
    if (!match) continue;
    const names = (match[1] ?? '').split(',').map((name) => name.trim()).filter((name) => NAME_RE.test(name));
    const type = (match[2] ?? '').trim().replace(/\s+/g, ' ');
    if (!type || names.length === 0) continue;
    for (const name of names) rows.push({ name, type, initial: match[3]?.trim() ?? '', section: section as StSectionKind, retain: false });
  }
  return rows;
}

/** Parse the declaration script shown in the script mode of the Variables panel. */
export function parseStDeclarations(script: string): StVariableRow[] {
  const rows: StVariableRow[] = [];
  for (const match of script.matchAll(SECTION_RE)) {
    const section = sectionOf(match[1] ?? 'VAR');
    const rawBody = match[2] ?? '';
    const retain = /\bRETAIN\b/i.test(rawBody.split('\n')[0] ?? '');
    for (const row of parseRows(section, rawBody.replace(/^\s*RETAIN\b/i, ''))) rows.push({ ...row, retain });
  }
  return rows;
}

export function serializeStDeclarations(rows: StVariableRow[]): string {
  const grouped = new Map<string, StVariableRow[]>();
  for (const row of rows) grouped.set(row.section, [...(grouped.get(row.section) ?? []), row]);
  return [...grouped.entries()]
    .map(([section, entries]) => {
      const canRetain = section !== 'VAR_INPUT CONSTANT' && entries.some((row) => row.retain);
      return `${section}${canRetain ? ' RETAIN' : ''}\n${entries.map((row) => `  ${row.name} : ${row.type}${row.initial ? ` := ${row.initial}` : ''};`).join('\n')}\nEND_VAR`;
    })
    .join('\n\n');
}

/** Parse an IEC source into the declaration model and executable body. */
export function parseStInterface(input: string): StInterfaceModel {
  const source = lineEnds(input);
  // A named GVL has one section and no executable body. Keep the name
  // outside the editable declaration script to preserve the file identity.
  const global = /^\s*VAR_GLOBAL\s+([A-Za-z_]\w*)\b/i.exec(source);
  if (global) {
    const script = 'VAR_GLOBAL' + source.slice(global[0].length);
    return { header: global[0].trim(), prologue: '', footer: '', trailer: '', rows: parseStDeclarations(script),
      body: '', bodyLine: 1, bodyEndLine: 1, script, parsed: true };
  }
  const firstBodyLine = (offset: number) => source.slice(0, offset).split('\n').length
    + (/^\n+/.exec(source.slice(offset, footerStart))?.[0].length ?? 0);
  const inline = INLINE_HEADER.exec(source);
  const headerMatch = inline ?? HEADER_RE.exec(source);
  const headerEnd = headerMatch ? headerMatch[0].length : 0;
  const footerMatch = FOOTER_RE.exec(source) ?? (inline && /\bEND_(?:PROGRAM|FUNCTION_BLOCK|FUNCTION|INTERFACE)\s*$/i.exec(source));
  const footerStart = footerMatch?.index ?? source.length;
  const footer = footerMatch ? source.slice(footerStart, footerStart + footerMatch[0].length).trim() : '';
  const trailer = footerMatch ? source.slice(footerStart + footerMatch[0].length).replace(/^\n/, '') : '';
  const prologue = source.slice(0, headerMatch?.index ?? 0);
  const header = headerMatch?.[1]?.trim() ?? '';
  const matches = [...source.matchAll(SECTION_RE)].filter((match) => (match.index ?? 0) >= headerEnd && (match.index ?? 0) < footerStart);
  if (!headerMatch || matches.length === 0) {
    const body = source.slice(headerEnd, footerStart).replace(/^\n+|\n+$/g, '');
    return {
      prologue,
      header,
      footer,
      trailer,
      body,
      bodyLine: firstBodyLine(headerEnd),
      bodyEndLine: source.slice(0, footerStart).split('\n').length,
      rows: [],
      script: '',
      parsed: Boolean(headerMatch),
    };
  }
  const rows: StVariableRow[] = [];
  for (const match of matches) {
    const sectionText = match[1] ?? 'VAR';
    const section = sectionOf(sectionText);
    const rawBody = match[2] ?? '';
    const retain = /\bRETAIN\b/i.test(rawBody.split('\n')[0] ?? '');
    for (const row of parseRows(section, rawBody.replace(/^\s*RETAIN\b/i, ''))) rows.push({ ...row, retain });
  }
  const last = matches[matches.length - 1];
  if (!last) return { prologue, header, footer, trailer, body: '', bodyLine: 1, bodyEndLine: 1, rows, script: serializeStDeclarations(rows), parsed: true };
  const first = matches[0];
  const declarationStart = first?.index ?? headerEnd;
  const bodyStart = (last.index ?? headerEnd) + last[0].length;
  const body = source.slice(bodyStart, footerStart).replace(/^\n+|\n+$/g, '');
  const bodyLine = firstBodyLine(bodyStart);
  const script = source.slice(declarationStart, bodyStart).trim();
  return { prologue, header, footer, trailer, body, bodyLine, bodyEndLine: source.slice(0, footerStart).split('\n').length, rows, script, parsed: true };
}

/** Compose a controller source from a variable script/table and the executable body. */
export function composeStInterface(model: StInterfaceModel, rows: StVariableRow[], script: string, body: string): string {
  const declarations = script.trim() || serializeStDeclarations(rows);
  if (/^VAR_GLOBAL\b/i.test(model.header)) {
    const section = declarations || 'VAR_GLOBAL\nEND_VAR';
    return section.replace(/^VAR_GLOBAL\b/i, model.header).trimEnd() + '\n';
  }
  const pieces = [model.prologue.trimEnd(), model.header.trim(), declarations.trim(), body.trim(), model.footer.trim(), model.trailer.trim()].filter(Boolean);
  return `${pieces.join('\n\n')}\n`;
}

/** Convert a full-source diagnostic line into the body-editor line space. */
export function bodyDiagnosticLine(model: StInterfaceModel, line: number): number {
  return Math.max(1, line - model.bodyLine + 1);
}
