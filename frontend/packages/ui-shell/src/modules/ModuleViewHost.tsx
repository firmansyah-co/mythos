import { useEffect } from 'react';
import { enterKiosk, leaveView, useHeld, useKiosk } from '../data/kiosk';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { AlarmBanner } from '../shell/AlarmBanner';
import { LeaveRuntimeDialog, LockedScreen } from '../shell/LeaveRuntime';
import { ModuleMount } from './ModuleMount';
import { moduleView, useModuleUi } from './registry';

/**
 * A module's full-window view (an operator runtime), or why it cannot be shown. An operator
 * runtime (`kiosk`) takes the full screen and holds the session to it (`data/kiosk`); a session
 * held to it sees no other view.
 */
export function ModuleViewHost() {
  const shown = useWorkbench((state) => state.moduleView);
  const project = useWorkbench((state) => state.project);
  const entry = useModuleUi((state) => (shown ? moduleView(state, shown.id) : undefined));
  const phase = useModuleUi((state) => state.phase);
  const held = useHeld();
  const lockError = useKiosk((state) => state.lockError);
  const role = useSession((state) => state.user?.role);

  const kiosk = entry?.item.kiosk === true;
  const shownId = shown?.id;
  const shownTarget = shown?.target;
  useEffect(() => {
    if (kiosk && shownId !== undefined) enterKiosk({ id: shownId, target: shownTarget });
  }, [kiosk, shownId, shownTarget]);

  if (!shown || !project || !entry) {
    return (
      <main className="module-view module-view--missing" data-testid="module-view-missing">
        <p className="muted">
          {shown && phase === 'ready'
            ? `No enabled module provides the view “${shown.id}”.`
            : 'The modules are loading.'}
        </p>
        <button type="button" className="btn" onClick={leaveView}>
          Back to the project
        </button>
        <LeaveRuntimeDialog />
      </main>
    );
  }
  if (held && !kiosk) return <LockedScreen />;
  return (
    <div className="module-view">
      <AlarmBanner />
      {kiosk && lockError !== null && (
        <div className="notice notice--warn module-view__unlocked" role="status" data-testid="kiosk-not-locked">
          The controller has not locked this session to the runtime, so it still acts as {role ?? 'its account'}:{' '}
          {lockError}. Asking again.
        </div>
      )}
      <ModuleMount
        mount={entry.item.mount}
        context={{ project: { id: project.id, name: project.name }, target: shown.target }}
        deps={[project.id, shown.id, shown.target]}
        className="module-view__content"
        testId={`module-view-${shown.id}`}
      />
      <LeaveRuntimeDialog />
    </div>
  );
}
