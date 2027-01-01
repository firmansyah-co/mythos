import { findReferences } from './PouReferences';
import { requestRename } from './RenamePou';
// Only stored assignments are navigation references. They make no claim about what is running.
import { ArrowUpRight, CalendarClock, Cpu, Folder, Timer } from 'lucide-react';
import { TreeNode } from '@mythos/workbench-sdk/tree';
import { host, mayEngineer, useProject } from './bridge';
import { describeKind, PROGRAM_EDITOR, RUNTIME_EDITOR, sameId, taskLabel } from './runtimes';
import { anyRuntimeDirty, hasChanges, useRuntimes, type RuntimeDoc } from './runtimestore';
import { usePrograms } from './programs';
import { unsavedMark } from './ProgramsTree';

export function RuntimesTree({ openEditor }: { openEditor: (id: string) => void }) {
  const project = useProject((state) => state.project);
  const list = useRuntimes((state) => state.list);
  const listError = useRuntimes((state) => state.listError);
  const docs = useRuntimes((state) => state.docs);
  const openNew = useRuntimes((state) => state.openNew);
  const dirty = useRuntimes(anyRuntimeDirty);
  const programs = usePrograms((state) => state.programs);
  const phase = usePrograms((state) => state.phase);
  if (!project) return null;
  const ids = list?.runtimes.map((r) => r.id) ?? null;
  const problems = list?.problems ?? [];
  const entries = new Map(programs.map(({ entry }) => [entry.name.toLowerCase(), entry]));
  const unsaved = Object.values(docs).filter((doc) => (doc.isNew || hasChanges(doc)) && !ids?.includes(doc.id));
  const apart = (doc: RuntimeDoc): string =>
    doc.isNew
      ? 'not saved yet'
      : doc.elsewhere === 'deleted'
        ? 'deleted elsewhere; changes here not saved'
        : 'changes here not saved';

  return (
    <TreeNode
      depth={1}
      icon={<Folder size={14} />}
      label="Runtimes"
      testId="tree-runtimes"
      mark={
        <>
          {dirty && unsavedMark}
          {problems.length > 0 && (
            <span className="badge badge--bad" data-testid="tree-runtimes-problems" title={problems.join('\n')}>
              {problems.length} {problems.length === 1 ? 'PROBLEM' : 'PROBLEMS'}
            </span>
          )}
        </>
      }
      create={
        ids && mayEngineer()
          ? {
              label: 'Add runtime',
              field: 'Runtime id',
              testId: 'tree-add-runtime',
              submit: (id) => {
                const listed = ids.find((n) => n === id) ?? ids.find((n) => sameId(n, id));
                if (listed === undefined) openNew(id);
                openEditor(listed ?? id);
                return true;
              },
            }
          : undefined
      }
    >
      {list?.runtimes.map(({ id, module, target, tasks }) => {
        const doc = docs[id];
        const open = () => openEditor(id);
        const focus = (task: string | null) => {
          useRuntimes.setState({ focusTask: { id, task } });
          open();
        };
        const addTask = mayEngineer() ? { label: 'Go to Add task', run: () => focus(null) } : undefined;
        return (
          <TreeNode
            key={id}
            depth={2}
            icon={<Cpu size={14} />}
            label={id}
            testId="tree-runtime"
            editor={`${RUNTIME_EDITOR}:${id}`}
            onOpen={open}
            mark={
              <>
                {doc && hasChanges(doc) && unsavedMark}
                <span className="tree__meta" title="Configured module and target">
                  {module} · {target}
                </span>
              </>
            }
          >
            <TreeNode
              depth={3}
              icon={<CalendarClock size={14} />}
              label="Task configuration"
              testId="tree-task-config"
              onOpen={open}
              action={addTask}
            >
              {tasks.map((task, index) => {
                const kind = task.kind;
                const timing =
                  kind?.type === 'cyclic' && kind.interval_ms != null
                    ? `${kind.interval_ms} ms`
                    : (kind?.type ?? 'UNKNOWN');
                return (
                  <TreeNode
                    key={index}
                    depth={4}
                    icon={<Timer size={14} />}
                    label={task.name.trim() || taskLabel(task, index)}
                    testId="tree-task"
                    onOpen={() => focus(task.name)}
                    action={
                      mayEngineer() ? { label: 'Go to Add program call', run: () => focus(task.name) } : undefined
                    }
                    mark={
                      <span
                        className="tree__meta"
                        title={`Configured: ${describeKind(kind)} · Priority ${task.priority ?? 'UNKNOWN'}`}
                      >
                        {timing}
                      </span>
                    }
                  >
                    {task.programs.map((name, at) => {
                      const entry = phase === 'ready' ? entries.get(name.toLowerCase()) : undefined;
                      return (
                        <TreeNode
                          key={at}
                          depth={5}
                          icon={<ArrowUpRight size={14} />}
                          label={name}
                          testId="tree-program-call"
                          reference
                          onFindReferences={entry ? () => findReferences(entry.name) : undefined}
                          onRename={entry && mayEngineer() ? () => requestRename(entry.name) : undefined}
                          editor={entry && `${PROGRAM_EDITOR}:${entry.name}`}
                          onOpen={entry ? () => host().openEditor(PROGRAM_EDITOR, entry.name) : undefined}
                          mark={
                            <span className="tree__mark">
                              {entry ? entry.language.toUpperCase() : phase === 'ready' ? 'MISSING' : 'UNKNOWN'}
                            </span>
                          }
                        />
                      );
                    })}
                  </TreeNode>
                );
              })}
            </TreeNode>
          </TreeNode>
        );
      })}
      {unsaved.map((doc) => (
        <TreeNode
          key={`new:${doc.id}`}
          depth={2}
          icon={<Cpu size={14} />}
          label={`${doc.id} (${apart(doc)})`}
          testId="tree-runtime-new"
          editor={`${RUNTIME_EDITOR}:${doc.id}`}
          onOpen={() => openEditor(doc.id)}
          mark={unsavedMark}
        />
      ))}
      {!list && !listError && (
        <p className="tree__note tree__note--quiet" data-testid="tree-runtimes-reading">
          Reading the runtimes…
        </p>
      )}
      {listError !== null && (
        <p className="tree__note" role="alert" data-testid="tree-runtimes-error">
          The runtimes could not be read: {listError}
        </p>
      )}
      {list?.runtimes.length === 0 && (
        <p className="tree__note tree__note--quiet" data-testid="tree-runtimes-empty">
          No configured runtimes.
        </p>
      )}
    </TreeNode>
  );
}
