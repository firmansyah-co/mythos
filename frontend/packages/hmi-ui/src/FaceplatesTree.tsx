import { Box, Component, Layers } from 'lucide-react';
import { mayEngineer, useWorkbench } from './bridge';
import { isInstanceDirty, isTypeDirty, useFaceplates, type FaceplateTypeSummary } from './faceplates';
import { TreeNode } from '@mythos/workbench-sdk/tree';

/** A type's release state, in a few words. */
export function releaseMark(type: Pick<FaceplateTypeSummary, 'activeVersion' | 'hasDraft'>): string {
  if (type.activeVersion === null) return 'not released';
  return type.hasDraft ? `v${type.activeVersion}, changed` : `v${type.activeVersion}`;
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
  const creating = useFaceplates((state) => state.creating);
  if (!project) return null;
  const may = mayEngineer();

  return (
    <TreeNode
      depth={1}
      icon={<Layers size={14} />}
      label="Faceplates"
      testId="tree-faceplates"
      mark={
        unsaved && (
          <span className="tree__mark tree__mark--warn" title="Unsaved changes">
            *
          </span>
        )
      }
      create={
        may && phase === 'ready'
          ? {
              label: 'Add faceplate type',
              field: 'Faceplate type name',
              testId: 'tree-add-faceplate-type',
              busy: creating,
              submit: async (name) => {
                const id = await createType(name);
                if (id) openEditor('faceplate-type', id);
                return id !== null;
              },
            }
          : undefined
      }
    >
      {types.map((type) => (
        <TreeNode
          key={type.id}
          depth={2}
          icon={<Component size={14} />}
          label={type.name}
          testId="tree-faceplate-type"
          editor={`faceplate-type:${type.id}`}
          onOpen={() => openEditor('faceplate-type', type.id)}
          mark={
            <span
              className={`tree__meta${type.activeVersion === null ? ' is-warn' : ''}`}
              data-testid="tree-faceplate-type-state"
            >
              {releaseMark(type)}
            </span>
          }
          create={
            may
              ? {
                  label: 'Add instance',
                  field: `Name of the ${type.name} instance`,
                  testId: 'tree-add-faceplate-instance',
                  busy: creating,
                  submit: async (name) => {
                    const id = await createInstance(type.id, name);
                    if (id) openEditor('faceplate-instance', id);
                    return id !== null;
                  },
                }
              : undefined
          }
        >
          {instances
            .filter((instance) => instance.typeId === type.id)
            .map((instance) => (
              <TreeNode
                key={instance.id}
                depth={3}
                icon={<Box size={14} />}
                label={instance.name}
                testId="tree-faceplate-instance"
                editor={`faceplate-instance:${instance.id}`}
                onOpen={() => openEditor('faceplate-instance', instance.id)}
                mark={
                  instance.typeVersion !== null && (
                    <span className="tree__meta" title="Frozen to this version of its type">
                      frozen v{instance.typeVersion}
                    </span>
                  )
                }
              />
            ))}
        </TreeNode>
      ))}
      {phase === 'ready' && types.length === 0 && !may && (
        <p className="tree__note tree__note--quiet" data-testid="tree-faceplates-none">
          This project has no faceplate types.
        </p>
      )}
      {phase === 'unreadable' && (
        <p className="tree__note" data-testid="tree-faceplates-unreadable">
          The faceplates could not be read: {error}
        </p>
      )}
      {createError && (
        <p className="tree__note" role="alert" data-testid="tree-faceplates-refused">
          Not added: {createError}
        </p>
      )}
    </TreeNode>
  );
}
