// The logic module's workbench UI (ADR-013 §2.6, ADR-011 §2.3): the "Programs", "Runtimes" and
// "Library" sections of the project tree, the program editor, the runtime editor (ADR-013 §2.19,
// C8d) and the library source editor (ADR-014 D4c). Built into `entry.js` (see vite.config.ts)
// and served by the controller beside the module.

import type { Dispose, ProjectItemCreationResult, WorkbenchHost, WorkbenchModule } from '@mythos/workbench-sdk';
import { bind, mayEngineer, type Language } from './bridge';
import { draw } from './draw';
import { compareXml } from './DiagramDiff';
import { DATA_CHANGED_EVENT, LIBRARY_CHANGED_EVENT, LIBRARY_EDITOR, graphicalLibraryDeclarationTemplate, libraryDeclarationTemplate, libraryEventOf, sameName, projectOf, type LibraryLanguage } from './library';
import { FolderTree, MANAGER } from './FolderTree';
import { openFolders, placeNew, refreshFolders, useFolders } from './folders';
import { EXPLORER, VariableExplorer } from './VariableExplorer';
import { LibraryManager } from './LibraryManager';
import { LibraryEditor } from './LibraryEditor';
import { anyDirty as anyLibraryDirty, useLibrary } from './librarystore';
import { LibraryTree } from './LibraryTree';
import { PouReferences, REFERENCES_EDITOR } from './PouReferences';
import { ProgramEditor } from './ProgramEditor';
import { ProgramsTree } from './ProgramsTree';
import { anyDirty, followsSavedSource, usePrograms } from './programs';
import { followRename, resetRename } from './RenamePou';
import { RuntimeEditor } from './RuntimeEditor';
import { RUNTIME_EDITOR, RUNTIMES_CHANGED_EVENT, runtimesEventOf, sameId } from './runtimes';
import { anyRuntimeDirty, useRuntimes } from './runtimestore';
import { RuntimesTree } from './RuntimesTree';
// Extracted by the build into `logic.css` beside `entry.js`, which `stylesheet()` links.
import './logic.css';

export const MODULE_ID = 'org.mythos.logic';
/** The editor's kind; its target is the program's name. */
export const EDITOR = 'logic-program';
/** Sent by the logic module when a project's programs change. */
export const PROGRAMS_CHANGED_EVENT = 'LOGIC_PROGRAMS_CHANGED';
/** The owner of the library sources' unsaved changes. */
export const LIBRARY_UNSAVED_OWNER = 'logic-library';
/** The owner of the configured runtimes' unsaved changes. */
export const RUNTIMES_UNSAVED_OWNER = 'logic-runtimes';

/** The stylesheet built beside `entry.js`, while the module is active. */
function stylesheet(): Dispose {
  // Tests draw without stylesheets: their DOM loads no CSS.
  if (typeof document === 'undefined' || import.meta.env.MODE === 'test') return () => undefined;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL(/* @vite-ignore */ './logic.css', import.meta.url).href;
  link.dataset.module = MODULE_ID;
  document.head.append(link);
  return () => link.remove();
}

export function activate(host: WorkbenchHost): Dispose {
  const stops: Dispose[] = [stylesheet(), bind(host)];

  // The open project's programs, runtimes and library are read when it opens, and dropped when it
  // closes.
  const load = (projectId: string | null) => {
    resetRename();
    openFolders(projectId);
    if (projectId === null) {
      usePrograms.getState().reset();
      useRuntimes.getState().reset();
      useLibrary.getState().reset();
    } else {
      void usePrograms.getState().load(projectId);
      void useRuntimes.getState().load(projectId);
      void useLibrary.getState().load(projectId);
    }
  };
  load(host.project()?.id ?? null);
  stops.push(host.onProject((project) => load(project?.id ?? null)));

  stops.push(host.events.subscribe('LOGIC_POU_RENAMED', followRename));
  stops.push(resetRename);
  stops.push(() => openFolders(null));
  for (const event of ['LOGIC_FOLDERS_CHANGED', PROGRAMS_CHANGED_EVENT, DATA_CHANGED_EVENT, LIBRARY_CHANGED_EVENT]) {
    stops.push(host.events.subscribe(event, (data) => {
      if (projectOf(data) === useFolders.getState().project) void refreshFolders();
    }));
  }
  stops.push(host.events.subscribe('LOGIC_PACKAGES_CHANGED', (data) => {
    if (!host.project() || projectOf(data) !== host.project()?.id) return;
    usePrograms.getState().libraryChanged();
    void useLibrary.getState().checkStored();
  }));

  // Closing the project asks first while a program has changes that are not saved.
  stops.push(
    usePrograms.subscribe((state, previous) => {
      if (state.programs !== previous.programs) host.setUnsaved('logic-programs', anyDirty(state));
    })
  );
  stops.push(() => host.setUnsaved('logic-programs', false));
  stops.push(
    useLibrary.subscribe((state, previous) => {
      if (state.docs !== previous.docs) host.setUnsaved(LIBRARY_UNSAVED_OWNER, anyLibraryDirty(state));
    })
  );
  stops.push(() => host.setUnsaved(LIBRARY_UNSAVED_OWNER, false));
  stops.push(
    useRuntimes.subscribe((state, previous) => {
      if (state.docs !== previous.docs) host.setUnsaved(RUNTIMES_UNSAVED_OWNER, anyRuntimeDirty(state));
    })
  );
  stops.push(() => host.setUnsaved(RUNTIMES_UNSAVED_OWNER, false));

  // A runtime was saved or deleted (here, by another engineer, by an agent over MCP): the list is
  // read again, and an open editor follows it unless it has changes.
  stops.push(
    host.events.subscribe(RUNTIMES_CHANGED_EVENT, (data) => {
      const runtimes = useRuntimes.getState();
      if (runtimes.projectId === null || projectOf(data) !== runtimes.projectId) return;
      const event = runtimesEventOf(data);
      if (event === null) return;
      const close = runtimes.changed(event);
      if (close !== null) host.closeEditor(RUNTIME_EDITOR, close);
    })
  );

  // The same, for the programs: a program's version in a configured runtime depends on its task,
  // so each program read is checked again, and a program does not say "another version" after its
  // runtime's Load until checked by hand.
  stops.push(
    host.events.subscribe(RUNTIMES_CHANGED_EVENT, (data) => {
      const programs = usePrograms.getState();
      if (programs.projectId === null || projectOf(data) !== programs.projectId) return;
      if (runtimesEventOf(data) === null) return;
      programs.runtimesChanged();
    })
  );

  // A library source was saved or deleted (here, by another engineer, by an agent over MCP): the
  // list is read again, and an open editor follows it unless it has changes.
  stops.push(
    host.events.subscribe(LIBRARY_CHANGED_EVENT, (data) => {
      const library = useLibrary.getState();
      const project = (data as { project?: unknown } | null)?.project;
      if (library.projectId === null || project !== library.projectId) return;
      const event = libraryEventOf(data);
      if (event === null) return;
      const close = library.changed(event);
      if (close !== null) host.closeEditor(LIBRARY_EDITOR, close);
    })
  );

  // Every program is compiled with the library: a check made before the library changed is of
  // an earlier one. Open programs say so, and those read are checked again.
  stops.push(
    host.events.subscribe(LIBRARY_CHANGED_EVENT, (data) => {
      const programs = usePrograms.getState();
      if (programs.projectId === null || projectOf(data) !== programs.projectId) return;
      if (libraryEventOf(data) === null) return;
      programs.libraryChanged();
    })
  );

  // The data module changed the project's user types or data blocks: every program and the
  // library are compiled with them, so the checks made before are of earlier ones.
  stops.push(
    host.events.subscribe(DATA_CHANGED_EVENT, (data) => {
      const project = projectOf(data);
      const programs = usePrograms.getState();
      if (programs.projectId !== null && project === programs.projectId) programs.dataChanged();
      const library = useLibrary.getState();
      if (library.projectId !== null && project === library.projectId) library.dataChanged();
    })
  );

  // Somebody else (another engineer, an agent over MCP) changed the programs: read them again,
  // unless that would throw away what is being edited here.
  stops.push(
    host.events.subscribe(PROGRAMS_CHANGED_EVENT, (data) => {
      const state = usePrograms.getState();
      const project = (data as { project?: unknown } | null)?.project;
      if (state.projectId === null || project !== state.projectId) return;
      const program = (data as { program?: unknown }).program;
      const what = (data as { what?: unknown }).what;
      // A diagram's view follows what an agent or another workbench saved, unless it has changes
      // here.
      const ladder = state.programs.find((doc) => doc.entry.name === program && followsSavedSource(doc.entry.language));
      if (what === 'source' && ladder && ladder.source !== null) {
        void state.reread(ladder.entry.name);
        return;
      }
      if (state.busy !== null || anyDirty(state)) return;
      // The list is being read: its answer may be older than this change, so it is read again
      // (the store applies only the newest read).
      if (state.phase === 'reading' && (what === 'created' || what === 'deleted')) {
        void state.load(state.projectId);
        return;
      }
      const listed = new Set(state.programs.map((doc) => doc.entry.name));
      // This workbench's own saves come back as events too; only a list that changed is read.
      if ((what === 'created' && !listed.has(String(program))) || (what === 'deleted' && listed.has(String(program)))) {
        void state.load(state.projectId);
      }
    })
  );

  stops.push(
    host.register.treeSection({
      id: 'logic-programs',
      view: 'pous',
      order: 20,
      organizer: {
        paths: () => useFolders.getState().layout?.folders ?? [],
        place: placeNew,
        mount: (container, context) => draw(container, <FolderTree {...context} />),
      },
      mount: (container) => draw(container, <ProgramsTree openEditor={(name) => host.openEditor(EDITOR, name)} />),
    })
  );

  stops.push(
    host.register.projectItemCommand({
      id: 'configured-runtime',
      canHandle: ({ category, type }) => category === 'runtime' && type === 'runtime',
      create: ({ name }) => {
        const state = useRuntimes.getState();
        if (!mayEngineer() || !state.list) return { created: false, message: 'An engineer and a readable runtime list are required.' };
        if (state.list.runtimes.some((runtime) => sameId(runtime.id, name)) ||
          Object.keys(state.docs).some((id) => sameId(id, name))) {
          return { created: false, message: 'This runtime already exists. Open it in Devices.' };
        }
        state.openNew(name);
        host.openEditor(RUNTIME_EDITOR, name);
        return { created: true };
      },
    })
  );

  stops.push(
    host.register.projectItemCommand({
      id: 'logic-pou',
      canHandle: (request) =>
        (request.category === 'logic' && ['program', 'function', 'function-block', 'interface', 'gvl'].includes(request.type)) ||
        (request.category === 'library' && request.type === 'import-pou'),
      create: async (request): Promise<ProjectItemCreationResult> => {
        if (!mayEngineer()) return { created: false, message: 'An engineer must create a POU.' };
        if (request.type === 'import-pou') {
          const project = host.project()?.id;
          if (!project || !request.source) return { created: false, message: 'Choose a nonempty POU file.' };
          const programs = usePrograms.getState();
          if (programs.busy || anyDirty(programs) || anyLibraryDirty(useLibrary.getState())) {
            return { created: false, message: 'Finish pending changes to programs and library files before importing.' };
          }
          const imported = await host.api<{ kind: string; name: string }>(
            `/api/v1/projects/${encodeURIComponent(project)}/logic/pous`,
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: request.source }) }
          );
          if (!request.placement) void refreshFolders();
          request.placement?.saved((imported.kind === 'program' ? 'program:' : 'library:') + imported.name);
          if (host.project()?.id === project) {
            const program = imported.kind === 'program';
            if (program && !anyDirty(usePrograms.getState())) await programs.load(project);
            if (!program) {
              await useLibrary.getState().readList();
              if (host.project()?.id === project) await useLibrary.getState().checkStored();
            }
            if (host.project()?.id === project) host.openEditor(program ? EDITOR : LIBRARY_EDITOR, imported.name);
          }
          return { created: true };
        }
        const name = request.name.trim();
        if (request.type === 'program') {
          const language: Language = request.language === 'ld' || request.language === 'fbd' || request.language === 'sfc'
            ? request.language
            : 'st';
          const made = await usePrograms.getState().create(name, language);
          if (made === null) {
            return { created: false, message: usePrograms.getState().error ?? `Program ${name} could not be created.` };
          }
          if (!request.placement) void refreshFolders();
          request.placement?.saved('program:' + made);
          host.openEditor(EDITOR, made);
          return { created: true };
        }

        if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) {
          return { created: false, message: 'Start with a letter and use up to 64 letters, digits or underscores.' };
        }
        const declaration = request.type === 'gvl' || request.type === 'interface' ? request.type : null;
        const language: LibraryLanguage = declaration ? 'st' : request.language === 'ld' || request.language === 'fbd' || request.language === 'sfc' ? request.language : 'st';
        const library = useLibrary.getState();
        const listed = library.names?.find((candidate) => sameName(candidate, name));
        if (listed !== undefined || library.docs[name]) {
          return { created: false, message: `The Logic library already has a source named '${listed ?? name}'.` };
        }
        library.openNew(name, language);
        library.edit(name, language === 'st'
          ? libraryDeclarationTemplate(name, declaration ?? (request.type === 'function' ? 'function' : 'function-block'))
          : graphicalLibraryDeclarationTemplate(name, request.type === 'function' ? 'function' : 'function-block', language));
        const saved = await useLibrary.getState().save(name);
        if (!saved) {
          const draft = useLibrary.getState().docs[name];
          const refusal = draft?.refusal?.refusal.error ?? draft?.checkRefusal?.error;
          return { created: false, message: refusal ?? `The Logic library source '${name}' could not be saved.` };
        }
        if (!request.placement) void refreshFolders();
        request.placement?.saved('library:' + name);
        host.openEditor(LIBRARY_EDITOR, name);
        return { created: true };
      },
    })
  );

  stops.push(
    host.register.treeSection({
      id: 'logic-runtimes',
      view: 'devices',
      order: 22,
      mount: (container) => draw(container, <RuntimesTree openEditor={(id) => host.openEditor(RUNTIME_EDITOR, id)} />),
    })
  );

  stops.push(
    host.register.treeSection({
      id: 'logic-library',
      view: 'pous',
      // After Programs (20), before the data module's Data (30).
      order: 25,
      organized: true,
      mount: (container) => draw(container, <LibraryTree openEditor={(name) => host.openEditor(LIBRARY_EDITOR, name)} />),
    })
  );

  stops.push(
    host.register.editor({
      kind: EXPLORER,
      title: () => 'Variable Explorer',
      mount: (container, { project }) => draw(container, <VariableExplorer key={project.id} project={project.id} />),
    })
  );

  stops.push(
    host.register.editor({
      kind: MANAGER,
      versionFiles: () => ['logic/packages.json', 'logic/folders.json'],
      title: () => 'Library Manager',
      mount: (container, { project, target }) => draw(container,
        <LibraryManager project={project.id} folder={target?.startsWith('export/') ? target.slice(7) : undefined} />),
    })
  );

  stops.push(
    host.register.editor({
      kind: REFERENCES_EDITOR,
      title: (name) => ['References', name ?? ''],
      mount: (container, { project, target }) =>
        draw(container, <PouReferences project={project.id} name={target ?? ''} />),
    })
  );

  stops.push(
    host.register.editor({
      kind: EDITOR,
      versionFiles: (name) => ['logic/programs/' + name + '.st', 'logic/programs/' + name + '.xml', 'logic/programs.json'],
      compareXml,
      live: true,
      title: (name) => ['Programs', name ?? ''],
      mount: (container, { target }) =>
        draw(container, <ProgramEditor name={target ?? ''} onRemoved={(name) => host.closeEditor(EDITOR, name)} />),
    })
  );

  stops.push(
    host.register.editor({
      kind: LIBRARY_EDITOR,
      versionFiles: (name) => ['logic/library/' + name + '.st', 'logic/library/' + name + '.xml'],
      title: (name) => ['Library', name ?? ''],
      mount: (container, { target }) =>
        draw(container, <LibraryEditor name={target ?? ''} onClose={(name) => host.closeEditor(LIBRARY_EDITOR, name)} />),
    })
  );

  stops.push(
    host.register.editor({
      kind: RUNTIME_EDITOR,
      versionFiles: () => ['runtimes.json', 'logic/tasks.json'],
      title: (id) => ['Runtimes', id ?? ''],
      mount: (container, { target }) =>
        draw(container, <RuntimeEditor id={target ?? ''} onClose={(id) => host.closeEditor(RUNTIME_EDITOR, id)} />),
    })
  );

  return () => {
    for (const stop of stops.reverse()) stop();
    usePrograms.getState().reset();
    useRuntimes.getState().reset();
    useLibrary.getState().reset();
  };
}

const logic: WorkbenchModule = { id: MODULE_ID, activate };
export default logic;
