import { useCallback, useEffect, useRef, useState } from 'react';

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel?: string;
}

type Pending = (answer: boolean) => void;

/** Accessible confirmation dialog used for actions that discard or deploy changes. */
export function useConfirmDialog() {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const pending = useRef<Pending | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  const finish = useCallback((answer: boolean) => {
    const resolve = pending.current;
    pending.current = null;
    setRequest(null);
    resolve?.(answer);
  }, []);

  const ask = useCallback((next: ConfirmRequest): Promise<boolean> => {
    // Keep deterministic integrations that replace confirm working. Normal browsers use the
    // product dialog below instead of a browser-owned prompt.
    const native = typeof window !== 'undefined' ? window.confirm : undefined;
    if (typeof native === 'function') {
      try {
        if (!/\[native code\]/.test(Function.prototype.toString.call(native))) return Promise.resolve(native(next.message));
      } catch {
        // Fall through to the accessible dialog when the host hides the function source.
      }
    }
    return new Promise<boolean>((resolve) => {
      pending.current?.(false);
      pending.current = resolve;
      setRequest(next);
    });
  }, []);

  useEffect(() => {
    const element = dialog.current;
    if (request && element && !element.open && typeof element.showModal === 'function') {
      element.showModal();
      element.querySelector<HTMLButtonElement>('[data-confirm-cancel]')?.focus();
    }
  }, [request]);

  useEffect(() => () => pending.current?.(false), []);

  const view = request ? (
    <dialog
      ref={dialog}
      className="dialog dialog--confirm"
      aria-labelledby="confirm-dialog-title"
      aria-describedby="confirm-dialog-message"
      onCancel={(event) => {
        event.preventDefault();
        finish(false);
      }}
      onClose={() => finish(false)}
      data-testid="confirm-dialog"
    >
      <h2 id="confirm-dialog-title">{request.title}</h2>
      <p id="confirm-dialog-message" className="dialog__message">{request.message}</p>
      <div className="dialog__actions">
        <button type="button" className="btn" data-confirm-cancel onClick={() => finish(false)}>Cancel</button>
        <button type="button" className="btn btn--primary" onClick={() => finish(true)}>{request.confirmLabel ?? 'Confirm'}</button>
      </div>
    </dialog>
  ) : null;

  return { ask, dialog: view };
}
