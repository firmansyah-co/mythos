import { refreshFolders } from './folders';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { draw } from './draw';
import { FileCode2, ArrowRight, X } from 'lucide-react';
import { refusalText } from '@mythos/workbench-sdk';
import { host, log, mayEngineer } from './bridge';
import { LIBRARY_EDITOR } from './library';
import { anyDirty as libraryDirty, useLibrary } from './librarystore';
import { anyDirty, usePrograms } from './programs';
import { PROGRAM_EDITOR } from './runtimes';
import { anyRuntimeDirty, useRuntimes } from './runtimestore';

interface Report {
  name: string;
  new_name: string;
  source: string;
  destination: string;
  kind: 'program' | 'function' | 'function-block' | 'interface' | 'gvl';
  revision: string;
  applied: boolean;
  files: string[];
  blocks: string[];
  symbols: Record<string, string>;
}

// The sidebar unmounts at compact widths. Keep the reviewed revision and the
// pending operation alive until the dialog closes or the project changes.
let unmount: (() => void) | undefined;
function dismiss() {
  unmount?.();
  unmount = undefined;
}
let last: { revision: string; done: Promise<void> } | undefined;

export function resetRename() {
  dismiss();
  last = undefined;
}

export function requestRename(name: string) {
  const project = host().project();
  if (!unmount && project && mayEngineer()) unmount = draw(document.body, <Dialog project={project.id} name={name} />);
}

function pending() {
  const programs = usePrograms.getState();
  const library = useLibrary.getState();
  const runtimes = useRuntimes.getState();
  return (
    programs.busy ||
    anyDirty(programs) ||
    libraryDirty(library) ||
    anyRuntimeDirty(runtimes) ||
    Object.values(library.docs).some((doc) => doc.busy) ||
    Object.values(runtimes.docs).some((doc) => doc.busy)
  );
}

function editor(report: Report) {
  return report.kind === 'program' ? PROGRAM_EDITOR : LIBRARY_EDITOR;
}

// The response and the event can arrive in either order. Re-read clean documents
// once, preserving any local changes made while another client was refactoring.
async function refresh(project: string, report: Report) {
  if (host().project()?.id !== project) return;
  if (last?.revision === report.revision) return last.done;
  if (pending()) {
    log.error(
      'A POU was renamed elsewhere. Local changes have been kept. Review them before saving and reopen the project.'
    );
    return;
  }
  host().closeEditor(editor(report), report.name);
  const done = Promise.all([
    refreshFolders(),
    usePrograms.getState().load(project),
    useLibrary.getState().load(project),
    useRuntimes.getState().load(project),
  ]).then(() => undefined);
  last = { revision: report.revision, done };
  return done;
}

export function followRename(data: unknown) {
  const event = data as (Report & { project: string }) | null;
  if (event?.applied && typeof event.name === 'string' && typeof event.revision === 'string') {
    void refresh(event.project, event);
  }
}

function Dialog({ project, name }: { project: string; name: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(name);
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const next = value.trim();
  const valid = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(next) && next !== name;
  const close = () => {
    if (!busy) dismiss();
  };

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    input.current?.select();
    return () => el.close();
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !valid || host().project()?.id !== project || !mayEngineer()) return;
    if (pending() || host().hasUnsavedChanges?.()) {
      setError('Save or discard pending project edits before renaming.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await host().api<Report>(
        '/api/v1/projects/' + encodeURIComponent(project) + '/logic/pous/rename',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, new_name: next, preview: !report, revision: report?.revision }),
        }
      );
      if (host().project()?.id !== project) return;
      if (result.applied !== Boolean(report) || result.new_name !== next || !result.revision) {
        throw new Error('The controller did not confirm this operation.');
      }
      if (!result.applied) {
        setReport(result);
        return;
      }
      await refresh(project, result);
      if (host().project()?.id === project) {
        dismiss();
        host().openEditor(editor(result), result.new_name);
        log.info('Renamed ' + name + ' to ' + next + '. Build and load to update the controller.');
      }
    } catch (cause) {
      setReport(undefined);
      setError(refusalText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      className="pou-rename"
      ref={dialog}
      aria-labelledby="rename-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <form onSubmit={submit}>
        <header>
          <h2 id="rename-title">Rename {name}</h2>
          <button type="button" className="btn" aria-label="Close" disabled={busy} onClick={close}>
            <X size={16} />
          </button>
        </header>
        <div className="pou-rename__body">
          <label className="field">
            <span className="field__label">New name</span>
            <input
              ref={input}
              disabled={busy}
              value={value}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setValue(e.target.value);
                setError('');
                setReport(undefined);
              }}
            />
            <span className="field__hint">
              Choose a distinct name. Start with a letter and use up to 64 letters, digits or underscores.
            </span>
          </label>
          {report && (
            <section aria-label="Rename preview" aria-live="polite">
              <div className="pou-rename__path">
                <FileCode2 size={16} />
                {report.source}
                <ArrowRight size={15} />
                <strong>{report.destination}</strong>
              </div>
              <strong>Files affected ({report.files.length})</strong>
              <ul>
                {report.files.map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
              {report.blocks.length > 0 && <p>Updated instances · {report.blocks.join(', ')}</p>}
              {Object.keys(report.symbols).length > 0 && (
                <>
                  <strong>Published tags · wire addresses stay unchanged</strong>
                  <ul>
                    {Object.entries(report.symbols).map(([uri, alias]) => (
                      <li key={uri}>
                        {uri} → {alias}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}
          <p>
            The saved project and its references will change. Running programs stay on their current build until you
            reload them.
          </p>
          {error && (
            <div className="notice notice--bad" role="alert">
              {error}
            </div>
          )}
        </div>
        <footer>
          <button type="button" className="btn" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button className="btn btn--primary" disabled={busy || !valid} type="submit">
            {busy ? 'Working…' : report ? 'Rename and update references' : 'Preview changes'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
