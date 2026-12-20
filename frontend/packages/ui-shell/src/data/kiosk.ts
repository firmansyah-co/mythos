// The operator runtime as a kiosk (SYS-REQ-085, HIG §8).
//
// A module's view registered with `kiosk: true` is an operator runtime. Shown, it asks the
// browser for the full screen. On a controller with accounts the session is locked to it: the
// controller holds the session to operator actions (`POST /api/v1/auth/lock`), so a second tab,
// a reload or an address typed by hand finds a session that cannot engineer. Leaving takes
// signing in as an engineer or an administrator. The workbench then runs as that account, and
// the locked session is over.
//
// The browser always lets its user leave the full screen (Escape). That leaves the runtime shown
// and the session locked, and the runtime offers the full screen again.

import { create } from 'zustand';
import { useSession } from './session';
import { useWorkbench } from './workbench';

/** How long after a lock the controller did not make it is asked for again. */
export const LOCK_RETRY_MS = 5_000;

interface KioskState {
  /** This tab showed an operator runtime and has not left it since. */
  engaged: boolean;
  /** Leaving was asked for: the sign-in that leaves is shown. */
  asking: boolean;
  /** Why the controller has not locked the session, while it has not. */
  lockError: string | null;
  /** The operator runtime shown last, to go back to from the locked screen. */
  last: { id: string; target?: string } | null;
}

const idle: KioskState = { engaged: false, asking: false, lockError: null, last: null };

export const useKiosk = create<KioskState>(() => idle);

let retry: ReturnType<typeof setTimeout> | null = null;

/** Where the focus was when leaving was asked for: it goes back there when the runtime stays. */
let focusWhenAsked: HTMLElement | null = null;

export function focusBeforeAsking(): HTMLElement | null {
  return focusWhenAsked;
}

function stopRetrying() {
  if (retry !== null) clearTimeout(retry);
  retry = null;
}

/** Forget the kiosk: nothing is asked for again. For a session that ended, and for tests. */
export function resetKiosk(): void {
  stopRetrying();
  focusWhenAsked = null;
  useKiosk.setState(idle);
}

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/**
 * Whether the workbench is held to the operator runtime: this tab is in one on a controller with
 * accounts, or the controller says the session is locked (another tab locked it).
 */
export function isHeld(kiosk: Pick<KioskState, 'engaged'>, session: ReturnType<typeof useSession.getState>): boolean {
  if (session.phase !== 'signed-in') return false;
  return kiosk.engaged || session.user?.locked === true;
}

/** `isHeld`, as a component reads it. */
export function useHeld(): boolean {
  const engaged = useKiosk((state) => state.engaged);
  const phase = useSession((state) => state.phase);
  const locked = useSession((state) => state.user?.locked === true);
  return phase === 'signed-in' && (engaged || locked);
}

function requestFullscreen() {
  const root = document.documentElement;
  if (document.fullscreenElement || typeof root.requestFullscreen !== 'function') return;
  try {
    // Refused without a user's gesture (the page was reloaded) or by the browser's settings:
    // the runtime then offers the full screen itself.
    void Promise.resolve(root.requestFullscreen()).catch(() => undefined);
  } catch {
    // An older browser throws instead of rejecting; the runtime offers it the same way.
  }
}

function leaveFullscreen() {
  if (!document.fullscreenElement || typeof document.exitFullscreen !== 'function') return;
  try {
    void Promise.resolve(document.exitFullscreen()).catch(() => undefined);
  } catch {
    // Nothing more can be done: the browser keeps the full screen until its user leaves it.
  }
}

async function lockNow(): Promise<void> {
  stopRetrying();
  const session = useSession.getState();
  if (!useKiosk.getState().engaged || session.phase !== 'signed-in' || session.user?.locked) return;
  try {
    await session.lock();
    useKiosk.setState({ lockError: null });
  } catch (cause) {
    // Still in the runtime: ask again. The runtime stays shown meanwhile, and leaving it still
    // takes an engineer's sign-in, but the controller would still take this session's own role.
    if (!useKiosk.getState().engaged) return;
    useKiosk.setState({ lockError: message(cause) });
    retry = setTimeout(() => void lockNow(), LOCK_RETRY_MS);
  }
}

/** A kiosk view was shown (or moved to another `target`). */
export function enterKiosk(view: { id: string; target?: string }): void {
  const first = !useKiosk.getState().engaged;
  useKiosk.setState({ engaged: true, last: view });
  if (first) requestFullscreen();
  void lockNow();
}

function leave() {
  stopRetrying();
  useKiosk.setState({ engaged: false, asking: false, lockError: null });
  leaveFullscreen();
  useWorkbench.getState().exitModuleView();
}

/** Go back from the full-window view: at once, or once an engineer or an administrator signs in. */
export function leaveView(): void {
  if (useWorkbench.getState().view !== 'module') return;
  if (!isHeld(useKiosk.getState(), useSession.getState())) {
    leave();
    return;
  }
  focusWhenAsked = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  useKiosk.setState({ asking: true });
}

/** The sign-in that leaves was cancelled: the runtime stays. */
export function stayInView(): void {
  useKiosk.setState({ asking: false });
}

/**
 * Sign in as an engineer or an administrator, and leave the operator runtime. Throws why not
 * (a wrong password, an account below engineer, too many attempts): the runtime then stays, and
 * so does the locked session.
 */
export async function signInToLeave(username: string, password: string): Promise<void> {
  await useSession.getState().signIn(username, password, 'engineer');
  leave();
}

// A session that ends takes the kiosk with it: whoever signs in next starts from their own rights.
useSession.subscribe((state, previous) => {
  if (previous.phase === 'signed-in' && state.phase !== 'signed-in') resetKiosk();
});
