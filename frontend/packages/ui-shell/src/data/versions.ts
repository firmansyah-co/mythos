import { useEffect } from 'react';
import { create } from 'zustand';
import type { Editor, WorkbenchHost } from '@mythos/workbench-sdk';
import { addressOf, api, type ProjectConfig } from '../api/client';
import type { Status } from '../editors/vcs/types';
import type { Owned } from '../modules/registry';
import { useWorkbench } from './workbench';

export const useVersions = create<{ status?: Status }>(() => ({}));

/** Re-read the host only after a save or focus change. Never infer a clean
 * revision from a failed request, or carry a binding between projects. */
export function useProjectVersions(project: ProjectConfig | null) {
  const id = project && addressOf(project).id;
  useEffect(() => {
    if (!id) return;
    let generation = 0;
    let timer: number | undefined;
    const refresh = () => {
      const request = ++generation;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void api.vcs<Status>({ action: 'status', project: id }).then((status) => {
          if (generation === request) useVersions.setState({ status: status.enabled && status.project === id ? status : undefined });
        }).catch(() => { if (generation === request) useVersions.setState({ status: undefined }); });
      }, 250);
    };
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('mythos-project-write', refresh);
    return () => {
      ++generation;
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('mythos-project-write', refresh);
      useVersions.setState({ status: undefined });
    };
  }, [id]);
}

export const versionService: NonNullable<WorkbenchHost['versions']> = {
  subscribe: useVersions.subscribe,
  revision: () => useVersions.getState().status?.revision,
  blame: (relative) => {
    const project = useVersions.getState().status?.project;
    if (!project) return Promise.reject(new Error('No versioned project'));
    return api.vcs({ action: 'blame', project, path: project + '/' + relative });
  },
  inspect: (relative) => {
    const project = useVersions.getState().status?.project;
    if (project) useWorkbench.getState().openEditor('version-control', project + '/' + relative);
  },
};

const coreFiles: Record<string, string[]> = {
  overview: ['project.draft.json', 'project.active.json'],
  plant: ['plant.json'],
  devices: ['io.json'],
  connection: ['io.json'],
  'global-tags': ['tag-exports.json'],
};

export function filesForEditor(status: Status | undefined, id: string | undefined, editors: Owned<Editor>[]) {
  if (!status || !id) return [];
  const [kind, ...parts] = id.split(':');
  const relative = coreFiles[kind!] ?? editors.find((e) => e.item.kind === kind)?.item.versionFiles?.(parts.join(':'));
  return (relative ?? []).map((path) => status.project + '/' + path)
    .filter((path) => status.paths.includes(path) || status.changes.some((item) => item.path === path));
}
