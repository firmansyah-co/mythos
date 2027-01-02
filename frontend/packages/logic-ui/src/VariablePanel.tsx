import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type ComponentProps,
} from 'react';
import { ChevronDown, ChevronRight, CircleHelp, Plus, Search, Trash2, X } from 'lucide-react';
import type { StVariableRow } from './stinterface';

type Row = Omit<StVariableRow, 'section'> & { section: string };
type View = 'table' | 'script' | 'monitor';

export interface Declarations {
  rows: readonly Row[];
  script: string;
  sections: readonly string[];
  pinContract?: boolean;
  sectionLabel?: (section: string) => string;
  readOnly: boolean;
  changeRows(rows: Row[]): void;
  changeScript(script: string): void;
}

interface Props {
  declarations?: Declarations;
  monitor?: ReactNode;
  count?: number;
  bindings?: number;
  forced?: number;
  stale?: boolean;
  issue?: ReactNode;
  help?: ReactNode;
}

function preference(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* The current editor still works without storage. */
  }
}

// Deleting the last character while replacing a name or type is a normal
// intermediate edit. Keep it local until it can be represented by the parser.
function RequiredCell({
  value,
  accept,
  write,
  ...props
}: Omit<ComponentProps<'input'>, 'value' | 'accept'> & {
  value: string;
  accept: (value: string) => boolean;
  write: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      {...props}
      value={draft ?? value}
      aria-invalid={draft !== null || undefined}
      onChange={(e) => {
        const next = e.target.value;
        if (!accept(next)) {
          setDraft(next);
          return;
        }
        setDraft(null);
        write(next);
      }}
      onBlur={() => setDraft(null)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') setDraft(null);
      }}
    />
  );
}

// The panel grows with its contents until the chosen height. Keep room for the
// program below it even if the inspector, tablet layout or window changes.
const DEFAULT_HEIGHT = 136;
const MIN_HEIGHT = 92;
const MAX_HEIGHT = 520;
const HEIGHT_KEY = 'mythos.logic.variables-height';
const bounded = (px: number) => Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(px)));

export function VariablePanel({ declarations, monitor, count, bindings, forced, stale, issue, help }: Props) {
  const library = !monitor;
  const openKey = library ? 'mythos.logic.library-interface-open' : 'mythos.logic.interface-open';
  const modeKey = library ? 'mythos.logic.library-variables-mode' : 'mythos.logic.variables-mode';
  const id = useId();
  const [open, setOpen] = useState(() => preference(openKey) !== 'false');
  const [selected, setSelected] = useState<View>(() => (preference(modeKey) === 'script' ? 'script' : 'table'));
  const [height, setHeight] = useState(() => bounded(Number(preference(HEIGHT_KEY)) || DEFAULT_HEIGHT));
  const [tips, setTips] = useState(false);
  const [focusedRow, setFocusedRow] = useState<number>();
  const [query, setQuery] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0;
  }, [tips, selected, query, open]);
  const focusNew = useRef<string | null>(null);
  const drag = useRef<{ y: number; start: number } | null>(null);
  const mode = declarations ? selected : 'monitor';
  const rows = declarations?.rows ?? [];
  const total = mode === 'monitor' ? count : rows.length;
  const locked = declarations?.readOnly ?? true;
  const needle = query?.trim().toLowerCase();
  const visible = rows
    .map((row, index) => ({ row, index }))
    .filter(
      ({ row, index }) =>
        !needle ||
        index === focusedRow ||
        [row.name, row.type, row.section].some((s) => s.toLowerCase().includes(needle))
    );
  const prefix = library ? 'Library variable' : 'Variable';

  function expand(value: boolean) {
    setOpen(value);
    remember(openKey, String(value));
    if (!value) setTips(false);
  }
  function show(next: View) {
    if (next !== 'monitor') remember(modeKey, next);
    setSelected(next);
    setQuery(null);
    expand(true);
  }
  function resize(value: number) {
    setHeight(bounded(value));
    remember(HEIGHT_KEY, String(bounded(value)));
  }
  function update(index: number, change: Partial<Row>) {
    if (!locked) declarations?.changeRows(rows.map((row, i) => (i === index ? { ...row, ...change } : row)));
  }
  function add() {
    if (locked || !declarations) return;
    const used = new Set(rows.map((r) => r.name.toLowerCase()));
    let number = rows.length + 1;
    while (used.has('variable' + number)) number++;
    const name = 'variable' + number;
    focusNew.current = name;
    show('table');
    const section = declarations.sections.includes('VAR') ? 'VAR' : declarations.sections[0]!;
    const retain = section === 'VAR_GLOBAL' && rows[0]?.retain === true;
    declarations.changeRows([...rows, { name, type: 'BOOL', initial: '', section, retain }]);
  }
  useLayoutEffect(() => {
    if (!focusNew.current) return;
    const index = rows.findIndex((r) => r.name === focusNew.current);
    if (index < 0) return;
    const field = root.current?.querySelector<HTMLInputElement>(`[data-name-index="${index}"]`);
    field?.focus();
    field?.select();
    focusNew.current = null;
  }, [rows, mode, open, query]);

  function navigate(event: KeyboardEvent<HTMLTableElement>) {
    if (event.key === 'Insert' && !locked) {
      event.preventDefault();
      add();
      return;
    }
    if (!(event.target instanceof HTMLInputElement) || event.target.type === 'checkbox') return;
    if (!['Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const cell = event.target.closest('td');
    const row = cell?.closest('tr');
    if (!cell || !row) return;
    const up = event.key === 'ArrowUp' || (event.key === 'Enter' && event.shiftKey);
    const next = up ? row.previousElementSibling : row.nextElementSibling;
    const column = Array.from(row.children).indexOf(cell);
    const field = next?.children[column]?.querySelector<HTMLInputElement>('input:not(:disabled)');
    if (field && !field.disabled) {
      event.preventDefault();
      field.focus();
      field.select();
    }
  }

  const find = query !== null && open && mode === 'table';
  const body = open && (mode !== 'table' || !!rows.length || !!issue || tips || find);
  return (
    <section
      className="logic-interface"
      ref={root}
      aria-label="Variables"
      data-testid={library ? 'library-variable-editor' : 'program-interface'}
      data-view={mode}
      style={{
        maxHeight: `min(calc(${height}px + var(--variable-extra, 0px)), 56%)`,
        height: body && mode === 'script' ? height : undefined,
      }}
    >
      <div className="variable-bar">
        <button
          type="button"
          className="btn btn--flat variable-toggle"
          aria-controls={id}
          aria-expanded={open}
          title={open ? 'Collapse variables' : 'Expand variables'}
          onClick={() => expand(!open)}
        >
          {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          Variables <span className="variable-count">{total ?? '?'}</span>
        </button>
        {declarations && (
          <div
            className="variable-views"
            role="group"
            aria-label="Variable declaration view"
            data-testid={!library ? 'st-variable-editor' : undefined}
          >
            <button type="button" aria-pressed={open && mode === 'table'} onClick={() => show('table')}>
              Table
            </button>
            <button type="button" aria-pressed={open && mode === 'script'} onClick={() => show('script')}>
              Script
            </button>
            {monitor && (
              <button
                type="button"
                aria-pressed={open && mode === 'monitor'}
                data-testid="variables-monitor"
                title="View values and edit tag bindings"
                onClick={() => show('monitor')}
              >
                Monitor
              </button>
            )}
          </div>
        )}
        {monitor && (
          <button
            type="button"
            className="btn btn--flat variable-bindings"
            data-empty={!bindings && !stale}
            onClick={() => show('monitor')}
            title={stale ? 'Check the program to refresh bindings' : 'Monitor values and edit bindings'}
          >
            {bindings} {bindings === 1 ? 'binding' : 'bindings'}
            {stale && <span className="variable-stale"> · Stale</span>}
          </button>
        )}
        {!!forced && (
          <button type="button" className="badge badge--warn" onClick={() => show('monitor')}>
            FORCED {forced}
          </button>
        )}
        {issue && !open && (
          <button type="button" className="btn btn--flat variable-stale" onClick={() => expand(true)}>
            Review
          </button>
        )}
        <span className="variable-space" />
        {declarations && (
          <>
            {mode === 'table' && !!rows.length && (
              <button
                type="button"
                className="icon-btn"
                title="Filter variables"
                aria-label="Filter variables"
                aria-pressed={find}
                onClick={() => {
                  expand(true);
                  setQuery(find ? null : '');
                }}
              >
                <Search size={14} />
              </button>
            )}
            {!locked && mode !== 'script' && (
              <button
                type="button"
                className="btn btn--flat variable-add"
                aria-label="Add variable"
                title="Add variable (Insert)"
                onClick={add}
                data-testid={library ? 'library-variable-add' : 'variable-add'}
              >
                <Plus size={14} aria-hidden />
                <span>Add variable</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label="Variable help"
              title="Variable help"
              aria-expanded={tips}
              onClick={() => {
                expand(true);
                setTips(!tips);
              }}
            >
              <CircleHelp size={15} />
            </button>
          </>
        )}
      </div>
      <div ref={content} id={id} className="variable-content" tabIndex={0} role="region" aria-label="Variable details" hidden={!body}>
        {issue}
        {tips && (
          <div className="variable-tips">
            <p>
              Declare variables here. Use Tab across fields and ↑ or ↓ down a column. Insert adds a row. Script edits
              IEC sections.
            </p>
            {monitor && <p>Monitor shows compiled values and tag bindings. Check after editing.</p>}
            {help}
          </div>
        )}
        {find && (
          <div className="variable-search">
            <input
              type="search"
              autoFocus
              aria-label="Filter by name, type or section"
              placeholder="Name, type or section"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery(null);
                  root.current?.querySelector<HTMLButtonElement>('[aria-label="Filter variables"]')?.focus();
                }
              }}
            />
            <span role="status">
              {visible.length} of {rows.length}
            </span>
            <button type="button" className="icon-btn" aria-label="Close filter" onClick={() => setQuery(null)}>
              <X size={14} />
            </button>
          </div>
        )}
        {declarations && mode === 'script' && (
          <textarea
            className="logic-variables__textarea mono"
            aria-label={prefix + ' declarations script'}
            data-testid={library ? 'library-variable-script' : 'variable-script'}
            spellCheck={false}
            readOnly={locked}
            value={declarations.script}
            onChange={(e) => declarations.changeScript(e.target.value)}
          />
        )}
        {declarations && mode === 'table' && rows.length > 0 && (
          <table
            className="grid logic-variables__table"
            aria-label={prefix + ' declaration table'}
            onKeyDown={navigate}
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th>Section</th>
                <th>Initial value</th>
                <th>Retain</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {visible.map(({ row, index }) => {
                const result = row.section === 'RETURN';
                return (
                  <tr
                    key={index}
                    onFocus={() => {
                      if (needle) setFocusedRow(index);
                    }}
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusedRow(undefined);
                    }}
                    data-testid={library ? 'library-variable-row' : 'variable-declaration-row'}
                  >
                    <td>
                      <RequiredCell
                        accept={(v) => /^[A-Za-z_]\w*$/.test(v)}
                        data-name-index={index}
                        aria-label={`${prefix} name ${index + 1}`}
                        value={row.name}
                        disabled={locked || result}
                        write={(name) => update(index, { name })}
                      />
                    </td>
                    <td>
                      <RequiredCell
                        accept={(v) => !!v.trim() && !/[;:=]/.test(v)}
                        className="mono"
                        aria-label={`${prefix} type ${index + 1}`}
                        value={row.type}
                        disabled={locked}
                        write={(type) => update(index, { type })}
                      />
                    </td>
                    <td>
                      <select
                        aria-label={`${prefix} section ${index + 1}`}
                        value={row.section}
                        disabled={locked || result}
                        onChange={(e) => {
                          const section = e.target.value;
                          update(index, section === 'VAR_INPUT CONSTANT' ? { section, retain: false } : { section });
                        }}
                      >
                        {(result ? ['RETURN'] : declarations.sections).map((section) => (
                          <option key={section} value={section}>
                            {declarations.sectionLabel?.(section) ?? section}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        className="mono"
                        aria-label={`${prefix} initial value ${index + 1}`}
                        value={row.initial}
                        disabled={locked || result || declarations.pinContract}
                        onChange={(e) => update(index, { initial: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Retain ${library ? 'library ' : ''}variable ${index + 1}`}
                        checked={row.section === 'VAR_INPUT CONSTANT' ? false : row.retain}
                        disabled={locked || result || declarations.pinContract || row.section === 'VAR_INPUT CONSTANT'}
                        onChange={(e) => {
                          const retain = e.target.checked;
                          if (row.section === 'VAR_GLOBAL' && declarations.sections.length === 1) {
                            declarations.changeRows(rows.map((r) => ({ ...r, retain })));
                          } else update(index, { retain });
                        }}
                      />
                    </td>
                    <td>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Remove ${library ? 'library ' : ''}variable ${row.name}`}
                        disabled={locked || result}
                        onClick={() => declarations.changeRows(rows.filter((_, i) => i !== index))}
                      >
                        <Trash2 size={13} aria-hidden />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {monitor && (
          <div className="variable-monitor" hidden={mode !== 'monitor'}>
            {monitor}
          </div>
        )}
      </div>
      {body && (
        <div
          role="separator"
          aria-label="Variable panel height"
          aria-orientation="horizontal"
          aria-controls={id}
          tabIndex={0}
          className="variable-grip"
          aria-valuemin={MIN_HEIGHT}
          aria-valuemax={MAX_HEIGHT}
          aria-valuenow={height}
          aria-valuetext={`Up to ${height} pixels`}
          title="Drag to resize · Double-click to reset"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            drag.current = { y: e.clientY, start: root.current?.offsetHeight || height };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (drag.current) setHeight(bounded(drag.current.start + e.clientY - drag.current.y));
          }}
          onLostPointerCapture={() => {
            drag.current = null;
            remember(HEIGHT_KEY, String(height));
          }}
          onDoubleClick={() => resize(DEFAULT_HEIGHT)}
          onKeyDown={(e) => {
            const next = {
              ArrowUp: height - 24,
              ArrowDown: height + 24,
              Home: MIN_HEIGHT,
              End: MAX_HEIGHT,
              Enter: DEFAULT_HEIGHT,
            }[e.key];
            if (next !== undefined) {
              e.preventDefault();
              resize(next);
            }
          }}
        />
      )}
    </section>
  );
}
