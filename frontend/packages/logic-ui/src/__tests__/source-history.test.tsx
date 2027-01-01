import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVersions, versionService } from '../../../ui-shell/src/data/versions';
import { SourceEditor } from '../SourceEditor';
import { click, endTest, render, resetStores, settle } from './harness';

const source = 'PROGRAM Counter\nVAR ticks : DINT; END_VAR\nticks := ticks + 1;\nrun();\nEND_PROGRAM';
const id = 'abcde0123456789';
const file = { path: 'logic/programs/Counter.st', fullSource: source, firstLine: 3, saved: true };
const info = {
  source,
  commits: { [id]: { author: 'Engineer', id, timestamp: 100, message: 'Add counter' } },
  lines: [null, null, id, null, null],
};
function editor(saved: boolean) {
  return render(<SourceEditor source={'ticks := ticks + 1;\nrun();'} file={{ ...file, saved }}
    readOnly={false} diagnostics={[]} onChange={() => undefined} />);
}

describe('inline source history', () => {
  beforeEach(() => {
    resetStores();
    useVersions.setState({ status: {
      enabled: true, project: 'line', head: id, branch: 'main', revision: 'reviewed', binding: null, changes: [],
      files: 1, excluded: [], paths: ['line/' + file.path],
    } });
  });
  afterEach(() => {
    endTest();
    vi.restoreAllMocks();
    useVersions.setState({ status: undefined });
  });

  it('attributes the instruction after the declaration lines and follows the caret', async () => {
    const load = vi.spyOn(versionService, 'blame').mockResolvedValue(info);
    const inspect = vi.spyOn(versionService, 'inspect').mockImplementation(() => undefined);
    const view = editor(true);
    await settle();
    expect(load).toHaveBeenCalledWith(file.path);
    const caption = () => view.querySelector('.logic-line-history button');
    expect(caption()?.textContent).toBe('Engineer · abcde012 · Add counter');
    click(caption());
    expect(inspect).toHaveBeenCalledWith(file.path);
    const text = view.querySelector('textarea')!;
    act(() => {
      text.focus();
      text.setSelectionRange(text.value.length, text.value.length);
      text.dispatchEvent(new KeyboardEvent('keyup', { key: 'End', bubbles: true }));
    });
    expect(caption()?.textContent).toBe('Uncommitted');
    expect(view.querySelectorAll('[data-uncommitted]')).toHaveLength(1);
  });

  it('hides attribution from a stale host response even if only a declaration differs', async () => {
    vi.spyOn(versionService, 'blame').mockResolvedValue({ ...info, source: source.replace('DINT', 'LINT') });
    const view = editor(true);
    await settle();
    expect(view.querySelector('.logic-line-history')).toBeNull();
  });

  it('never sends draft edits to the history service', async () => {
    const load = vi.spyOn(versionService, 'blame');
    const view = editor(false);
    await settle();
    expect(load).not.toHaveBeenCalled();
    expect(view.querySelector('.logic-line-history button')?.textContent).toBe('Unsaved edits');
  });
});
