// The frame of a faceplate's popups (M4), its diagnostic popup and its alarm list: one native
// modal outside the scaled canvas (HIG §8.2).

import { useEffect, useId, useRef, type ReactNode } from 'react';

/**
 * A popup's frame: one native modal outside the scaled canvas, with focus on **Close** once open
 * and back on what opened it once closed (on the runtime's exit, when that is gone). Escape closes
 * it alone.
 */
export function PopupFrame({
  trigger,
  close,
  title,
  testId,
  closeTestId,
  state,
  children,
}: {
  trigger: HTMLElement;
  close: () => void;
  title: string;
  testId: string;
  closeTestId: string;
  state: string;
  children: ReactNode;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const closer = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    const fallback = trigger.closest('.rt')?.querySelector<HTMLElement>('.rt__exit');
    modal.showModal();
    closer.current?.focus();
    return () => {
      modal.close();
      (trigger.isConnected ? trigger : fallback)?.focus();
    };
  }, [trigger]);

  return (
    <dialog
      ref={dialog}
      className="dialog rt__faceplate-popup"
      aria-labelledby={titleId}
      data-testid={testId}
      data-state={state}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}
    >
      <h2 id={titleId}>{title}</h2>
      <div className="faceplate-popup__body">{children}</div>
      <div className="dialog__actions">
        <button ref={closer} type="button" className="btn" data-testid={closeTestId} onClick={close}>
          Close
        </button>
      </div>
    </dialog>
  );
}
