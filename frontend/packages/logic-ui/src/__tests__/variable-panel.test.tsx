import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProgramEditor } from '../ProgramEditor';
import { usePrograms } from '../programs';
import {
  byLabel,
  byTestId,
  button,
  click,
  endTest,
  entryOf,
  project,
  render,
  resetStores,
  runtimesOf,
  server,
  settle,
  type Backend,
  typeInto,
  useController,
  useShell,
} from './harness';
import type { CheckResult } from '../bridge';

const SOURCE =
  'PROGRAM Mixer\nVAR_INPUT\n  Enable : BOOL;\nEND_VAR\nVAR_OUTPUT\n  Active : BOOL;\nEND_VAR\n  Active := Enable;\nEND_PROGRAM\n';
const RESULT: CheckResult = {
  ok: true,
  diagnostics: [],
  variables: [
    { path: 'Enable', type: 'BOOL', section: 'input', bindable: true },
    { path: 'Active', type: 'BOOL', section: 'output', bindable: true },
  ],
};

let container: HTMLElement;

beforeEach(async () => {
  localStorage.removeItem('mythos.logic.interface-open');
  localStorage.removeItem('mythos.logic.variables-mode');
  localStorage.removeItem('mythos.logic.variables-height');
  resetStores();
  const backend: Backend = {
    programs: [{ entry: entryOf('Mixer'), source: SOURCE }],
    check: () => RESULT,
    runtimes: runtimesOf(),
  };
  server(backend);
  useShell.setState({ project: project('plant'), view: 'project' });
  useController.setState({ activeProjectId: 'plant' });
  await settle();
  container = render(<ProgramEditor name="Mixer" />);
  await settle();
});

afterEach(async () => {
  await act(async () => {
    endTest();
    usePrograms.getState().reset();
  });
});

describe('ST variable declarations panel', () => {
  it('Fn inserts an ST call and declares the new instance outside the program body', () => {
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="source-editor"] textarea')!;
    act(() => {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    click(container.querySelector('.fn-trigger'));
    click(container.querySelector('[data-call="TON"]'));
    const fields = container.querySelectorAll('.fn-fields input');
    typeInto(fields[1]!, 'Enable');
    typeInto(fields[2]!, 'T#2s');
    click(container.querySelector('.fn-form button[type="submit"]'));
    expect(input.value).toContain('ton1(IN := Enable, PT := T#2s);');
    expect(input.value).not.toContain('VAR');
    expect(usePrograms.getState().programs[0]?.source).toContain('ton1 : TON;');
  });

  it('completes an FC at the caret and shows its pin signature without changing the interface', async () => {
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="source-editor"] textarea')!;
    act(() => {
      input.focus();
      const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setText.call(input, 'Active := G');
      input.setSelectionRange(input.value.length, input.value.length);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, code: 'Space', bubbles: true }));
    });
    const suggestion = [...container.querySelectorAll('[role="option"]')].find((item) => item.textContent === 'GT');
    expect(suggestion).toBeDefined();
    click(suggestion!);
    await settle();
    expect(input.value).toBe('Active := GT()');
    expect(input.selectionStart).toBe(input.value.length - 1);
    expect(container.querySelector('.logic-source__calls code')?.textContent).toContain('GT(IN1: ANY_ELEMENTARY');
    expect(usePrograms.getState().programs[0]?.source).not.toContain(': GT;');
  });

  it('keeps declarations out of the program source editor', () => {
    expect((container.querySelector('[data-testid="source-editor"] textarea') as HTMLTextAreaElement).value).toBe(
      '  Active := Enable;'
    );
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

  it('folds to the controls, switches surfaces and preserves edits across views', () => {
    const toggle = container.querySelector('.variable-toggle')!;
    typeInto(byLabel(container, 'Variable name 2'), 'Start');
    click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.variable-content')?.hasAttribute('hidden')).toBe(true);
    click(button(container, 'Script'));
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect((byTestId(container, 'variable-script') as HTMLTextAreaElement).value).toContain('Start : BOOL;');
    click(button(container, 'Monitor'));
    expect(byTestId(container, 'variable-script')).toBeNull();
    expect(container.querySelector('.variable-monitor')?.hasAttribute('hidden')).toBe(false);
    expect(byLabel(container, 'Bind Enable')).not.toBeNull();
    click(button(container, 'Table'));
    expect(container.querySelector('.variable-monitor')?.hasAttribute('hidden')).toBe(true);
    expect((byLabel(container, 'Variable name 2') as HTMLInputElement).value).toBe('Start');
  });

  it('filters by IEC section and moves between rows by keyboard without losing the current name field', () => {
    const first = byLabel(container, 'Variable name 1') as HTMLInputElement;
    first.focus();
    typeInto(first, '');
    expect(first.getAttribute('aria-invalid')).toBe('true');
    expect(usePrograms.getState().programs[0]?.source).toBe(SOURCE);
    typeInto(first, 'Run');
    expect(document.activeElement).toBe(first);
    act(() => {
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(byLabel(container, 'Variable name 2'));
    click(byLabel(container, 'Filter variables'));
    typeInto(byLabel(container, 'Filter by name, type or section'), 'output');
    expect(container.querySelectorAll('[data-testid=variable-declaration-row]')).toHaveLength(1);
    expect((byLabel(container, 'Variable name 2') as HTMLInputElement).value).toBe('Active');
    click(byTestId(container, 'variable-add'));
    expect(container.querySelectorAll('[data-testid=variable-declaration-row]')).toHaveLength(3);
    expect(document.activeElement).toBe(byLabel(container, 'Variable name 3'));
    expect(usePrograms.getState().programs[0]?.source).toContain('Run : BOOL;');
  });

  it('resizes the variable area using a keyboard, with a reset to compact height', () => {
    const divider = byLabel(container, 'Variable panel height')!;
    const key = (key: string) =>
      act(() => {
        divider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
    key('ArrowDown');
    expect(divider.getAttribute('aria-valuenow')).toBe('160');
    key('Home');
    expect(divider.getAttribute('aria-valuenow')).toBe('92');
    key('Enter');
    expect(divider.getAttribute('aria-valuenow')).toBe('136');
    expect(usePrograms.getState().programs[0]?.source).toBe(SOURCE);
  });
});
