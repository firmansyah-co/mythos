import { useCallback, useLayoutEffect, useRef, useState, type WheelEvent as ReactWheelEvent } from 'react';
import { ChevronLeft, ChevronRight, LayoutGrid, MonitorPlay, Moon, Plug, Plus, Sun, Unplug, X } from 'lucide-react';
import { refusalText } from '@mythos/workbench-sdk';
import { editorTitle } from '../data/derive';
import { isDirty, useIoConfig } from '../data/ioConfig';
import { log, useLog } from '../data/log';
import { useRuntimeScope } from '../data/scope';
import { goOffline, goOnline, useTelemetry } from '../data/telemetry';
import { useSession } from '../data/session';
import { useProjectVersions } from '../data/versions';
import { useWorkbench } from '../data/workbench';
import { Inspector } from './Inspector';
import { moveInTabRow } from './keyboard';
import { MenuBar, type Menu } from './MenuBar';
import { ProjectTree } from './ProjectTree';
import { moduleEditor, projectItemCommands, useModuleUi } from '../modules/registry';
import { ModuleTaskCards, OnlineTools } from './TaskCards';
import { useEditorNames } from './useEditorNames';
import { useResizable } from './useResizable';
import { WorkArea } from './WorkArea';
import { useConfirmDialog } from './ConfirmDialog';
import { AlarmBanner } from './AlarmBanner';
import { AddProjectDrawer, type ProjectAddSelection } from './AddProjectDrawer';

const STREAM_WORDS = {
  IDLE: { label: 'OFFLINE', tone: 'neutral' },
  CONNECTING: { label: 'CONNECTING…', tone: 'warn' },
  OPEN: { label: 'ONLINE', tone: 'online' },
  CLOSED: { label: 'CONNECTION LOST — RETRYING', tone: 'bad' },
} as const;

/** A collapsed side pane: a strip that names the pane and reopens it. */
function CollapsedPane({
  label,
  side,
  onExpand,
}: {
  label: string;
  side: 'left' | 'right';
  onExpand: () => void;
}) {
  return (
    <button
      type="button"
      className={`pane-strip pane-strip--${side}`}
      aria-label={`Show ${label}`}
      onClick={onExpand}
    >
      <span className="pane-strip__label">{label}</span>
    </button>
  );
}

/** A mouse wheel scrolls the editor tabs sideways: the bar has no other direction to scroll. */
function scrollTabs(event: ReactWheelEvent<HTMLDivElement>) {
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  // A wheel that counts in lines or pages, as Firefox's does, moves as far as one counting pixels.
  const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? event.currentTarget.clientWidth : 1;
  event.currentTarget.scrollLeft += event.deltaY * step;
}

export function ProjectView({ onAbout }: { onAbout: () => void }) {
  const admin = useSession((s) => s.user?.role === 'admin');
  const shell = useRef<HTMLDivElement>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [initialType, setInitialType] = useState<string>();
  const [initialFolder, setInitialFolder] = useState('');
  const addItem = useCallback((type?: string, folder = '') => {
    setInitialFolder(folder);
    setInitialType(type);
    setAddOpen(true);
  }, []);
  const setPaneLayout = useWorkbench((state) => state.setPaneLayout);
  const layout = useWorkbench((state) => state.paneLayout);
  useLayoutEffect(() => {
    const compact = window.matchMedia('(max-width: 720px)');
    const tablet = window.matchMedia('(max-width: 1024px)');
    const sync = () => setPaneLayout(compact.matches ? 'compact' : tablet.matches ? 'tablet' : 'desktop');
    sync();
    compact.addEventListener('change', sync);
    tablet.addEventListener('change', sync);
    return () => {
      compact.removeEventListener('change', sync);
      tablet.removeEventListener('change', sync);
    };
  }, [setPaneLayout]);

  const project = useWorkbench((state) => state.project);
  useProjectVersions(admin ? project : null);
  const panes = useWorkbench((state) => state.panes);
  const editors = useWorkbench((state) => state.editors);
  const activeEditorId = useWorkbench((state) => state.activeEditorId);
  const togglePane = useWorkbench((state) => state.togglePane);
  // A side strip and its pane replace each other. Keep keyboard focus on a
  // reachable control when the element that handled the activation disappears.
  const focusAfterToggle = useRef<string | null>(null);
  const toggleSide = (side: 'tree' | 'taskCards') => {
    const targets = {
      tree: panes.tree ? '.pane-strip--left' : '.pane--tree [role="treeitem"]',
      taskCards: panes.taskCards ? '.pane-strip--right' : '.pane--cards .icon-btn',
    };
    focusAfterToggle.current = targets[side];
    togglePane(side);
  };
  useLayoutEffect(() => {
    if (focusAfterToggle.current) {
      shell.current?.querySelector<HTMLElement>(focusAfterToggle.current)?.focus();
      focusAfterToggle.current = null;
    }
  }, [panes]);

  // More editors than the editor bar holds scroll, on every layout. The active one is kept in
  // view when it changes, and when a narrower window pushes it past the edge.
  useLayoutEffect(() => {
    const showActive = () =>
      shell.current?.querySelector('.editorbar [aria-selected="true"]')
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    showActive();
    window.addEventListener('resize', showActive);
    return () => window.removeEventListener('resize', showActive);
  }, [activeEditorId, layout]);

  const focusEditor = useWorkbench((state) => state.focusEditor);
  const openEditor = useWorkbench((state) => state.openEditor);
  const closeEditor = useWorkbench((state) => state.closeEditor);
  const closeProject = useWorkbench((state) => state.closeProject);
  const showPortal = useWorkbench((state) => state.showPortal);
  const showSettings = useWorkbench((state) => state.showSettings);
  const showModuleView = useWorkbench((state) => state.showModuleView);
  const stream = useTelemetry((state) => state.stream);
  const wantOnline = useTelemetry((state) => state.wantOnline);
  const lastLog = useLog((state) => state.entries[state.entries.length - 1]);
  const running = useRuntimeScope().kind === 'active';
  const ioDirty = useIoConfig(isDirty);
  const addConnection = useIoConfig((state) => state.addConnection);
  const updateConnection = useIoConfig((state) => state.updateConnection);
  const modulesDirty = useModuleUi((state) => Object.keys(state.unsaved).length > 0);
  const dirty = ioDirty || modulesDirty;
  const names = useEditorNames();
  const modules = useModuleUi();
  const organizer = modules.treeSections.find(({ item }) => item.view === 'pous' && item.organizer)?.item.organizer;
  const theme = useWorkbench((state) => state.theme);
  const setTheme = useWorkbench((state) => state.setTheme);
  const { ask, dialog } = useConfirmDialog();

  const createProjectItem = async (selection: ProjectAddSelection) => {
    // Connections have a core-owned draft and can be created immediately. Module-owned
    // objects keep their existing creation contract until the module exposes a shared command.
    if (selection.type === 'connection') {
      const key = addConnection();
      if (selection.name.trim()) {
        updateConnection(key, (connection) => ({ ...connection, id: selection.name.trim() }));
      }
      openEditor('connection', key);
      log.info(`Created ${selection.name} as a new field connection draft.`);
      setAddOpen(false);
      return true;
    }
    const command = projectItemCommands(useModuleUi.getState()).find((candidate) => candidate.item.canHandle(selection));
    if (command && project) {
      try {
        const { folder, ...request } = selection;
        const projectId = project.id;
        const placement = folder && organizer
          ? { folder, saved: (key: string) => organizer.place(projectId, key, folder) }
          : undefined;
        const result = await command.item.create(placement ? { ...request, placement } : request);
        if (result.created) setAddOpen(false);
        return result;
      } catch (cause) {
        return { created: false, message: refusalText(cause) };
      }
    }
    log.info(`${selection.name} was not created yet. The ${selection.category} module owns its creation step.`);
    return false;
  };

  /** Close the project, unless there are unsaved changes the engineer wants to keep. */
  const close = async () => {
    if (dirty && !(await ask({
      title: 'Close project',
      message: 'This project has unsaved changes. Close it and lose them?',
      confirmLabel: 'Close project',
    }))) {
      return;
    }
    goOffline();
    closeProject();
  };

  const tree = useResizable({ storageKey: 'mythos.pane.tree', initial: 280, min: 180, max: 520, grow: 'right' });
  const cards = useResizable({ storageKey: 'mythos.pane.cards', initial: 260, min: 200, max: 480, grow: 'left' });
  const active = editors.find((editor) => editor.id === activeEditorId);
  const canvas = active && moduleEditor(modules, active.kind)?.item.layout === 'canvas';
  const standardInspector = useResizable({ storageKey: 'mythos.pane.inspector', initial: 230, min: 110, max: 560, grow: 'up' });
  const canvasInspector = useResizable({ storageKey: 'mythos.pane.canvasInspector', initial: 152, min: 110, max: 560, grow: 'up' });
  const narrowInspector = useResizable({ storageKey: 'mythos.pane.narrowCanvasInspector', initial: 264, min: 110, max: 560, grow: 'up' });
  const inspector = !canvas ? standardInspector : layout === 'desktop' ? canvasInspector : narrowInspector;

  if (!project) return null;

  const launchable = modules.views.filter((view) => view.item.launch);
  const menus: Menu[] = [
    {
      label: 'Project',
      items: [
        { label: 'Open or create a project…', run: showPortal },
        { label: 'Add project item…', run: () => addItem() },
        { label: 'Global Tag Browser', run: () => openEditor('global-tags') },
        ...(admin ? [{ label: 'Version Control…', run: () => openEditor('version-control') }] : []),
        { label: 'Deployment Center…', run: () => showSettings('deployment') },
        { label: 'Close project', run: close },
        { label: 'Settings…', run: () => showSettings() },
      ],
    },
    {
      label: 'View',
      items: [
        { label: 'Project tree', checked: panes.tree, run: () => togglePane('tree') },
        { label: 'Inspector window', checked: panes.inspector, run: () => togglePane('inspector') },
        { label: 'Task cards', checked: panes.taskCards, run: () => togglePane('taskCards') },
      ],
    },
    {
      label: 'Online',
      items: [
        { label: 'Go online', disabled: wantOnline || !running, run: goOnline },
        { label: 'Go offline', disabled: !wantOnline, run: goOffline },
        { label: 'Runtime Management…', run: () => showSettings('runtime-management') },
        { label: 'Device Discovery…', run: () => showSettings('device-discovery') },
        // A module's full-window views that ask for a button (the HMI's operator runtime).
        ...launchable.map((view) => ({
          label: view.item.launch ?? view.item.id,
          run: () => showModuleView(view.item.id),
        })),
      ],
    },
    { label: 'Help', items: [{ label: 'About MythOS Workbench', run: onAbout }] },
  ];

  const words = STREAM_WORDS[stream];

  return (
    <div
      className="pv"
      data-testid="project-view"
      data-layout={canvas ? 'canvas' : undefined}
      ref={shell}
      data-side-open={panes.tree || panes.taskCards}
      onKeyDown={(event) => {
        if (event.defaultPrevented || layout === 'desktop' || !(event.target instanceof HTMLElement)) return;
        if (event.key === 'Enter' && layout === 'compact' && event.target.matches('.tree__node')
          && !useWorkbench.getState().panes.tree) {
          focusAfterToggle.current = '.editorbar [aria-selected="true"]';
        }
        if (event.key !== 'Escape' || event.target.closest('dialog, [role="menu"]')) return;
        if (panes.tree && event.target.closest('.pane--tree')) toggleSide('tree');
        if (panes.taskCards && event.target.closest('.pane--cards')) toggleSide('taskCards');
      }}
    >
      <header className="titlebar">
        <img className="titlebar__logo" src="/favicon.svg" alt="" />
        <span className="titlebar__product">MythOS Workbench</span>
        <span className="titlebar__sep">—</span>
        <span className="titlebar__project" title={project.id}>
          {project.name}
        </span>
      </header>

      <MenuBar menus={menus} />

      <div className="toolbar" role="toolbar" aria-label="Project tools">
        <button
          type="button"
          className="btn btn--primary pv__add-trigger"
          aria-haspopup="dialog"
          aria-expanded={addOpen}
          data-testid="project-add-trigger-toolbar"
          onClick={() => addItem()}
        >
          <Plus size={14} aria-hidden /> Add
        </button>
        <span className="toolbar__sep" aria-hidden />
        <button
          type="button"
          className="btn btn--flat"
          disabled={wantOnline || !running}
          title={running ? undefined : 'Only a project the controller is running can be read online'}
          onClick={goOnline}
        >
          <Plug size={14} aria-hidden /> Go online
        </button>
        <button type="button" className="btn btn--flat" disabled={!wantOnline} onClick={goOffline}>
          <Unplug size={14} aria-hidden /> Go offline
        </button>
        {launchable.map((view) => (
          <span key={view.item.id} className="toolbar__group">
            <span className="toolbar__sep" aria-hidden />
            <button
              type="button"
              className="btn btn--flat"
              data-testid={`launch-${view.item.id}`}
              onClick={() => showModuleView(view.item.id)}
            >
              <MonitorPlay size={14} aria-hidden /> {view.item.launch}
            </button>
          </span>
        ))}
        <span className="toolbar__sep" aria-hidden />
        <button
          type="button"
          className="btn btn--flat"
          aria-pressed={theme === 'dark'}
          aria-label={theme === 'dark' ? 'Use light theme' : 'Use dark theme'}
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
        >
          {theme === 'dark' ? <Sun size={14} aria-hidden /> : <Moon size={14} aria-hidden />}
          {theme === 'dark' ? 'Light' : 'Dark'}
        </button>
        <span className={`badge badge--${words.tone}`} data-testid="toolbar-stream">
          {words.label}
        </span>
        <span className="toolbar__responsive" role="group" aria-label="Pane visibility">
          <button
            type="button"
            className="btn btn--flat"
            aria-pressed={panes.tree}
            aria-label={`${panes.tree ? 'Hide' : 'Show'} project tree`}
            onClick={() => togglePane('tree')}
          >
            Tree
          </button>
          <button
            type="button"
            className="btn btn--flat"
            aria-pressed={panes.inspector}
            aria-label={`${panes.inspector ? 'Hide' : 'Show'} inspector`}
            onClick={() => togglePane('inspector')}
          >
            Inspector
          </button>
          <button
            type="button"
            className="btn btn--flat"
            aria-pressed={panes.taskCards}
            aria-label={`${panes.taskCards ? 'Hide' : 'Show'} task cards`}
            onClick={() => togglePane('taskCards')}
          >
            Task cards
          </button>
        </span>
      </div>

      <AlarmBanner />

      <div className="pv__body">
        {panes.tree ? (
          <>
            <aside className="pane pane--tree" aria-label="Project tree" style={{ width: tree.size }}>
              <header className="pane__header">
                <span className="pane__title">Project tree</span>
                <button
                  type="button"
                  className="icon-btn pane__add"
                  aria-label="Add project item"
                  aria-haspopup="dialog"
                  aria-expanded={addOpen}
                  data-testid="project-add-trigger-tree"
                  onClick={() => addItem()}
                >
                  <Plus size={15} aria-hidden />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Collapse project tree"
                  onClick={() => toggleSide('tree')}
                >
                  <ChevronLeft size={14} />
                </button>
              </header>
              <div className="pane__body">
                <ProjectTree addItem={addItem} />
              </div>
            </aside>
            <div className="splitter splitter--v" role="separator" aria-orientation="vertical" {...tree.handle} />
          </>
        ) : (
          <CollapsedPane label="Project tree" side="left" onExpand={() => toggleSide('tree')} />
        )}

        <div className="pv__center">
          <WorkArea />
          {panes.inspector && (
            <div className="splitter splitter--h" role="separator" aria-orientation="horizontal" {...inspector.handle} />
          )}
          <div
            className="pv__inspector"
            style={panes.inspector ? { height: inspector.size } : undefined}
          >
            <Inspector collapsed={!panes.inspector} />
          </div>
        </div>

        {panes.taskCards ? (
          <>
            <div className="splitter splitter--v" role="separator" aria-orientation="vertical" {...cards.handle} />
            <aside className="pane pane--cards" aria-label="Task cards" style={{ width: cards.size }}>
              <header className="pane__header">
                <span className="pane__title">Task cards</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Collapse task cards"
                  onClick={() => toggleSide('taskCards')}
                >
                  <ChevronRight size={14} />
                </button>
              </header>
              <div className="pane__body">
                <ModuleTaskCards />
                <OnlineTools />
              </div>
            </aside>
          </>
        ) : (
          <CollapsedPane label="Task cards" side="right" onExpand={() => toggleSide('taskCards')} />
        )}
      </div>

      <footer className="editorbar">
        <button type="button" className="editorbar__portal" onClick={showPortal}>
          <LayoutGrid size={13} aria-hidden /> Portal view
        </button>
        {/* One stop in the Tab order, on the editor shown. The arrows move between the tabs, and
            Enter or Space shows the editor reached: an editor takes longer to draw than a panel. */}
        <div
          className="editorbar__tabs"
          role="tablist"
          aria-label="Open editors"
          onWheel={scrollTabs}
          onKeyDown={moveInTabRow}
        >
          {editors.map((editor) => {
            const title = editorTitle(editor, names, modules);
            return (
              <div key={editor.id} className={`editorbar__tab${editor.id === activeEditorId ? ' is-active' : ''}`}>
                {/* A tab list holds tabs only (WAI-ARIA): a tab closes with Delete, and its X is
                    the mouse's, kept out of the tab order and of what a screen reader reads. */}
                <button
                  type="button"
                  role="tab"
                  tabIndex={editor.id === activeEditorId ? 0 : -1}
                  aria-selected={editor.id === activeEditorId}
                  aria-controls={`editor-panel-${editor.id}`}
                  aria-keyshortcuts="Delete"
                  id={`editor-tab-${editor.id}`}
                  className="editorbar__tab-label"
                  onClick={() => focusEditor(editor.id)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Delete') return;
                    event.preventDefault();
                    closeEditor(editor.id);
                    // Focus stays in the bar: on the tab of the editor shown now, or on Portal
                    // view when none is left.
                    const shown = useWorkbench.getState().activeEditorId;
                    window.setTimeout(() =>
                      (
                        document.getElementById(`editor-tab-${shown}`) ??
                        document.querySelector<HTMLElement>('.editorbar__portal')
                      )?.focus()
                    );
                  }}
                >
                  {title}
                </button>
                <button
                  type="button"
                  className="editorbar__tab-close"
                  tabIndex={-1}
                  aria-hidden
                  title={`Close ${title} (Delete)`}
                  data-testid="editor-tab-close"
                  onClick={() => closeEditor(editor.id)}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
        <span className={`editorbar__status${lastLog ? ` is-${lastLog.level}` : ''}`} title={lastLog?.text}>
          {lastLog?.text ?? ''}
        </span>
      </footer>
      <AddProjectDrawer folders={organizer?.paths()} initialFolder={initialFolder} initialType={initialType} open={addOpen} onClose={() => setAddOpen(false)} onCreate={createProjectItem} />
      {dialog}
    </div>
  );
}
