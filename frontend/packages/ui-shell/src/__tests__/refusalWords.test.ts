// A refusal is shown in the controller's own words, and its HTTP status line only when it gave
// none (HIG §6.4): the shell says it through `refusalText` of its client, a module UI through
// `refusalText` of the SDK. A raw `cause.message` shows "409 Conflict: …" instead. This finds the
// usual spelling of that in every package of the workbench, outside the few places that build a
// message rather than show one. (A spelling it does not know is not found: the tests of each
// screen pin its words.)

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const PACKAGES = resolve(__dirname, '../../..');

const RAW = /instanceof Error\s*\?\s*([\w.]+)\.message\s*:\s*String\(\s*\1\s*\)/g;

/** Where a message is built, not shown to a person. */
const BUILDS: Record<string, string> = {
  'ui-shell/src/api/client.ts': 'refusalText itself, and the message of an answer that cannot be read',
  'ui-shell/src/modules/host.ts': 'the message of the ApiRefusal a module UI is handed',
  'ui-shell/src/modules/ModuleMount.tsx': "a module's own exception while it draws, which no controller answered",
  'workbench-sdk/src/index.ts': 'refusalText itself',
};

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '__tests__') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (/\.[cm]?[jt]sx?$/.test(entry)) out.push(path);
  }
  return out;
}

function rawMessages(): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const pkg of readdirSync(PACKAGES)) {
    const src = join(PACKAGES, pkg, 'src');
    if (!statSync(src, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const file of sources(src)) {
      const text = readFileSync(file, 'utf8');
      const lines = [...text.matchAll(RAW)].map((m) => text.slice(0, m.index).split('\n').length);
      found.set(relative(PACKAGES, file).replaceAll('\\', '/'), lines);
    }
  }
  return found;
}

describe('the words of a refusal', () => {
  const found = rawMessages();

  it('are not replaced by the raw message anywhere a person reads them', () => {
    // The check means nothing if it found nothing to check.
    const scanned = [...found.keys()];
    for (const pkg of ['ui-shell', 'hmi-ui', 'logic-ui', 'data-ui', 'workbench-sdk']) {
      expect(scanned.filter((path) => path.startsWith(`${pkg}/src/`)).length, pkg).toBeGreaterThan(0);
    }
    const shown = [...found]
      .filter(([path, lines]) => lines.length > 0 && !(path in BUILDS))
      .map(([path, lines]) => `${path}:${lines.join(',')}`);
    expect(shown).toEqual([]);
  });

  it('are built from the raw message only where it is built, and the check still finds it there', () => {
    for (const path of Object.keys(BUILDS)) {
      expect(found.get(path)?.length ?? 0, path).toBeGreaterThan(0);
    }
  });
});
