import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProgramEditor } from '../ProgramEditor';
import { usePrograms } from '../programs';
import { byLabel, byTestId, button, click, entryOf, project, render, resetStores, runtimesOf, server, settle, type Backend, typeInto, useController, useShell } from './harness';
import type { CheckResult } from '../bridge';

const SOURCE = 'PROGRAM Mixer\nVAR_INPUT\n  Enable : BOOL;\nEND_VAR\nVAR_OUTPUT\n  Active : BOOL;\nEND_VAR\n  Active := Enable;\nEND_PROGRAM\n';
const RESULT: CheckResult = { ok: true, diagnostics: [], variables: [
  { path: 'Enable', type: 'BOOL', section: 'input', bindable: true },
  { path: 'Active', type: 'BOOL', section: 'output', bindable: true },
] };

let container: HTMLElement;

beforeEach(async () => {
  resetStores();
  const backend: Backend = { programs: [{ entry: entryOf('Mixer'), source: SOURCE }], check: () => RESULT, runtimes: runtimesOf() };
  server(backend);
  useShell.setState({ project: project('plant'), view: 'project' });
  useController.setState({ activeProjectId: 'plant' });
  await settle();
  container = render(<ProgramEditor name="Mixer" />);
  await settle();
});

afterEach(() => {
  usePrograms.getState().reset();
});

describe('ST variable declarations panel', () => {
  it('keeps declarations out of the program source editor', () => {
    expect((container.querySelector('[data-testid="source-editor"] textarea') as HTMLTextAreaElement).value).toBe('  Active := Enable;');
    expect(byTestId(container, 'st-variable-editor')).not.toBeNull();
    expect(container.querySelector('[data-testid="variable-declaration-row"]')).not.toBeNull();
  });

  it('edits a table row and composes it into the source', () => {
    typeInto(byLabel(container, 'Variable type 1'), 'BOOL');
    expect(usePrograms.getState().programs[0]?.source).toContain('Enable : BOOL;');
    expect(usePrograms.getState().programs[0]?.source).not.toContain('PROGRAM Mixer\nVAR_INPUT Enable');
  });

  it('switches to script mode and edits declaration text', () => {
    click(button(container, 'Script'));
    const script = byTestId(container, 'variable-script') as HTMLTextAreaElement;
    expect(script.value).toContain('VAR_INPUT');
    expect(script.value).toContain('Enable : BOOL;');
  });
});
