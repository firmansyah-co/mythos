import { treeCall } from './treeCall';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Activity, Boxes, Database, FileCode2, Folder, FolderPlus, Library, RefreshCw, SquareFunction, Type } from 'lucide-react';
import type { TreeContext } from '@mythos/workbench-sdk';
import { TreeNode } from '@mythos/workbench-sdk/tree';
import { host, mayEngineer } from './bridge';
import {
  editFolders,
  inside,
  join,
  leaf,
  parent,
  refreshFolders,
  useFolders,
  type Edit,
  type Item,
  type Layout,
} from './folders';
import { LIBRARY_EDITOR, refusalOf } from './library';
import { StoredState } from './LibraryTree';
import { isDirty as libraryDirty, useLibrary } from './librarystore';
import { findReferences } from './PouReferences';
import { isDirty, usePrograms } from './programs';
import { unsavedMark } from './ProgramsTree';
import { requestRename } from './RenamePou';
import { PROGRAM_EDITOR } from './runtimes';

import { EXPLORER } from './VariableExplorer';

export const MANAGER = 'logic-libraries';
const kinds = {
  program: ['PRG', FileCode2, PROGRAM_EDITOR, 'tree-program'],
  function: ['FC', SquareFunction, LIBRARY_EDITOR, 'tree-library-declaration'],
  'function-block': ['FB', Boxes, LIBRARY_EDITOR, 'tree-library-declaration'],
  interface: ['ITF', Type, LIBRARY_EDITOR, 'tree-interface'],
  gvl: ['GVL', Database, LIBRARY_EDITOR, 'tree-gvl'],
  type: ['DUT', Type, undefined, 'tree-type'],
  block: ['DB', Database, undefined, 'tree-block'],
  source: ['Source', FileCode2, LIBRARY_EDITOR, 'tree-library-source'],
} as const;

type Target = { path: string; object?: Item };
type Prompt = Target & { action: 'create' | 'remove' | 'rename' | 'move'; layout: Layout };
const titles = { create: 'New folder', remove: 'Remove empty folder', rename: 'Rename folder', move: 'Move to folder' };
function move(target: Target, destination: string): Edit {
  return target.object
    ? { action: 'place', object: target.object.key, destination }
    : { action: 'move', path: target.path, destination: join(destination, leaf(target.path)) };
}

function FolderDialog({ prompt, close }: { prompt: Prompt; close: () => void }) {
  const { action, path, object, layout } = prompt;
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(action === 'rename' ? leaf(path) : '');
  const [destination, setDestination] = useState(object ? path : parent(path));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const submit = async () => {
    const edit: Edit =
      action === 'move'
        ? move(prompt, destination)
        : action === 'rename'
          ? { action: 'move', path, destination: join(parent(path), name) }
          : action === 'remove'
            ? { action, path }
            : { action, path: join(path, name) };
    setBusy(true);
    try {
      await editFolders(edit, layout.revision);
      close();
    } catch (cause) {
      setError(refusalOf(cause).error);
      setBusy(false);
    }
  };
  return createPortal(
    <dialog
      ref={ref}
      className="logic-folder-dialog"
      aria-labelledby="folder-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <strong id="folder-title">{titles[action]}</strong>
        <span className="muted">{object?.name ?? (path || 'Project root')}</span>
        {action === 'move' ? (
          <label className="field">
            Destination
            <select value={destination} onChange={(e) => setDestination(e.target.value)}>
              {['', ...layout.folders]
                .filter((p) => object || !inside(p, path))
                .map((p) => (
                  <option key={p} value={p}>
                    {p || 'Project root'}
                  </option>
                ))}
            </select>
          </label>
        ) : (
          action !== 'remove' && (
            <label className="field">
              Folder name
              <input autoFocus required maxLength={64} value={name} onChange={(e) => setName(e.target.value)} />
            </label>
          )
        )}
        {error && <p role="alert">{error}</p>}
        <div className="logic-folder-buttons">
          <button className="btn" type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button
            className="btn btn--primary"
            type="submit"
            disabled={
              busy || name.includes('/') || (action === 'move' && destination === (object ? path : parent(path)))
            }
          >
            {titles[action]}
          </button>
        </div>
      </form>
    </dialog>,
    document.body
  );
}

export function FolderTree({ addItem, objectSources, tools }: TreeContext) {
  const { layout, warning, error } = useFolders();
  const [filter, setFilter] = useState('');
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const dragged = useRef<(Target & { revision: string }) | null>(null);
  const programs = usePrograms((s) => s.programs);
  const docs = useLibrary((s) => s.docs);
  const stored = useLibrary((s) => s.stored);
  const [, invalidate] = useState(0);
  useEffect(() => {
    const stops = objectSources?.map((s) => s.subscribe(() => invalidate((i) => i + 1)));
    return () => stops?.forEach((stop) => stop());
  }, [objectSources]);

  const edit = mayEngineer() && !!layout && !error;
  const manager = (folder?: string) =>
    host().openEditor(MANAGER, folder === undefined ? undefined : 'export/' + folder);
  const managerRow = (
    <TreeNode
      depth={1}
      icon={<Library size={14} />}
      label="Library Manager"
      testId="tree-library-manager"
      editor={MANAGER}
      onOpen={() => manager()}
    />
  );
  const problem = (error || warning) && (
    <div role="alert" className="tree__note">
      {error || warning}
      <button className="btn" onClick={() => (error ? void refreshFolders() : useFolders.setState({ warning: null }))}>
        {error ? 'Retry' : 'Dismiss'}
      </button>
    </div>
  );
  if (!layout)
    return (
      <>
        {managerRow}
        {tools && createPortal(problem || <p className="tree__note">Reading project objects…</p>, tools)}
      </>
    );

  const pending = new Set(programs.filter(isDirty).map((doc) => 'program:' + doc.entry.name));
  const drafts = new Map<string, string>();
  const types = new Map<string, string>();
  const editors = new Map(objectSources?.flatMap((s) => Object.entries(s.editors)));
  const objects = new Map(layout.objects.map((item) => [item.key, item]));
  for (const doc of Object.values(docs)) {
    const key = 'library:' + doc.name;
    if (libraryDirty(doc)) pending.add(key);
    if (doc.isNew && !objects.has(key)) {
      drafts.set(key, '');
      objects.set(key, { key, kind: 'source', name: doc.name, language: doc.language });
    }
  }
  for (const source of objectSources ?? []) {
    for (const doc of source.read()) {
      if (doc.dirty) pending.add(doc.key);
      if (doc.type) types.set(doc.key, doc.type);
      if (doc.draft && !objects.has(doc.key)) {
        drafts.set(doc.key, doc.folder && layout.folders.includes(doc.folder) ? doc.folder : '');
        objects.set(doc.key, { key: doc.key, kind: doc.key.startsWith('type:') ? 'type' : 'block', name: doc.name });
      }
    }
  }
  const groups = new Map<string, { children: string[]; items: Item[] }>();
  for (const path of ['', ...layout.folders]) {
    groups.set(path, { children: [], items: [] });
    if (path) groups.get(parent(path))!.children.push(path);
  }
  for (const item of objects.values()) {
    if (!filter || item.kind === filter)
      groups.get(drafts.get(item.key) ?? layout.placements[item.key] ?? '')!.items.push(item);
  }
  const ask = (action: Prompt['action'], target: Target) => setPrompt({ action, ...target, layout });
  const drag = (target: Target) =>
    edit
      ? {
          start:
            target.object || target.path
              ? () => {
                  const item = target.object;
                  treeCall.current = item && (item.kind === 'function' || item.kind === 'function-block') ? item.name : null;
                  dragged.current = { ...target, revision: layout.revision };
                }
              : undefined,
          end: () => {
            treeCall.current = null;
            dragged.current = null;
          },
          accepts: () => {
            const from = dragged.current;
            return (
              !!from &&
              (from.object
                ? from.path !== target.path
                : parent(from.path) !== target.path && !inside(target.path, from.path))
            );
          },
          drop: target.object
            ? undefined
            : () => {
                const from = dragged.current;
                if (from)
                  void editFolders(move(from, target.path), from.revision).catch((cause) =>
                    useFolders.setState({ warning: refusalOf(cause).error })
                  );
              },
        }
      : undefined;

  function folder(path: string, depth: number): ReactNode {
    const { children, items } = groups.get(path)!;
    const target = { path };
    return (
      <TreeNode
        key={path}
        depth={depth}
        icon={<Folder size={14} />}
        label={leaf(path) || 'Project objects'}
        testId={path ? 'tree-project-folder' : 'tree-programs'}
        drag={drag(target)}
        mark={!path && <StoredState stored={stored} />}
        onRename={edit && path ? () => ask('rename', target) : undefined}
        action={
          edit && addItem
            ? { label: 'Add object…', testId: 'tree-add-object', run: () => addItem('program', path) }
            : undefined
        }
        actions={
          edit
            ? [
                { label: 'New folder…', run: () => ask('create', target) },
                ...(path ? [{ label: 'Move to folder…', run: () => ask('move', target) }] : []),
                { label: 'Export as library…', run: () => manager(path) },
                ...(path ? [{ label: 'Remove empty folder…', run: () => ask('remove', target) }] : []),
              ]
            : undefined
        }
      >
        {children.map((p) => folder(p, depth + 1))}
        {items.map((item) => {
          const { key, kind, name, language } = item;
          const [badge, Icon, localEditor, testId] = kinds[kind];
          const editor = localEditor ?? editors.get(kind);
          const saved = !drafts.has(key);
          const pou = saved && kind !== 'type' && kind !== 'block';

          return (
            <TreeNode
              key={key}
              depth={depth + 1}
              label={name}
              icon={<Icon size={14} />}
              editor={editor ? editor + ':' + name : undefined}
              testId={testId}
              onOpen={editor ? () => host().openEditor(editor, name) : undefined}
              onFindReferences={pou ? () => findReferences(name) : undefined}
              onRename={pou && edit ? () => requestRename(name) : undefined}
              actions={
                edit && saved
                  ? [{ label: 'Move to folder…', run: () => ask('move', { path, object: item }) }]
                  : undefined
              }
              drag={saved ? drag({ path, object: item }) : undefined}
              mark={
                <>
                  {(pending.has(key) || !saved) && unsavedMark}
                  <span className="tree__mark" title={editor ? badge : 'Data module unavailable'}>
                    {editor ? badge : 'Unavailable'}
                  </span>
                  {types.has(key) && (
                    <span className="tree__mark" data-testid="tree-block-type" title={types.get(key)}>
                      {types.get(key)}
                    </span>
                  )}
                  {language && (
                    <span
                      className="tree__mark"
                      data-testid={kind === 'program' ? 'tree-program-language' : 'tree-library-language'}
                    >
                      {language.toUpperCase()}
                    </span>
                  )}
                </>
              }
            />
          );
        })}
      </TreeNode>
    );
  }
  return (
    <>
      {tools &&
        createPortal(
          <>
            <div className="logic-folder-tools">
              <select aria-label="Filter objects by type" value={filter} onChange={(e) => setFilter(e.target.value)}>
                <option value="">All object types</option>
                {Object.entries(kinds).map(([key, [label]]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
              {edit && (
                <button
                  className="icon-btn"
                  aria-label="New folder"
                  title="New folder"
                  onClick={() => ask('create', { path: '' })}
                >
                  <FolderPlus size={15} />
                </button>
              )}
              <button
                className="icon-btn"
                aria-label="Refresh folders"
                title="Refresh folders"
                onClick={() => void refreshFolders()}
              >
                <RefreshCw size={14} />
              </button>
            </div>
            {problem}
            {objectSources
              ?.flatMap((source) => source.notes())
              .map((note) => (
                <p key={note} className="tree__note">
                  {note}
                </p>
              ))}
          </>,
          tools
        )}
      {folder('', 1)}
      {managerRow}
      <TreeNode depth={1} icon={<Activity size={14} />} label="Variable Explorer" testId="tree-variable-explorer"
        editor={EXPLORER} onOpen={() => host().openEditor(EXPLORER)} />
      {prompt && <FolderDialog prompt={prompt} close={() => setPrompt(null)} />}
    </>
  );
}
