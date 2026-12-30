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
