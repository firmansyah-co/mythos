// The data module's workbench UI (ADR-014 §2.8, ADR-011 §2.3): the "Data" section of the
// project tree, the editor of a user type and the editor of a data block. Built into `entry.js` (see vite.config.ts) and
// served by the controller beside the module.

import type { Dispose, WorkbenchHost, WorkbenchModule } from '@mythos/workbench-sdk';
import { BlockEditor } from './BlockEditor';
import { bind, mayEngineer, DATA_CHANGED_EVENT, LIBRARY_CHANGED_EVENT, type DataChanged } from './bridge';
import { DataTree } from './DataTree';
import { draw } from './draw';
import { goneBlocks, sameName } from './model';
import { anyBlockDirty, anyDirty, isBlockDirty, isDirty, savedBlock, useData } from './store';
import { TypeEditor } from './TypeEditor';
// Extracted by the build into `data.css` beside `entry.js`, which `stylesheet()` links.
import './data.css';

export const MODULE_ID = 'org.mythos.data';
/** The editor of a user type; its target is the type's name. */
export const TYPE_EDITOR = 'data-type';
/** The owner of the types' unsaved changes. */
export const UNSAVED_OWNER = 'data-types';
/** The editor of a data block; its target is the block's name. */
export const BLOCK_EDITOR = 'data-block';
/** The owner of the blocks' unsaved changes. */
export const UNSAVED_BLOCKS_OWNER = 'data-blocks';

/** The stylesheet built beside `entry.js`, while the module is active. */
function stylesheet(): Dispose {
  // Tests draw without stylesheets: their DOM loads no CSS.
  if (typeof document === 'undefined' || import.meta.env.MODE === 'test') return () => undefined;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('./data.css', import.meta.url).href;
  link.dataset.module = MODULE_ID;
  document.head.append(link);
  return () => link.remove();
}

/** `DATA_CHANGED`'s data, when it has the shape the module sends; otherwise nothing. */
function eventOf(data: unknown): DataChanged | null {
  if (data === null || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (typeof d.project !== 'string' || typeof d.name !== 'string') return null;
  if (d.what !== 'type' && d.what !== 'block') return null;
  if (d.change !== 'saved' && d.change !== 'deleted') return null;
  return { project: d.project, what: d.what, name: d.name, change: d.change };
}

export function activate(host: WorkbenchHost): Dispose {
  const stops: Dispose[] = [stylesheet(), bind(host)];

  // The open project's types and blocks are read when it opens, and dropped when it closes.
  const load = (projectId: string | null) => {
    if (projectId === null) useData.getState().reset();
    else void useData.getState().load(projectId);
  };
  load(host.project()?.id ?? null);
  stops.push(host.onProject((project) => load(project?.id ?? null)));

  // Closing the project asks first while a type or a block has changes that are not saved.
  stops.push(
    useData.subscribe((state, previous) => {
      if (state.docs !== previous.docs) host.setUnsaved(UNSAVED_OWNER, anyDirty(state));
      if (state.blockDocs !== previous.blockDocs || state.blocks !== previous.blocks) {
        host.setUnsaved(UNSAVED_BLOCKS_OWNER, anyBlockDirty(state));
      }
    })
  );
  stops.push(() => host.setUnsaved(UNSAVED_OWNER, false));
  stops.push(() => host.setUnsaved(UNSAVED_BLOCKS_OWNER, false));

  // Somebody else (another engineer, an agent over MCP) changed the types or blocks.
  stops.push(
    host.events.subscribe(DATA_CHANGED_EVENT, (data) => {
      const event = eventOf(data);
      if (!event) return;
      const state = useData.getState();
      if (event.project !== state.projectId) return;
      // An unload may have followed the last read in the block editor. Check
      // the current configuration before reporting a deleted block as carried.
      if (event.what === 'block' && event.change === 'deleted') void state.readRuntimes();
      const close = state.changed(event);
      if (close !== null) host.closeEditor(close.what === 'type' ? TYPE_EDITOR : BLOCK_EDITOR, close.name);
    })
  );

  // The library is the logic module's. A source saved or deleted there changes which function
  // blocks a block may be an instance of, and whether a stored one still checks: the blocks are
  // read again.
  stops.push(
    host.events.subscribe(LIBRARY_CHANGED_EVENT, (data) => {
      const project = data !== null && typeof data === 'object' ? (data as Record<string, unknown>).project : undefined;
      if (typeof project === 'string' && project === useData.getState().projectId) void useData.getState().readBlocks();
    })
  );

  stops.push(
    host.register.projectItemCommand({
      id: 'data-object',
      canHandle: ({ category, type }) => category === 'data' && (type === 'type' || type === 'block'),
      create: ({ type, name, placement }) => {
        const state = useData.getState();
        const isType = type === 'type';
        const listed = isType ? state.types : state.blocks?.map((block) => block.name);
        if (!mayEngineer() || !listed) return { created: false, message: 'An engineer and a readable object list are required.' };
        const drafts = Object.keys(isType ? state.docs : state.blockDocs);
        if ([...listed, ...drafts].some((n) => sameName(name, n))) {
          return { created: false, message: 'This name is already in use. Open the object in POUs.' };
        }
        if (isType) state.openNew(name, placement);
        else state.openNewBlock(name, placement);
        host.openEditor(isType ? TYPE_EDITOR : BLOCK_EDITOR, name);
        return { created: true };
      },
    })
  );

  stops.push(
    host.register.treeSection({
      id: 'data',
      view: 'pous',
      order: 30,
      organized: {
        editors: { type: TYPE_EDITOR, block: BLOCK_EDITOR },
        subscribe: (refresh) => useData.subscribe((state, prev) => {
          if (state.docs !== prev.docs || state.blockDocs !== prev.blockDocs || state.blocks !== prev.blocks ||
              state.runtimes !== prev.runtimes || state.runtimesError !== prev.runtimesError ||
              state.blocksError !== prev.blocksError || state.typesError !== prev.typesError) refresh();
        }),
        notes: () => {
          const { blocks, runtimes, runtimesError, blocksError, typesError } = useData.getState();
          return [
            ...(runtimesError ? ['Could not verify data blocks on the configured runtimes. ' + runtimesError] : []),
            ...(blocksError ? ['Could not read data blocks. ' + blocksError] : []),
            ...(typesError ? ['Could not read types. ' + typesError] : []),
            ...(blocks && runtimes ? goneBlocks(blocks, runtimes).map(({ runtime, block }) =>
              `Runtime ${runtime} carries data block ${block}, which the project no longer has.`) : []),
          ];
        },
        read: () => {
          const state = useData.getState();
          return [
            ...(state.blocks ?? []).map((block) => ({
              key: 'block:' + block.name, name: block.name, dirty: false, draft: false, type: block.type,
            })),
            ...Object.values(state.docs).map((doc) => ({
              key: 'type:' + doc.name, name: doc.name, dirty: isDirty(doc),
              draft: doc.isNew, folder: doc.placement?.folder,
            })),
            ...Object.values(state.blockDocs).map((doc) => ({
              key: 'block:' + doc.name, name: doc.name, dirty: isBlockDirty(doc, savedBlock(state, doc.name)),
              draft: doc.isNew, folder: doc.placement?.folder,
            })),
          ];
        },
      },
      mount: (container) =>
        draw(
          container,
          <DataTree
            openType={(name) => host.openEditor(TYPE_EDITOR, name)}
            openBlock={(name) => host.openEditor(BLOCK_EDITOR, name)}
          />
        ),
    })
  );

  stops.push(
    host.register.editor({
      kind: TYPE_EDITOR,
      versionFiles: (name) => ['data/types/' + name + '.st'],
      title: (name) => ['User types', name ?? ''],
      mount: (container, { target }) =>
        draw(container, <TypeEditor name={target ?? ''} onRemoved={(name) => host.closeEditor(TYPE_EDITOR, name)} />),
    })
  );

  stops.push(
    host.register.editor({
      kind: BLOCK_EDITOR,
      versionFiles: () => ['data/blocks.json'],
      title: (name) => ['Data blocks', name ?? ''],
      mount: (container, { target }) =>
        draw(container, <BlockEditor name={target ?? ''} onRemoved={(name) => host.closeEditor(BLOCK_EDITOR, name)} />),
    })
  );

  return () => {
    for (const stop of stops.reverse()) stop();
    useData.getState().reset();
  };
}

const data: WorkbenchModule = { id: MODULE_ID, activate };
export default data;
