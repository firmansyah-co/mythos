import { VariablePanel } from './VariablePanel';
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
  script,
  onChange,
}: {
  rows: Row[];
  script?: string;
  readOnly: boolean;
  graphical: boolean;
  pouType?: string;
  unsupported?: string[];
  parseError?: string | null;
  onChange: (rows: Row[], script: string) => void;
}) {
  const sections: readonly PlcSection[] = graphical
    ? ['VAR_INPUT', 'VAR_OUTPUT', 'VAR']
    : ['VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR', 'VAR_TEMP'];
  const serialize = (next: Row[]) =>
    graphical ? declarationScriptOf(next as PouVariableRow[]) : serializeStDeclarations(next as StVariableRow[]);
  const fb = pouType === 'functionBlock';
  return (
    <VariablePanel
      declarations={{
        rows,
        sections,
        readOnly: readOnly || Boolean(parseError),
        script: script ?? serialize(rows),
        sectionLabel: (s) => (s === 'VAR' && graphical ? (fb ? 'VAR (Static / instance)' : 'VAR (Internal)') : s),
        changeRows: (next) => onChange(next as Row[], serialize(next as Row[])),
        changeScript: (text) => onChange(graphical ? rowsFromDeclarationScript(text) : parseStDeclarations(text), text),
      }}
      issue={
        parseError ? (
          <p className="form__error" role="alert">
            Variable interface unavailable: {parseError}
          </p>
        ) : unsupported.length > 0 ? (
          <p className="form__error" role="status">
            Unsupported sections are preserved read-only: {unsupported.join(', ')}.
          </p>
        ) : null
      }
      help={
        graphical && (
          <p>
            {fb ? 'VAR is static instance state.' : 'VAR is internal function state.'} The graphical compiler does not
            support IN_OUT or TEMP.
          </p>
        )
      }
    />
  );
}
