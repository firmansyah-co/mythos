// Optional React renderer. Each module bundles its own copy (ADR-011 §2.3).
import { Children, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Plus } from 'lucide-react';

interface Action {
  label: string;
  testId?: string;
  run: () => void;
}

interface Create {
  label: string;
  testId: string;
  field: string;
  busy?: boolean;
  validate?: (name: string) => string | undefined;
  options?: { label: string; values: Record<string, string> };
  submit: (name: string, option: string) => boolean | Promise<boolean>;
}

interface Props {
  depth: number;
  icon: ReactNode;
  label: string;
  mark?: ReactNode;
  testId?: string;
  editor?: string;
  reference?: boolean;
  current?: boolean;
  selected?: boolean;
  onSelect?: () => void;
  onOpen?: () => void;
  onRename?: () => void;
  onFindReferences?: () => void;
  actions?: Action[];
  drag?: { start?: () => void; end: () => void; drop?: () => void; accepts?: () => boolean };
  create?: Create;
  action?: Action;
  collapsed?: boolean;
  children?: ReactNode;
}

/** Keep collapsed objects mounted so search, references and draft names survive folding. */
export function TreeNode({
  depth,
  icon,
  label,
  mark,
  testId,
  editor,
  reference,
  current,
  selected,
  onSelect,
  onOpen,
  onRename,
  onFindReferences,
  actions,
  drag,
  create,
  action,
  collapsed,
  children,
}: Props) {
  const row = useRef<HTMLDivElement>(null);
  // The host and dynamically loaded modules use independent React roots.
  // Ask the focused row for its current actions when opening the context menu.
  useLayoutEffect(() => {
    const node = row.current;
    if (!node || !actions?.length) return;
    const collect = (event: Event) => (event as CustomEvent<Action[]>).detail.push(...actions);
    node.addEventListener('mythos-tree-actions', collect);
    return () => node.removeEventListener('mythos-tree-actions', collect);
  }, [actions]);
  const [open, setOpen] = useState(!collapsed);
  const [adding, setAdding] = useState(false);
  const branch = Children.toArray(children).length > 0;
  const toggle = () => setOpen((value) => !value);
  const activate = onOpen ?? (branch ? toggle : undefined);
  const add = create
    ? {
        ...create,
        run: () => {
          setOpen(true);
          setAdding(true);
          row.current?.parentElement?.querySelector('input')?.focus();
        },
      }
    : action;

  return (
    <>
      <div className="tree__line">
        <div
          ref={row}
          role="treeitem"
          aria-level={depth + 1}
          aria-selected={selected ?? false}
          aria-current={current || undefined}
          aria-expanded={branch ? open : undefined}
          aria-keyshortcuts={
            [add && 'Insert', onRename && 'F2', onFindReferences && 'Shift+F12',
              (add || onRename || onFindReferences || actions?.length) && 'Shift+F10'].filter(Boolean).join(' ') || undefined
          }
          aria-description={add ? `${add.label} with Insert. Shift+F10 for actions.` : undefined}
          tabIndex={0}
          data-testid={testId}
          data-tree-editor={editor}
          data-tree-reference={reference || undefined}
          data-tree-open={onOpen ? true : undefined}
          data-tree-find-references={onFindReferences ? true : undefined}
          data-tree-rename={onRename ? true : undefined}
          className="tree__node"
          style={{ paddingLeft: 6 + depth * 16 }}
          draggable={drag?.start ? true : undefined}
          onDragStart={drag?.start && ((event) => {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('application/x-mythos-project', label);
            drag.start?.();
          })}
          onDragEnd={drag?.end}
          onDragOver={drag?.drop && ((event) => {
            if (!drag.accepts?.()) return;
            event.preventDefault();
            event.currentTarget.classList.add('tree__node--drop');
          })}
          onDragLeave={(event) => event.currentTarget.classList.remove('tree__node--drop')}
          onDrop={drag?.drop && ((event) => {
            event.currentTarget.classList.remove('tree__node--drop');
            if (!drag.accepts?.()) return;
            event.preventDefault();
            setOpen(true);
            drag.drop?.();
            drag.end();
          })}
          onClick={onSelect}
          onDoubleClick={activate}
          onKeyDown={(event) => {
            if (event.key === 'Enter') activate?.();
            if (event.key === 'ArrowRight' && branch) setOpen(true);
            if (event.key === 'ArrowLeft' && branch) setOpen(false);
            if (event.shiftKey && event.key === 'F12' && onFindReferences) {
              event.preventDefault();
              onFindReferences();
            }
            if (event.key === 'F2' && onRename) {
              event.preventDefault();
              onRename();
            }
            if (event.key === 'Insert' && add) {
              event.preventDefault();
              add.run();
            }
          }}
        >
          {Array.from({ length: depth }, (_, i) => (
            <span key={i} className="tree__guide" aria-hidden style={{ left: 13 + i * 16 }} />
          ))}
          <span
            className="tree__twisty"
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              if (!branch) return;
              event.stopPropagation();
              toggle();
            }}
          >
            {branch && (open ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
          </span>
          <span className="tree__icon">{icon}</span>
          <span className="tree__label" title={label}>
            {label}
          </span>
          {mark}
        </div>
        {add && (
          <span className="tree__add" aria-hidden="true" data-testid={add.testId} title={add.label} onClick={add.run}>
            <Plus size={14} />
          </span>
        )}
        {adding && create && open && (
          <NameField
            create={create}
            close={(restore) => {
              setAdding(false);
              if (restore) row.current?.focus();
            }}
          />
        )}
      </div>
      {branch && (
        <div role="group" hidden={!open}>
          {children}
        </div>
      )}
    </>
  );
}

function NameField({ create, close }: { create: Create; close: (restore: boolean) => void }) {
  const [name, setName] = useState('');
  const [option, setOption] = useState(Object.keys(create.options?.values ?? {})[0] ?? '');
  const trimmed = name.trim();
  const error = trimmed && create.validate?.(trimmed);
  const submit = () => {
    if (create.busy || !trimmed || error) return;
    const done = create.submit(trimmed, option);
    if (typeof done === 'boolean') {
      if (done) close(false);
    } else
      void done.then((ok) => {
        if (ok) close(false);
      });
  };
  return (
    <div
      className="tree__new"
      onBlur={(event) => {
        if (!trimmed && !event.currentTarget.contains(event.relatedTarget)) close(false);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          close(true);
        }
        if (event.key !== 'Enter' || event.target instanceof HTMLSelectElement) return;
        event.preventDefault();
        submit();
      }}
    >
      <input
        autoFocus
        aria-label={create.field}
        placeholder={create.field}
        aria-invalid={!!error}
        disabled={create.busy}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      {create.options && (
        <select
          aria-label={create.options.label}
          value={option}
          disabled={create.busy}
          onChange={(event) => setOption(event.target.value)}
        >
          {Object.entries(create.options.values).map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
        </select>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
