import { create } from 'zustand';
import { host, log } from './bridge';
import { refusalOf } from './library';

export type Kind = 'program' | 'function' | 'function-block' | 'interface' | 'gvl' | 'type' | 'block' | 'source';
export interface Item {
  key: string;
  kind: Kind;
  name: string;
  language?: string;
}
export interface Layout {
  revision: string;
  objects: Item[];
  folders: string[];
  placements: Record<string, string>;
}
export type Edit =
  | { action: 'create' | 'remove'; path: string }
  | { action: 'move'; path: string; destination: string }
  | { action: 'place'; object: string; destination: string };
export const logicPath = (project: string) => '/api/v1/projects/' + encodeURIComponent(project) + '/logic/';
export const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

interface State {
  project: string | null;
  layout: Layout | null;
  error: string | null;
  warning: string | null;
}

const empty = { layout: null, error: null, warning: null };
export const useFolders = create<State>(() => ({ ...empty, project: null }));
let generation = 0;
export function openFolders(project: string | null) {
  generation++;
  useFolders.setState({ ...empty, project });
  if (project) void refreshFolders();
}
export async function refreshFolders() {
  const { project } = useFolders.getState();
  if (!project) return;
  const read = ++generation;
  try {
    const layout = await host().api<Layout>(logicPath(project) + 'folders');
    if (read === generation) useFolders.setState({ layout, error: null });
  } catch (cause) {
    if (read === generation) useFolders.setState({ error: refusalOf(cause).error });
  }
}

async function apply(project: string, revision: string, edit: Edit) {
  try {
    await host().api(logicPath(project) + 'folders', post({ ...edit, revision }));
  } finally {
    if (project === useFolders.getState().project) await refreshFolders();
  }
}

export async function editFolders(edit: Edit, revision: string) {
  const { project } = useFolders.getState();
  if (project) await apply(project, revision, edit);
}

// Creation is owned by another command. Read the revision containing the new
// object first. A failed placement must never lead to a second creation.
export async function placeNew(project: string, key: string, folder: string) {
  try {
    const fresh = await host().api<Layout>(logicPath(project) + 'folders');
    await apply(project, fresh.revision, { action: 'place', object: key, destination: folder });
  } catch (cause) {
    const warning = key + ' was saved. Could not place it in ' + folder + '. ' + refusalOf(cause).error;
    log.error(warning);
    if (project === useFolders.getState().project) useFolders.setState({ warning });
  }
}

export const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const leaf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
export const join = (path: string, name: string) => (path ? path + '/' + name : name);
export const inside = (path: string, root: string) => !root || path === root || path.startsWith(root + '/');
