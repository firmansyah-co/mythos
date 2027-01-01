import { useMemo, useState } from 'react';
import {
  Activity,
  Cable,
  ChartNoAxesCombined,
  Factory,
  Folder,
  GitBranch,
  Network,
  ScrollText,
  Settings2,
  Tags,
} from 'lucide-react';
import type { TreeContext, TreeView } from '@mythos/workbench-sdk';
import { TreeNode } from '@mythos/workbench-sdk/tree';
import { connectionLabel, currentProblems } from '../data/derive';
import { isDirty, useIoConfig } from '../data/ioConfig';
import { useRuntimeScope } from '../data/scope';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { ModuleMount } from '../modules/ModuleMount';
import { orderedTreeSections, useModuleUi } from '../modules/registry';
import { TreeNavigator } from './TreeNavigator';

/** Only a running project's own connections may acquire live children. */
function Connections({ addItem }: Pick<TreeContext, 'addItem'>) {
  const scope = useRuntimeScope();
  const draft = useIoConfig((state) => state.draft);
  const dirty = useIoConfig(isDirty);
  const user = useSession((state) => state.user);
  const mayEdit = user === null || user.role === 'admin' || user.role === 'engineer';
  const select = useWorkbench((state) => state.select);
  const open = useWorkbench((state) => state.openEditor);
  const io = scope.kind === 'active' ? scope.io : null;
  const problems = currentProblems(io);
  return (
    <>
      <TreeNode
        depth={1}
        icon={<Network size={14} />}
        label="Devices & networks"
        testId="tree-devices"
        editor="devices"
        onSelect={() => select(null)}
        onOpen={() => open('devices')}
        action={mayEdit && addItem ? { label: 'Add connection', run: () => addItem('connection') } : undefined}
        mark={
          dirty && (
            <span className="tree__mark tree__mark--warn" title="Unsaved changes">
              *
            </span>
          )
        }
      >
        {draft.map((connection) => {
          const id = connection.id.trim();
          const status = io?.connections.find((candidate) => candidate.id === id);
          const faults = problems.filter((p) => p.connectionId === id).length;
          return (
            <TreeNode
              key={connection.key}
              depth={2}
              icon={<Cable size={14} />}
              label={connectionLabel(connection.id)}
              testId="tree-connection"
              onSelect={() => select(status ? { kind: 'connection', id: status.id } : null)}
              onOpen={() => open('connection', connection.key)}
              mark={
                <>
                  <span className="tree__meta">{connection.driver}</span>
                  {status && faults > 0 && (
                    <span className="tree__mark tree__mark--warn" title={`${faults} problem(s)`}>
                      {faults}
                    </span>
                  )}
                </>
              }
            >
              <TreeNode
                depth={3}
                icon={<Settings2 size={14} />}
                label="Configuration"
                editor={`connection:${connection.key}`}
                onSelect={() => select(null)}
                onOpen={() => open('connection', connection.key)}
              />
              {status?.state === 'RUNNING' && (
                <TreeNode
                  depth={3}
                  icon={<Tags size={14} />}
                  label="Tags"
                  testId="tree-runtime-tags"
                  mark={<span className="tree__meta">{status.tags.length}</span>}
                  editor={`tags:${status.id}`}
                  onSelect={() => select(null)}
                  onOpen={() => open('tags', status.id)}
                />
              )}
              {status && (
                <TreeNode
                  depth={3}
                  icon={<Activity size={14} />}
                  label="Online & diagnostics"
                  testId="tree-runtime-diagnostics"
                  editor={`diagnostics:${status.id}`}
                  onSelect={() => select(null)}
                  onOpen={() => open('diagnostics', status.id)}
                />
              )}
            </TreeNode>
          );
        })}
      </TreeNode>
      <TreeNode depth={1} icon={<Folder size={14} />} label="Project tools" testId="tree-tools" collapsed>
        <TreeNode
          depth={2}
          icon={<ScrollText size={14} />}
          label="Audit ledger"
          testId="tree-audit"
          editor="audit"
          onSelect={() => select(null)}
          onOpen={() => open('audit')}
        />
        <TreeNode
          depth={2}
          icon={<Factory size={14} />}
          label="Plant"
          testId="tree-plant"
          editor="plant"
          onSelect={() => select(null)}
          onOpen={() => open('plant')}
        />
        <TreeNode
          depth={2}
          icon={<Tags size={14} />}
          label="Global Tag Browser"
          testId="tree-symbols"
          editor="global-tags"
          onSelect={() => select(null)}
          onOpen={() => open('global-tags')}
        />
        {io && (
          <TreeNode
            depth={2}
            icon={<Tags size={14} />}
            label="All tags"
            testId="tree-all-tags"
            editor="tags"
            onSelect={() => select(null)}
            onOpen={() => open('tags')}
          />
        )}
        {user?.role === 'admin' && <TreeNode
          depth={2}
          icon={<GitBranch size={14} />}
          label="Version Control"
          testId="tree-version-control"
          editor="version-control"
          onSelect={() => select(null)}
          onOpen={() => open('version-control')}
        />}
        <TreeNode
          depth={2}
          icon={<ChartNoAxesCombined size={14} />}
          label="Trends & alarm history"
          testId="tree-history"
          editor="history"
          onSelect={() => select(null)}
          onOpen={() => open('history')}
        />
      </TreeNode>
      {scope.kind !== 'active' && (
        <p className="tree__note" data-testid="tree-not-active">
          {scope.kind === 'unknown' && 'The controller has not answered yet.'}
          {scope.kind === 'unreachable' && 'The controller cannot be reached.'}
          {scope.kind === 'not-active' && 'Not running on the controller. Open the project overview to activate it.'}
        </p>
      )}
    </>
  );
}

export function ProjectTree({ addItem }: Pick<TreeContext, 'addItem'>) {
  const project = useWorkbench((state) => state.project);
  const registered = useModuleUi((state) => state.treeSections);
  const sections = useMemo(() => orderedTreeSections(registered), [registered]);
  const [tools, setTools] = useState<HTMLDivElement | null>(null);
  const organizer = sections.find(({ item }) => item.view === 'pous' && item.organizer)?.item;
  const objectSources = useMemo(
    () =>
      sections.flatMap(({ item }) =>
        item.view === 'pous' && typeof item.organized === 'object' ? [item.organized] : []
      ),
    [sections]
  );
  if (!project) return null;

  // Older modules, including plain DOM mounts, keep their original relative order.
  const mounts = (view?: TreeView) =>
    sections
      .filter(({ item }) => item.view === view && !(organizer && view === 'pous' && item.organized))
      .map(({ module, item }) => (
        <ModuleMount
          key={`${module}:${item.id}`}
          mount={item === organizer ? item.organizer!.mount : item.mount}
          context={{
            project: { id: project.id, name: project.name },
            addItem,
            objectSources: item === organizer ? objectSources : undefined,
            tools: item === organizer ? (tools ?? undefined) : undefined,
          }}
          deps={[
            project.id,
            project.name,
            addItem,
            item === organizer ? objectSources : undefined,
            item === organizer ? tools : null,
          ]}
          className="tree__module"
          testId={`tree-module-${item.id}`}
        />
      ));
  return (
    <TreeNavigator
      key={project.id}
      projectName={project.name}
      devices={
        <>
          {mounts('devices')}
          <Connections addItem={addItem} />
          {mounts()}
        </>
      }
      pousTools={organizer ? setTools : undefined}
      pous={mounts('pous')}
      hmi={mounts('hmi')}
    />
  );
}
