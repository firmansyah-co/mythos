import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectTree } from '../../../ui-shell/src/shell/ProjectTree';
import { LibraryManager } from '../LibraryManager';
import { useFolders, type Layout } from '../folders';
import {
  byLabel,
  byTestId,
  button,
  click,
  emit,
  endTest,
  project,
  render,
  resetStores,
  server,
  settle,
  typeInto,
  useSession,
  useShell,
  type Backend,
} from './harness';

beforeEach(resetStores);
afterEach(() => {
  act(endTest);
});

const tree: Layout = {
  folders: ['Cell', 'Cell/Parts'],
  revision: 'layout-one',
  placements: {
    'program:Main': 'Cell',
    'library:Scale': 'Cell',
    'library:Start': 'Cell',
    'type:Part': 'Cell/Parts',
    'block:Stock': 'Cell',
  },
  objects: [
    { key: 'program:Main', kind: 'program', name: 'Main', language: 'st' },
    { key: 'type:Part', kind: 'type', name: 'Part' },
    { key: 'library:Scale', kind: 'function', name: 'Scale', language: 'ld' },
    { key: 'library:Start', kind: 'function-block', name: 'Start', language: 'fbd' },
    { key: 'block:Stock', kind: 'block', name: 'Stock' },
  ],
};

async function setup(intercept?: Backend['intercept']) {
  const calls = server({
    programs: [],
    configured: [],
    library: {},
    intercept: (call) => intercept?.(call) ?? (call.path.endsWith('/logic/folders') ? Response.json(tree) : undefined),
  });
  useShell.setState({ project: project('plant'), view: 'project' });
  await settle();
  const addItem = vi.fn();
  const view = render(<ProjectTree addItem={addItem} />);
  await settle();
  click(view.querySelector('#tree-tab-pous'));
  await settle();
  return { view, calls, addItem };
}

describe('mixed project folders', () => {
  it('keeps all five kinds together, scopes Add to the chosen folder and filters without changing placement', async () => {
    const { view, addItem, calls } = await setup();
    const rows = () =>
      [...view.querySelectorAll('[data-tree-view="pous"] [role="treeitem"]')].map((n) => [
        n.querySelector('.tree__label')!.textContent,
        n.getAttribute('aria-level'),
      ]);
    expect(rows()).toEqual([
      ['Project objects', '2'],
      ['Cell', '3'],
      ['Parts', '4'],
      ['Part', '5'],
      ['Main', '4'],
      ['Scale', '4'],
      ['Start', '4'],
      ['Stock', '4'],
      ['Library Manager', '2'],
      ['Variable Explorer', '2'],
    ]);
    expect(byLabel(view, 'Filter objects by type')?.closest('[role=tree]')).toBeNull();
    const row = view.querySelectorAll('[data-testid=tree-project-folder]')[1]!;
    act(() => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Insert', bubbles: true }));
    });
    expect(addItem).toHaveBeenCalledWith('program', 'Cell/Parts');
    typeInto(byLabel(view, 'Filter objects by type'), 'function-block');
    expect(rows()).toContainEqual(['Start', '4']);
    expect(rows()).not.toContainEqual(['Scale', '4']);
    expect(calls.some((c) => c.path.endsWith('/folders') && c.method !== 'GET')).toBe(false);
  });

  it('uses the reviewed revision for drag and drop and reports a stale layout without optimistic moves', async () => {
    const { view, calls } = await setup((call) => {
      if (call.path.endsWith('/folders') && call.method === 'POST')
        return Response.json({ error: 'Refresh the tree.' }, { status: 409 });
    });
    const program = byTestId(view, 'tree-program')!;
    const root = byTestId(view, 'tree-programs')!;
    act(() => {
      const dataTransfer = new DataTransfer();
      // happy-dom does not copy dataTransfer from DragEventInit.
      const drag = (type: string) =>
        Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer });
      program.dispatchEvent(drag('dragstart'));
      root.dispatchEvent(drag('drop'));
    });
    await settle();
    expect(calls.find((c) => c.path.endsWith('/folders') && c.method === 'POST')?.body).toEqual({
      action: 'place',
      object: 'program:Main',
      destination: '',
      revision: 'layout-one',
    });
    expect(view.textContent).toContain('Refresh the tree.');
    expect(byTestId(view, 'tree-program')?.getAttribute('aria-level')).toBe('4');
  });

  it('keeps viewer navigation and checks available while suppressing edits, export and removal', async () => {
    useSession.setState({ user: { username: 'view', display_name: 'Viewer', role: 'viewer', via: 'session' } });
    const { view, calls } = await setup(({ path }) => {
      if (path.endsWith('/packages')) return Response.json({ packages: [] });
    });
    expect(byLabel(view, 'New folder')).toBeNull();
    expect(byTestId(view, 'tree-program')?.hasAttribute('draggable')).toBe(false);
    expect(byTestId(view, 'tree-add-object')).toBeNull();
    const manager = render(<LibraryManager project="plant" />);
    await settle();
    expect(button(manager, 'Export folder')).toBeNull();
    click(button(manager, 'Check & install'));
    expect(byLabel(manager, 'Library package')).not.toBeNull();
    const previous = calls.length;
    emit('LOGIC_FOLDERS_CHANGED', { project: 'other' });
    await settle();
    expect(calls.length).toBe(previous);
    emit('LOGIC_FOLDERS_CHANGED', { project: 'plant' });
    await settle();
    expect(calls.length).toBe(previous + 1);
    expect(useFolders.getState().layout).toEqual(tree);
  });

  it('keeps the saved POU and shows a recoverable placement failure when its folder disappears', async () => {
    const { view } = await setup((call) => {
      if (call.path.endsWith('/folders') && call.method === 'POST')
        return Response.json({ error: 'Missing folder' }, { status: 404 });
    });
    const { placeNew } = await import('../folders');
    await act(async () => placeNew('plant', 'library:Scale', 'Gone'));
    expect(view.textContent).toContain('library:Scale was saved.');
    expect(view.textContent).toContain('Missing folder');
    click(button(view, 'Dismiss'));
    expect(view.textContent).not.toContain('Missing folder');
  });
});
