// The "Faceplates" section of the project tree: the open project's faceplate types, the
// instances placed from each, and rows to add either.

import { useState } from 'react';
import { Box, Component, Layers, Plus } from 'lucide-react';
import { mayEngineer, useWorkbench } from './bridge';
import { isInstanceDirty, isTypeDirty, useFaceplates, type FaceplateTypeSummary } from './faceplates';
import { TreeNode } from './ScreensTree';

/** A type's release state, in a few words. */
export function releaseMark(type: Pick<FaceplateTypeSummary, 'activeVersion' | 'hasDraft'>): string {
  if (type.activeVersion === null) return 'not released';
  return type.hasDraft ? `v${type.activeVersion}, changed` : `v${type.activeVersion}`;
}

/** A row that becomes a name field, and adds what it names on Enter. */
function AddRow({
  depth,
  label,
  field,
  testId,
  onAdd,
}: {
  depth: number;
  label: string;
  field: string;
  testId: string;
  onAdd: (name: string) => Promise<boolean>;
}) {
  const creating = useFaceplates((state) => state.creating);
  const [name, setName] = useState<string | null>(null);

  const submit = async () => {
    const trimmed = (name ?? '').trim();
    if (trimmed === '') return;
    if (await onAdd(trimmed)) setName(null);
  };

  if (name === null) {
    return (
      <div
        role="treeitem"
        aria-level={depth + 1}
        aria-selected={false}
        tabIndex={0}
        data-testid={testId}
        className="tree__node tree__node--action"
        style={{ paddingLeft: 6 + depth * 16 }}
        onClick={() => setName('')}
        onKeyDown={(event) => event.key === 'Enter' && setName('')}
      >
        <span className="tree__twisty" />
        <span className="tree__icon">
          <Plus size={14} />
        </span>
        <span className="tree__label">{label}</span>
      </div>
    );
  }

  return (
    <div className="tree__node tree__node--input" style={{ paddingLeft: 6 + depth * 16 }}>
      <span className="tree__twisty" />
      <input
        autoFocus
        aria-label={field}
        placeholder={field}
        value={name}
        disabled={creating}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void submit();
          if (event.key === 'Escape') setName(null);
        }}
        onBlur={() => name.trim() === '' && setName(null)}
      />
    </div>
  );
}

export function FaceplatesTree({ openEditor }: { openEditor: (kind: string, id: string) => void }) {
  const project = useWorkbench((state) => state.project);
  const phase = useFaceplates((state) => state.phase);
  const error = useFaceplates((state) => state.error);
  const types = useFaceplates((state) => state.types);
  const instances = useFaceplates((state) => state.instances);
  const createError = useFaceplates((state) => state.createError);
  const unsaved = useFaceplates(
    (state) =>
      Object.values(state.typeDocs).some(isTypeDirty) ||
      Object.entries(state.instanceEdits).some(([id, edit]) =>
        isInstanceDirty(
          state.instances.find((instance) => instance.id === id),
          edit
        )
      )
  );
  const createType = useFaceplates((state) => state.createType);
  const createInstance = useFaceplates((state) => state.createInstance);
  const [open, setOpen] = useState(true);
  const [shut, setShut] = useState<Set<string>>(new Set());

  if (!project) return null;
  const may = mayEngineer();

  return (
    <>
      <TreeNode
        depth={1}
        icon={<Layers size={14} />}
        label="Faceplates"
        testId="tree-faceplates"
        expanded={open}
        onToggle={() => setOpen(!open)}
        mark={
          unsaved ? (
            <span className="tree__mark tree__mark--warn" title="Unsaved changes">
              *
            </span>
          ) : undefined
        }
      />
      {open && may && (
        <AddRow
          depth={2}
          label="Add faceplate type"
          field="Faceplate type name"
          testId="tree-add-faceplate-type"
          onAdd={async (name) => {
            const id = await createType(name);
            if (id) openEditor('faceplate-type', id);
            return id !== null;
          }}
        />
      )}
      {open &&
        types.map((type) => {
          const expanded = !shut.has(type.id);
          const placed = instances.filter((instance) => instance.typeId === type.id);
          return (
            <div key={type.id} role="group" aria-label={type.name}>
              <TreeNode
                depth={2}
                icon={<Component size={14} />}
                label={type.name}
                testId="tree-faceplate-type"
                expanded={expanded}
                onToggle={() =>
                  setShut((before) => {
                    const next = new Set(before);
                    if (next.has(type.id)) next.delete(type.id);
                    else next.add(type.id);
                    return next;
                  })
                }
                onOpen={() => openEditor('faceplate-type', type.id)}
                mark={
                  <span
                    className={`tree__mark tree__mark--quiet${type.activeVersion === null ? ' is-warn' : ''}`}
                    data-testid="tree-faceplate-type-state"
                  >
                    {releaseMark(type)}
                  </span>
                }
              />
              {expanded &&
                placed.map((instance) => (
                  <TreeNode
                    key={instance.id}
                    depth={3}
                    icon={<Box size={14} />}
                    label={instance.name}
                    testId="tree-faceplate-instance"
                    onOpen={() => openEditor('faceplate-instance', instance.id)}
                    mark={
                      instance.typeVersion !== null ? (
                        <span className="tree__mark tree__mark--quiet" title="Frozen to this version of its type">
                          frozen v{instance.typeVersion}
                        </span>
                      ) : undefined
                    }
                  />
                ))}
              {expanded && may && (
                <AddRow
                  depth={3}
                  label="Add instance"
                  field={`Name of the ${type.name} instance`}
                  testId="tree-add-faceplate-instance"
                  onAdd={async (name) => {
                    const id = await createInstance(type.id, name);
                    if (id) openEditor('faceplate-instance', id);
                    return id !== null;
                  }}
                />
              )}
            </div>
          );
        })}
      {open && phase === 'ready' && types.length === 0 && !may && (
        <p className="tree__note tree__note--quiet" data-testid="tree-faceplates-none">
          This project has no faceplate types.
        </p>
      )}
      {open && phase === 'unreadable' && (
        <p className="tree__note" data-testid="tree-faceplates-unreadable">
          The faceplates could not be read: {error}
        </p>
      )}
      {open && createError && (
        <p className="tree__note" role="alert" data-testid="tree-faceplates-refused">
          Not added: {createError}
        </p>
      )}
    </>
  );
}
