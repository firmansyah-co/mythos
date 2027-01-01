import { useEffect, useRef } from 'react';
import { Ellipsis, Eye, RotateCcw, Save, Send, Trash2 } from 'lucide-react';
import { editorId, useWorkbench } from './bridge';
import { anyScreenDirty, isScreenDirty, RELEASE_WORDS, releaseState, type ScreenDoc, useScreens } from './screens';
import { ScreenCompiler } from './ScreenCompiler';

export function ScreenActions({ doc }: { doc: ScreenDoc }) {
  const project = useScreens(state => state.projectId);
  const busy = useScreens(state => state.busy);
  const released = useScreens(state => state.released);
  const anyDirty = useScreens(anyScreenDirty);
  const { save, discard, release, remove } = useScreens.getState();
  const { startPreview, closeEditor } = useWorkbench.getState();
  const dirty = isScreenDirty(doc);
  const state = releaseState(doc, released);
  const words = RELEASE_WORDS[state];
  const more = useRef<HTMLDetailsElement>(null);
  const closeMore = () => {
    if (!more.current) return;
    more.current.open = false;
    more.current.querySelector('summary')?.focus();
  };
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const el = more.current;
      if (el?.open && !el.contains(event.target as Node)) el.open = false;
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);

  return <div className="screen-actions">
    <div className="screen-actions__state">
      {dirty && <span className="badge badge--warn" data-testid="screen-unsaved">UNSAVED CHANGES</span>}
      <span className={`badge badge--${words.tone}`} data-testid="release-state">{words.label}</span>
    </div>
    <div className="screen-actions__buttons">
      <button type="button" className="btn btn--primary" disabled={!dirty || busy !== null}
        title={dirty ? 'Save this screen as a draft' : 'No unsaved changes'} onClick={() => void save(doc.id)}>
        <Save size={14} aria-hidden /><span>{busy === 'saving' ? 'Saving…' : <>Save<span className="screen-actions__suffix"> screen</span></>}</span>
      </button>
      <button type="button" className="btn" data-testid="preview-screens"
        title="Preview the draft with live values. Writes are disabled." onClick={() => startPreview(doc.id)}>
        <Eye size={14} aria-hidden /> Preview
      </button>
      {project && <ScreenCompiler key={JSON.stringify([project, doc.id])} project={project}
        screen={doc.id} name={doc.name} dirty={dirty} released={state} busy={busy !== null} />}
      <button type="button" className="btn" disabled={anyDirty || busy !== null}
        aria-label={busy === 'releasing' ? 'Releasing…' : 'Release screens'}
        title={anyDirty ? 'Save or discard all unsaved screens first' : 'Publish all saved screens to operators'}
        onClick={() => void release()}>
        <Send size={14} aria-hidden /> <span>{busy === 'releasing' ? 'Releasing…' : <>Release<span className="screen-actions__suffix"> screens</span></>}</span>
      </button>
      <details ref={more} className="screen-more" onKeyDown={e => {
        if (e.key === 'Escape' && more.current?.open) { e.preventDefault(); closeMore(); }
      }} onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
      }}>
        <summary className="icon-btn" aria-label="More screen actions" title="More screen actions">
          <Ellipsis size={17} aria-hidden />
        </summary>
        <div>
          <button type="button" className="btn btn--flat" disabled={!dirty || busy !== null}
            title={dirty ? 'Restore the saved draft' : 'No unsaved changes'} onClick={() => { closeMore(); discard(doc.id); }}>
            <RotateCcw size={14} aria-hidden /> Discard changes
          </button>
          <button type="button" className="btn btn--flat" data-testid="remove-screen" disabled={busy !== null}
            onClick={async () => {
              closeMore();
              if (!window.confirm(`Remove the screen “${doc.name}” from the project?`)) return;
              if (await remove(doc.id)) closeEditor(editorId('screen', doc.id));
            }}>
            <Trash2 size={14} aria-hidden /> Remove screen
          </button>
        </div>
      </details>
    </div>
  </div>;
}
