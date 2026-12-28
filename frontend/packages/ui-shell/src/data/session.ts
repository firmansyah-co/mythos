// Who is using the workbench.
//
// The controller has accounts with roles (viewer < operator < engineer < admin). A browser signs
// in and gets a session cookie that the browser sends with every request, the telemetry stream
// included. The workbench shows nothing of the controller until the controller says who the
// user is; when a request is answered 401 the session has ended and the sign-in page returns.

import { create } from 'zustand';
import { advanceAuthEpoch, api, ApiError, refusalText, whenUnauthorized, type Identity, type Role } from '../api/client';

export type SessionPhase =
  /** Asking the controller. */
  | 'loading'
  /** The controller could not be asked; `error` says why. */
  | 'unreachable'
  /** No account exists yet: the first administrator is to be created with the setup code. */
  | 'setup'
  | 'signed-out'
  | 'signed-in'
  /** The server has no accounts at all (a development build without them). */
  | 'open';

interface SessionState {
  phase: SessionPhase;
  user: Identity | null;
  error: string | null;
  /** Why the user was signed out, when it was not their own doing. */
  notice: string | null;
  refresh: () => Promise<void>;
  /**
   * Sign in, replacing the session the browser had. With `atLeast`, a lower account is refused
   * (it throws), and the session the browser had stays as it was.
   */
  signIn: (username: string, password: string, atLeast?: Role) => Promise<void>;
  /** Lock this session to the operator runtime (`data/kiosk`). Throws when the controller did not. */
  lock: () => Promise<void>;
  setUp: (code: string, username: string, displayName: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  /** The controller answered 401: the session is over. */
  expired: (requestEpoch?: number) => void;
}

export const useSession = create<SessionState>((set, get) => ({
  phase: 'loading',
  user: null,
  error: null,
  notice: null,

  refresh: async () => {
    const epoch = currentAuthEpoch;
    try {
      const status = await api.authStatus();
      if (epoch !== currentAuthEpoch) return;
      if (!status.auth) set({ phase: 'open', user: null, error: null });
      else if (status.setup_required) set({ phase: 'setup', user: null, error: null });
      else if (status.user) set({ phase: 'signed-in', user: status.user, error: null });
      else set({ phase: 'signed-out', user: null, error: null });
    } catch (cause) {
      if (epoch !== currentAuthEpoch) return;
      set({ phase: 'unreachable', user: null, error: refusalText(cause) });
    }
  },

  signIn: async (username, password, atLeast) => {
    beginAuthTransition();
    const user = await api.signIn(username, password, atLeast);
    set({ phase: 'signed-in', user, error: null, notice: null });
  },

  lock: async () => {
    const before = get().user;
    const user = await api.lockSession();
    // Someone who signed in meanwhile has a session of their own, which this lock was not.
    if (get().phase === 'signed-in' && get().user === before) set({ user });
  },

  setUp: async (code, username, displayName, password) => {
    beginAuthTransition();
    const user = await api.setUp(code, username, displayName, password);
    set({ phase: 'signed-in', user, error: null, notice: null });
  },

  signOut: async () => {
    beginAuthTransition();
    try {
      await api.signOut();
    } catch (cause) {
      // Signing out locally still happens; the cookie expires on its own.
      if (!(cause instanceof ApiError)) throw cause;
    }
    set({ phase: 'signed-out', user: null, notice: null });
  },

  expired: (requestEpoch) => {
    if (requestEpoch !== undefined && requestEpoch !== currentAuthEpoch) return;
    if (get().phase !== 'signed-in') return;
    beginAuthTransition();
    set({
      phase: 'signed-out',
      user: null,
      notice: 'Your session has ended. Sign in again to continue.',
    });
  },
}));

let currentAuthEpoch = 0;
function beginAuthTransition(): void {
  currentAuthEpoch = advanceAuthEpoch();
}

whenUnauthorized((requestEpoch) => useSession.getState().expired(requestEpoch));
