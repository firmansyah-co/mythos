import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { parseStDeclarations, serializeStDeclarations, type StVariableRow } from './stinterface';
import { declarationScriptOf, rowsFromDeclarationScript, type PlcSection, type PouVariableRow } from './pouinterface';

type Row = StVariableRow | PouVariableRow;

export function LibraryVariablesPanel({
  rows,
  readOnly,
  graphical,
  pouType,
  unsupported = [],
  parseError,
  onChange,
}: {
  rows: Row[];
  readOnly: boolean;
  graphical: boolean;
  pouType?: string;
  unsupported?: string[];
  parseError?: string | null;
  onChange: (rows: Row[], script: string) => void;
}) {
  const [mode, setMode] = useState<'table' | 'script'>('table');
  const supportedSections: readonly PlcSection[] = graphical
    ? ['VAR_INPUT', 'VAR_OUTPUT', 'VAR', 'RETURN']
    : ['VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR', 'VAR_TEMP', 'RETURN'];
  const script = graphical
    ? declarationScriptOf(rows as PouVariableRow[])
    : serializeStDeclarations(rows as StVariableRow[]);
  const scriptFor = (next: Row[]) => graphical ? declarationScriptOf(next as PouVariableRow[]) : serializeStDeclarations(next as StVariableRow[]);
  const locked = readOnly || Boolean(parseError);
  const update = (index: number, change: Partial<Row>) => {
    const next = rows.map((row, at) => at === index ? { ...row, ...change } : row);
    if (!locked) onChange(next, scriptFor(next));
  };
  const add = () => {
    const next = [...rows, { name: `variable${rows.length + 1}`, type: 'BOOL', initial: '', section: 'VAR' as PlcSection, retain: false } as Row];
    if (!locked) onChange(next, scriptFor(next));
  };
  const remove = (index: number) => {
    const next = rows.filter((_row, at) => at !== index);
    if (!locked) onChange(next, scriptFor(next));
  };
  const changeScript = (value: string) => {
    const parsed = graphical ? rowsFromDeclarationScript(value) : parseStDeclarations(value);
    if (!locked) onChange(parsed, value);
  };
  return (
    <section className="logic-variables" data-testid="library-variable-editor" aria-label="Variable declarations">
      <div className="logic-variables__header">
        <div>
          <h4>Variable declarations</h4>
          <p className="muted">Interface and internal variables stay outside the program body.</p>
          {graphical && <p className="muted">{pouType === 'functionBlock' ? 'VAR is static instance state.' : 'VAR is internal function state.'} IN_OUT and TEMP are not supported by the graphical compiler yet.</p>}
          {parseError && <p className="form__error" role="alert">Variable interface unavailable: {parseError}</p>}
          {unsupported.length > 0 && <p className="form__error" role="status">Unsupported sections are preserved read-only: {unsupported.join(', ')}.</p>}
        </div>
        <div className="logic-variables__switch" role="group" aria-label="Variable declaration view">
          <button type="button" className={`btn ${mode === 'table' ? 'btn--primary' : 'btn--flat'}`} aria-pressed={mode === 'table'} onClick={() => setMode('table')}>Table</button>
          <button type="button" className={`btn ${mode === 'script' ? 'btn--primary' : 'btn--flat'}`} aria-pressed={mode === 'script'} onClick={() => setMode('script')}>Script</button>
        </div>
      </div>
      {mode === 'script' ? (
        <div className="logic-variables__script">
          <textarea className="logic-variables__textarea mono" aria-label="Library variable declarations script" data-testid="library-variable-script" spellCheck={false} readOnly={locked} value={script} onChange={(event) => changeScript(event.target.value)} />
          {graphical && <p className="muted">Script mode edits the PLCopen interface sections. The canvas body remains unchanged.</p>}
        </div>
      ) : (
        <div className="logic-variables__table-wrap">
          <table className="grid logic-variables__table" aria-label="Library variable declaration table">
            <thead><tr><th>Name</th><th>Type</th><th>Section</th><th>Initial value</th><th>Retain</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={`${row.name}-${index}`} data-testid="library-variable-row">
                  <td><input aria-label={`Library variable name ${index + 1}`} value={row.name} disabled={locked || row.section === 'RETURN'} onChange={(event) => update(index, { name: event.target.value })} /></td>
                  <td><input className="mono" aria-label={`Library variable type ${index + 1}`} value={row.type} disabled={locked} onChange={(event) => update(index, { type: event.target.value })} /></td>
                  <td><select aria-label={`Library variable section ${index + 1}`} value={row.section} disabled={locked || row.section === 'RETURN'} onChange={(event) => update(index, { section: event.target.value as PlcSection })}>{supportedSections.map((section) => <option key={section} value={section}>{section === 'VAR' && graphical ? (pouType === 'functionBlock' ? 'VAR (Static / instance)' : 'VAR (Internal)') : section}</option>)}</select></td>
                  <td><input className="mono" aria-label={`Library variable initial value ${index + 1}`} value={row.initial} disabled={locked || row.section === 'RETURN'} placeholder="optional" onChange={(event) => update(index, { initial: event.target.value })} /></td>
                  <td><input type="checkbox" aria-label={`Retain library variable ${index + 1}`} checked={row.retain} disabled={locked || row.section === 'RETURN'} onChange={(event) => update(index, { retain: event.target.checked })} /></td>
                  <td><button type="button" className="icon-btn" aria-label={`Remove library variable ${row.name}`} disabled={locked || row.section === 'RETURN'} onClick={() => remove(index)}><Trash2 size={13} aria-hidden /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <button type="button" className="btn btn--flat" disabled={locked} data-testid="library-variable-add" onClick={add}>+ Add variable</button>
          {rows.length === 0 && <p className="muted">No declarations yet. Add an interface or internal variable here.</p>}
        </div>
      )}
    </section>
  );
}
