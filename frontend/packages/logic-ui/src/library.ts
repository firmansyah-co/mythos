// The project's library (ADR-014 §2.8, D4c): the Structured Text sources of functions and
// function blocks that every program of the project is compiled with, under `logic/library/`.
// Its five routes, what they answer, and the few pure rules this UI needs to show them. The
// rules the logic module owns (what a name may be, which names are one) are not repeated here:
// the module answers them, and its words are shown.

import { refusalText, type ApiRefusal } from '@mythos/workbench-sdk';
import { host, type Diagnostic } from './bridge';

/** The library source editor's kind; its target is the source's name. */
export const LIBRARY_EDITOR = 'logic-library';
/** Sent by the logic module after a library source was saved or deleted. */
export const LIBRARY_CHANGED_EVENT = 'LOGIC_LIBRARY_CHANGED';
export type LibraryLanguage = 'st' | 'ld' | 'fbd' | 'sfc';
/**
 * Sent by the data module after each write of a user type or a data block (plugins/data,
 * `DATA_CHANGED_EVENT`). Followed here by its name: every program and the library are compiled
 * with the project's types and blocks, so a check made before it is of earlier ones.
 */
export const DATA_CHANGED_EVENT = 'DATA_CHANGED';

/**
 * The project a stream event is about, when its data names one. Of `DATA_CHANGED` nothing else
 * is read: whatever it says changed, a check made before it is of earlier types and blocks.
 */
export function projectOf(data: unknown): string | null {
  if (data === null || typeof data !== 'object') return null;
  const project = (data as Record<string, unknown>).project;
  return typeof project === 'string' ? project : null;
}

/** What `POST /library/check` answers: whether the library compiles with the draft put in. */
export interface LibraryCheck {
  ok: boolean;
  diagnostics: Diagnostic[];
  /**
   * Present only when the project's user types and data blocks do not check, so the library was
   * checked without them: why, in the shape of the diagnostics.
   */
  project_problems?: Diagnostic[];
  /**
   * Only when `ok` is true: each FUNCTION and FUNCTION_BLOCK the library declares, in the
   * module's order (`check_logic_library`). Absent when the library does not check.
   */
  blocks?: LibraryBlock[];
}

/** A pin of a library block, as the module answers it: the name as declared, the type as a program writes it. */
export interface Pin {
  name: string;
  type: string;
}

/** A `VAR_INPUT CONSTANT` parameter of a library function block. */
export interface BlockParameter {
  name: string;
  type: string;
  default?: string;
}

/**
 * A function or function block of the project's library, as `POST /library/check` answers it:
 * its VAR_INPUT and VAR_OUTPUT variables in declaration order, optional VAR_INPUT CONSTANT
 * parameters, and a function's result type (`null` for a function block).
 */
export type LibraryBlock = {
  source?: string;
  package?: string;
  name: string;
  kind: 'function' | 'function_block';
  inputs: Pin[];
  parameters?: BlockParameter[];
  outputs: Pin[];
  result: string | null;
};

export type LibraryDeclarationKind = 'function' | 'function-block';

/** A valid editable ST declaration used by the central Project Add command. */
export function libraryDeclarationTemplate(name: string, kind: LibraryDeclarationKind | 'interface' | 'gvl'): string {
  if (kind === 'interface') return `INTERFACE ${name}\nVAR_INPUT\n  Enable : BOOL;\nEND_VAR\nVAR_OUTPUT\n  Active : BOOL;\nEND_VAR\nEND_INTERFACE\n`;
  if (kind === 'gvl') return `VAR_GLOBAL ${name}\n  Enabled : BOOL;\nEND_VAR\n`;
  if (kind === 'function') {
    return `FUNCTION ${name} : BOOL\nVAR_INPUT\n  Enable : BOOL;\nEND_VAR\n\n  ${name} := Enable;\nEND_FUNCTION\n`;
  }
  return `FUNCTION_BLOCK ${name}\nVAR_INPUT\n  Enable : BOOL;\nEND_VAR\nVAR_OUTPUT\n  Active : BOOL;\nEND_VAR\n\n  Active := Enable;\nEND_FUNCTION_BLOCK\n`;
}

/** A minimal PLCopen TC6 declaration for a graphical FC or FB library source. */
export function graphicalLibraryDeclarationTemplate(name: string, kind: LibraryDeclarationKind, language: Exclude<LibraryLanguage, 'st'>): string {
  const pouType = kind === 'function' ? 'function' : 'functionBlock';
  const interfaceXml = kind === 'function'
    ? '<returnType><BOOL/></returnType><inputVars><variable name="Enable"><type><BOOL/></type></variable></inputVars>'
    : '<inputVars><variable name="Enable"><type><BOOL/></type></variable></inputVars><outputVars><variable name="Active"><type><BOOL/></type></variable></outputVars>';
  const target = kind === 'function' ? name : 'Active';
  const body = language === 'ld'
    ? `<LD><leftPowerRail localId="1"><position x="0" y="0"/><connectionPointOut formalParameter=""/></leftPowerRail><contact localId="2"><position x="100" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><connectionPointOut/><variable>Enable</variable></contact><coil localId="3"><position x="200" y="0"/><connectionPointIn><connection refLocalId="2"/></connectionPointIn><connectionPointOut/><variable>${target}</variable></coil><rightPowerRail localId="4"><position x="300" y="0"/><connectionPointIn><connection refLocalId="3"/></connectionPointIn></rightPowerRail></LD>`
    : language === 'fbd'
      ? `<FBD><inVariable localId="1"><position x="0" y="0"/><connectionPointOut/><expression>Enable</expression></inVariable><outVariable localId="2"><position x="200" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><expression>${target}</expression></outVariable></FBD>`
      : `<SFC><step localId="1" name="Start" initialStep="true"><position x="0" y="0"/><connectionPointOut formalParameter=""/><connectionPointOutAction formalParameter=""/></step><actionBlock localId="2"><position x="200" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><action localId="3" qualifier="N"><relPosition x="0" y="0"/><reference name="Assign"/></action></actionBlock></SFC>`;
  const actions = language === 'sfc' ? `<actions><action name="Assign"><body><ST><xhtml:p><![CDATA[${target} := Enable;]]></xhtml:p></ST></body></action></actions>` : '';
  return `<?xml version="1.0" encoding="utf-8"?>\n<project xmlns="http://www.plcopen.org/xml/tc6_0201" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n  <fileHeader companyName="" productName="MythOS" productVersion="1" creationDateTime="2026-12-30T00:00:00Z"/>\n  <contentHeader name="${name}"><coordinateInfo><ld><scaling x="1" y="1"/></ld><fbd><scaling x="1" y="1"/></fbd><sfc><scaling x="1" y="1"/></sfc></coordinateInfo></contentHeader>\n  <types><dataTypes/><pous><pou name="${name}" pouType="${pouType}"><interface>${interfaceXml}</interface>${actions}<body>${body}</body></pou></pous></types>\n</project>\n`;
}

/** `LOGIC_LIBRARY_CHANGED`'s data. */
export interface LibraryChanged {
  project: string;
  /** The request's name for a save, the stored spelling for a delete. */
  name: string;
  what: 'saved' | 'deleted';
}

/** `LOGIC_LIBRARY_CHANGED`'s data, when it has the shape the module sends; otherwise nothing. */
export function libraryEventOf(data: unknown): LibraryChanged | null {
  if (data === null || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (typeof d.project !== 'string' || typeof d.name !== 'string') return null;
  if (d.what !== 'saved' && d.what !== 'deleted') return null;
  return { project: d.project, name: d.name, what: d.what };
}

/** Whether a diagnostic is about the text of library source `name`, so its line is a line of that text. */
export const isOfThisSource = (d: Diagnostic, name: string): boolean =>
  d.source === `logic/library/${name}.st` || d.source === `logic/library/${name}.xml`;

/**
 * The library source a diagnostic is about, when it is one the module listed last (`listed`);
 * `null` for any other (a type's file, a program's, a source not listed, or no list read).
 */
export function librarySourceOf(d: Diagnostic, listed: readonly string[] | null): string | null {
  const m = /^logic\/library\/(.+)\.(?:st|xml)$/.exec(d.source ?? '');
  if (m === null || listed === null) return null;
  return listed.find((n) => n === m[1]) ?? null;
}

/** A text with Windows line ends read as `\n`: what a text area gives back. */
export const lineEnds = (text: string): string => text.replace(/\r\n/g, '\n');
export const sameText = (a: string, b: string): boolean => lineEnds(a) === lineEnds(b);
/** The module compares names with eq_ignore_ascii_case; every name it lists is ASCII. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Said before a source is deleted: the module's own words for what follows. */
export const deleteQuestion = (name: string) =>
  `Delete library source ${name}? Every program is then compiled without it: one that uses what it held no longer compiles. Nothing is built or loaded.`;

/** Said before a text the library does not check with is saved anyway. */
export const saveAnywayQuestion = (name: string) =>
  `Save ${name} although the library does not check with it? Every program is compiled with every library source, and a mistake in one refuses every program.`;

/** Where a diagnostic is, as listed: its file when it is not `name`'s, and its line and column, or "about the whole". */
export function placeOf(d: Diagnostic, name: string): string {
  const at = d.line === 0 ? 'about the whole' : `${d.line}:${d.col}`;
  if (isOfThisSource(d, name) || !d.source) return at;
  return `${d.source} ${at}`;
}

/** Why the controller refused, as this UI shows it: the module's own words. */
export interface Refusal {
  /** The HTTP status; `null` when the controller did not answer. */
  status: number | null;
  /** The module's `error`, verbatim; the request's message when the answer gave no words. */
  error: string;
  /** The compiler's reasons, when the answer gave them; `null` when it gave none. */
  diagnostics: Diagnostic[] | null;
  /**
   * The workbench threw without the answer beside it (no `body`): whether the module gave
   * reasons is then not known, and the screen says so rather than show none.
   */
  withheld: boolean;
}

/** What `host.api` threw, as a {@link Refusal}. (A copy of data-ui's: a module UI imports only the SDK.) */
export function refusalOf(cause: unknown): Refusal {
  const thrown = cause as Partial<ApiRefusal> | null;
  const status = typeof thrown?.status === 'number' ? thrown.status : null;
  const withheld = !(thrown !== null && typeof thrown === 'object' && 'body' in thrown);
  const body = thrown?.body;
  const record = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  const error = refusalText(cause);
  const diagnostics = Array.isArray(record?.diagnostics) ? (record.diagnostics as Diagnostic[]) : null;
  return { status, error, diagnostics, withheld };
}

/** Said beside a refusal whose answer the workbench did not hand over. */
export const WITHHELD =
  "This workbench did not hand over the module's whole answer: whether it gave reasons, and which, is not known here.";

const libraryOf = (projectId: string) => `/api/v1/projects/${encodeURIComponent(projectId)}/logic/library`;
const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export const libraryApi = {
  list: (projectId: string) => host().api<{ sources: Array<{ name: string; language?: LibraryLanguage }> }>(libraryOf(projectId)),
  /** The stored text, with the stored spelling of its name. */
  readSource: (projectId: string, name: string) =>
    host().api<{ name: string; language?: LibraryLanguage; source: string }>(`${libraryOf(projectId)}/${encodeURIComponent(name)}`),
  /** The module accepts one named FC or FB, with semantic diagnostics allowed. */
  save: (projectId: string, name: string, source: string, language: LibraryLanguage = 'st') =>
    host().api<{ name: string; created: boolean }>(
      `${libraryOf(projectId)}/${encodeURIComponent(name)}`,
      json('PUT', language === 'st' ? { source } : { source, language })
    ),
  remove: (projectId: string, name: string) =>
    host().api<{ deleted: string }>(`${libraryOf(projectId)}/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  /** Check the library with source `name`'s text as `source`, which need not be saved. Writes nothing. */
  check: (projectId: string, name: string, source: string, language: LibraryLanguage = 'st') =>
    host().api<LibraryCheck>(
      `${libraryOf(projectId)}/check`,
      json('POST', language === 'st' ? { name, source } : { name, source, language })
    ),
  /** Check the library as it is stored. Writes nothing. */
  checkStored: (projectId: string) => host().api<LibraryCheck>(`${libraryOf(projectId)}/check`, json('POST', {})),
};
