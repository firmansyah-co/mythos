import { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Search, Star, X } from 'lucide-react';
import { catalog, category, instanceName, makeCall, signature, type CallChoice, type CallSite, type CallVariable } from './calls';
import { useLibraryBoxes } from './LdInstructions';
import { useLibrary } from './librarystore';
import type { BoxDef } from './ldcatalog';
import './calls.css';

type Props = {
  site: CallSite;
  vars: readonly CallVariable[];
  own?: readonly BoxDef[];
  exclude?: string;
  stateless?: boolean;
  onPick: (choice: CallChoice) => void;
  close: () => void;
};
function read(key: string): string[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(entries) ? entries.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}
function write(key: string, names: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(names));
  } catch {
    /* Private browsing. */
  }
}

export function CallCatalog({ site, vars, own, exclude, stateless, onPick, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const project = useLibrary((s) => s.projectId);
  const key = 'mythos.logic.calls.' + (project ?? '') + '.';
  const library = useLibraryBoxes();
  const defs = catalog(site, own ?? library.boxes ?? [], exclude, stateless);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('All');
  const [stars, setStars] = useState(() => read(key + 'stars'));
  const [recent] = useState(() => read(key + 'recent'));
  const [chosen, setChosen] = useState<string>();
  const selected = defs.find((d) => JSON.stringify(d) === chosen);
  const shown = defs.filter((d) => {
    const match =
      filter === 'All' ||
      (filter === 'Starred' ? stars.includes(d.name) : filter === 'Recent' ? recent.includes(d.name) : category(d) === filter);
    return (
      match &&
      [d.name, d.group, d.package, d.kind === 'function' ? 'FC' : 'FB'].join(' ').toLowerCase().includes(query.trim().toLowerCase())
    );
  });
  if (filter === 'Recent') shown.sort((a, b) => recent.indexOf(a.name) - recent.indexOf(b.name));
  useEffect(() => {
    const el = dialog.current!;
    if (el.showModal) el.showModal();
    else el.open = true;
    if (!window.matchMedia?.('(pointer: coarse)').matches) search.current?.focus();
    return () => el.close?.();
  }, []);
  function pick(choice: CallChoice) {
    write(key + 'recent', [choice.def.name, ...recent.filter((n) => n !== choice.def.name)].slice(0, 12));
    onPick(choice);
    close();
  }
  return (
    <dialog
      className="fn-dialog"
      ref={dialog}
      aria-label="Call function or function block"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          close();
        }
      }}
    >
      <div className="fn-header">
        {selected && (
          <button className="icon-btn" type="button" aria-label="Back to catalog" onClick={() => setChosen(undefined)}>
            <ArrowLeft size={16} />
          </button>
        )}
        <strong>{selected ? 'Configure call' : 'Call function or function block'}</strong>
        <button type="button" className="icon-btn" aria-label="Close catalog" onClick={close}>
          <X size={16} />
        </button>
      </div>
      {selected ? (
        <CallForm def={selected} vars={vars} site={site} pick={pick} />
      ) : (
        <>
          <div className="fn-filter">
            <label>
              <Search size={15} />
              <input
                type="search"
                ref={search}
                aria-label="Filter calls"
                placeholder="Find a function, block or package"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && shown[0]) setChosen(JSON.stringify(shown[0]));
                }}
              />
            </label>
            <select aria-label="Call category" value={filter} onChange={(e) => setFilter(e.target.value)}>
              {['All', 'Recent', 'Starred', 'Project', 'Packages', 'Standard', 'Math & logic'].map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </div>
          {library.boxes === null && (
            <div className="fn-info" role="status">
              {library.why}
            </div>
          )}
          {chosen && (
            <div role="alert" className="fn-info">
              Declaration changed. Select the call again.
            </div>
          )}
          <div className="fn-list">
            {shown.length === 0 && <p className="fn-info">No matching calls.</p>}
            {shown.map((d) => (
              <div className="fn-row" key={d.name}>
                <button type="button" data-call={d.name} title={`Configure ${d.name}`} onClick={() => setChosen(JSON.stringify(d))}>
                  <span className="fn-kind">{d.kind === 'function' ? 'FC' : 'FB'}</span>
                  <span>
                    <strong>{d.name}</strong>
                    <small>
                      {d.package ?? (category(d) === 'Project' ? 'Project' : d.group)} · {d.inputs.length} in ·{' '}
                      {d.kind === 'function' ? d.outputs[0]?.type : d.outputs.length + ' out'}
                    </small>
                  </span>
                  <ChevronRight size={15} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={'Star ' + d.name}
                  aria-pressed={stars.includes(d.name)}
                  onClick={() => {
                    const next = stars.includes(d.name) ? stars.filter((x) => x !== d.name) : [...stars, d.name];
                    setStars(next);
                    write(key + 'stars', next);
                  }}
                >
                  <Star size={15} fill={stars.includes(d.name) ? 'currentColor' : 'none'} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </dialog>
  );
}

function CallForm({
  def,
  site,
  vars,
  pick,
}: {
  def: BoxDef;
  site: CallSite;
  vars: readonly CallVariable[];
  pick: (c: CallChoice) => void;
}) {
  const list = useId();
  const [instance, setInstance] = useState(() => instanceName(def.name, vars));
  const [args, setArgs] = useState<string[]>([]);
  const [target, setTarget] = useState('');
  const fb = def.kind === 'functionBlock';
  const choice = makeCall(def, site, vars, instance.trim(), args, target);
  const existing = vars.filter((v) => v.type.toLowerCase() === def.name.toLowerCase());
  return (
    <form
      className="fn-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (typeof choice !== 'string') pick(choice);
      }}
    >
      <div className="fn-fields">
        <strong>
          {def.name} · {fb ? 'Function block' : 'Function'}
        </strong>
        <code>{signature(def)}</code>
        {fb && (
          <>
            <label>
              Instance
              <input aria-label="Instance name" value={instance} onChange={(e) => setInstance(e.target.value)} autoCapitalize="none" />
            </label>
            {existing.length > 0 && (
              <select
                aria-label="Reuse an instance"
                value={existing.find((v) => v.name === instance)?.name ?? ''}
                onChange={(e) => setInstance(e.target.value || instanceName(def.name, vars))}
              >
                <option value="">New local instance</option>
                {existing.map((v) => (
                  <option key={v.name} value={v.name}>
                    Reuse {v.name}
                  </option>
                ))}
              </select>
            )}
            {typeof choice !== 'string' && <small>{choice.declare ? 'Declare in local variables' : 'Reuse existing state'}</small>}
          </>
        )}
        {site !== 'ld' && site !== 'fbd' && (
          <>
            <datalist id={list}>
              {vars.map((v) => (
                <option key={v.name} value={v.name}>
                  {v.type}
                </option>
              ))}
            </datalist>
            {def.inputs.map((p, i) => (
              <label key={p.name}>
                {p.name} · {p.type}
                <input
                  list={list}
                  value={args[i] ?? ''}
                  autoCapitalize="none"
                  onChange={(e) => {
                    const next = args.slice();
                    next[i] = e.target.value;
                    setArgs(next);
                  }}
                />
              </label>
            ))}
            {!fb && site === 'action' && (
              <label>
                Assign result to
                <input list={list} value={target} onChange={(e) => setTarget(e.target.value)} />
              </label>
            )}
          </>
        )}
        {typeof choice === 'string' ? <span role="status">{choice}</span> : choice.text && <code>{choice.text}</code>}
      </div>
      <footer>
        <button className="btn btn--primary" type="submit" disabled={typeof choice === 'string'}>
          Insert call
        </button>
      </footer>
    </form>
  );
}

export function TextCall({ label, ...props }: Omit<Props, 'close'> & { label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn fn-trigger" aria-label={'Fn · ' + label} title={label} onClick={() => setOpen(true)}>
        Fn
      </button>
      {open && <CallCatalog {...props} close={() => setOpen(false)} />}
    </>
  );
}
