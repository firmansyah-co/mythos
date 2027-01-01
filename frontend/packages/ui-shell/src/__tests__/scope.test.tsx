import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useController } from '../data/controller';
import { runtimeScope } from '../data/scope';
import { useTelemetry } from '../data/telemetry';
import { useWorkbench } from '../data/workbench';
import { ConnectionDiagnostics } from '../editors/ConnectionDiagnostics';
import { DevicesAndNetworks } from '../editors/DevicesAndNetworks';
import { TagTable } from '../editors/TagTable';
import { createHost } from '../modules/host';
import { Inspector } from '../shell/Inspector';
import { ProjectTree } from '../shell/ProjectTree';
import { ProjectView } from '../shell/ProjectView';
import { OnlineTools } from '../shell/TaskCards';
import {
  connection,
  ioStatus,
  loadedIoConfig,
  modbusConnection,
  project,
  render,
  resetStores,
  sample,
  unmountAll,
} from './harness';

const TAG = 'BoilerHouse.Unit1.steam_temp';
const OWN_TAG = 'Intake.LT201.level';

/** The controller runs `boiler_house`, with one connection, one tag and one fault. */
function controllerRunsBoilerHouse() {
  useController.setState({
    activeProjectId: 'boiler_house',
    io: ioStatus([
      connection('boiler-plc', [TAG], {
        tags_good: 0,
        faults: [{ uri: TAG, reason: 'communication failure: no answer' }],
      }),
    ]),
  });
  useTelemetry.setState({ tags: new Map([[TAG, sample(TAG)]]), stream: 'OPEN', lastBatchAtMs: 1 });
}

function open(projectId: string) {
  act(() => useWorkbench.getState().openProject(project(projectId)));
}

beforeEach(resetStores);
afterEach(unmountAll);

describe('runtimeScope', () => {
  const io = ioStatus([]);
  it('is unknown until the controller has answered', () => {
    expect(runtimeScope('p', undefined, null, null)).toEqual({ kind: 'unknown' });
    expect(runtimeScope('p', 'p', null, null)).toEqual({ kind: 'unknown' });
  });
  it('is unreachable whenever there is an error, whatever else is cached', () => {
    expect(runtimeScope('p', 'p', io, 'boom')).toEqual({ kind: 'unreachable', error: 'boom' });
  });
  it('is not-active for any project other than the one the controller runs', () => {
    expect(runtimeScope('p', 'q', io, null)).toEqual({ kind: 'not-active', activeProjectId: 'q' });
    expect(runtimeScope('p', null, io, null)).toEqual({ kind: 'not-active', activeProjectId: null });
  });
  it('is active only for the running project', () => {
    expect(runtimeScope('p', 'p', io, null)).toEqual({ kind: 'active', io });
  });
});

describe('a project the controller is not running', () => {
  beforeEach(() => {
    controllerRunsBoilerHouse();
    open('water_intake');
  });

  it.each([
    ['the tag table', () => <TagTable />],
    ['a connection-scoped tag table', () => <TagTable connectionId="boiler-plc" />],
    ['connection diagnostics', () => <ConnectionDiagnostics connectionId="boiler-plc" />],
  ])('%s shows none of the running project’s devices or tags', (_name, element) => {
    const container = render(element());
    expect(container.querySelector('[data-testid="gate-not-active"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="tag-row"]').length).toBe(0);
    expect(container.textContent).not.toContain('boiler-plc');
    expect(container.textContent).not.toContain(TAG);
  });

  it('devices & networks shows its own configuration and nothing of the running project', () => {
    // water_intake has one configured connection of its own; boiler-plc is the running one.
    act(() => loadedIoConfig('water_intake', { connections: [modbusConnection('intake-plc', [OWN_TAG])] }));
    const container = render(<DevicesAndNetworks />);

    const rows = [...container.querySelectorAll('[data-testid="connection-row"]')];
    expect(rows.map((row) => row.querySelector('td')?.textContent)).toEqual(['intake-plc']);
    expect(container.querySelector('[data-testid="config-not-active"]')).not.toBeNull();
    expect(container.textContent).not.toContain('boiler-plc');
    // No runtime state is claimed for a connection the controller is not running.
    expect(container.querySelector('.badge--good, .badge--warn')).toBeNull();
  });

  it('offers only installed views and nests connection configuration and project tools', () => {
    act(() => loadedIoConfig('water_intake', { connections: [modbusConnection('intake-plc', [OWN_TAG])] }));
    const container = render(<ProjectTree />);
    expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(['Devices']);
    expect(container.querySelector('[data-testid="tree-connection"]')?.getAttribute('aria-level')).toBe('3');
    expect(container.querySelector('[data-testid="tree-tools"]')?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="tree-audit"]')?.getAttribute('aria-level')).toBe('3');
  });

  it('the project tree lists its configured connections and no runtime under them', () => {
    act(() => loadedIoConfig('water_intake', { connections: [modbusConnection('intake-plc', [OWN_TAG])] }));
    const container = render(<ProjectTree />);

    const connections = [...container.querySelectorAll('[data-testid="tree-connection"]')];
    expect(connections[0]?.querySelector('.tree__label')?.textContent).toBe('intake-plc');
    expect(connections[0]?.querySelector('.tree__meta')?.textContent).toBe('modbus');
    expect(container.querySelector('[data-testid="tree-runtime-tags"]')).toBeNull();
    expect(container.querySelector('[data-testid="tree-runtime-diagnostics"]')).toBeNull();
    expect(container.querySelector('[data-testid="tree-all-tags"]')).toBeNull();
    expect(container.querySelector('[data-testid="tree-not-active"]')).not.toBeNull();
    expect(container.textContent).not.toContain('boiler-plc');
  });

  it('a connection named like a running one is not given that connection’s state', () => {
    act(() => loadedIoConfig('water_intake', { connections: [modbusConnection('boiler-plc', [OWN_TAG])] }));
    const container = render(<DevicesAndNetworks />);
    const cells = [...container.querySelectorAll('[data-testid="connection-row"] td')].map(
      (cell) => cell.textContent
    );
    expect(cells[0]).toBe('boiler-plc');
    // The "On the controller" column: a dash, not the running connection's badge.
    expect(cells[5]).toBe('—');
    expect(container.querySelector('[data-testid="connection-row"] .badge')).toBeNull();
    expect(container.textContent).not.toContain('communication failure');
  });

  it('a connection named like a running one still gets no runtime nodes', () => {
    // Same name as the connection the controller runs for the other project.
    act(() => loadedIoConfig('water_intake', { connections: [modbusConnection('boiler-plc', [OWN_TAG])] }));
    const container = render(<ProjectTree />);
    expect(container.querySelectorAll('[data-testid="tree-connection"]').length).toBe(1);
    expect(container.querySelector('[data-testid="tree-runtime-tags"]')).toBeNull();
    expect(container.querySelector('[data-testid="tree-runtime-diagnostics"]')).toBeNull();
  });

  it('the inspector counts no problems and lists none', () => {
    act(() => useWorkbench.getState().setInspectorTab('diagnostics'));
    const container = render(<Inspector collapsed={false} />);
    expect(container.querySelector('[data-testid="problem-count"]')).toBeNull();
    expect(container.textContent).not.toContain('communication failure');
  });

  it('the online tools card reports no tag counts for it', () => {
    const container = render(<OnlineTools />);
    expect(container.querySelector('[data-testid="card-not-active"]')).not.toBeNull();
  });

  it('cannot be taken online', () => {
    act(() => useTelemetry.setState({ stream: 'IDLE', wantOnline: false }));
    const container = render(<ProjectView onAbout={() => {}} />);
    const goOnlineButton = [...container.querySelectorAll('.toolbar button')].find((button) =>
      button.textContent?.includes('Go online')
    );
    expect(goOnlineButton?.hasAttribute('disabled')).toBe(true);
  });

  it('keeps collapsed panes reachable from the responsive toolbar', () => {
    act(() => useWorkbench.setState({ panes: { tree: false, inspector: false, taskCards: false } }));
    const container = render(<ProjectView onAbout={() => {}} />);
    const tree = container.querySelector<HTMLButtonElement>('[aria-label="Show project tree"]');
    const inspector = container.querySelector<HTMLButtonElement>('[aria-label="Show inspector"]');
    const tasks = container.querySelector<HTMLButtonElement>('[aria-label="Show task cards"]');
    expect(tree).not.toBeNull();
    expect(inspector).not.toBeNull();
    expect(tasks).not.toBeNull();
    act(() => tree?.click());
    expect(useWorkbench.getState().panes.tree).toBe(true);
  });
});

describe('responsive project panes', () => {
  const layouts = new Map<string, MediaQueryList>();
  let width = 1440;

  beforeEach(() => {
    width = 1440;
    layouts.clear();
    vi.stubGlobal('matchMedia', (query: string) => {
      const max = Number(query.match(/(\d+)px/)?.[1]);
      const list = Object.assign(new EventTarget(), { media: query }) as MediaQueryList;
      Object.defineProperty(list, 'matches', { get: () => width <= max });
      layouts.set(query, list);
      return list;
    });
    controllerRunsBoilerHouse();
    open('water_intake');
  });
  afterEach(() => vi.unstubAllGlobals());

  function resize(next: number) {
    act(() => {
      width = next;
      layouts.forEach((list) => list.dispatchEvent(new Event('change')));
    });
  }

  it('gives canvas editors their own Inspector height and preserves other editors and pane choices', () => {
    const host = createHost('test.canvas');
    const unregister = host.register.editor({
      kind: 'drawing', layout: 'canvas', title: () => 'Drawing', mount: () => () => {},
    });
    const container = render(<ProjectView onAbout={() => {}} />);
    const height = () => container.querySelector<HTMLElement>('.pv__inspector')!.style.height;
    const standard = height();
    act(() => host.openEditor('drawing'));
    expect(container.querySelector('.pv')?.getAttribute('data-layout')).toBe('canvas');
    expect(height()).toBe('152px');
    resize(390);
    expect(height()).toBe('');
    act(() => useWorkbench.getState().togglePane('inspector'));
    expect(height()).toBe('264px');
    resize(1440);
    expect(height()).toBe('152px');
    act(() => useWorkbench.getState().focusEditor('overview'));
    expect(container.querySelector('.pv')?.hasAttribute('data-layout')).toBe(false);
    expect(height()).toBe(standard);
    act(unregister);
  });

  it('uses the real toolbar state for breakpoints, manual reopening and desktop restoration', () => {
    act(() => useWorkbench.getState().togglePane('inspector'));
    const container = render(<ProjectView onAbout={() => {}} />);
    const toolbar = (name: string) => container.querySelector<HTMLButtonElement>(`.toolbar [aria-label="${name}"]`)!;
    resize(1024);
    expect(container.querySelector('.pane--tree')).not.toBeNull();
    expect(container.querySelectorAll('.splitter')).toHaveLength(1);
    expect(toolbar('Show task cards').getAttribute('aria-pressed')).toBe('false');
    act(() => toolbar('Show task cards').click());
    expect(container.querySelector('.pane--cards')).not.toBeNull();
    expect(container.querySelector('.pane--tree')).toBeNull();
    act(() => toolbar('Show inspector').click());
    expect(container.querySelector('.inspector__body')).not.toBeNull();
    resize(900);
    expect(toolbar('Hide task cards').getAttribute('aria-pressed')).toBe('true');
    resize(720);
    expect(container.querySelectorAll('.pane-strip')).toHaveLength(2);
    expect(container.querySelectorAll('.splitter')).toHaveLength(0);
    expect(container.querySelector('.inspector__body')).toBeNull();
    act(() => toolbar('Show inspector').click());
    act(() => toolbar('Show project tree').click());
    expect(container.querySelector('.inspector__body')).toBeNull();
    resize(1025);
    expect(useWorkbench.getState().panes).toEqual({ tree: true, taskCards: true, inspector: false });
  });

  it('focuses the opened pane, returns focus on Escape and frees the compact editor after Enter', () => {
    width = 360;
    const container = render(<ProjectView onAbout={() => {}} />);
    const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
    const key = (key: string) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
    click('.pane-strip--right');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Collapse task cards');
    key('Escape');
    expect(document.activeElement).toBe(container.querySelector('.pane-strip--right'));
    click('.pane-strip--left');
    expect(document.activeElement?.getAttribute('data-testid')).toBe('tree-project');
    key('Escape');
    expect(document.activeElement).toBe(container.querySelector('.pane-strip--left'));
    click('.pane-strip--left');
    key('ArrowDown');
    key('ArrowDown');
    key('ArrowRight');
    key('ArrowRight');
    key('Enter');
    expect(useWorkbench.getState().activeEditorId).toBe('audit');
    expect(document.activeElement?.id).toBe('editor-tab-audit');
    expect(container.querySelectorAll('.pane-strip')).toHaveLength(2);
    click('.pane-strip--right');
    click('#editor-tab-overview');
    expect(container.querySelectorAll('.pane-strip')).toHaveLength(2);
    expect(useWorkbench.getState().activeEditorId).toBe('overview');
    unmountAll();
    resize(1440);
    expect(useWorkbench.getState().paneLayout).toBe('compact');
  });

  it('keeps the active editor’s tab in view on a desktop too, and scrolls the tabs sideways with the wheel', () => {
    const shown: string[] = [];
    const own = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value(this: Element) {
        shown.push(this.id);
      },
    });
    try {
      const container = render(<ProjectView onAbout={() => {}} />);
      expect(useWorkbench.getState().paneLayout).toBe('desktop');
      act(() => useWorkbench.getState().openEditor('audit'));
      expect(shown.at(-1)).toBe('editor-tab-audit');
      act(() => useWorkbench.getState().focusEditor('overview'));
      expect(shown.at(-1)).toBe('editor-tab-overview');
      // A narrower window can push it past the edge again.
      shown.length = 0;
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(shown).toEqual(['editor-tab-overview']);

      const tabs = container.querySelector<HTMLElement>('.editorbar__tabs')!;
      const wheel = (init: WheelEventInit) => act(() => {
        tabs.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ...init }));
      });
      wheel({ deltaY: 120 });
      expect(tabs.scrollLeft).toBe(120);
      // Three lines of a wheel that counts lines.
      wheel({ deltaY: 3, deltaMode: 1 });
      expect(tabs.scrollLeft).toBe(168);
      // A sideways gesture is left to the browser.
      wheel({ deltaX: 40, deltaY: 10 });
      expect(tabs.scrollLeft).toBe(168);
    } finally {
      if (own) Object.defineProperty(Element.prototype, 'scrollIntoView', own);
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('closes a tab with Delete, keeps focus in the bar, and leaves the X to the mouse', async () => {
    const container = render(<ProjectView onAbout={() => {}} />);
    act(() => useWorkbench.getState().openEditor('audit'));
    const ids = () => useWorkbench.getState().editors.map((editor) => editor.id);
    expect(ids()).toEqual(['overview', 'audit']);
    // The tab list holds tabs only: each X is hidden from a screen reader and out of the tab order.
    const closers = [...container.querySelectorAll<HTMLButtonElement>('[role="tablist"] [data-testid="editor-tab-close"]')];
    expect(closers.map((x) => [x.getAttribute('aria-hidden'), x.tabIndex, x.title])).toEqual([
      ['true', -1, 'Close Project overview (Delete)'],
      ['true', -1, 'Close Audit ledger (Delete)'],
    ]);
    const press = async (id: string, key: string) => {
      const tab = container.querySelector<HTMLButtonElement>(`#editor-tab-${id}`)!;
      expect(tab.getAttribute('aria-keyshortcuts')).toBe('Delete');
      tab.focus();
      act(() => {
        tab.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    await press('audit', 'Backspace');
    expect(ids()).toEqual(['overview', 'audit']);
    await press('audit', 'Delete');
    expect(ids()).toEqual(['overview']);
    expect(document.activeElement?.id).toBe('editor-tab-overview');
    await press('overview', 'Delete');
    expect(ids()).toEqual([]);
    expect(document.activeElement?.classList.contains('editorbar__portal')).toBe(true);

    // The X still closes a tab with the mouse.
    act(() => useWorkbench.getState().openEditor('audit'));
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="editor-tab-close"]')!.click());
    expect(ids()).toEqual([]);
  });
});

describe('the project the controller is running', () => {
  beforeEach(() => {
    controllerRunsBoilerHouse();
    open('boiler_house');
  });

  it('shows its connections, its tags and its problems', () => {
    act(() => loadedIoConfig('boiler_house', { connections: [modbusConnection('boiler-plc', [TAG])] }));
    const tree = render(<ProjectTree />);
    expect(tree.querySelectorAll('[data-testid="tree-connection"]').length).toBe(1);
    expect(tree.querySelectorAll('[data-testid="tree-runtime-tags"]').length).toBe(1);
    expect(tree.querySelectorAll('[data-testid="tree-runtime-diagnostics"]').length).toBe(1);

    const table = render(<TagTable />);
    expect(table.querySelectorAll('[data-testid="tag-row"]').length).toBe(1);

    const inspector = render(<Inspector collapsed={false} />);
    expect(inspector.querySelector('[data-testid="problem-count"]')?.textContent).toBe('1');
  });

  it('stops showing all of it the moment the controller cannot be reached', () => {
    act(() => loadedIoConfig('boiler_house', { connections: [modbusConnection('boiler-plc', [TAG])] }));
    const table = render(<TagTable />);
    const tree = render(<ProjectTree />);
    expect(table.querySelectorAll('[data-testid="tag-row"]').length).toBe(1);
    expect(tree.querySelectorAll('[data-testid="tree-runtime-tags"]').length).toBe(1);

    act(() =>
      useController.setState({
        activeProjectId: undefined,
        io: null,
        tagMeta: new Map(),
        error: 'The controller did not answer (network error)',
      })
    );

    expect(table.querySelector('[data-testid="gate-unreachable"]')).not.toBeNull();
    expect(table.querySelectorAll('[data-testid="tag-row"]').length).toBe(0);
    // The configured connection is still listed; what is gone is everything known at run time.
    expect(tree.querySelectorAll('[data-testid="tree-connection"]').length).toBe(1);
    expect(tree.querySelectorAll('[data-testid="tree-runtime-tags"]').length).toBe(0);
    expect(tree.querySelectorAll('[data-testid="tree-runtime-diagnostics"]').length).toBe(0);
  });
});
