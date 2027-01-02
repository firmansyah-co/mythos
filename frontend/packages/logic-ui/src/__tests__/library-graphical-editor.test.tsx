import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { graphicalLibraryDeclarationTemplate, LIBRARY_EDITOR } from '../library';
import { LibraryEditor } from '../LibraryEditor';
import {
  byTestId,
  click,
  endTest,
  project,
  render,
  resetStores,
  server,
  settle,
  until,
  useShell,
  type Backend,
} from './harness';

const NAME = 'CanvasMotor';
const LANGUAGES = ['ld', 'fbd', 'sfc'] as const;
type GraphicalLanguage = (typeof LANGUAGES)[number];

beforeEach(() => {
  localStorage.removeItem('mythos.logic.library-variables-mode');
  resetStores();
});
afterEach(() => endTest());

async function opened(language: GraphicalLanguage, kind: 'function' | 'function-block' = 'function') {
  const backend: Backend = {
    programs: [],
    library: { [NAME]: graphicalLibraryDeclarationTemplate(NAME, kind, language) },
    libraryLanguages: { [NAME]: language },
  };
  const calls = server(backend);
  useShell.setState({ project: project('plant'), view: 'project' });
  await settle();
  useShell.getState().openEditor(LIBRARY_EDITOR, NAME);
  const container = render(<LibraryEditor name={NAME} onClose={() => undefined} />);
  await until(`${language} library canvas`, () => byTestId(container, `${language}-editor`));
  return { calls, container };
}

describe('graphical library declarations use the editable canvas', () => {
  it.each(LANGUAGES)('%s edits the PLCopen source and saves with its language metadata', async (language) => {
    const { calls, container } = await opened(language);
    expect(byTestId(container, 'library-graphical-editor')?.getAttribute('data-language')).toBe(language);
    expect(byTestId(container, 'library-graphical-source')).not.toBeNull();

    const before = useShell.getState().editors.length;
    if (language === 'ld') {
      click(byTestId(container, 'ld-add-network-end'));
    } else if (language === 'fbd') {
      click(byTestId(container, 'fbd-add-network-end'));
    } else {
      const root = byTestId(container, 'sfc-editor');
      expect(root).not.toBeNull();
      act(() => {
        (root as HTMLElement).focus();
        root?.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, cancelable: true }));
      });
    }
    expect(useShell.getState().editors.length).toBe(before);
    expect(byTestId(container, 'library-unsaved')).not.toBeNull();

    click(byTestId(container, 'library-save'));
    await settle();
    const put = calls.find((call) => call.method === 'PUT' && call.path.endsWith(`/logic/library/${NAME}`));
    expect(put?.body).toMatchObject({ language });
    expect((put?.body as { source?: string } | undefined)?.source).toContain('<pou');
    expect(byTestId(container, 'library-unsaved')).toBeNull();
  });

  it.each(['function', 'function-block'] as const)('holds Save while a %s chart has an open branch', async (kind) => {
    const { container, calls } = await opened('sfc', kind);
    const root = byTestId(container, 'sfc-editor')!;
    const save = byTestId(container, 'library-save') as HTMLButtonElement;
    const key = (key: string, mods: KeyboardEventInit = {}) => act(() => {
      root.dispatchEvent(new KeyboardEvent('keydown', { key, ...mods, bubbles: true, cancelable: true }));
    });
    key('r', { ctrlKey: true });
    expect(save.disabled).toBe(false);
    key('F3', { shiftKey: true });
    expect(byTestId(container, 'sfc-branch-draft')).toBeTruthy();
    expect(save.disabled).toBe(true);
    key('s', { ctrlKey: true });
    await settle();
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    key('Escape');
    expect(save.disabled).toBe(false);
  });

  it.each(['function', 'function-block'] as const)('guards a %s FBD cut and reconnects without an undo entry', async (kind) => {
    const { container, calls } = await opened('fbd', kind);
    const save = byTestId(container, 'library-save') as HTMLButtonElement;
    click(byTestId(container, 'fbd-add-network-end'));
    expect(save.disabled).toBe(false);
    const tap = (el: Element) => act(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    tap(byTestId(container, 'fbd-line')!);
    click(container.querySelector('.wire-tools button'));
    expect(byTestId(container, 'library-check')?.textContent).toBe('DRAFT · NOT CHECKED');
    expect(save.disabled).toBe(true);
    act(() => byTestId(container, 'fbd-editor')!.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })));
    await settle();
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    const ports = container.querySelectorAll('[data-testid="wire-port"]');
    tap(ports[0]!);
    tap(ports[1]!);
    expect(byTestId(container, 'library-check')?.textContent).not.toContain('DRAFT');
    expect(save.disabled).toBe(false);
    click(byTestId(container, 'fbd-undo'));
    expect(container.querySelectorAll('[data-testid="fbd-network-edit"]')).toHaveLength(1);
  });

  it('keeps stateful blocks out of stateless FCs', async () => {
    const { container } = await opened('ld');
    click(container.querySelector('[data-testid="ld-favourite"][data-item="box"]'));
    expect(container.querySelector('[data-call="ABS"]')).not.toBeNull();
    expect(container.querySelector('[data-call="TON"]')).toBeNull();
  });

  it('keeps the FC return and exposes interface/internal variables above the canvas', async () => {
    const { container } = await opened('ld');
    expect(byTestId(container, 'library-variable-editor')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="library-variable-row"]').length).toBe(2);
    expect(container.querySelector('[aria-label="Library variable name 1"]')?.getAttribute('disabled')).not.toBeNull();
    const scriptButton = container.querySelector('[aria-label="Variable declaration view"] button:last-child') as HTMLButtonElement | null;
    expect(scriptButton).not.toBeNull();
    act(() => scriptButton?.click());
    expect((byTestId(container, 'library-variable-script') as HTMLTextAreaElement).value).toContain('RETURN : BOOL;');
  });

  it('labels FB VAR rows as static instance state in the shared Variables panel', async () => {
    const { container } = await opened('fbd', 'function-block');
    expect(container.textContent).not.toContain('VAR is static instance state.');
    click(container.querySelector('[aria-label="Variable help"]'));
    expect(container.textContent).toContain('VAR is static instance state.');
    expect(container.textContent).toContain('VAR (Static / instance)');
    expect(container.querySelectorAll('[data-testid="library-variable-row"]').length).toBe(2);
  });
});

