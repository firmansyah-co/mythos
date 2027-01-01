// What the workbench itself is showing: which view, which project, which editors, what is
// selected. None of it is process data.

import { create } from 'zustand';
import { addressOf, type ProjectConfig } from '../api/client';

/** The workbench's own editors. */
export type CoreEditorKind =
  | 'overview'
  | 'plant'
  | 'global-tags'
  | 'version-control'
  | 'devices'
  | 'connection'
  | 'tags'
  | 'diagnostics'
  | 'history'
  | 'audit';

/** An editor kind: the workbench's own, or one a module registered (ADR-011 §2.3). */
export type EditorKind = CoreEditorKind | (string & {});

export const CORE_EDITOR_KINDS: readonly CoreEditorKind[] = [
  'overview', 'plant', 'global-tags', 'version-control', 'devices', 'connection', 'tags', 'diagnostics', 'history', 'audit',
];

export interface EditorRef {
  /** Stable identity: opening the same thing twice focuses the existing editor. */
  id: string;
  kind: EditorKind;
  /**
   * What the editor is scoped to, for the kinds that are scoped. For `tags` and `diagnostics`
   * it is a connection's id; for `connection` it is the key of the draft row, because the id
   * itself is one of the things that editor changes; for a module's editor, whatever it edits.
   */
  target?: string;
}

export type Selection =
  | { kind: 'project' }
  | { kind: 'connection'; id: string }
  | { kind: 'tag'; uri: string }
  /** What a module showed in the inspector, by the owner it gave. */
  | { kind: 'module'; owner: string }
  | null;

export type InspectorTab = 'properties' | 'info' | 'diagnostics';

export type Theme = 'light' | 'dark';

type PaneLayout = 'desktop' | 'tablet' | 'compact';
type Panes = { tree: boolean; inspector: boolean; taskCards: boolean };
const collapsed: Panes = { tree: false, inspector: false, taskCards: false };

export function editorId(kind: EditorKind, target?: string): string {
  return target ? `${kind}:${target}` : kind;
}

function savedTheme(): Theme {
  if (typeof window === 'undefined') return 'light';
  try {
    return window.localStorage.getItem('mythos.theme') === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export interface WorkbenchState {
  view: 'portal' | 'project' | 'settings' | 'module';
  /** The full-window view of a module shown when `view` is `module`. */
  moduleView: { id: string; target?: string } | null;
  /** The settings section shown, by its id in the settings registry. */
  settingsSection: string;
  /** Where closing the settings returns to. */
  settingsReturn: 'portal' | 'project';
  project: ProjectConfig | null;
  editors: EditorRef[];
  activeEditorId: string | null;
  selection: Selection;
  inspectorTab: InspectorTab;
  theme: Theme;
  panes: Panes;
  paneLayout: PaneLayout;
  desktopPanes: Panes | null;
  setPaneLayout: (layout: PaneLayout) => void;

  openProject: (project: ProjectConfig) => void;
  closeProject: () => void;
  showPortal: () => void;
  showProject: () => void;
  showModuleView: (id: string, target?: string) => void;
  exitModuleView: () => void;
  showSettings: (section?: string) => void;
  closeSettings: () => void;
  openEditor: (kind: EditorKind, target?: string) => void;
  closeEditor: (id: string) => void;
  focusEditor: (id: string) => void;
  select: (selection: Selection) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setTheme: (theme: Theme) => void;
  togglePane: (pane: 'tree' | 'inspector' | 'taskCards') => void;
}

export const useWorkbench = create<WorkbenchState>((set) => ({
  view: 'portal',
  settingsSection: 'account',
  settingsReturn: 'portal',
  moduleView: null,
  project: null,
  editors: [],
  activeEditorId: null,
  selection: null,
  inspectorTab: 'properties',
  theme: savedTheme(),
  panes: { tree: true, inspector: true, taskCards: true },
  paneLayout: 'desktop',
  desktopPanes: null,
  setPaneLayout: (layout) => set((state) => {
    if (layout === state.paneLayout) return state;
    const desktop = state.desktopPanes ?? state.panes;
    return {
      paneLayout: layout,
      desktopPanes: layout === 'desktop' ? null : desktop,
      panes: layout === 'desktop' ? desktop : { ...collapsed, tree: layout === 'tablet' && desktop.tree },
    };
  }),

  openProject: (project) =>
    set({
      view: 'project',
      // Addressed by the directory it is stored as, which every route takes (`project_id`).
      project: addressOf(project),
      editors: [{ id: editorId('overview'), kind: 'overview' }],
      activeEditorId: editorId('overview'),
      selection: { kind: 'project' },
    }),

  closeProject: () =>
    set({
      view: 'portal',
      project: null,
      editors: [],
      activeEditorId: null,
      selection: null,
      moduleView: null,
    }),

  showPortal: () => set({ view: 'portal' }),
  showProject: () => set((state) => (state.project ? { view: 'project' } : {})),
  showModuleView: (id, target) =>
    set((state) => (state.project ? { view: 'module', moduleView: { id, target } } : {})),
  exitModuleView: () =>
    set((state) => (state.view === 'module' ? { view: 'project', moduleView: null } : {})),
  showSettings: (section) =>
    set((state) => ({
      view: 'settings',
      settingsSection: section ?? state.settingsSection,
      settingsReturn:
        state.view === 'settings'
          ? state.settingsReturn
          : state.view === 'portal' || !state.project
          ? 'portal'
          : 'project',
    })),
  closeSettings: () =>
    set((state) =>
      state.view === 'settings'
        ? { view: state.settingsReturn === 'project' && state.project ? 'project' : 'portal' }
        : {}
    ),

  openEditor: (kind, target) =>
    set((state) => {
      const id = editorId(kind, target);
      const exists = state.editors.some((editor) => editor.id === id);
      return {
        editors: exists ? state.editors : [...state.editors, { id, kind, target }],
        activeEditorId: id,
        // Return the available width to the editor after a compact tree selection.
        panes: state.paneLayout === 'compact' && (state.panes.tree || state.panes.taskCards)
          ? collapsed : state.panes,
      };
    }),

  closeEditor: (id) =>
    set((state) => {
      const index = state.editors.findIndex((editor) => editor.id === id);
      if (index < 0) return {};
      const editors = state.editors.filter((editor) => editor.id !== id);
      const activeEditorId =
        state.activeEditorId === id
          ? (editors[Math.min(index, editors.length - 1)]?.id ?? null)
          : state.activeEditorId;
      return { editors, activeEditorId };
    }),

  focusEditor: (id) => set((state) => ({
    activeEditorId: id,
    panes: state.paneLayout === 'compact' && (state.panes.tree || state.panes.taskCards)
      ? collapsed : state.panes,
  })),
  select: (selection) => set({ selection }),
  setInspectorTab: (inspectorTab) => set({ inspectorTab }),
  setTheme: (theme) => {
    try {
      if (typeof window !== 'undefined') window.localStorage.setItem('mythos.theme', theme);
    } catch {
      // Private browsing or a locked-down WebView may refuse persistence. The in-memory theme
      // still changes for this session.
    }
    set({ theme });
  },
  togglePane: (pane) => set(({ paneLayout, panes }) => {
    const open = !panes[pane];
    // The store supplies the same visibility to menus, module diagnostics and the shell.
    if (open && paneLayout === 'compact') return { panes: { ...collapsed, [pane]: true } };
    if (open && paneLayout === 'tablet' && pane !== 'inspector') {
      return { panes: { ...panes, tree: pane === 'tree', taskCards: pane === 'taskCards' } };
    }
    return { panes: { ...panes, [pane]: open } };
  }),
}));
