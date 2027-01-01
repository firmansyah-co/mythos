// The HMI module's workbench UI (ADR-011 §2.3, step 4): the "HMI screens" section of the project
// tree, the screen editor with its toolbox and element properties, and the operator runtime; the
// "Faceplates" section with the editors of faceplate types and instances.
// Built into `entry.js` (see vite.config.ts) and served by the controller beside the module.

import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Dispose, WorkbenchHost, WorkbenchModule } from '@mythos/workbench-sdk';
import { bind, mayEngineer, useWorkbench, whenSelected } from './bridge';
import { ElementProperties, ScreenContents } from './ElementProperties';
import { FaceplateInstanceEditor } from './FaceplateInstanceEditor';
import { FaceplatesTree } from './FaceplatesTree';
import { FaceplateTypeEditor } from './FaceplateTypeEditor';
import { useFaceplates } from './faceplates';
import { PreviewView } from './PreviewView';
import { RuntimeView } from './RuntimeView';
import { ScreenEditor } from './ScreenEditor';
import { ScreensTree } from './ScreensTree';
import { anyScreenDirty, useScreens } from './screens';
import { Toolbox } from './Toolbox';
// Extracted by the build into `hmi.css` beside `entry.js`, which `stylesheet()` links.
import './hmi.css';

export const MODULE_ID = 'org.mythos.hmi';

/** Draw `element` into `container` with this module's own React; return what takes it down. */
function draw(container: HTMLElement, element: ReactElement): Dispose {
  // Each root gets an element of its own: the workbench may mount again into the same container
  // before the previous root is gone, and two roots must never share one.
  const own = document.createElement('div');
  own.className = 'hmi-root';
  container.append(own);
  const root = createRoot(own);
  root.render(element);
  // Taken down after the workbench's own render has finished: the workbench removes the mount
  // while it renders, and a root cannot be unmounted synchronously from inside a render.
  return () =>
    queueMicrotask(() => {
      root.unmount();
      own.remove();
    });
}

/** The stylesheet built beside `entry.js`, while the module is active. */
function stylesheet(): Dispose {
  // Tests draw without stylesheets: their DOM loads no CSS.
  if (typeof document === 'undefined' || import.meta.env.MODE === 'test') return () => undefined;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  // Resolve the emitted stylesheet at runtime. Inlining the raw file would leave
  // its relative @imports pointing into a data URL with no base directory.
  link.href = new URL(/* @vite-ignore */ './hmi.css', import.meta.url).href;
  link.dataset.module = MODULE_ID;
  document.head.append(link);
  return () => link.remove();
}

export function activate(host: WorkbenchHost): Dispose {
  const stops: Dispose[] = [stylesheet(), bind(host)];

  // The open project's screens and faceplates are read when it opens, and dropped when it closes.
  const load = (projectId: string | null) => {
    if (projectId === null) {
      useScreens.getState().reset();
      useFaceplates.getState().reset();
    } else {
      void useScreens.getState().load(projectId);
      void useFaceplates.getState().load(projectId);
    }
  };
  load(host.project()?.id ?? null);
  stops.push(host.onProject((project) => load(project?.id ?? null)));

  // Keep the project-close guard active even when the screen tab is not in front.
  stops.push(() => host.setUnsaved('hmi-screens', false));
  stops.push(
    useScreens.subscribe((state, previous) => {
      if (state.screens === previous.screens) return;
      host.titlesChanged();
      const dirty = anyScreenDirty(state);
      if (dirty !== anyScreenDirty(previous)) host.setUnsaved('hmi-screens', dirty);
    })
  );
  stops.push(
    useFaceplates.subscribe((state, previous) => {
      if (state.types !== previous.types || state.instances !== previous.instances) host.titlesChanged();
    })
  );
  // A faceplate type released elsewhere (another workbench, an MCP agent) changes what its
  // instances draw: the library is read again.
  stops.push(host.events.subscribe('FACEPLATE_PROPAGATED', () => void useFaceplates.getState().refresh()));
  // An instance saved elsewhere changes what the faceplates placed from it draw.
  stops.push(host.events.subscribe('FACEPLATE_INSTANCE_SAVED', () => void useFaceplates.getState().refresh()));

  // An element selected on a screen shows its properties in the inspector.
  whenSelected((selection) => {
    const screenId = useWorkbench.getState().activeScreenId;
    host.setInspector(
      'hmi-element',
      selection
        ? {
            title: 'Element',
            mount: (container) =>
              draw(
                container,
                <ElementProperties
                  key={`${selection.screenId}:${selection.elementId}`}
                  screenId={selection.screenId}
                  elementId={selection.elementId}
                />
              ),
          }
        : screenId ? {
            title: 'Screen contents',
            mount: (container) => draw(container, <ScreenContents screenId={screenId} />),
          } : null
    );
  });
  stops.push(() => {
    whenSelected(() => undefined);
    host.setInspector('hmi-element', null);
  });

  stops.push(
    host.register.projectItemCommand({
      id: 'hmi-object',
      canHandle: ({ category, type }) => category === 'hmi' && ['screen', 'faceplate-type', 'faceplate-instance'].includes(type),
      create: async ({ type, name }) => {
        if (!mayEngineer()) return { created: false, message: 'An engineer must create an HMI object.' };
        if (type === 'faceplate-instance') {
          return { created: false, message: 'In HMI, use + on the parent faceplate type to create its instance.' };
        }
        const screen = type === 'screen';
        const project = host.project()?.id;
        const state = screen ? useScreens.getState() : useFaceplates.getState();
        if (!project || state.projectId !== project || state.phase !== 'ready') {
          return { created: false, message: 'The HMI project is not available.' };
        }
        const id = screen ? await useScreens.getState().create(name) : await useFaceplates.getState().createType(name);
        if (!id) return { created: false, message: (screen ? useScreens.getState().error : useFaceplates.getState().createError) ?? 'Creation failed.' };
        if (host.project()?.id === project) host.openEditor(type, id);
        return { created: true };
      },
    })
  );

  stops.push(
    host.register.treeSection({
      id: 'hmi-screens',
      view: 'hmi',
      mount: (container) =>
        draw(container, <ScreensTree openEditor={(kind, id) => host.openEditor(kind, id)} />),
    })
  );

  stops.push(
    host.register.editor({
      kind: 'screen',
      versionFiles: () => ['hmi/screens/draft/screens.json', 'hmi/screens/active/screens.json'],
      layout: 'canvas',
      live: true,
      title: (screenId) => [
        'HMI screens',
        useScreens.getState().screens.find((screen) => screen.id === screenId)?.name ?? 'removed',
      ],
      mount: (container, { target }) => {
        const screenId = target ?? '';
        useWorkbench.setState({ activeScreenId: screenId });
        useWorkbench.getState().select(null);
        host.setTaskCard('hmi-toolbox', {
          title: 'Toolbox',
          mount: (card) => draw(card, <Toolbox screenId={screenId} />),
        });
        const undraw = draw(container, <ScreenEditor screenId={screenId} />);
        return () => {
          undraw();
          host.setTaskCard('hmi-toolbox', null);
          useWorkbench.setState({ activeScreenId: null });
          useWorkbench.getState().select(null);
        };
      },
    })
  );

  stops.push(
    host.register.treeSection({
      id: 'hmi-faceplates',
      view: 'hmi',
      mount: (container) =>
        draw(container, <FaceplatesTree openEditor={(kind, id) => host.openEditor(kind, id)} />),
    })
  );

  stops.push(
    host.register.editor({
      kind: 'faceplate-type',
      versionFiles: () => ['hmi/faceplates/draft/types.json', 'hmi/faceplates/active/types.json'],
      title: (typeId) => [
        'Faceplates',
        useFaceplates.getState().types.find((type) => type.id === typeId)?.name ?? 'removed',
      ],
      mount: (container, { target }) =>
        draw(
          container,
          <FaceplateTypeEditor typeId={target ?? ''} openEditor={(kind, id) => host.openEditor(kind, id)} />
        ),
    })
  );

  stops.push(
    host.register.editor({
      kind: 'faceplate-instance',
      versionFiles: () => ['hmi/faceplates/instances.json'],
      title: (instanceId) => [
        'Faceplates',
        useFaceplates.getState().instances.find((instance) => instance.id === instanceId)?.name ?? 'removed',
      ],
      mount: (container, { target }) =>
        draw(
          container,
          <FaceplateInstanceEditor instanceId={target ?? ''} openEditor={(kind, id) => host.openEditor(kind, id)} />
        ),
    })
  );

  // The operator runtime is a kiosk (SYS-REQ-085): it takes the full screen, and the workbench
  // holds the session to it until an engineer or an administrator signs in to leave.
  stops.push(
    host.register.view({
      id: 'runtime',
      launch: 'Start runtime',
      kiosk: true,
      mount: (container, { target }) => {
        useWorkbench.setState({ runtimeScreenId: target ?? null });
        return draw(container, <RuntimeView />);
      },
    })
  );

  // The draft as the runtime draws it, opened from a screen's editor. It has no toolbar button:
  // a preview is of the screen being edited, and it is never an operator's view.
  stops.push(
    host.register.view({
      id: 'preview',
      mount: (container, { target }) => draw(container, <PreviewView screenId={target ?? null} />),
    })
  );

  return () => {
    for (const stop of stops.reverse()) stop();
    useScreens.getState().reset();
    useFaceplates.getState().reset();
  };
}

const hmi: WorkbenchModule = { id: MODULE_ID, activate };
export default hmi;
