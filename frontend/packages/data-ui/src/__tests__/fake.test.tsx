// The fake controller of these tests answers as the data module does where the module's own
// tests pin it (plugins/data/src/tests.rs): a test built on it proves nothing in a world the
// module never makes.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { endTest, project, resetStores, server, settle, useShell, vmWatch, type Backend } from './harness';

const VM = resolve(__dirname, '../../../../../plugins/runtime-vm/src');

const RECIPE = 'TYPE Recipe :\nSTRUCT\n  speed : INT;\nEND_STRUCT;\nEND_TYPE\n';
const LINE = 'TYPE LineState :\nSTRUCT\n  on : BOOL;\nEND_STRUCT;\nEND_TYPE\n';

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  endTest();
});

async function opened(backend: Backend) {
  server(backend);
  useShell.setState({ project: project('plant'), view: 'project' });
  await settle();
}

const put = (path: string, body: unknown) =>
  fetch(`/api/v1/projects/plant/data/${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('the fake data module', () => {
  it('a type file that is not text makes the state not check, said of that file, and refuses a save beside it', async () => {
    await opened({ types: { Recipe: { unreadable: 'not UTF-8' } }, blocks: [{ name: 'Line1', type: 'Recipe', retain: false }] });
    const blocks = (await (await fetch('/api/v1/projects/plant/data/blocks')).json()) as {
      ok: boolean;
      diagnostics: Array<{ source?: string; message: string }>;
      blocks: Array<{ layout?: string }>;
    };
    expect(blocks.ok).toBe(false);
    expect(blocks.diagnostics.map((d) => d.source)).toEqual(['data/types/Recipe.st']);
    expect(blocks.diagnostics[0]?.message.startsWith("data/types/Recipe.st cannot be read as a type's source: it is not UTF-8 text")).toBe(true);
    expect(blocks.blocks[0]?.layout).toBeUndefined();
    expect((await put('types/LineState', { source: LINE })).status).toBe(400);
    // Mended by its own route: the state before did not check, so what changed is not known.
    const mended = await put('types/Recipe', { source: RECIPE });
    expect(mended.status).toBe(200);
    expect(((await mended.json()) as { changed: unknown }).changed).toBeNull();
  });

  it('refuses a data block of a type the project does not have', async () => {
    await opened({ types: {}, blocks: [] });
    const response = await put('blocks/B', { type: 'Nope', retain: false });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "data block 'B' does not check and was not saved",
      diagnostics: [{ line: 0, col: 0, end_line: 0, end_col: 0, message: "data block 'B': there is no type Nope" }],
    });
  });
});

describe('the fake watch of a runtime', () => {
  it('answers a name the VM does not read in the VM’s own words, word for word', async () => {
    // The format strings, as the VM has them (tasks.rs `split`, lib.rs `locate`).
    const vm = readFileSync(resolve(VM, 'tasks.rs'), 'utf8') + readFileSync(resolve(VM, 'lib.rs'), 'utf8');
    expect(vm).toContain('"name the program first, as in {}.{} (this runtime runs {})"');
    expect(vm).toContain('"the runtime has no program {program}; it runs {}"');
    expect(vm).toContain('format!("the program has no variable {name}")');
    const watch = vmWatch({ Writer: { 'Line.n': { type: 'DINT', value: 1 } }, Reader: {} });
    const answer = watch(['n', 'S.x', 'Reader.Line.n', 'writer.line.N'], 'line1');
    expect(answer.values.map((v) => v.error ?? v.value)).toEqual([
      'name the program first, as in Writer.n (this runtime runs Writer, Reader)',
      'the runtime has no program S; it runs Writer, Reader',
      'the program has no variable Line.n',
      1,
    ]);
  });

  it('answers a watch of a runtime not loaded as the core does, and a refusal past the bound with its words', async () => {
    const line2 = { id: 'line2', program: 'A', version: 'v1', interval_ms: 100, mode: 'run' };
    await opened({ types: {}, blocks: [], loaded: [line2], watch: 409 });
    const post = (id: string, variables: string[]) =>
      fetch(`/api/v1/runtimes/${id}/watch`, { method: 'POST', body: JSON.stringify({ variables }) });
    const missing = await post('line1', ['Line.n']);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "no runtime 'line1' is loaded on this node" });
    expect((await post('line1', [])).status).toBe(400);
    const refused = await post('line2', ['Line.n']);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error:
        "runtime 'line2' would be read for 2 variables at every exchange, and at most 256 are: other watches name 256 of them; a watch nobody asks for again within 5 s is let go",
    });
  });
});
