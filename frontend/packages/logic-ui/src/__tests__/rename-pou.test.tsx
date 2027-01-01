import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unmountAll } from '../../../ui-shell/src/__tests__/harness';
import { ProjectTree } from '../../../ui-shell/src/shell/ProjectTree';
import { resetRename } from '../RenamePou';
import { usePrograms } from '../programs';
import {
  click,
  emit,
  endTest,
  entryOf,
  project,
  render,
  resetStores,
  server,
  settle,
  typeInto,
  useModuleUi,
  useSession,
  useShell,
  type Backend,
} from './harness';

beforeEach(resetStores);
afterEach(async () => {
  await act(async () => {
    resetRename();
    endTest();
    await Promise.resolve();
  });
});

const renamed = {
  name: 'Main',
  new_name: 'Feed',
  source: 'logic/programs/Main.st',
  destination: 'logic/programs/Feed.st',
  files: ['logic/programs/Main.st', 'logic/tasks.json'],
  revision: 'first',
  kind: 'program',
  symbols: {},
  blocks: [],
};
const program = (name: string) => ({ entry: entryOf(name), source: 'PROGRAM ' + name + ' END_PROGRAM' });

async function setup(fail = false) {
  const db: Backend = {
    programs: [program('Main')],
    configured: [],
    library: {},
    intercept: ({ path, body }) => {
      if (!path.endsWith('/logic/pous/rename')) return;
      const request = body as { preview: boolean; new_name: string };
      const preview = request.preview;
      if (!preview && fail) return Response.json({ error: 'The project changed.' }, { status: 409 });
      if (!preview) db.programs = [program(request.new_name)];
      return Response.json({
        ...renamed,
        new_name: request.new_name,
        destination: `logic/programs/${request.new_name}.st`,
        applied: !preview,
      });
    },
  };
  const calls = server(db);
  useShell.setState({ project: project('plant'), view: 'project' });
  await settle();
  const view = render(<ProjectTree />);
  await settle();
  click(view.querySelector('#tree-tab-pous'));
  await settle();
  const row = view.querySelector<HTMLElement>('[data-testid="tree-program"]')!;
  const start = async () => {
    act(() => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
    });
    await settle();
  };
  return {
    start,
    row,
    db,
    view,
    requests: () => calls.filter((c) => c.path.endsWith('/pous/rename')).map((c) => c.body),
  };
}

const input = () => document.querySelector('dialog input');
async function submit() {
  click(document.querySelector('dialog [type="submit"]'));
  await settle();
}

describe('rename from Project Tree', () => {
  it('reviews files with F2, requires a fresh preview after editing and opens the renamed document', async () => {
    const { start, requests, view } = await setup();
    act(() => useShell.getState().openEditor('logic-program', 'Main'));
    await start();
    expect((input() as HTMLInputElement).value).toBe('Main');
    typeInto(input(), 'Feed');
    await submit();
    expect(document.querySelector('dialog')?.textContent).toContain('logic/tasks.json');
    expect(requests()).toEqual([{ name: 'Main', new_name: 'Feed', preview: true }]);
    typeInto(input(), 'Other');
    expect(document.querySelector('dialog')?.textContent).not.toContain('logic/tasks.json');
    typeInto(input(), 'Feed');
    await submit();
    await submit();
    expect(requests().at(-1)).toEqual({ name: 'Main', new_name: 'Feed', preview: false, revision: 'first' });
    expect(input()).toBeNull();
    expect(useShell.getState().activeEditorId).toBe('logic-program:Feed');
    expect(useShell.getState().editors.map((e) => e.id)).not.toContain('logic-program:Main');
    expect(view.querySelector('[data-testid="tree-program"]')?.textContent).toContain('Feed');
  });
  it('exposes the context action, protects pending changes and keeps a rejected edit open', async () => {
    const { row, view, requests } = await setup(true);
    act(() => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    const button = [...view.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent?.includes('Rename'));
    click(button!);
    typeInto(input(), 'Feed');
    act(() => useModuleUi.setState({ unsaved: { data: 'org.mythos.data' } }));
    await submit();
    expect(requests()).toEqual([]);
    expect(document.querySelector('dialog [role="alert"]')?.textContent).toContain('Save or discard');
    act(() => useModuleUi.setState({ unsaved: {} }));
    await submit();
    await submit();
    expect(document.querySelector('dialog [role="alert"]')?.textContent).toContain('project changed');
    expect((input() as HTMLInputElement).value).toBe('Feed');
    expect(usePrograms.getState().programs[0]?.entry.name).toBe('Main');
  });
  it('keeps the reviewed revision when the compact layout unmounts the sidebar', async () => {
    const { start, requests } = await setup();
    await start();
    typeInto(input(), 'Feed');
    await submit();
    unmountAll();
    await settle();
    expect((input() as HTMLInputElement).value).toBe('Feed');
    await submit();
    expect(requests().at(-1)).toEqual({ name: 'Main', new_name: 'Feed', preview: false, revision: 'first' });
    expect(input()).toBeNull();
  });

  it('does not offer rename to viewers and only follows events in this project', async () => {
    useSession.setState({ user: { username: 'view', display_name: 'Viewer', role: 'viewer', via: 'session' } });
    const { row, start, db } = await setup();
    expect(row.dataset.treeRename).toBeUndefined();
    await start();
    expect(input()).toBeNull();
    db.programs = [program('Feed')];
    emit('LOGIC_POU_RENAMED', { ...renamed, applied: true, project: 'other' });
    await settle();
    expect(usePrograms.getState().programs[0]?.entry.name).toBe('Main');
    emit('LOGIC_POU_RENAMED', { ...renamed, applied: true, project: 'plant' });
    await settle();
    expect(usePrograms.getState().programs[0]?.entry.name).toBe('Feed');
  });

  it('allows a case-only spelling change and keeps it valid in the dialog', async () => {
    const { start, requests, view } = await setup();
    await start();
    typeInto(input(), 'main');
    expect((document.querySelector('dialog [type="submit"]') as HTMLButtonElement).disabled).toBe(false);
    await submit();
    await submit();
    expect(requests().at(-1)).toEqual({ name: 'Main', new_name: 'main', preview: false, revision: 'first' });
    expect(view.querySelector('[data-testid="tree-program"]')?.textContent).toContain('main');
  });
});
