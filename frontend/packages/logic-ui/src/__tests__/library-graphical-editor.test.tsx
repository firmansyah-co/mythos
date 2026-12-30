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

beforeEach(() => resetStores());
afterEach(() => endTest());

async function opened(language: GraphicalLanguage) {
  const backend: Backend = {
    programs: [],
    library: { [NAME]: graphicalLibraryDeclarationTemplate(NAME, 'function', language) },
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
});

