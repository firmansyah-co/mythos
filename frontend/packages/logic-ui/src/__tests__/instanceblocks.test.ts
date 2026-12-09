// Which call may keep its state in an instance data block (ADR-014, D5d). What making the block
// asks of the data module, and what the editors say, is in library-palette.test.tsx.

import { describe, expect, it } from 'vitest';
import { mayBeInstanceBlock } from '../instanceblocks';
import { findBox } from '../ldcatalog';
import { libraryBoxes } from '../libraryblocks';
import { checksWith, MOTOR, SCALE } from './libraryanswer';

const library = libraryBoxes({ answer: checksWith(MOTOR, SCALE), error: null }).boxes ?? [];
const box = (name: string) => library.find((b) => b.name === name) ?? null;

describe('a call that may have an instance data block', () => {
  it('is a call of a function block of the project library, in a program', () => {
    expect(mayBeInstanceBlock(box('Motor'), true)).toBe(true);
  });

  it('is not one in a function block or a function: only a program declares a data block', () => {
    expect(mayBeInstanceBlock(box('Motor'), false)).toBe(false);
  });

  it('is not a call of a function, of a standard function block, or of a block this document declares', () => {
    expect(box('Scale')?.kind).toBe('function');
    expect(mayBeInstanceBlock(box('Scale'), true)).toBe(false);
    const ton = findBox('TON', []);
    expect(ton?.kind).toBe('functionBlock');
    expect(mayBeInstanceBlock(ton, true)).toBe(false);
    expect(mayBeInstanceBlock({ name: 'Mine', kind: 'functionBlock', inputs: [], outputs: [], group: 'This document' }, true)).toBe(false);
    expect(mayBeInstanceBlock(null, true)).toBe(false);
  });
});
