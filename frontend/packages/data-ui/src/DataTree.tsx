import { TreeNode } from '@mythos/workbench-sdk/tree';
import { FileCode2, LayoutGrid, Square, Type } from 'lucide-react';
import { mayEngineer, useProject } from './bridge';
import { goneBlocks, sameName } from './model';
import { anyBlockDirty, anyDirty, isBlockDirty, isDirty, savedBlock, useData } from './store';

/** The mark of a new type or block that has never been saved: its editor may be closed, its text is kept. */
const newMark = (
  <span className="tree__mark tree__mark--warn" title="Not saved yet">
    *
  </span>
);

const unsavedMark = (
  <span className="tree__mark tree__mark--warn" title="Unsaved changes">
    *
  </span>
);

export function DataTree({
  openType,
  openBlock,
}: {
  openType: (name: string) => void;
  openBlock: (name: string) => void;
}) {
  const project = useProject((state) => state.project);
  const types = useData((state) => state.types);
  const typesError = useData((state) => state.typesError);
  const blocks = useData((state) => state.blocks);
  const blocksError = useData((state) => state.blocksError);
  const docs = useData((state) => state.docs);
  const blockDocs = useData((state) => state.blockDocs);
  const runtimes = useData((state) => state.runtimes);
  const runtimesError = useData((state) => state.runtimesError);
  const openNew = useData((state) => state.openNew);
  const openNewBlock = useData((state) => state.openNewBlock);
  const dirty = useData((state) => anyDirty(state) || anyBlockDirty(state));
  if (!project) return null;
  const may = mayEngineer();

  return (
    <TreeNode depth={1} icon={<LayoutGrid size={14} />} label="Data" testId="tree-data" mark={dirty && unsavedMark}>
      <TreeNode
        depth={2}
        icon={<Type size={14} />}
        label="User types"
        testId="tree-types"
        create={
          types !== null && may
            ? {
                label: 'Add user type',
                field: 'Type name',
                testId: 'tree-add-type',
                submit: (name) => {
                  const listed = types.find((t) => t === name) ?? types.find((t) => sameName(t, name));
                  if (listed === undefined) openNew(name);
                  openType(listed ?? name);
                  return true;
                },
              }
            : undefined
        }
      >
        {types?.map((name) => {
          const doc = docs[name];
          return (
            <TreeNode
              key={name}
              depth={3}
              icon={<FileCode2 size={14} />}
              label={name}
              testId="tree-type"
              editor={`data-type:${name}`}
              onOpen={() => openType(name)}
              mark={doc && isDirty(doc) ? unsavedMark : undefined}
            />
          );
        })}
        {Object.values(docs)
          .filter((doc) => doc.isNew && !(types ?? []).some((t) => sameName(t, doc.name)))
          .map((doc) => (
            <TreeNode
              key={`new:${doc.name}`}
              depth={3}
              icon={<FileCode2 size={14} />}
              label={`${doc.name} (not saved yet)`}
              testId="tree-type-new"
              editor={`data-type:${doc.name}`}
              onOpen={() => openType(doc.name)}
              mark={newMark}
            />
          ))}
        {types === null && typesError === null && <p className="tree__note">Reading the user types…</p>}
        {typesError !== null && (
          <p className="tree__note" role="alert" data-testid="tree-data-error" data-list="types">
            The user types could not be read: {typesError}
          </p>
        )}
        {types !== null && types.length === 0 && (
          <p className="tree__note tree__note--quiet" data-testid="tree-types-empty">
            No user types yet.
          </p>
        )}
      </TreeNode>
      <TreeNode
        depth={2}
        icon={<Square size={14} />}
        label="Data blocks"
        testId="tree-blocks"
        create={
          blocks !== null && may
            ? {
                label: 'Add data block',
                field: 'Data block name',
                testId: 'tree-add-block',
                submit: (name) => {
                  const listed = savedBlock({ blocks }, name);
                  if (listed === null) openNewBlock(name);
                  openBlock(listed?.name ?? name);
                  return true;
                },
              }
            : undefined
        }
      >
        {blocks?.map((block) => {
          const doc = blockDocs[block.name];
          return (
            <TreeNode
              key={block.name}
              depth={3}
              icon={<Square size={14} />}
              label={block.name}
              testId="tree-block"
              editor={`data-block:${block.name}`}
              onOpen={() => openBlock(block.name)}
              mark={
                <>
                  <span className="tree__mark" data-testid="tree-block-type" title="Its type">
                    {block.type}
                  </span>
                  {doc && isBlockDirty(doc, block) ? unsavedMark : null}
                </>
              }
            />
          );
        })}
        {Object.values(blockDocs)
          .filter((doc) => doc.isNew && !(blocks ?? []).some((b) => sameName(b.name, doc.name)))
          .map((doc) => (
            <TreeNode
              key={`new:${doc.name}`}
              depth={3}
              icon={<Square size={14} />}
              label={`${doc.name} (not saved yet)`}
              testId="tree-block-new"
              editor={`data-block:${doc.name}`}
              onOpen={() => openBlock(doc.name)}
              mark={newMark}
            />
          ))}
        {blocks !== null &&
          runtimes !== null &&
          goneBlocks(blocks, runtimes).map(({ runtime, block }) => (
            <p key={`${runtime}/${block}`} className="tree__note" data-testid="tree-block-gone">
              Runtime {runtime} carries data block {block}, which the project no longer has.
            </p>
          ))}
        {runtimesError !== null && (
          <p className="tree__note" data-testid="tree-runtimes-error">
            Whether a runtime carries a data block the project no longer has is not known: the runtimes configuration
            could not be read: {runtimesError}
          </p>
        )}
        {blocks === null && blocksError === null && <p className="tree__note">Reading the data blocks…</p>}
        {blocksError !== null && (
          <p className="tree__note" role="alert" data-testid="tree-data-error" data-list="blocks">
            The data blocks could not be read: {blocksError}
          </p>
        )}
        {blocks !== null && blocks.length === 0 && (
          <p className="tree__note tree__note--quiet" data-testid="tree-blocks-empty">
            No data blocks yet.
          </p>
        )}
      </TreeNode>
    </TreeNode>
  );
}
