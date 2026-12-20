import { useEffect, useRef, useState } from 'react';
import { Lock, LogOut, Maximize } from 'lucide-react';
import { formatClock } from '@mythos/workbench-sdk/quality';
import { screenToShow, useRuntime } from './runtime';
import { useRuntimeScope } from './scope';
import { goOnline, host, onStreamEvent, useTelemetry } from './bridge';
import { useWorkbench } from './bridge';
import { FaceplatePopups } from './FaceplatePopup';
import { RuntimeWrites } from './RuntimeWrites';
import { IncompleteAlert, ScaledCanvas, ScopeAlerts, STREAM_WORDS, useFitScale } from './RuntimeStage';

/**
 * Whether the page fills the screen now, as the browser says after every change
 * (`fullscreenchange`), and whether this browser can be asked to.
 */
function useFullscreen(): { full: boolean; possible: boolean } {
  const [full, setFull] = useState(() => document.fullscreenElement != null);
  useEffect(() => {
    const changed = () => setFull(document.fullscreenElement != null);
    changed();
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  const possible =
    document.fullscreenEnabled === true && typeof document.documentElement.requestFullscreen === 'function';
  return { full, possible };
}

function askForFullscreen() {
  try {
    // A refusal leaves the page as it is, and this button where it is.
    void Promise.resolve(document.documentElement.requestFullscreen()).catch(() => undefined);
  } catch {
    // An older browser throws instead of rejecting.
  }
}

/**
 * The operator runtime: the released screens of the open project, full window.
 *
 * It shows what was released and nothing else. Whatever stands between the operator and a
 * current value is stated across the top: the link is down, the controller is running another
 * project, the controller cannot be reached, or part of the screen cannot be drawn.
 *
 * It is a kiosk (SYS-REQ-085). The workbench asks for the full screen when it opens; the browser
 * always lets its user leave the full screen, and the runtime then offers it again. Leaving the
 * runtime itself goes through the workbench, which asks for an engineer's or an administrator's
 * sign-in on a controller with accounts.
 */
export function RuntimeView() {
  const project = useWorkbench((state) => state.project);
  const wanted = useWorkbench((state) => state.runtimeScreenId);
  const startRuntime = useWorkbench((state) => state.startRuntime);
  const exitRuntime = useWorkbench((state) => state.exitRuntime);
  const releasedProjectId = useRuntime((state) => state.projectId);
  const phase = useRuntime((state) => state.phase);
  const loadError = useRuntime((state) => state.loadError);
  const screens = useRuntime((state) => state.screens);
  const load = useRuntime((state) => state.load);
  const scope = useRuntimeScope();
  const stream = useTelemetry((state) => state.stream);
  const lastBatchAtMs = useTelemetry((state) => state.lastBatchAtMs);
  const fullscreen = useFullscreen();
  // Only a controller with accounts asks who leaves.
  const asksToLeave = host().user() !== null;

  const projectId = project?.id ?? null;
  const running = scope.kind === 'active';

  // Read the released screens when the runtime opens.
  useEffect(() => {
    if (projectId !== null) void load(projectId);
  }, [projectId, load]);

  // A running project is read online. Nothing is gained by an operator view that is offline.
  useEffect(() => {
    if (running) goOnline();
  }, [running]);

  // Take up a new release as soon as the controller announces it.
  useEffect(() => {
    if (projectId === null) return;
    return onStreamEvent('SCREENS_RELEASED', (data) => {
      const announced = (data as { project_id?: unknown } | null)?.project_id;
      if (announced === projectId) void load(projectId);
    });
  }, [projectId, load]);

  // An announcement made while the stream was down was missed, so read again on reconnect.
  const wasOpen = useRef(stream === 'OPEN');
  useEffect(() => {
    if (stream === 'OPEN' && !wasOpen.current && projectId !== null) void load(projectId);
    wasOpen.current = stream === 'OPEN';
  }, [stream, projectId, load]);

  const screen = releasedProjectId === projectId ? screenToShow(screens, wanted) : undefined;
  const [stage, scale] = useFitScale(screen?.canvas.width, screen?.canvas.height);

  if (!project) return null;

  const words = STREAM_WORDS[stream];

  return (
    <div className="rt" data-testid="runtime-view">
      <header className="rt__bar">
        <img className="rt__logo" src="/favicon.svg" alt="" />
        <span className="rt__project">{project.name}</span>
        <span className="rt__mode">RUNTIME</span>
        <span className={`badge badge--${words.tone}`} data-testid="runtime-stream">
          {words.label}
        </span>
        <span className="rt__updated mono" data-testid="runtime-updated">
          {stream === 'OPEN' && lastBatchAtMs !== null ? `updated ${formatClock(lastBatchAtMs)}` : ''}
        </span>
        {fullscreen.possible && !fullscreen.full && (
          <button
            type="button"
            className="rt__exit"
            onClick={askForFullscreen}
            title="Fill the screen with the runtime again. The browser leaves the full screen with Escape."
            data-testid="runtime-fullscreen"
          >
            <Maximize size={14} aria-hidden /> Full screen
          </button>
        )}
        <button
          type="button"
          className="rt__exit"
          onClick={exitRuntime}
          title={
            asksToLeave
              ? "Back to the workbench. It takes an engineer's or an administrator's sign-in."
              : 'Back to the workbench'
          }
          data-testid="runtime-exit"
        >
          {asksToLeave ? <Lock size={14} aria-hidden /> : <LogOut size={14} aria-hidden />} Exit runtime
        </button>
      </header>

      {screens.length > 1 && (
        <nav className="rt__screens" aria-label="Screens">
          {screens.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              aria-current={candidate.id === screen?.id}
              className={`rt__screen${candidate.id === screen?.id ? ' is-active' : ''}`}
              onClick={() => startRuntime(candidate.id)}
            >
              {candidate.name}
            </button>
          ))}
        </nav>
      )}

      <ScopeAlerts />
      <IncompleteAlert canvas={screen?.canvas} />

      <RuntimeWrites projectId={project.id} screen={screen}>
        <FaceplatePopups>
          <main className="rt__stage" ref={stage}>
            {phase === 'unreadable' ? (
              <div className="rt__message rt__message--bad" role="alert" data-testid="runtime-unreadable">
                <h2>The released screens could not be read</h2>
                <p>{loadError}</p>
              </div>
            ) : phase !== 'ready' ? (
              <div className="rt__message">Reading the released screens…</div>
            ) : !screen ? (
              <div className="rt__message" data-testid="runtime-nothing-released">
                <h2>No screens have been released for this project</h2>
                <p>Screens appear here after an engineer releases them.</p>
              </div>
            ) : (
              <ScaledCanvas screenId={screen.id} canvas={screen.canvas} scale={scale} />
            )}
          </main>
        </FaceplatePopups>
      </RuntimeWrites>
    </div>
  );
}
