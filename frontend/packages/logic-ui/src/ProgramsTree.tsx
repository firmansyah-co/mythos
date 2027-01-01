import { findReferences } from './PouReferences';
import { requestRename } from './RenamePou';
import { FileCode2, Folder } from 'lucide-react';
import { TreeNode } from '@mythos/workbench-sdk/tree';
import { mayEngineer, useProject } from './bridge';
import { anyDirty, isDirty, usePrograms } from './programs';
import { PROGRAM_EDITOR } from './runtimes';

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const LANGUAGES = { st: 'ST', ld: 'LD', fbd: 'FBD', sfc: 'SFC' };
const titles: Record<string, string> = {
  st: 'Structured Text',
  ld: 'Ladder Diagram',
  fbd: 'Function Block Diagram',
  sfc: 'Sequential Function Chart',
};

export const unsavedMark = (
  <span className="tree__mark tree__mark--warn" title="Unsaved changes">
    *
  </span>
);

export function ProgramsTree({ openEditor }: { openEditor: (name: string) => void }) {
  const project = useProject((state) => state.project);
  const programs = usePrograms((state) => state.programs);
  const phase = usePrograms((state) => state.phase);
  const error = usePrograms((state) => state.error);
  const dirty = usePrograms(anyDirty);
  const create = usePrograms((state) => state.create);
  const busy = usePrograms((state) => state.busy);
  if (!project) return null;

  return (
    <TreeNode
      depth={1}
      icon={<Folder size={14} />}
      label="Programs"
      testId="tree-programs"
      mark={
        <>
          {dirty && unsavedMark}
          <span className="tree__mark">PRG</span>
        </>
      }
      create={
        phase === 'ready' && mayEngineer()
          ? {
              label: 'Add program',
              field: 'Program name',
              testId: 'tree-add-program',
              options: { label: 'Program language', values: LANGUAGES },
              busy: busy === 'creating',
              validate: (name) => (NAME.test(name) ? undefined : 'A letter, then letters, digits or _.'),
              submit: async (name, language) => {
                const made = await create(
                  name,
                  language === 'ld' || language === 'fbd' || language === 'sfc' ? language : 'st'
                );
                if (made) openEditor(made);
                return !!made;
              },
            }
          : undefined
      }
    >
      {programs.map((doc) => (
        <TreeNode
          key={doc.entry.name}
          depth={2}
          icon={<FileCode2 size={14} />}
          label={doc.entry.name}
          testId="tree-program"
          editor={`${PROGRAM_EDITOR}:${doc.entry.name}`}
          onOpen={() => openEditor(doc.entry.name)}
          onFindReferences={() => findReferences(doc.entry.name)}
          onRename={mayEngineer() ? () => requestRename(doc.entry.name) : undefined}
          mark={
            <>
              {isDirty(doc) && unsavedMark}
              <span
                className="tree__mark"
                data-testid="tree-program-language"
                title={titles[doc.entry.language] ?? doc.entry.language}
              >
                {doc.entry.language.toUpperCase()}
              </span>
            </>
          }
        />
      ))}
      {phase === 'reading' && <p className="tree__note tree__note--quiet">Reading the programs…</p>}
      {phase === 'unreadable' && (
        <p className="tree__note" data-testid="tree-programs-unreadable">
          The programs could not be read.
        </p>
      )}
      {phase === 'ready' && error && (
        <p className="tree__note" data-testid="tree-programs-error">
          {error}
        </p>
      )}
    </TreeNode>
  );
}
