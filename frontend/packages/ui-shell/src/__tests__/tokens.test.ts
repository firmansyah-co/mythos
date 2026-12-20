// The workbench's colours are readable in both themes (WCAG 2.1 AA, 1.4.3, 4.5:1): each pair of
// tokens a screen draws text with is checked here against tokens.css, so a token changed later
// cannot lower one unseen. The e2e checks the screens themselves with axe-core, in both themes;
// this runs with every test run and needs no browser. It also finds a colour token that is used
// and never defined, which a browser drops without a word.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const PACKAGES = resolve(__dirname, '../../..');
const TOKENS = readFileSync(resolve(__dirname, '../styles/tokens.css'), 'utf8');

/** The colour tokens one block of tokens.css sets. */
function block(selector: string): Map<string, string> {
  const start = TOKENS.indexOf(selector);
  if (start < 0) throw new Error(`tokens.css has no ${selector}`);
  const body = TOKENS.slice(start, TOKENS.indexOf('}', start));
  return new Map(
    [...body.matchAll(/(--c-[a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map(([, name = '', hex = '']): [string, string] => [name, hex])
  );
}

const THEMES: [theme: string, colours: Map<string, string>][] = Object.entries({
  light: block(':root {'),
  // The dark theme sets what it changes; the rest is the light theme's.
  dark: new Map([...block(':root {'), ...block(":root[data-theme='dark'] {")]),
});

function luminance(hex: string): number {
  const channel = (at: number) => {
    const c = parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Text a screen draws, the token it is drawn on, and where. */
const PAIRS: [text: string, on: string, where: string][] = [
  ['--c-text', '--c-surface', 'text, and what is typed in a field'],
  ['--c-text-muted', '--c-surface', 'a stale or absent value'],
  ['--c-text-muted', '--c-surface-sunken', 'the line numbers of a source'],
  ['--c-text-muted', '--c-chrome-strong', 'the status of the editor bar'],
  ['--c-bad', '--c-chrome-strong', 'an error in the status of the editor bar'],
  ['--c-warn', '--c-chrome-strong', 'a warning in the status of the editor bar'],
  ['--c-online', '--c-online-soft', 'the ONLINE badge'],
  ['--c-text-inverse', '--c-online', 'the path of an editor that is online'],
  ['--c-good', '--c-good-soft', 'a good badge'],
  ['--c-bad', '--c-bad-soft', 'a bad badge'],
  ['--c-warn', '--c-warn-soft', 'a warning badge'],
  ['--c-neutral', '--c-neutral-soft', 'a neutral badge'],
  ['--c-text-inverse', '--c-accent', "a module's current badge"],
];

describe('the colour tokens', () => {
  it.each(THEMES)('draw each text the workbench reads at 4.5:1 or more, in the %s theme', (_theme, colours) => {
    const low = PAIRS.flatMap(([text, on, where]) => {
      const [fg, bg] = [colours.get(text), colours.get(on)];
      if (!fg || !bg) return [`${where}: ${!fg ? text : on} is not set`];
      const ratio = contrast(fg, bg);
      return ratio >= 4.5 ? [] : [`${where}: ${text} ${fg} on ${on} ${bg} is ${ratio.toFixed(2)}:1`];
    });
    expect(low).toEqual([]);
  });

  it('are all defined where a style or a component uses one', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry === 'dist') continue;
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(css|tsx?)$/.test(entry) && !path.includes('__tests__')) files.push(path);
      }
    };
    for (const pkg of readdirSync(PACKAGES)) {
      const src = join(PACKAGES, pkg, 'src');
      if (statSync(src, { throwIfNoEntry: false })?.isDirectory()) walk(src);
    }
    const defined = new Set<string>();
    const used = new Map<string, string>();
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      if (file.endsWith('.css')) for (const [, token = ''] of text.matchAll(/(--c-[a-z0-9-]+)\s*:/g)) defined.add(token);
      // A use with a fallback, var(--c-x, …), draws something when --c-x is missing.
      for (const [, token = ''] of text.matchAll(/var\((--c-[a-z0-9-]+)\s*\)/g)) used.set(token, relative(PACKAGES, file));
    }
    expect(files.some((file) => file.endsWith('tokens.css'))).toBe(true);
    expect([...used].filter(([token]) => !defined.has(token)).map(([token, file]) => `${token} in ${file}`)).toEqual([]);
  });
});
