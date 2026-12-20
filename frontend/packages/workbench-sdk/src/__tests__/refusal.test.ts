// What a module UI tells a person of a refused request (HIG §6.4): the module's own words, and
// the status line only when the answer gave none.

import { describe, expect, it } from 'vitest';
import { refusalText, type ApiRefusal } from '../index';

const refusal = (message: string, status: number | null, body: unknown): ApiRefusal =>
  Object.assign(new Error(message), { status, body });

describe('refusalText', () => {
  it("is the module's own words, without the status line", () => {
    const words = 'an instance named Twin is placed already';
    expect(refusalText(refusal(`400 Bad Request: ${words}`, 400, { error: words, diagnostics: [] }))).toBe(words);
  });

  it('is the whole message when the answer gave no words', () => {
    // A proxy's page: not JSON, so no body.
    expect(refusalText(refusal('502 Bad Gateway', 502, null))).toBe('502 Bad Gateway');
    // JSON, but nothing said in `error`.
    expect(refusalText(refusal('409 Conflict', 409, { written: false }))).toBe('409 Conflict');
    expect(refusalText(refusal('409 Conflict', 409, { error: '' }))).toBe('409 Conflict');
    expect(refusalText(refusal('500 Internal Server Error', 500, { error: { code: 7 } }))).toBe('500 Internal Server Error');
    expect(refusalText(refusal('500 Internal Server Error', 500, ['error']))).toBe('500 Internal Server Error');
  });

  it('says why nothing answered when nothing did', () => {
    expect(refusalText(refusal('Failed to fetch', null, null))).toBe('Failed to fetch');
    expect(refusalText(new TypeError('Failed to fetch'))).toBe('Failed to fetch');
  });

  it('reads something thrown that is not an Error as it is', () => {
    expect(refusalText('the module stopped')).toBe('the module stopped');
    expect(refusalText(null)).toBe('null');
    expect(refusalText(undefined)).toBe('undefined');
  });
});
