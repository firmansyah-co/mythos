import { VariablePanel } from './VariablePanel';
import { parseStDeclarations, serializeStDeclarations, type StVariableRow } from './stinterface';
import { declarationScriptOf, rowsFromDeclarationScript, type PouVariableRow } from './pouinterface';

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
  const contract = pouType === 'INTERFACE';
  const global = pouType === 'VAR_GLOBAL';
  const fb = pouType === 'functionBlock' || pouType === 'FUNCTION_BLOCK';
  const sections: readonly string[] = global
    ? ['VAR_GLOBAL']
    : contract
      ? ['VAR_INPUT', 'VAR_OUTPUT']
      : graphical
        ? fb
          ? ['VAR_INPUT', 'VAR_INPUT CONSTANT', 'VAR_OUTPUT', 'VAR']
          : ['VAR_INPUT', 'VAR_OUTPUT', 'VAR']
        : fb
          ? ['VAR_INPUT', 'VAR_INPUT CONSTANT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR', 'VAR_TEMP']
          : ['VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR', 'VAR_TEMP'];
  const serialize = (next: Row[]) =>
    graphical ? declarationScriptOf(next as PouVariableRow[]) : serializeStDeclarations(next as StVariableRow[]);
  return (
    <VariablePanel
      declarations={{
        rows,
        sections,
        pinContract: contract,
        readOnly: readOnly || Boolean(parseError),
        script: script ?? serialize(rows),
        sectionLabel: (s) =>
          s === 'VAR_INPUT CONSTANT'
            ? 'VAR_INPUT CONSTANT (Parameters)'
            : s === 'VAR' && graphical
              ? fb
                ? 'VAR (Static / instance)'
                : 'VAR (Internal)'
              : s,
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
        global ? (
          <p>Read or write ListName.Member from an ST program on this runtime. RETAIN applies to the list.</p>
        ) : contract ? (
          <p>Use FUNCTION_BLOCK Name IMPLEMENTS InterfaceName. Matching pins must have the same direction and type.</p>
        ) : (
          graphical && (
            <p>
              {fb ? 'VAR is static instance state.' : 'VAR is internal function state.'} The graphical compiler does not
              support IN_OUT or TEMP.
            </p>
          )
        )
      }
    />
  );
}
