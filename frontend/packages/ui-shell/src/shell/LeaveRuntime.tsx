import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { refusalText } from '../api/client';
import { focusBeforeAsking, signInToLeave, stayInView, useKiosk } from '../data/kiosk';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { Frame } from './SignIn';

/**
 * The sign-in that leaves the operator runtime (SYS-REQ-085): an engineer's or an
 * administrator's. A refusal says why and leaves everything as it was.
 */
function LeaveForm({ submitLabel, onCancel }: { submitLabel: string; onCancel?: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signInToLeave(username, password);
    } catch (cause) {
      setError(refusalText(cause));
      setPassword('');
      setBusy(false);
    }
  };

  return (
    <form className="form" onSubmit={submit} data-testid="leave-runtime-form">
      <label className="form__row">
        <span>Username</span>
        <input
          autoComplete="username"
          autoFocus
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          data-testid="leave-runtime-username"
        />
      </label>
      <label className="form__row">
        <span>Password</span>
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          data-testid="leave-runtime-password"
        />
      </label>
      {error && (
        <p className="form__error" role="alert" data-testid="leave-runtime-error">
          {error}
        </p>
      )}
      <div className="dialog__actions">
        {onCancel && (
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button
          type="submit"
          className="btn btn--primary"
          disabled={busy || !username || !password}
          data-testid="leave-runtime-submit"
        >
          {busy ? 'Signing in…' : submitLabel}
        </button>
      </div>
    </form>
  );
}

/** Asked for when someone leaves the operator runtime of a session held to it. */
export function LeaveRuntimeDialog() {
  const asking = useKiosk((state) => state.asking);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!asking) return;
    // Taken when leaving was asked for: by now the form's first field has the focus.
    const before = focusBeforeAsking();
    const element = dialog.current;
    if (element && !element.open && typeof element.showModal === 'function') element.showModal();
    // Cancelled or refused, the runtime is where it was, and so is the focus.
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, [asking]);

  if (!asking) return null;
  return (
    <dialog
      ref={dialog}
      className="dialog dialog--leave"
      aria-labelledby="leave-runtime-title"
      aria-describedby="leave-runtime-why"
      onCancel={(event) => {
        event.preventDefault();
        stayInView();
      }}
      data-testid="leave-runtime"
    >
      <h2 id="leave-runtime-title">Leave the runtime</h2>
      <p id="leave-runtime-why" className="dialog__message">
        Leaving the operator runtime takes an engineer&apos;s or an administrator&apos;s sign-in. The
        workbench then runs as that account.
      </p>
      <LeaveForm submitLabel="Sign in and leave" onCancel={stayInView} />
    </dialog>
  );
}

/**
 * What a session held to the operator runtime sees anywhere else: a second tab, an address typed
 * by hand, a view that is not the runtime. Nothing of the workbench is drawn.
 */
export function LockedScreen() {
  const last = useKiosk((state) => state.last);
  const project = useWorkbench((state) => state.project);
  const showModuleView = useWorkbench((state) => state.showModuleView);
  const signOut = useSession((state) => state.signOut);
  const user = useSession((state) => state.user);

  return (
    <Frame testId="locked-screen">
      <h2>This session is locked to the operator runtime</h2>
      <div className="notice" data-testid="locked-why">
        This browser&apos;s session{user ? ` is ${user.display_name || user.username}'s and` : ''} acts
        as an operator at most. An engineer or an administrator signs in here to use the workbench.
      </div>
      <LeaveForm submitLabel="Sign in" />
      <div className="portal__actions">
        {last && project && (
          <button
            type="button"
            className="btn"
            onClick={() => showModuleView(last.id, last.target)}
            data-testid="locked-back-to-runtime"
          >
            Back to the runtime
          </button>
        )}
        <button type="button" className="btn" onClick={() => void signOut()} data-testid="locked-sign-out">
          Sign out
        </button>
      </div>
    </Frame>
  );
}
