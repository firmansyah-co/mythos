import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIBRARY_EDITOR } from '../library';
import { resetStores, endTest, project, server, settle, useModuleUi, useShell, type Backend } from './harness';

vi.setConfig({ testTimeout: 20_000 });

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  endTest();
});

const commandFor = (type: 'function' | 'function-block') => {
  const command = useModuleUi.getState().projectItemCommands.find((candidate) => candidate.item.id === 'logic-pou');
  if (!command || !command.item.canHandle({ category: 'logic', type, name: 'Unused' })) throw new Error('Logic project-item command is not registered');
  return command.item;
};

describe('the Logic project-item command', () => {
  it('opens a new runtime draft and refuses a duplicate name without writing', async () => {
    server({ programs: [], configured: [] });
    useShell.setState({ project: project('plant'), view: 'project' });
    await settle();
    const request = { category: 'runtime', type: 'runtime', name: 'line2' };
    const command = useModuleUi.getState().projectItemCommands.find(({ item }) => item.canHandle(request))!.item;
    expect(await command.create(request)).toEqual({ created: true });
    expect(useShell.getState().activeEditorId).toBe('logic-runtime:line2');
    expect((await command.create({ ...request, name: 'LINE2' })).created).toBe(false);
  });

  it('uses the server name when importing and asks for updated library metadata', async () => {
    const source = 'FUNCTION Scale : INT\nScale := 1;\nEND_FUNCTION';
    const backend: Backend = { programs: [], library: {}, intercept: (call) => {
      if (call.method !== 'POST' || !call.path.endsWith('/logic/pous')) return;
      expect(call.body).toEqual({ source });
      backend.library = { Scale: source };
      return Response.json({ name: 'Scale', kind: 'function', language: 'st' }, { status: 201 });
    } };
    server(backend);
    useShell.setState({ project: project('plant'), view: 'project' });
    await settle();
    const request = { category: 'library', type: 'import-pou', name: '', source };
    const command = useModuleUi.getState().projectItemCommands.find(({ item }) => item.canHandle(request))!.item;
    expect((await command.create(request)).created).toBe(true);
    expect(useShell.getState().activeEditorId).toBe('logic-library:Scale');
  });

  it.each([
    ['function', 'FUNCTION ScaleFC', 'END_FUNCTION'],
    ['function-block', 'FUNCTION_BLOCK ValveFB', 'END_FUNCTION_BLOCK'],
  ] as const)('creates and saves a %s declaration through the library route', async (type, declaration, end) => {
    const backend: Backend = { programs: [], library: {} };
    server(backend);
    useShell.setState({ project: project('plant'), view: 'project' });
    await settle();

    const command = commandFor(type);
    let result;
    await act(async () => {
      result = await command.create({ category: 'logic', type, name: type === 'function' ? 'ScaleFC' : 'ValveFB', language: 'st' });
    });

    expect(result).toEqual({ created: true });
    const saved = backend.library?.[type === 'function' ? 'ScaleFC' : 'ValveFB'];
    expect(saved).toContain(declaration);
    expect(saved).toContain(end);
    expect(useShell.getState().editors).toContainEqual(expect.objectContaining({ kind: LIBRARY_EDITOR, target: type === 'function' ? 'ScaleFC' : 'ValveFB' }));
  });
});
