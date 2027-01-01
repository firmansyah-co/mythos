import { findReferences } from './PouReferences';
import { requestRename } from './RenamePou';
import { Boxes, FileCode2, Folder, Library, SquareFunction } from 'lucide-react';
import { TreeNode } from '@mythos/workbench-sdk/tree';
import { mayEngineer, useProject } from './bridge';
import { LIBRARY_EDITOR, libraryDeclarationTemplate, sameName, type LibraryLanguage } from './library';
import { anyDirty, isDirty, useLibrary, type StoredCheck } from './librarystore';
import { unsavedMark } from './ProgramsTree';

const languageMark = (language: LibraryLanguage = 'st') => (
  <span
    className="tree__mark"
    data-testid="tree-library-language"
    title={language === 'st' ? 'Structured Text' : `${language.toUpperCase()} graphical source`}
  >
    {language.toUpperCase()}
  </span>
);

/**
 * The state of the stored library, on the "Library" node: what the module answered to
 * `POST /library/check {}`. A library that does not check refuses every program, so it is said
 * with the count the module gave; one that could not be checked is NOT CHECKED, with why; one
 * that checks carries no mark, since that says nothing of the programs (each is checked apart).
 */
function StoredState({ stored }: { stored: StoredCheck | null }) {
  if (stored === null) return null;
  if (stored.answer === null) {
    return (
      <span
        className="badge badge--neutral"
        data-testid="tree-library-state"
        title={`The library could not be checked: ${stored.error}`}
      >
        NOT CHECKED
      </span>
    );
  }
  if (stored.answer.ok) return null;
  const count = stored.answer.diagnostics.length;
  return (
    <span
      className="badge badge--bad"
      data-testid="tree-library-state"
      title="Every program of the project is refused while the library does not check."
    >
      DOES NOT CHECK · {count} {count === 1 ? 'PROBLEM' : 'PROBLEMS'}
    </span>
  );
}

export function LibraryTree({
  openEditor,
  addItem,
}: {
  addItem?: (type: string) => void;
  openEditor: (name: string) => void;
}) {
  const project = useProject((state) => state.project);
  const names = useLibrary((state) => state.names);
  const languages = useLibrary((state) => state.languages);
  const namesError = useLibrary((state) => state.namesError);
  const docs = useLibrary((state) => state.docs);
  const openNew = useLibrary((state) => state.openNew);
  const dirty = useLibrary(anyDirty);
  const stored = useLibrary((state) => state.stored);
  const declarations = stored?.answer?.ok ? (stored.answer.blocks ?? []) : [];

  if (!project) return null;
  // A new source is listed apart until the module lists it under its very name. One whose name
  // the module lists in another spelling (made elsewhere meanwhile) is not that source: it stays
  // listed apart, so that what was typed in it can still be reached.
  const unsaved = Object.values(docs).filter((doc) => doc.isNew && !(names ?? []).includes(doc.name));

  const editable = names !== null && mayEngineer();
  const sources = new Map(
    names?.map((name) => [`logic/library/${name}.${(languages[name] ?? 'st') === 'st' ? 'st' : 'xml'}`, name])
  );
  // Only identify an editor when the check explicitly names a project file still in the list.
  const resolved = declarations.map((block) => ({
    block,
    source: block.source && !block.package ? sources.get(block.source) : undefined,
  }));
  const grouped = new Set(resolved.map(({ source }) => source));
  const separate = names?.filter((name) => !grouped.has(name));

  return (
    <TreeNode
      depth={1}
      icon={<Library size={14} />}
      label="Library"
      testId="tree-library"
      mark={
        <>
          {dirty && unsavedMark}
          <StoredState stored={stored} />
        </>
      }
      create={
        editable
          ? {
              label: 'Add library source',
              field: 'Library source name',
              testId: 'tree-add-library',
              options: { label: 'Declaration', values: { function: 'FC', 'function-block': 'FB' } },
              validate: (name) =>
                /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? undefined : 'Use a valid IEC identifier.',
              submit: (name, kind) => {
                const listed = names.find((n) => n === name) ?? names.find((n) => sameName(n, name));
                if (listed === undefined && !docs[name]) {
                  openNew(name);
                  useLibrary
                    .getState()
                    .edit(name, libraryDeclarationTemplate(name, kind === 'function-block' ? kind : 'function'));
                }
                openEditor(listed ?? name);
                return true;
              },
            }
          : undefined
      }
    >
      {(['function', 'function_block'] as const).map((kind) => {
        const fc = kind === 'function';
        const label = fc ? 'Functions' : 'Function blocks';
        return (
          <TreeNode
            key={kind}
            depth={2}
            icon={<Folder size={14} />}
            label={label}
            mark={<span className="tree__mark">{fc ? 'FC' : 'FB'}</span>}
            action={
              editable && addItem
                ? {
                    label: fc ? 'Add function' : 'Add function block',
                    run: () => addItem(fc ? 'function' : 'function-block'),
                  }
                : undefined
            }
          >
            {resolved
              .filter(({ block }) => block.kind === kind)
              .map(({ block, source }) => (
                <TreeNode
                  key={block.name}
                  depth={3}
                  icon={fc ? <SquareFunction size={14} /> : <Boxes size={14} />}
                  label={block.name}
                  testId="tree-library-declaration"
                  editor={source && `${LIBRARY_EDITOR}:${source}`}
                  onOpen={source ? () => openEditor(source) : undefined}
                  onFindReferences={source === block.name ? () => findReferences(source) : undefined}
                  onRename={editable && source === block.name ? () => requestRename(source) : undefined}
                  mark={
                    source ? (
                      <>
                        {docs[source] && isDirty(docs[source]) && unsavedMark}
                        <span className="tree__mark" title={block.source}>
                          {(languages[source] ?? 'st').toUpperCase()}
                        </span>
                      </>
                    ) : (
                      <span className="tree__mark" title={block.package ? 'Package' : 'Source unknown'}>
                        {block.package ?? (fc ? 'FC' : 'FB')}
                      </span>
                    )
                  }
                />
              ))}
          </TreeNode>
        );
      })}
      {separate && separate.length > 0 && (
        <TreeNode depth={2} icon={<Folder size={14} />} label="Source files" testId="tree-source-files">
          {separate.map((name) => (
            <TreeNode
              key={name}
              depth={3}
              icon={<FileCode2 size={14} />}
              label={name}
              testId="tree-library-source"
              onFindReferences={() => findReferences(name)}
              onRename={editable ? () => requestRename(name) : undefined}
              editor={`${LIBRARY_EDITOR}:${name}`}
              onOpen={() => openEditor(name)}
              mark={
                <>
                  {docs[name] && isDirty(docs[name]) && unsavedMark}
                  {languageMark(languages[name])}
                </>
              }
            />
          ))}
        </TreeNode>
      )}
      {unsaved.map((doc) => (
        <TreeNode
          key={`new:${doc.name}`}
          depth={2}
          icon={<FileCode2 size={14} />}
          label={`${doc.name} (not saved yet)`}
          testId="tree-library-new"
          editor={`${LIBRARY_EDITOR}:${doc.name}`}
          onOpen={() => openEditor(doc.name)}
          mark={
            <>
              {unsavedMark}
              {languageMark(doc.language)}
            </>
          }
        />
      ))}
      {names === null && namesError === null && (
        <p className="tree__note tree__note--quiet" data-testid="tree-library-reading">
          Reading the library…
        </p>
      )}
      {namesError !== null && (
        <p className="tree__note" role="alert" data-testid="tree-library-error">
          The library could not be read: {namesError}
        </p>
      )}
      {names?.length === 0 && (
        <p className="tree__note tree__note--quiet" data-testid="tree-library-empty">
          No library sources yet.
        </p>
      )}
    </TreeNode>
  );
}
