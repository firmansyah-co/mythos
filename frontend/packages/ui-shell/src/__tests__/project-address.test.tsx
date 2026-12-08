// The workbench addresses an open project by `project_id`, the directory the core stores it as
// (`GET /api/v1/projects/<id>`), and shows `id_problem` in the core's words when the project file
// says another id (ADR-013 evidence 39, stage S5). A core that gives no `project_id` is addressed by
// the file's `id`, as before. Every assertion reads an element by its test id, or the requests sent.

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '../api/client';
import { useWorkbench } from '../data/workbench';
import { useController } from '../data/controller';
import { ProjectOverview } from '../editors/ProjectOverview';
import { createHost } from '../modules/host';
import { PortalView } from '../shell/PortalView';
import { project, render, resetStores, unmountAll } from './harness';

const ID_PROBLEM = "the project file says id 'Plant_Copy', but the project is stored as 'plant_copy' and is addressed by that";

/** A copied project: its file says `Plant_Copy`, its directory is `plant_copy`. */
const copied = (): ProjectConfig => ({ ...project('Plant_Copy', 'Plant copy'), project_id: 'plant_copy', id_problem: ID_PROBLEM });

interface Call {
  method: string;
  path: string;
}

/** A controller answering the project routes as the core does; every call recorded. */
function controller(projects: Record<string, ProjectConfig>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ method, path });
      if (path === '/api/v1/projects') return Response.json(Object.keys(projects));
      if (path === '/api/v1/projects/active') return Response.json({ project_id: null });
      const activate = /^\/api\/v1\/projects\/([^/]+)\/activate$/.exec(path);
      if (activate && method === 'POST') return Response.json({ status: 'activated', project_id: decodeURIComponent(activate[1] ?? '') });
      const one = /^\/api\/v1\/projects\/([^/]+)$/.exec(path);
      const config = one ? projects[decodeURIComponent(one[1] ?? '')] : undefined;
      if (config) return Response.json(config);
      return Response.json({ error: `no route ${method} ${path} in this test` }, { status: 404 });
    })
  );
  return calls;
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

beforeEach(() => {
  resetStores();
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('the open project is addressed by the directory it is stored as', () => {
  it('opens a project by its project_id, which every module is given, and activates it by that', async () => {
    const calls = controller({ plant_copy: copied() });
    act(() => useWorkbench.getState().openProject(copied()));
    expect(useWorkbench.getState().project?.id).toBe('plant_copy');
    // What logic-ui, data-ui and hmi-ui are given as the open project.
    expect(createHost('org.example.test').project()).toEqual({ id: 'plant_copy', name: 'Plant copy' });

    useController.setState({ activeProjectId: null, io: null, error: null });
    const view = render(<ProjectOverview />);
    expect(view.querySelector('[data-testid="project-id-problem"]')?.textContent).toBe(ID_PROBLEM);
    const activate = [...view.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Make this the active project');
    act(() => activate?.click());
    await settle();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([{ method: 'POST', path: '/api/v1/projects/plant_copy/activate' }]);
  });

  it("keeps the file's id for a core that gives no project_id, and says no id problem", () => {
    act(() => useWorkbench.getState().openProject(project('plant')));
    expect(useWorkbench.getState().project?.id).toBe('plant');
    useController.setState({ activeProjectId: 'plant', io: null, error: null });
    const view = render(<ProjectOverview />);
    expect(view.querySelector('[data-testid="project-id-problem"]')).toBeNull();
  });

  it("lists a project's id problem in the core's words on the Portal, and opens it by its directory", async () => {
    controller({ plant_copy: copied(), plant: project('plant') });
    const portal = render(<PortalView />);
    await settle();
    const rows = [...portal.querySelectorAll<HTMLElement>('[data-testid="project-row"]')];
    expect(rows.map((row) => row.querySelector('[data-testid="project-id-problem"]')?.textContent ?? null)).toEqual([ID_PROBLEM, null]);
    act(() => rows[0]?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(useWorkbench.getState().project?.id).toBe('plant_copy');
  });
});
