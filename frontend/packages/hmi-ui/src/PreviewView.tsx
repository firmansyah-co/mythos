import { useEffect } from 'react';
import { LogOut } from 'lucide-react';
import { formatClock } from '@mythos/workbench-sdk/quality';
import { goOnline, useTelemetry, useWorkbench } from './bridge';
import { FaceplatePopups } from './FaceplatePopup';
import { IncompleteAlert, ScaledCanvas, ScopeAlerts, STREAM_WORDS, useFitScale } from './RuntimeStage';
import { useRuntimeScope } from './scope';
import { isScreenDirty, RELEASE_WORDS, releaseState, useScreens } from './screens';

/**
 * The open project's draft screens as the operator runtime draws them, for the engineer to check
 * before a release.
 *
 * It uses the runtime's drawing and its words for the link and the controller, and values are
 * live. Nothing acts: no field offers a write, whatever its tag, because the runtime's write
 * path is not here. The draft includes edits not saved yet. A banner across the top says that
 * this is a preview of the draft that cannot actuate, whether the screen shown has unsaved
 * changes, and how its saved draft compares with what operators have.
 */
export function PreviewView({ screenId }: { screenId: string | null }) {
  const project = useWorkbench((state) => state.project);
  const startPreview = useWorkbench((state) => state.startPreview);
  const exitPreview = useWorkbench((state) => state.exitPreview);
  const draftsOf = useScreens((state) => state.projectId);
  const phase = useScreens((state) => state.phase);
  const loadError = useScreens((state) => state.loadError);
  const screens = useScreens((state) => state.screens);
  const released = useScreens((state) => state.released);
  const scope = useRuntimeScope();
  const stream = useTelemetry((state) => state.stream);
  const lastBatchAtMs = useTelemetry((state) => state.lastBatchAtMs);

  // Values are read as the runtime reads them: online while the controller runs this project.
  const running = scope.kind === 'active';
  useEffect(() => {
    if (running) goOnline();
  }, [running]);

  // Escape goes back to the editor, as Exit preview does.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) exitPreview();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [exitPreview]);

  const ours = project !== null && draftsOf === project.id;
  const shown = ours ? screens : [];
  const screen = shown.find((doc) => doc.id === screenId) ?? shown[0];
  const [stage, scale] = useFitScale(screen?.canvas.width, screen?.canvas.height);

  if (!project) return null;

  const words = STREAM_WORDS[stream];
  const release = screen ? RELEASE_WORDS[releaseState(screen, released)] : null;

  return (
    <div className="rt rt--preview" data-testid="preview-view">
      <header className="rt__bar">
        <img className="rt__logo" src="/favicon.svg" alt="" />
        <span className="rt__project">{project.name}</span>
        <span className="rt__mode rt__mode--preview">PREVIEW</span>
        <span className={`badge badge--${words.tone}`} data-testid="runtime-stream">
          {words.label}
        </span>
        <span className="rt__updated mono" data-testid="runtime-updated">
          {stream === 'OPEN' && lastBatchAtMs !== null ? `updated ${formatClock(lastBatchAtMs)}` : ''}
        </span>
        <button type="button" className="rt__exit" title="Back to the screen editor (Escape)" onClick={exitPreview}>
          <LogOut size={14} aria-hidden /> Exit preview
        </button>
      </header>

      <div className="rt__alert rt__alert--preview" role="note" data-testid="preview-banner">
        <span>
          PREVIEW OF THE DRAFT — NON-ACTUATING. Nothing here is released, and no value can be
          written from it. Operators see the released screens.
        </span>
        {screen && isScreenDirty(screen) && (
          <span className="badge badge--warn" data-testid="preview-unsaved">
            UNSAVED CHANGES
          </span>
        )}
        {release && (
          <span className={`badge badge--${release.tone}`} data-testid="preview-release-state">
            {release.label}
          </span>
        )}
      </div>

      {shown.length > 1 && (
        <nav className="rt__screens" aria-label="Screens">
          {shown.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              aria-current={candidate.id === screen?.id}
              className={`rt__screen${candidate.id === screen?.id ? ' is-active' : ''}`}
              onClick={() => startPreview(candidate.id)}
            >
              {candidate.name}
            </button>
          ))}
        </nav>
      )}

      <ScopeAlerts />
      <IncompleteAlert canvas={screen?.canvas} />

      <FaceplatePopups>
        <main className="rt__stage" ref={stage}>
          {phase === 'unreadable' ? (
            <div className="rt__message rt__message--bad" role="alert" data-testid="preview-unreadable">
              <h2>The draft screens could not be read</h2>
              <p>{loadError}</p>
            </div>
          ) : phase !== 'ready' || !ours ? (
            <div className="rt__message">Reading the draft screens…</div>
          ) : !screen ? (
            <div className="rt__message" data-testid="preview-no-screens">
              <h2>This project has no screens</h2>
              <p>Add a screen in the project tree, then preview it.</p>
            </div>
          ) : (
            <ScaledCanvas screenId={screen.id} canvas={screen.canvas} scale={scale} />
          )}
        </main>
      </FaceplatePopups>
    </div>
  );
}
