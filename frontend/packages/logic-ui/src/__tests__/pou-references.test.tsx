import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHost } from '../../../ui-shell/src/modules/host';
import { ProjectTree } from '../../../ui-shell/src/shell/ProjectTree';
import { WorkArea } from '../../../ui-shell/src/shell/WorkArea';
import { useRuntimes } from '../runtimestore';
import {
  click, emit, endTest, entryOf, project, render, resetStores, server, settle,
  typeInto, until, useSession, useShell, type Backend,
} from './harness';

beforeEach(resetStores);
afterEach(async () => {
  await act(async () => {
    endTest();
    await Promise.resolve();
  });
});

const main = { name: 'Main', source: 'logic/programs/Main.st', kind: 'program', language: 'st' };
const drive = { name: 'Drive', source: 'logic/library/Drive.st', kind: 'function-block', language: 'st' };
const report = {
  ...drive, blocks: ['Station'], tasks: [],
  files: [
    { ...main, sites: [{ kind: 'instance', line: 3, column: 6 }] },
    { name: 'Fill', source: 'logic/programs/Fill.xml', kind: 'program', language: 'ld',
      sites: [{ kind: 'call', line: 13, local_id: 42 }] },
  ],
};

async function setup(intercept: Backend['intercept']) {
  useSession.setState({ user: { username: 'view', display_name: 'Viewer', role: 'viewer', via: 'session' } });
  const calls = server({
    programs: [main, { name: 'Fill' }].map(({ name }) => ({ entry: entryOf(name), source: 'PROGRAM ' + name + ' END_PROGRAM' })),
    configured: [{ id: 'Line', programs: ['Main'] }],
    library: { Drive: 'FUNCTION_BLOCK Drive END_FUNCTION_BLOCK' },
    compileLibrary: () => ({ ok: true, diagnostics: [], blocks: [
      { name: 'Drive', source: drive.source, kind: 'function_block', inputs: [], outputs: [], result: null },
    ] }),
    intercept,
  });
  useShell.setState({ project: project('plant'), view: 'project' });
  await settle();
  const view = render(<><ProjectTree /><WorkArea /></>);
  await settle();
  return { view, reads: () => calls.filter((call) => call.path.includes('/pous/')) };
}

function shortcut(row: Element | null) {
  act(() => { row!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F12', shiftKey: true, bubbles: true })); });
}

describe('direct references in the saved project', () => {
  it('opens a viewer workspace from the library context menu, filters sites and navigates back to a caller', async () => {
    const { view, reads } = await setup(({ path }) => {
      if (path.endsWith('/Drive/references')) return Response.json(report);
    });
    click(view.querySelector('#tree-tab-pous'));
    await until('stored declaration', () => view.querySelector('[data-testid="tree-library-declaration"]'));
    act(() => { view.querySelector('[data-testid="tree-library-declaration"]')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
    const menu = [...view.querySelectorAll('[role="menuitem"]')];
    expect(menu.some((item) => item.textContent?.includes('Rename'))).toBe(false);
    click(menu.find((item) => item.textContent?.includes('Find references'))!);
    await until('reference list', () => view.querySelector('.pou-refs article'));
    expect(reads()).toMatchObject([{ method: 'GET', path: '/api/v1/projects/plant/logic/pous/Drive/references' }]);
    expect(view.textContent).toContain('3 direct references');
    expect(view.textContent).toContain('Element 42 · XML line 13');
    expect(view.textContent).toContain('Ln 3, Col 6');
    expect(view.textContent).toContain('Data editor unavailable');
    const filter = view.querySelector('[aria-label="Filter references"]');
    typeInto(filter, 'missing');
    expect(view.textContent).toContain('No references match');
    typeInto(filter, 'main');
    expect(view.querySelectorAll('.pou-refs article')).toHaveLength(1);
    click(view.querySelector('[aria-label="Open logic/programs/Main.st"]'));
    await settle();
    expect(useShell.getState().activeEditorId).toBe('logic-program:Main');
    expect(useShell.getState().editors.map((e) => e.id)).toContain('logic-references:Drive');
  });

  it('opens the instance through the Data module when its editor is registered', async () => {
    const { view } = await setup(({ path }) => path.endsWith('/Drive/references') ? Response.json(report) : undefined);
    const data = createHost('org.mythos.data');
    let stop!: () => void;
    act(() => {
      stop = data.register.editor({
        kind: 'data-block', title: () => 'Data block', mount: () => () => {},
      });
    });
    try {
      click(view.querySelector('#tree-tab-pous'));
      shortcut(view.querySelector('[data-testid="tree-library-declaration"]'));
      await until('data instance', () => view.querySelector('.pou-refs__row'));
      click(view.querySelector('.pou-refs__row'));
      await settle();
      expect(useShell.getState().activeEditorId).toBe('data-block:Station');
    } finally {
      act(() => stop());
    }
  });

  it('works from a task call, distinguishes read failures from empty results and focuses the saved task', async () => {
    let fails = true;
    const { view, reads } = await setup(({ path }) => {
      if (!path.endsWith('/Main/references')) return;
      if (fails) return Response.json({ error: 'Repair Other.st' }, { status: 409 });
      return Response.json({ ...main, files: [], tasks: [{ runtime: 'Line', task: 't' }], blocks: [] });
    });
    shortcut(view.querySelector('[data-testid="tree-program-call"]'));
    await until('error reported', () => view.querySelector('.pou-refs [role="alert"]'));
    expect(view.textContent).toContain('Repair Other.st');
    expect(view.textContent).not.toContain('No direct references');
    fails = false;
    click(view.querySelector('.pou-refs .editor__tools button'));
    await until('task assignment', () => view.querySelector('.pou-refs__row'));
    expect(reads()).toHaveLength(2);
    click(view.querySelector('.pou-refs__row'));
    expect(useShell.getState().activeEditorId).toBe('logic-runtime:Line');
    expect(useRuntimes.getState().focusTask).toEqual({ id: 'Line', task: 't' });
    await settle();
  });

  it('ignores a late response when the project changes during a read', async () => {
    let finish!: (response: Response) => void;
    const { view, reads } = await setup(({ path }) => {
      if (!path.endsWith('/Main/references')) return;
      return new Promise<Response>((resolve) => { finish = resolve; });
    });
    click(view.querySelector('#tree-tab-pous'));
    shortcut(view.querySelector('[data-testid="tree-program"]'));
    await until('initial read', () => reads().length === 1);
    const first = finish;
    emit('LOGIC_PROGRAMS_CHANGED', { project: 'elsewhere', program: 'Main', what: 'source' });
    await settle();
    expect(reads()).toHaveLength(1);
    emit('LOGIC_PROGRAMS_CHANGED', { project: 'plant', program: 'Main', what: 'source' });
    await until('updated read', () => reads().length === 2);
    finish(Response.json({ ...main, tasks: [], blocks: [], files: [] }));
    await until('empty report', () => view.textContent?.includes('No direct references'));
    first(Response.json({ ...main, tasks: [{ runtime: 'Old', task: 'Old' }], blocks: [], files: [] }));
    await settle();
    expect(view.textContent).toContain('No direct references');
    expect(view.textContent).not.toContain('Old › Old');
  });
});
