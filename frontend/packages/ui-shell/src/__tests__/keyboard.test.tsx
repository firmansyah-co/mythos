// The keyboard of the workbench's lists, trees and tab rows (HIG §9). Tab enters each once, on the
// item selected; the arrows, Home and End move; Space selects, as a click does; Enter opens, as a
// double click does. Each key is dispatched on the element focused, as a keyboard sends it.

import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TreeNode } from '@mythos/workbench-sdk/tree';
import { TreeNavigator } from '../shell/TreeNavigator';
import type { ProjectConfig } from '../api/client';
import { useController } from '../data/controller';
import { useTelemetry } from '../data/telemetry';
import { useWorkbench } from '../data/workbench';
import { ConnectionDiagnostics } from '../editors/ConnectionDiagnostics';
import { DevicesAndNetworks } from '../editors/DevicesAndNetworks';
import { TagTable } from '../editors/TagTable';
import { useModuleUi } from '../modules/registry';
import { Inspector } from '../shell/Inspector';
import { MenuBar } from '../shell/MenuBar';
import { PortalView } from '../shell/PortalView';
import { ProjectTree } from '../shell/ProjectTree';
import { ProjectView } from '../shell/ProjectView';
import {
  connection,
  ioStatus,
  loadedIoConfig,
  modbusConnection,
  project,
  render,
  resetStores,
  sample,
  typeInto,
  unmountAll,
} from './harness';

const TAG = 'BoilerHouse.Unit1.steam_temp';
const TAG2 = 'BoilerHouse.Unit1.drum_level';

/** A key pressed on the element focused. Whether its default (a scroll, a click) was prevented. */
function press(key: string): boolean {
  const at = document.activeElement as HTMLElement;
  let prevented = false;
  act(() => {
    prevented = !at.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
  return prevented;
}

function focus(element: HTMLElement | null | undefined): void {
  if (!element) throw new Error('nothing to focus');
  act(() => element.focus());
}

/** What a tree node or a row reads as. */
const name = (element: Element | null) =>
  element?.querySelector('.tree__label')?.textContent ?? element?.querySelector('td')?.textContent ?? null;
const focused = () => name(document.activeElement);

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

/** A module's section of the project tree, drawn by its own React root, as a module's is. */
function ModuleNodes() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <div
        role="treeitem"
        aria-level={2}
        aria-selected={false}
        aria-expanded={open}
        tabIndex={0}
        className="tree__node"
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight' && !open) setOpen(true);
          if (event.key === 'ArrowLeft' && open) setOpen(false);
        }}
      >
        <span className="tree__label">Pumps</span>
      </div>
      {open && (
        <div role="treeitem" aria-level={3} aria-selected={false} tabIndex={0} className="tree__node">
          <span className="tree__label">Feed pump</span>
        </div>
      )}
    </>
  );
}

function moduleSection(): void {
  useModuleUi.setState({
    treeSections: [
      {
        module: 'org.example.pumps',
        item: {
          id: 'pumps',
          // As a module draws (logic-ui's draw()): a root in an element of its own, taken down
          // after the workbench's render.
          mount: (element) => {
            const own = document.createElement('div');
            element.append(own);
            const root = createRoot(own);
            root.render(<ModuleNodes />);
            return () =>
              queueMicrotask(() => {
                root.unmount();
                own.remove();
              });
          },
        },
      },
    ],
  });
}

/** The controller runs `boiler_house`: one connection, two tags, one of them not read. */
function boilerHouseRuns(): void {
  useController.setState({
    activeProjectId: 'boiler_house',
    io: ioStatus([
      connection('boiler-plc', [TAG, TAG2], {
        tags_good: 1,
        faults: [
          { uri: TAG, reason: 'communication failure: no answer' },
          { uri: TAG2, reason: 'illegal data address' },
        ],
      }),
    ]),
    error: null,
  });
  useTelemetry.setState({ tags: new Map([[TAG, sample(TAG)]]), stream: 'OPEN', lastBatchAtMs: 1 });
  act(() => useWorkbench.getState().openProject(project('boiler_house', 'Boiler House')));
}

beforeEach(resetStores);
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('the project tree', () => {
  it('finds a collapsed definition, follows its call, and keeps one document and tab stop', async () => {
    act(() => useWorkbench.getState().openProject(project('boiler_house', 'Boiler House')));
    const open = () => useWorkbench.getState().openEditor('program', 'Counter');
    const common = { depth: 2, icon: null, label: 'Counter', editor: 'program:Counter', onOpen: open };
    const add = vi.fn();
    const view = render(
      <TreeNavigator
        projectName="Boiler House"
        devices={
          <TreeNode depth={1} icon={null} label="fast">
            <TreeNode {...common} reference />
          </TreeNode>
        }
        pous={[
          <TreeNode key="programs" depth={1} icon={null} label="Programs" collapsed action={{ label: 'Add', run: add }}>
            <TreeNode {...common} />
          </TreeNode>,
        ]}
        hmi={[]}
      />
    );
    await settle();
    expect(view.querySelector('#tree-tab-hmi')).toBeNull();
    const search = view.querySelector('input');
    focus(view.querySelector<HTMLElement>('[data-tree-reference]'));
    press('/');
    expect(document.activeElement).toBe(search);
    typeInto(search, 'COUNTER');
    const hits = [...view.querySelectorAll<HTMLButtonElement>('.tree-results button')];
    expect(hits.map((hit) => hit.querySelector('span')?.textContent)).toEqual(['Devices › fast', 'POUs › Programs']);
    act(() => hits[1]!.click());
    await settle();
    const visible = () => [...view.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter((n) => !n.closest('[hidden]'));
    expect(visible().map(name)).toEqual(['Boiler House', 'Programs', 'Counter']);
    expect(useWorkbench.getState().activeEditorId).toBe('program:Counter');
    focus(visible()[1]);
    press('Insert');
    expect(add).toHaveBeenCalledOnce();
    focus(visible()[2]);
    press('ContextMenu');
    expect(document.activeElement?.textContent).toBe('Open');
    press('ArrowDown');
    expect(document.activeElement?.textContent).toContain('Show call');
    act(() => (document.activeElement as HTMLElement).click());
    await settle();
    expect(visible().map(name)).toEqual(['Boiler House', 'fast', 'Counter']);
    expect(visible().filter((item) => item.tabIndex === 0).map(name)).toEqual(['Counter']);
    expect(useWorkbench.getState().activeEditorId).toBe('program:Counter');
    focus(visible()[2]);
    press('ContextMenu');
    press('ArrowDown');
    expect(document.activeElement?.textContent).toBe('Go to definition in POUs');
    act(() => (document.activeElement as HTMLElement).click());
    await settle();
    expect(visible().map(name)).toEqual(['Boiler House', 'Programs', 'Counter']);
  });

  async function tree() {
    act(() => useWorkbench.getState().openProject(project('boiler_house', 'Boiler House')));
    moduleSection();
    const view = render(<ProjectTree />);
    await settle();
    const nodes = () => [...view.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter((row) => !row.closest('[hidden]'));
    const node = (label: string) => nodes().find((candidate) => name(candidate) === label);
    return { nodes, node };
  }

  it('is one stop in the Tab order, on the node selected, and goes through a module’s nodes as its own', async () => {
    const { nodes, node } = await tree();
    expect(nodes().map((n) => [name(n), n.getAttribute('aria-level'), n.tabIndex])).toEqual([
      ['Boiler House', '1', 0],
      ['Devices & networks', '2', -1],
      ['Project tools', '2', -1],
      ['Pumps', '2', -1],
      ['Feed pump', '3', -1],
    ]);

    focus(node('Boiler House'));
    expect(press('End')).toBe(true);
    expect(focused()).toBe('Feed pump');
    // The stop goes with the focus: Tab leaves the tree from where it is, and comes back to it.
    expect(nodes().filter((n) => n.tabIndex === 0).map(name)).toEqual(['Feed pump']);
    press('ArrowUp');
    expect(focused()).toBe('Pumps');
    press('ArrowUp');
    expect(focused()).toBe('Project tools');
    press('ArrowDown');
    expect(focused()).toBe('Pumps');
    press('Home');
    expect(focused()).toBe('Boiler House');
    press('ArrowUp');
    expect(focused()).toBe('Boiler House');
  });

  it('opens and closes a node with ArrowRight and ArrowLeft, and moves between it and the nodes under it, a module’s too', async () => {
    const { nodes, node } = await tree();
    focus(node('Boiler House'));
    press('ArrowRight');
    expect(focused()).toBe('Devices & networks');
    press('ArrowLeft');
    expect(focused()).toBe('Boiler House');

    // A module's open node closes itself and keeps the focus; ArrowLeft then leads to the project.
    focus(node('Pumps'));
    press('ArrowLeft');
    expect([focused(), node('Pumps')?.getAttribute('aria-expanded'), node('Feed pump')]).toEqual(['Pumps', 'false', undefined]);
    press('ArrowRight');
    expect([focused(), node('Pumps')?.getAttribute('aria-expanded')]).toEqual(['Pumps', 'true']);
    press('ArrowRight');
    expect(focused()).toBe('Feed pump');
    press('ArrowLeft');
    expect(focused()).toBe('Pumps');
    press('ArrowLeft');
    press('ArrowLeft');
    expect(focused()).toBe('Boiler House');
    expect(nodes().map(name)).not.toContain('Feed pump');
  });

  it('selects a node with Space, as a click does, and opens its editor with Enter', async () => {
    const { node } = await tree();
    act(() => useWorkbench.getState().select(null));
    focus(node('Boiler House'));
    expect(press(' ')).toBe(true);
    expect(useWorkbench.getState().selection).toEqual({ kind: 'project' });
    press('ArrowDown');
    press('ArrowDown');
    press('ArrowRight');
    press('ArrowRight');
    expect(focused()).toBe('Audit ledger');
    press('Enter');
    expect(useWorkbench.getState().activeEditorId).toBe('audit');
  });
});

describe('the menu bar', () => {
  it('opens and navigates menus with the arrow keys and Escape', () => {
    const run = vi.fn();
    const view = render(
      <MenuBar menus={[{ label: 'File', items: [{ label: 'Open', run }, { label: 'Save', run }] }, { label: 'View', items: [{ label: 'Inspector', run }] }]} />
    );
    const titles = () => [...view.querySelectorAll<HTMLButtonElement>('.menubar__title')];
    focus(titles()[0]);
    expect(press('ArrowDown')).toBe(true);
    expect((document.activeElement as HTMLElement).textContent).toBe('Open');
    press('ArrowDown');
    expect((document.activeElement as HTMLElement).textContent).toBe('Save');
    press('Escape');
    expect(document.activeElement).toBe(titles()[0]);
    press('ArrowRight');
    expect(document.activeElement).toBe(titles()[1]);
    press('ArrowDown');
    expect((document.activeElement as HTMLElement).textContent).toBe('Inspector');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('a table whose rows a click selects', () => {
  const rowsOf = (view: HTMLElement) => [...view.querySelectorAll<HTMLElement>('tbody > tr')];

  it('on the Portal: one stop; the arrows move, Space chooses a project, and Enter opens it', async () => {
    const projects: Record<string, ProjectConfig> = {
      boiler_house: project('boiler_house', 'Boiler House'),
      water_intake: project('water_intake', 'Water Intake'),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === '/api/v1/projects') return Response.json(Object.keys(projects));
        if (path === '/api/v1/projects/active') return Response.json({ project_id: null });
        const one = /^\/api\/v1\/projects\/([^/]+)$/.exec(path);
        const config = one ? projects[one[1] ?? ''] : undefined;
        return config ? Response.json(config) : Response.json({ error: 'no route' }, { status: 404 });
      })
    );
    const view = render(<PortalView />);
    await settle();
    const open = () => [...view.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.startsWith('Open'));
    expect(rowsOf(view).map((row) => [name(row), row.tabIndex])).toEqual([
      ['Boiler House', 0],
      ['Water Intake', -1],
    ]);
    expect(open()?.disabled).toBe(true);

    focus(rowsOf(view)[0]);
    press('ArrowDown');
    expect(focused()).toBe('Water Intake');
    expect(press(' ')).toBe(true);
    expect(rowsOf(view).map((row) => row.getAttribute('aria-selected'))).toEqual(['false', 'true']);
    expect(open()?.disabled).toBe(false);
    press('Home');
    expect(focused()).toBe('Boiler House');
    press('Enter');
    expect(useWorkbench.getState().project?.id).toBe('boiler_house');
  });

  it('in the tag table: Space selects a tag, and Tab comes back to the tag selected', async () => {
    boilerHouseRuns();
    const view = render(<TagTable />);
    await settle();
    // Listed by name: drum_level, then steam_temp.
    expect(rowsOf(view).map((row) => [name(row), row.tabIndex])).toEqual([
      [TAG2, 0],
      [TAG, -1],
    ]);
    focus(rowsOf(view)[0]);
    press('End');
    expect(focused()).toBe(TAG);
    press(' ');
    expect(useWorkbench.getState().selection).toEqual({ kind: 'tag', uri: TAG });
    // With the focus elsewhere, the stop follows the selection, wherever it was made.
    act(() => (document.activeElement as HTMLElement).blur());
    act(() => useWorkbench.getState().select({ kind: 'tag', uri: TAG2 }));
    await settle();
    expect(rowsOf(view).map((row) => [row.getAttribute('aria-selected'), row.tabIndex])).toEqual([
      ['true', 0],
      ['false', -1],
    ]);
  });

  it('in Devices & networks: Enter opens the connection, as a double click does', async () => {
    boilerHouseRuns();
    loadedIoConfig('boiler_house', { connections: [modbusConnection('boiler-plc', [TAG, TAG2])] });
    const view = render(<DevicesAndNetworks />);
    await settle();
    const [row] = rowsOf(view);
    expect(row?.tabIndex).toBe(0);
    focus(row);
    press(' ');
    expect(useWorkbench.getState().selection).toEqual({ kind: 'connection', id: 'boiler-plc' });
    press('Enter');
    expect(useWorkbench.getState().activeEditorId?.startsWith('connection:')).toBe(true);
  });

  it.each([
    ['the inspector’s problems', () => <Inspector collapsed={false} />, () => useWorkbench.getState().setInspectorTab('diagnostics')],
    ['a connection’s tags not read', () => <ConnectionDiagnostics connectionId="boiler-plc" />, () => {}],
  ])('in %s: one stop, and Space selects the tag', async (_where, draw, before) => {
    boilerHouseRuns();
    act(before);
    const view = render(draw());
    await settle();
    const rows = rowsOf(view).filter((row) => row.textContent?.includes(TAG2));
    expect(rows).toHaveLength(1);
    expect(rowsOf(view).filter((row) => row.tabIndex === 0)).toHaveLength(1);
    focus(rows[0]);
    press(' ');
    expect(useWorkbench.getState().selection).toEqual({ kind: 'tag', uri: TAG2 });
  });
});

describe('a row of tabs', () => {
  const tabs = (view: HTMLElement, list: string) => [...view.querySelectorAll<HTMLElement>(`${list} [role="tab"]`)];

  it('in the inspector: one stop; the arrows show each tab’s panel as they reach it, round the ends', () => {
    act(() => useWorkbench.getState().openProject(project('boiler_house', 'Boiler House')));
    const view = render(<Inspector collapsed={false} />);
    const shown = () => [useWorkbench.getState().inspectorTab, document.activeElement?.id];
    expect(tabs(view, '.inspector__tabs').map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    focus(tabs(view, '.inspector__tabs')[0]);
    expect(press('ArrowRight')).toBe(true);
    expect(shown()).toEqual(['info', 'inspector-tab-info']);
    press('End');
    expect(shown()).toEqual(['diagnostics', 'inspector-tab-diagnostics']);
    press('ArrowRight');
    expect(shown()).toEqual(['properties', 'inspector-tab-properties']);
    press('ArrowLeft');
    expect(shown()).toEqual(['diagnostics', 'inspector-tab-diagnostics']);
    expect(tabs(view, '.inspector__tabs').map((tab) => tab.tabIndex)).toEqual([-1, -1, 0]);
  });

  it('in the editor bar: one stop, on the editor shown; the arrows move, and Enter or Space shows the editor reached', () => {
    act(() => useWorkbench.getState().openProject(project('boiler_house', 'Boiler House')));
    const view = render(<ProjectView onAbout={() => {}} />);
    act(() => useWorkbench.getState().openEditor('audit'));
    act(() => useWorkbench.getState().openEditor('plant'));
    const bar = () => tabs(view, '.editorbar__tabs');
    expect(bar().map((tab) => [tab.textContent, tab.tabIndex])).toEqual([
      ['Project overview', -1],
      ['Audit ledger', -1],
      ['Plant', 0],
    ]);
    focus(bar()[2]);
    press('ArrowRight');
    expect(document.activeElement?.id).toBe('editor-tab-overview');
    press('ArrowRight');
    expect(document.activeElement?.id).toBe('editor-tab-audit');
    // Reached, not shown: the editor shown changes on Enter or Space, a button's click.
    expect(useWorkbench.getState().activeEditorId).toBe('plant');
    act(() => (document.activeElement as HTMLElement).click());
    expect(useWorkbench.getState().activeEditorId).toBe('audit');
    expect(bar().map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
  });
});
