// The instance data block of a function block call (ADR-014, D5d): the call option of TIA
// Portal. A call of a function block of the project's library keeps its state either in a
// variable of the program (VAR), or in a data block of the project that is an instance of the
// function block, which the program declares in VAR_EXTERNAL. The block is the data module's:
// this file asks that module for it and writes nothing else. Its rules (what a name may be,
// which function blocks a block may be an instance of) are the module's, and its words are
// shown.

import { host } from './bridge';
import { refusalOf } from './library';
import { LIBRARY_GROUP } from './libraryblocks';
import type { BoxDef } from './ldcatalog';
import type { Declared, Section } from './ldmodel';

const blocksOf = (projectId: string) => `/api/v1/projects/${encodeURIComponent(projectId)}/data/blocks`;

/** The section of a POU's interface an instance data block is declared in. */
export const INSTANCE_BLOCK_SECTION: Section = 'externalVars';
/** How the choice is named where a variable is declared. */
export const INSTANCE_BLOCK_OPTION = 'Instance data block (VAR_EXTERNAL)';

/**
 * Whether a call of `def` in a POU of type `pouType` may keep its state in an instance data
 * block: a function block of the project's library, called in a program. The data module takes
 * no other function block as a block's type (not the standard's, not one this document
 * declares), and only a program declares a data block.
 */
export const mayBeInstanceBlock = (def: BoxDef | null, isProgram: boolean): boolean =>
  isProgram && def !== null && def.kind === 'functionBlock' && def.group === LIBRARY_GROUP;

/** Said when no project is open, so there is no project to make the block in. */
export const NO_PROJECT = 'No project is open: an instance data block is made in a project.';

export const madeWords = (name: string, type: string) =>
  `Data block ${name}, an instance of ${type}, was saved to the project. Its declaration is in this document, which is not saved yet.`;
export const usedWords = (name: string, type: string) =>
  `Data block ${name} is an instance of ${type} already: it is used as it is. Its declaration is in this document, which is not saved yet.`;
export const otherTypeWords = (name: string, has: string, type: string) =>
  `Data block ${name} is a ${has}, not an instance of ${type}: give the instance another name.`;
export const notReadWords = (why: string) => `The project's data blocks could not be read, so no block was made: ${why}`;
export const notMadeWords = (name: string, why: string) => `Data block ${name} was not made: ${why}`;
export const madeNotDeclaredWords = (name: string, why: string) =>
  `${why} Data block ${name} was saved to the project all the same.`;

export type InstanceBlock =
  /** The project has the block as an instance of the type: `made` when this call saved it. */
  | { ok: true; made: boolean }
  /** It has not, and why. */
  | { ok: false; error: string };

/**
 * Have data block `name` in project `projectId` as an instance of function block `type`: found
 * as it is when the project has it so already, saved (not RETAIN) when it has no block of that
 * name, and refused when it has one of another type. Never changes a block that exists.
 */
export async function instanceBlock(projectId: string, name: string, type: string): Promise<InstanceBlock> {
  let blocks: Array<{ name: string; type: string }>;
  try {
    blocks = (await host().api<{ blocks: Array<{ name: string; type: string }> }>(blocksOf(projectId))).blocks;
  } catch (cause) {
    return { ok: false, error: notReadWords(refusalOf(cause).error) };
  }
  const has = blocks.find((b) => b.name.toLowerCase() === name.toLowerCase());
  if (has) {
    return has.type.toLowerCase() === type.toLowerCase()
      ? { ok: true, made: false }
      : { ok: false, error: otherTypeWords(has.name, has.type, type) };
  }
  try {
    await host().api(`${blocksOf(projectId)}/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, retain: false }),
    });
  } catch (cause) {
    return { ok: false, error: notMadeWords(name, refusalOf(cause).error) };
  }
  return { ok: true, made: true };
}

/**
 * Declare `d` in a document: at once (`local`, which answers why the document did not take it,
 * or `null`), or, for an instance data block, once the project has the block. `refuse` is the editor's line
 * for what was not done, `note` its line for what was. The block is the project's from the
 * moment it is saved; the declaration is an edit of the document like any other, and both are
 * said.
 */
export function declareWith(
  projectId: string | null,
  d: Declared,
  local: () => string | null,
  refuse: (message: string) => void,
  note: (message: string) => void
): void {
  if (d.section !== INSTANCE_BLOCK_SECTION) {
    local();
    return;
  }
  if (projectId === null) {
    refuse(NO_PROJECT);
    return;
  }
  void instanceBlock(projectId, d.name, d.type).then((block) => {
    if (!block.ok) {
      refuse(block.error);
      return;
    }
    const refused = local();
    if (refused === null) note(block.made ? madeWords(d.name, d.type) : usedWords(d.name, d.type));
    else if (block.made) refuse(madeNotDeclaredWords(d.name, refused));
  });
}
