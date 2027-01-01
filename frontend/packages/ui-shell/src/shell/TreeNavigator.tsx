import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Braces, ChevronsDownUp, ChevronsUpDown, Cpu, Crosshair, FolderOpen, Monitor, Search, X } from 'lucide-react';
import type { TreeView } from '@mythos/workbench-sdk';
import { TreeNode } from '@mythos/workbench-sdk/tree';
import { useModuleUi } from '../modules/registry';
import { filesForEditor, useVersions } from '../data/versions';
import { useWorkbench } from '../data/workbench';
import { moveInTabRow, useListKeyboard } from './keyboard';
import type { MenuItem } from './MenuBar';

const views = [
  { id: 'devices', label: 'Devices', icon: Cpu },
  { id: 'pous', label: 'POUs', icon: Braces },
  { id: 'hmi', label: 'HMI', icon: Monitor },
] as const;

interface Entry {
  row: HTMLElement;
  label: string;
  parents: HTMLElement[];
  view: TreeView;
  path: string;
}

const labelOf = (row: HTMLElement) => row.querySelector('.tree__label')?.textContent ?? row.textContent ?? '';
// Reuse the tree keyboard contract across independently mounted roots. Explicit
// direction also makes repeated reveals in the same render idempotent.
const expand = (row: HTMLElement, value = true) => {
  row.dispatchEvent(new KeyboardEvent('keydown', { key: value ? 'ArrowRight' : 'ArrowLeft', bubbles: true }));
};
const open = (row: HTMLElement) => row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

/** The same flat ARIA levels as useListKeyboard, including independent module roots.
 * A search includes folded descendants without discarding the user's expansion state. */
function entries(tree: HTMLElement): Entry[] {
  const parents: HTMLElement[] = [];
  return [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')].map((row) => {
    const level = Number(row.getAttribute('aria-level'));
    const owner = row.closest<HTMLElement>('[data-tree-view]')?.dataset.treeView;
    const view = views.find((v) => v.id === owner) ?? views[0];
    const above = parents.slice(0, Math.max(0, level - 1));
    parents.splice(above.length, parents.length, row);
    return {
      row,
      view: view.id,
      parents: above,
      label: labelOf(row),
      path: [view.label, ...above.slice(1).map(labelOf)].join(' › '),
    };
  });
}

interface MenuState {
  owner: HTMLElement;
  items: MenuItem[];
}

function TreeMenu({ menu, close }: { menu: MenuState; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current!;
    const parent = box.parentElement!.getBoundingClientRect();
    const bottom = menu.owner.getBoundingClientRect().bottom - parent.top;
    box.style.top = `${Math.max(4, Math.min(bottom, parent.height - box.offsetHeight - 4))}px`;
    box.querySelector('button')?.focus({ preventScroll: true });
  }, [menu]);
  useEffect(() => {
    const dismiss = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [close]);
  return (
    <div
      ref={ref}
      role="menu"
      className="tree-menu"
      aria-label={labelOf(menu.owner)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
          menu.owner.focus();
        }
        const buttons = [...event.currentTarget.querySelectorAll('button')];
        const i = buttons.indexOf(event.target as HTMLButtonElement);
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          buttons[(i + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
        }
      }}
    >
      <strong>{labelOf(menu.owner)}</strong>
      {menu.items.map((item, i) => (
        <button
          type="button"
          role="menuitem"
          key={i}
          tabIndex={-1}
          onClick={() => {
            close();
            if (menu.owner.isConnected) {
              menu.owner.focus();
              item.run();
            }
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export function TreeNavigator({
  projectName,
  pousTools,
  ...panels
}: {
  projectName: string;
  pousTools?: (element: HTMLDivElement | null) => void;
  devices: ReactNode;
  pous: ReactNode[];
  hmi: ReactNode[];
}) {
  const versions = useVersions((s) => s.status);
  const editors = useModuleUi((s) => s.editors);
  const active = useWorkbench((state) => state.activeEditorId);
  const select = useWorkbench((state) => state.select);
  const openEditor = useWorkbench((state) => state.openEditor);
  const [tree, setTree] = useState<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<TreeView>('devices');
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [index, setIndex] = useState<Entry[]>([]);
  const [picked, setPicked] = useState<HTMLElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const viewsHere = views.filter(({ id }) => id === 'devices' || panels[id].length > 0);
  const shown = viewsHere.some(({ id }) => id === tab) ? tab : 'devices';
  const search = query.trim().toLowerCase();
  const hits = search ? index.filter(({ row }) => row.textContent?.toLowerCase().includes(search)) : [];
  const current = index.filter(({ row }) => active && row.dataset.treeEditor === active);
  const primary =
    current.find(({ row }) => row === picked) ??
    current.find(({ row, view }) => view === shown && !row.closest('[hidden]')) ??
    current.find(({ row }) => !row.dataset.treeReference) ??
    current[0];
  const root = index[0]?.row;
  const expanded = root?.getAttribute('aria-expanded') !== 'false';
  useListKeyboard(tree, { item: '[role="treeitem"]', tree: true });

  useLayoutEffect(() => {
    if (!tree) return;
    const refresh = () => setIndex(entries(tree));
    const observer = new MutationObserver(refresh);
    observer.observe(tree, {
      childList: true,
      characterData: true,
      subtree: true,
      attributeFilter: ['aria-expanded', 'data-tree-editor'],
    });
    refresh();
    return () => observer.disconnect();
  }, [tree]);

  function reveal(entry: Entry, focus = true) {
    if (!tree?.contains(entry.row)) return;
    setQuery('');
    if (entry.parents.length) setTab(entry.view);
    for (const parent of entry.parents) {
      if (parent.getAttribute('aria-expanded') === 'false') expand(parent);
    }
    setPicked(entry.row);
    requestAnimationFrame(() => {
      if (focus) entry.row.focus({ preventScroll: true });
      entry.row.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    });
  }

  // Follow an editor once, including a module that mounted after the editor opened.
  // Later telemetry, collapse and manual tab changes must not pull the user back.
  const followed = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (active !== followed.current) {
      if (primary) reveal(primary, false);
      followed.current = primary ? active : null;
    }
  }, [active, primary]);

  useLayoutEffect(() => {
    const selected = index.find(({ row }) => row === picked && !row.closest('[hidden]'))?.row;
    for (const { row } of index) {
      const value = String(row === (selected ?? primary?.row ?? root));
      if (row.getAttribute('aria-selected') !== value) row.setAttribute('aria-selected', value);
    }
  }, [picked, primary, root, index, shown, search]);

  useLayoutEffect(() => {
    const changes = new Map(versions?.changes.map((v) => [v.path, v.kind]));
    for (const { row } of index) {
      const file = filesForEditor(versions, row.dataset.treeEditor, editors)[0];
      const change = file && changes.get(file);
      if (change) {
        row.dataset.vcs = change;
        if (row.dataset.vcsDescription === undefined) row.dataset.vcsDescription = row.getAttribute('aria-description') ?? '';
        row.setAttribute('aria-description', (row.dataset.vcsDescription + ' ' + change + ' · ' + file).trim());
      } else if (row.dataset.vcs) {
        delete row.dataset.vcs;
        if (row.dataset.vcsDescription) row.setAttribute('aria-description', row.dataset.vcsDescription);
        else row.removeAttribute('aria-description');
        delete row.dataset.vcsDescription;
      }
    }
  }, [versions, index, editors]);

  const change = (id: TreeView) => {
    setQuery('');
    setTab(id);
    setMenu(null);
    if (root?.getAttribute('aria-expanded') === 'false') expand(root);
  };

  const showMenu = (row: HTMLElement) => {
    const items: MenuItem[] = [];
    if (row.dataset.treeOpen) items.push({ label: 'Open', run: () => open(row) });
    for (const path of filesForEditor(versions, row.dataset.treeEditor, editors)) {
      items.push({ label: 'File history · ' + path.split('/').pop(), run: () => openEditor('version-control', path) });
    }
    if (row.dataset.treeFindReferences) {
      items.push({
        label: 'Find references  Shift+F12',
        run: () => row.dispatchEvent(new KeyboardEvent('keydown', { key: 'F12', shiftKey: true, bubbles: true })),
      });
    }
    if (row.dataset.treeRename) {
      items.push({
        label: 'Rename…  F2',
        run: () => row.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true })),
      });
    }
    const add = row.parentElement?.querySelector<HTMLElement>(':scope > .tree__add');
    if (add) items.push({ label: add.title, run: () => add.click() });
    row.dispatchEvent(new CustomEvent('mythos-tree-actions', { detail: items }));
    for (const other of index) {
      if (
        row.dataset.treeEditor &&
        row.dataset.treeEditor === other.row.dataset.treeEditor &&
        !!row.dataset.treeReference !== !!other.row.dataset.treeReference
      ) {
        items.push({
          label: row.dataset.treeReference
            ? `Go to definition in ${other.path.split(' › ')[0]}`
            : `Show call · ${other.path}`,
          run: () => reveal(other),
        });
      }
    }
    if (row.hasAttribute('aria-expanded'))
      items.push({
        label: row.getAttribute('aria-expanded') === 'true' ? 'Collapse' : 'Expand',
        run: () => expand(row, row.getAttribute('aria-expanded') !== 'true'),
      });
    if (items.length) {
      setPicked(row);
      setMenu({ owner: row, items });
    }
  };

  const choose = (hit: Entry) => {
    reveal(hit);
    if (hit.row.dataset.treeOpen) open(hit.row);
    else if (hit.row.getAttribute('aria-expanded') === 'false') expand(hit.row);
  };

  return (
    <div
      className="tree-nav"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && query) {
          event.preventDefault();
          setQuery('');
          input.current?.focus();
        }
        if (event.key === '/' && (event.target as Element).matches('[role="treeitem"]')) {
          event.preventDefault();
          input.current?.focus();
        }
      }}
    >
      <div className="tree-nav__tools">
        <label>
          <Search size={14} />
          <input
            ref={input}
            placeholder="Search all views"
            aria-label="Search all project views"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') results.current?.querySelector('button')?.focus();
              if (event.key === 'Enter' && hits[0]) choose(hits[0]);
            }}
          />
        </label>
        {query && (
          <button
            className="icon-btn"
            aria-label="Clear search"
            onClick={() => {
              setQuery('');
              input.current?.focus();
            }}
          >
            <X size={14} />
          </button>
        )}
        {!search && (
          <button
            className="icon-btn"
            aria-label={expanded ? 'Collapse all' : 'Expand all'}
            title={expanded ? 'Collapse all' : 'Expand all'}
            onClick={() => {
              for (const entry of index) {
                if (entry.row !== root && entry.view !== shown) continue;
                if (entry.row.getAttribute('aria-expanded') === String(expanded)) expand(entry.row, !expanded);
              }
            }}
          >
            {expanded ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}
          </button>
        )}
        <button
          className="icon-btn"
          title="Reveal active editor"
          aria-label="Reveal active editor"
          disabled={!primary}
          onClick={() => primary && reveal(primary)}
        >
          <Crosshair size={15} />
        </button>
      </div>
      <div
        className="tree-nav__tabs"
        role="tablist"
        aria-label="Project views"
        onKeyDown={(event) => {
          const next = moveInTabRow(event);
          if (next) change(next.dataset.view as TreeView);
        }}
      >
        {viewsHere.map(({ id, icon: Icon, label }) => (
          <button
            key={id}
            role="tab"
            id={`tree-tab-${id}`}
            data-view={id}
            aria-selected={shown === id}
            aria-controls="project-tree-panel"
            tabIndex={shown === id ? 0 : -1}
            onClick={() => change(id)}
          >
            <Icon size={14} />
            {label}
          </button>
        ))}
      </div>
      {search && (
        <div
          ref={results}
          className="tree-results"
          onKeyDown={(event) => {
            const button = event.target as HTMLElement;
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              event.preventDefault();
              if (event.key === 'ArrowUp') ((button.previousElementSibling as HTMLElement) ?? input.current)?.focus();
              else (button.nextElementSibling as HTMLElement)?.focus();
            }
          }}
        >
          {!hits.length && <p role="status">No matching objects</p>}
          {hits.map((hit, i) => (
            <button key={i} onClick={() => choose(hit)}>
              <strong>{hit.label}</strong>
              <span>{hit.path}</span>
            </button>
          ))}
        </div>
      )}
      <div
        id="project-tree-panel"
        role="tabpanel"
        aria-labelledby={`tree-tab-${shown}`}
        className="tree-panel"
        hidden={!!search}
      >
        {pousTools && <div ref={pousTools} hidden={shown !== 'pous'} />}
        <div
          ref={setTree}
          className="tree"
          role="tree"
          aria-label="Project tree"
          onClick={(event) => {
            const row = (event.target as Element).closest<HTMLElement>('[role="treeitem"]');
            if (row) setPicked(row);
          }}
          onContextMenu={(event) => {
            const row = (event.target as Element).closest<HTMLElement>('[role="treeitem"]');
            if (row) {
              event.preventDefault();
              showMenu(row);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              const row = (event.target as Element).closest<HTMLElement>('[role="treeitem"]');
              if (row) {
                event.preventDefault();
                showMenu(row);
              }
            }
          }}
        >
          <TreeNode
            depth={0}
            icon={<FolderOpen size={14} />}
            label={projectName}
            testId="tree-project"
            onSelect={() => select({ kind: 'project' })}
            editor="overview"
            onOpen={() => openEditor('overview')}
          >
            {viewsHere.map(({ id }) => (
              <div key={id} data-tree-view={id} hidden={id !== shown}>
                {panels[id]}
              </div>
            ))}
          </TreeNode>
        </div>
      </div>
      {menu && <TreeMenu menu={menu} close={() => setMenu(null)} />}
    </div>
  );
}
