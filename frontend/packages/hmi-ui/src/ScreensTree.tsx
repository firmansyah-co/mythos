import { Monitor, PanelsTopLeft } from 'lucide-react';
import { TreeNode } from '@mythos/workbench-sdk/tree';
import { mayEngineer, useWorkbench } from './bridge';
import { anyScreenDirty, isScreenDirty, useScreens } from './screens';

export function ScreensTree({ openEditor }: { openEditor: (kind: string, id: string) => void }) {
  const project = useWorkbench((state) => state.project);
  const current = useWorkbench((state) => state.activeScreenId);
  const screens = useScreens((state) => state.screens);
  const phase = useScreens((state) => state.phase);
  const dirty = useScreens(anyScreenDirty);
  const error = useScreens((state) => state.error);
  const create = useScreens((state) => state.create);
  const busy = useScreens((state) => state.busy);
  if (!project) return null;
  const star = (
    <span className="tree__mark tree__mark--warn" title="Unsaved changes">
      *
    </span>
  );
  return (
    <TreeNode
      depth={1}
      icon={<PanelsTopLeft size={14} />}
      label="Screens"
      testId="tree-screens"
      mark={dirty && star}
      create={
        mayEngineer() && phase === 'ready'
          ? {
              label: 'Add screen',
              field: 'Screen name',
              testId: 'tree-add-screen',
              busy: busy === 'creating',
              submit: async (name) => {
                const id = await create(name);
                if (id) openEditor('screen', id);
                return !!id;
              },
            }
          : undefined
      }
    >
      {screens.map((screen) => (
        <TreeNode
          key={screen.id}
          depth={2}
          icon={<Monitor size={14} />}
          label={screen.name}
          testId="tree-screen"
          current={current === screen.id}
          editor={`screen:${screen.id}`}
          mark={isScreenDirty(screen) && star}
          onOpen={() => openEditor('screen', screen.id)}
        />
      ))}
      {error && (
        <p className="tree__note" role="alert">
          {error}
        </p>
      )}
      {phase === 'unreadable' && (
        <p className="tree__note" data-testid="tree-screens-unreadable">
          The screens could not be read.
        </p>
      )}
    </TreeNode>
  );
}
