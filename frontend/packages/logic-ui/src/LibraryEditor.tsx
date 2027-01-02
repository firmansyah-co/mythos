// The editor of one library source: its Structured Text in the program editor's text editor,
// checked with the whole library before it is saved, and deleted through the logic module. What
// is shown as saved is what the module gave back; a refusal is shown in the module's own words.
// A check that is ok says what was checked, and nothing of programs: they are checked apart.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Save, Trash2, Undo2 } from 'lucide-react';
import type { DiagnosticsPanel, Panel } from '@mythos/workbench-sdk';
import { host, mayEngineer, type Diagnostic } from './bridge';
import { useDiagramInspector } from './diagramInspector';
import { draw } from './draw';
import { useFolders } from './folders';
import { FbdEditor } from './FbdEditor';
import { BranchGuard, DraftStatus } from './BranchRoute';
import { LadderEditor } from './LadderEditor';
import {
  deleteQuestion,
  isOfThisSource,
  LIBRARY_EDITOR,
  librarySourceOf,
  placeOf,
  sameText,
  saveAnywayQuestion,
  WITHHELD,
} from './library';
import { isDirty, useLibrary, type LibraryDoc } from './librarystore';
import { SourceEditor, type SourceEditorHandle } from './SourceEditor';
import { SfcEditor } from './SfcEditor';
import { LibraryVariablesPanel } from './LibraryVariablesPanel';
import { composeStInterface, parseStInterface, type StVariableRow } from './stinterface';
import { composePlcopenInterface, parsePlcopenInterface, type PouVariableRow } from './pouinterface';

/** The owner of this editor's panel in the Diagnostics tab. */
export const LIBRARY_DIAGNOSTICS_OWNER = 'logic-library-check';
/** The owner of this editor's panel in the Inspector Properties tab (graphical library POUs). */
export const LIBRARY_INSPECTOR_OWNER = 'logic-library-properties';

function LibraryInspector({ name }: { name: string }) {
  const selection = useDiagramInspector((s) => s.selection);
  const setSlot = useDiagramInspector((s) => s.setSlot);
  return (
    <div className="logic-properties" data-testid="library-inspector">
      {selection && (
        <div className="diag-insp__bar">
          <span className="diag-insp__tab is-active">
            <span className="diag-insp__badge">{selection.badge}</span>
            <span>{selection.title}</span>
          </span>
          <span className="muted mono diag-insp__lib-name">{name}</span>
        </div>
      )}
      <div
        ref={setSlot}
        className="diag-insp__slot"
        data-testid="diagram-inspector-slot"
        style={selection ? undefined : { display: 'none' }}
      />
      {!selection && (
        <p className="muted">Select an element on the diagram to edit its properties, pins, or parameters.</p>
      )}
    </div>
  );
}

const NONE: Diagnostic[] = [];

/**
 * How many diagnostics the Diagnostics tab lists for `doc`; `null` before anything was checked,
 * and when the check is with a library, or types and blocks, that have changed since (nothing
 * known of now).
 */
export function problemCount(doc: LibraryDoc | undefined): number | null {
  if (!doc || doc.check === null || doc.check.earlierTypes || doc.check.earlierLibrary) return null;
  return doc.check.answer.ok ? 0 : doc.check.answer.diagnostics.length;
}

/** One diagnostic of a check, as listed: a place to go to when it is one of the library's own texts. */
function DiagnosticItem({ d, name, listed, checked }: { d: Diagnostic; name: string; listed: string[] | null; checked: string }) {
  const other = librarySourceOf(d, listed);
  if (d.line > 0 && isOfThisSource(d, name)) {
    return (
      <li>
        <button
          type="button"
          className="logic-diagnostic"
          data-testid="library-diagnostic"
          data-kind="own"
          onClick={() => useLibrary.getState().goTo(name, d.line, d.col, checked)}
        >
          <span className="mono logic-diagnostic__at">{placeOf(d, name)}</span>
          {d.message}
        </button>
      </li>
    );
  }
  if (other !== null && other !== name) {
    return (
      <li>
        <button
          type="button"
          className="logic-diagnostic"
          data-testid="library-diagnostic"
          data-kind="library"
          onClick={() => {
            if (d.line > 0) useLibrary.getState().goTo(other, d.line, d.col);
            host().openEditor(LIBRARY_EDITOR, other);
          }}
        >
          <span className="mono logic-diagnostic__at">{placeOf(d, name)}</span>
          {d.message}
        </button>
      </li>
    );
  }
  // Of a type's file, of the whole, or of a source not listed: where it is, never placed in a text.
  return (
    <li className="logic-diagnostic logic-diagnostic--plain" data-testid="library-diagnostic" data-kind="plain">
      <span className="mono logic-diagnostic__at">{placeOf(d, name)}</span>
      {d.message}
    </li>
  );
}

/** The Diagnostics tab's panel: the last check of the library with this source's text. */
function CheckCard({ name }: { name: string }) {
  const doc = useLibrary((state) => state.docs[name]);
  const listed = useLibrary((state) => state.names);
  if (!doc) return null;
  const { check } = doc;
  if (check === null) {
    return (
      <p className="logic-check muted" data-testid="library-check-none">
        Not checked yet.
      </p>
    );
  }
  const problems = check.answer.project_problems ?? [];
  return (
    <div className="logic-check" data-testid="library-check-result">
      {!sameText(check.text, doc.draft) && (
        <p className="muted" data-testid="library-check-stale">
          This is the check of an earlier text. The text has changed since.
        </p>
      )}
      {check.earlierLibrary && (
        <p className="muted" data-testid="library-check-earlier-library">
          This check was made with an earlier library: another library source was saved or deleted since. Check again.
        </p>
      )}
      {check.earlierTypes && (
        <p className="muted" data-testid="library-check-earlier-types">
          This check was made with earlier types and data blocks of the project. They have changed since: check again.
        </p>
      )}
      {check.answer.ok ? (
        <>
          <p data-testid="library-check-ok">
            {problems.length > 0
              ? "The library checks with this text, but not with all of the project's types and data blocks: they do not check, and were left out (below)."
              : "The library checks with this text, with the project's types and data blocks."}
          </p>
          <p className="muted" data-testid="library-check-footnote">
            Programs are not checked here: a program that declares a name the library declares, or uses what this text no
            longer has, is refused at its own check.
          </p>
        </>
      ) : (
        <ul className="logic-diagnostics" aria-label="Diagnostics">
          {check.answer.diagnostics.map((d, index) => (
            <DiagnosticItem key={index} d={d} name={name} listed={listed} checked={check.text} />
          ))}
        </ul>
      )}
      {problems.length > 0 && (
        <>
          <p className="muted" data-testid="library-project-problems-note">
            The project's types and data blocks do not check, so the library was checked without the data blocks, and
            without the types unless they check by themselves.
          </p>
          <ul className="logic-diagnostics" aria-label="Problems in the project's types and data blocks">
            {problems.map((d, index) => (
              <li key={index} className="logic-diagnostic logic-diagnostic--plain" data-testid="library-project-problem">
                <span className="mono logic-diagnostic__at">{placeOf(d, name)}</span>
                {d.message}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function CheckBadge({ doc }: { doc: LibraryDoc }) {
  if (doc.checking || doc.check === null) {
    return (
      <span className="badge badge--neutral" data-testid="library-check">
        {doc.checking ? 'CHECKING' : 'NOT CHECKED'}
      </span>
    );
  }
  const stale = !sameText(doc.check.text, doc.draft);
  const types = doc.check.earlierTypes;
  const library = doc.check.earlierLibrary;
  const tone = stale || types || library ? 'neutral' : doc.check.answer.ok ? 'good' : 'bad';
  const text = doc.check.answer.ok ? 'CHECKS' : 'DOES NOT CHECK';
  // What it was a check of that is no longer so: "TEXT", "TEXT AND TYPES", "TEXT, LIBRARY AND TYPES".
  const of = [stale && 'TEXT', library && 'LIBRARY', types && 'TYPES'].filter((part): part is string => part !== false);
  const earlier =
    of.length === 0 ? '' : ` (EARLIER ${of.length === 1 ? of[0] : `${of.slice(0, -1).join(', ')} AND ${of[of.length - 1]}`})`;
  return (
    <button type="button" className="btn btn--flat" onClick={() => host().showDiagnostics()} title="Show the diagnostics">
      <span className={`badge badge--${tone}`} data-testid="library-check">
        {text}
        {earlier}
      </span>
    </button>
  );
}

export function LibraryEditor({ name, onClose }: { name: string; onClose: (name: string) => void }) {
  const [routing, setRouting] = useState(false);
  const doc = useLibrary((state) => state.docs[name]);
  const layout = useFolders(state => state.layout);
  const projectId = useLibrary((state) => state.projectId);
  const pending = useLibrary((state) => state.pending);
  const { open, edit, discard, check, save, remove, wentTo } = useLibrary.getState();
  const editor = useRef<SourceEditorHandle>(null);
  // Deleted or discarded from here: its editor is closing, and the source is not read again meanwhile.
  const closing = useRef(false);
  const missing = doc === undefined;
  const phase = doc?.phase;
  // A place that was not gone to, because the text shown is not the text it is a place in.
  const [unplaced, setUnplaced] = useState<{ line: number; col: number; of: 'stored' | 'checked' } | null>(null);

  useEffect(() => {
    if (missing && projectId !== null && !closing.current) void open(name);
  }, [missing, projectId, name, open]);

  // A place asked for in this source (a diagnostic's) is gone to once its text is shown, when
  // the text shown is the one the place is in: the stored text, or the text that was checked.
  useEffect(() => {
    if (pending === null || pending.name !== name || phase === undefined || phase === 'reading') return;
    const now = useLibrary.getState().docs[name];
    const about = pending.text ?? now?.saved ?? null;
    if (phase === 'ready' && now && about !== null && sameText(about, now.draft)) {
      editor.current?.goTo(pending.line, pending.col);
      setUnplaced(null);
    } else if (phase === 'ready') {
      setUnplaced({ line: pending.line, col: pending.col, of: pending.text === null ? 'stored' : 'checked' });
    }
    wentTo();
  }, [pending, name, phase, wentTo]);

  const mount = useMemo<DiagnosticsPanel['mount']>(() => (panel) => draw(panel, <CheckCard name={name} />), [name]);
  const inspectorMount = useMemo<Panel>(
    () => ({ title: `Library: ${name}`, mount: (panel) => draw(panel, <LibraryInspector name={name} />) }),
    [name]
  );
  const isGraphical = doc !== undefined && doc.language !== 'st';
  useEffect(() => {
    if (!isGraphical) return undefined;
    host().setInspector(LIBRARY_INSPECTOR_OWNER, inspectorMount);
    const unregister = useDiagramInspector.getState().registerHost();
    return () => {
      unregister();
      host().setInspector(LIBRARY_INSPECTOR_OWNER, null);
    };
  }, [isGraphical, inspectorMount]);
  const count = problemCount(doc);
  const countRef = useRef(count);
  countRef.current = count;
  useEffect(() => {
    host().setDiagnostics(LIBRARY_DIAGNOSTICS_OWNER, { title: `Check: ${name}`, mount, count: countRef.current });
    return () => host().setDiagnostics(LIBRARY_DIAGNOSTICS_OWNER, null);
  }, [name, mount]);
  // Only the count changes after a check: the same mount, so nothing is drawn again.
  useEffect(() => {
    host().setDiagnostics(LIBRARY_DIAGNOSTICS_OWNER, { title: `Check: ${name}`, mount, count });
  }, [name, mount, count]);

  if (!doc && closing.current) return null;
  if (!doc || doc.phase === 'reading') {
    return <p className="editor__loading muted">Reading {name}…</p>;
  }
  // A stored file that cannot be read (a 500: not text) may be replaced or deleted, as the module
  // allows; any other failed read (a 404) leaves nothing to edit.
  const replacing = doc.phase === 'unreadable' && doc.readError?.status === 500;
  if (doc.phase === 'unreadable' && !replacing) {
    return (
      <div className="notice notice--bad" role="alert" data-testid="library-read-error">
        <div>
          <h3>The library source {name} could not be read</h3>
          <p>{doc.readError?.error}</p>
        </div>
      </div>
    );
  }

  const may = mayEngineer();
  const dirty = isDirty(doc);
  const working = routing || doc.busy !== null;
  const refusal = doc.refusal;
  const current =
    doc.check !== null && !doc.check.earlierTypes && !doc.check.earlierLibrary && sameText(doc.check.text, doc.draft)
      ? doc.check.answer
      : null;
  // A held save is shown only for the text it held: another text was never checked.
  const held = doc.held !== null && sameText(doc.held, doc.draft);
  const drawn = current === null || current.ok ? NONE : current.diagnostics.filter((d) => d.line > 0 && isOfThisSource(d, name));
  const stModel = doc.language === 'st' ? parseStInterface(doc.draft) : null;
  const contractHeader = stModel && /^(\s*FUNCTION_BLOCK\s+\w+)(?:\s+IMPLEMENTS\s+([\w.]+))?(?=\s|$)/i.exec(doc.draft);
  const interfaces = layout?.objects.filter(o => o.kind === 'interface').map(o => o.name) ?? [];
  const currentInterface = contractHeader?.[2] ?? '';
  const graphicalInterface = doc.language === 'st' ? null : parsePlcopenInterface(doc.draft);
  const graphicalRows = graphicalInterface?.rows ?? [];
  const variableRows = stModel?.rows ?? graphicalRows;
  const onVariablesChange = (rows: Array<StVariableRow | PouVariableRow>, script: string) => {
    if (stModel !== null) edit(name, composeStInterface(stModel, rows as StVariableRow[], script, stModel.body));
    else edit(name, composePlcopenInterface(doc.draft, rows as PouVariableRow[]));
  };

  // Graphical library declarations use the same PLCopen TC6 model editors as programs. The
  // library POU is a FUNCTION or FUNCTION_BLOCK, so passing no program keeps runtime monitoring
  // disabled while preserving the editor's normal model, undo and palette behavior.
  // The library editor includes the IEC header and declarations. Outside the
  // executable body, a call belongs at the end of that body.
  const normalized = doc.draft.replace(/\r\n?/g, '\n');
  const bodyStart = stModel
    ? normalized
        .split('\n')
        .slice(0, stModel.bodyLine - 1)
        .join('\n').length + 1
    : 0;
  const bodyEnd = stModel ? normalized.lastIndexOf(stModel.footer) : 0;
  const acceptsCalls = stModel && /^FUNCTION(?:_BLOCK)?\b/i.test(stModel.header) && stModel.footer && bodyEnd >= bodyStart;
  const sourceEditor = () => (
    <SourceEditor
      ref={editor}
      source={doc.draft}
      callVars={acceptsCalls ? stModel.rows : undefined}
      excludeCall={name}
      bodyRange={acceptsCalls ? [bodyStart, bodyEnd] : undefined}
      stateless={!!stModel && /^FUNCTION\b/i.test(stModel.header)}
      file={{
        path: 'logic/library/' + name + (doc.language === 'st' ? '.st' : '.xml'),
        fullSource: doc.draft,
        firstLine: 1,
        saved: doc.draft === doc.saved,
      }}
      readOnly={!may}
      diagnostics={drawn}
      onChange={(text, instance) => {
        if (!instance) return edit(name, text);
        const parsed = parseStInterface(text);
        const script = parsed.script + `\nVAR\n  ${instance.name} : ${instance.type};\nEND_VAR`;
        edit(name, composeStInterface(parsed, parsed.rows, script, parsed.body));
      }}
    />
  );
  const graphicalFallback = (
    <div className="logic-editor logic-editor--fallback" data-testid="library-graphical-fallback">
      {sourceEditor()}
    </div>
  );
  const graphical =
    doc.language === 'ld' ? (
      <LadderEditor
        text={doc.draft}
        onText={(text) => edit(name, text)}
        onSave={() => void save(name)}
        live={null}
        program={null}
        diagnostics={drawn}
        fallback={graphicalFallback}
      />
    ) : doc.language === 'fbd' ? (
      <FbdEditor
        text={doc.draft}
        onText={(text) => edit(name, text)}
        onSave={() => void save(name)}
        live={null}
        program={null}
        diagnostics={drawn}
        outputTypes={new Map()}
        fallback={graphicalFallback}
      />
    ) : (
      <SfcEditor
        text={doc.draft}
        onText={(text) => edit(name, text)}
        onSave={() => void save(name)}
        live={null}
        program={null}
        diagnostics={drawn}
        fallback={graphicalFallback}
      />
    );

  return (
    <div className="editor__column logic-library-editor" data-testid="library-editor" data-library-language={doc.language}>
      <div className="editor__tools">
        <span className="mono" title="One named declaration per file">{name}.{doc.language === 'st' ? 'st' : 'xml'}</span>
        <span className="badge badge--neutral" data-testid="library-language">{doc.language.toUpperCase()}</span>
        {contractHeader && (interfaces.length > 0 || currentInterface) && (
          <label>Implements{' '}
            <select aria-label="Implemented interface" disabled={!may || working} value={currentInterface}
              onChange={event => {
                const next = event.target.value;
                edit(name, contractHeader[1] + (next ? ' IMPLEMENTS ' + next : '') + doc.draft.slice(contractHeader[0].length));
              }}>
              <option value="">None</option>
              {currentInterface && !interfaces.includes(currentInterface) && <option>{currentInterface}</option>}
              {interfaces.map(id => <option key={id}>{id}</option>)}
            </select>
          </label>
        )}
        {may && (
          <button
            type="button"
            className="btn btn--primary"
            disabled={!(dirty || replacing) || working}
            onClick={() => void save(name)}
            data-testid="library-save"
          >
            <Save size={13} aria-hidden /> Save
          </button>
        )}
        {may && (
          <button
            type="button"
            className="btn"
            disabled={!dirty || working}
            data-testid="library-discard"
            onClick={() => {
              if (!discard(name)) return;
              closing.current = true;
              onClose(name);
            }}
          >
            <Undo2 size={13} aria-hidden /> Discard
          </button>
        )}
        {may && !doc.isNew && (
          <button
            type="button"
            className="btn"
            disabled={working}
            data-testid="library-delete"
            onClick={() => {
              if (!window.confirm(deleteQuestion(name))) return;
              void remove(name).then((gone) => {
                if (!gone) return;
                closing.current = true;
                onClose(name);
                useLibrary.getState().forget(name);
              });
            }}
          >
            <Trash2 size={13} aria-hidden /> Delete
          </button>
        )}
        {may && <span className="toolbar__sep" aria-hidden />}
        <button
          type="button"
          className="btn"
          disabled={working}
          data-testid="library-check-button"
          onClick={() => void check(name)}
        >
          <Check size={13} aria-hidden /> Check
        </button>
        {routing ? <DraftStatus testId="library-check" /> : <CheckBadge doc={doc} />}
        {doc.isNew && (
          <span className="badge badge--warn" data-testid="library-new">
            NOT SAVED YET
          </span>
        )}
        {dirty && !doc.isNew && (
          <span className="badge badge--warn" data-testid="library-unsaved">
            UNSAVED
          </span>
        )}
        {!may && (
          <span className="muted" data-testid="library-read-only">
            Only an engineer changes the library.
          </span>
        )}
      </div>
      {replacing && (
        <div className="notice notice--bad" role="alert" data-testid="library-read-error">
          <p>
            The stored file of {name} could not be read as text: {doc.readError?.error}. The text below is not the stored
            text; saving replaces the file.
          </p>
        </div>
      )}
      {doc.readBack !== null && (
        <div className="notice notice--warn" role="alert" data-testid="library-read-back">
          <p>
            Saved; the stored text could not be read back: {doc.readBack}. The text below is what was sent, not what the
            module stored.
          </p>
        </div>
      )}
      {doc.elsewhere !== null && (
        <div className="notice notice--warn" role="alert" data-testid="library-elsewhere">
          <p>
            {doc.elsewhereAs !== null
              ? `A library source ${doc.elsewhereAs} was ${doc.elsewhere === 'deleted' ? 'deleted' : 'saved'} elsewhere since ${name} was opened.`
              : doc.elsewhere === 'deleted'
                ? `${name} was deleted elsewhere since it was opened; saving makes it again.`
                : `${name} was changed elsewhere since it was opened; saving replaces that change.`}
          </p>
        </div>
      )}
      {unplaced !== null && (
        <div className="notice notice--warn" role="status" data-testid="library-unplaced">
          <p>
            The caret was not moved to line {unplaced.line}, column {unplaced.col}: that place is in{' '}
            {unplaced.of === 'stored' ? 'the stored text' : 'the text that was checked'}, and the text here is not that text.
          </p>
        </div>
      )}
      {held && (
        <div className="notice notice--warn" role="alert" data-testid="save-held">
          <p>Not saved: with this text the library does not check, and every program of the project would be refused.</p>
          {may && (
            <p>
              <button
                type="button"
                className="btn"
                disabled={working}
                data-testid="library-save-anyway"
                onClick={() => {
                  if (!window.confirm(saveAnywayQuestion(name))) return;
                  void save(name, true);
                }}
              >
                Save anyway
              </button>
            </p>
          )}
        </div>
      )}
      {refusal && (
        <div className="notice notice--bad" role="alert" data-testid={refusal.of === 'save' ? 'save-refused' : 'delete-refused'}>
          <p>{refusal.refusal.error}</p>
          {refusal.refusal.withheld && <p data-testid="refusal-withheld">{WITHHELD}</p>}
        </div>
      )}
      {doc.saveAnswer && (
        <div className="notice" data-testid="library-saved">
          <p>{doc.saveAnswer.created ? 'Saved; the module made the source.' : 'Saved.'}</p>
        </div>
      )}
      {doc.checkRefusal !== null && (
        <div className="notice notice--bad" role="alert" data-testid="check-refused">
          <p>{doc.checkRefusal.error}</p>
        </div>
      )}
      <LibraryVariablesPanel
        rows={variableRows}
        script={stModel?.script}
        readOnly={!may || routing}
        graphical={doc.language !== 'st'}
        pouType={graphicalInterface?.pouType ?? stModel?.header.split(/\s+/)[0]?.toUpperCase()}
        unsupported={graphicalInterface?.unsupported}
        parseError={graphicalInterface?.error}
        onChange={onVariablesChange}
      />
      {doc.language === 'st' ? (
        <div className="logic-editor">
          <div className="logic-editor__source">{sourceEditor()}</div>
        </div>
      ) : (
        <>
          <div className="library-graphical-editor" data-testid="library-graphical-editor" data-language={doc.language}>
            <BranchGuard.Provider value={setRouting}>{graphical}</BranchGuard.Provider>
          </div>
          <details className="library-graphical-source" data-testid="library-graphical-source">
            <summary>PLCopen TC6 source</summary>
            <div className="logic-editor">
              <div className="logic-editor__source">{sourceEditor()}</div>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
