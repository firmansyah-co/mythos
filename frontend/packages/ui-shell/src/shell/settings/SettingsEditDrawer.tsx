import { X } from 'lucide-react';
import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';

const FOCUSABLE = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export interface SettingsEditDrawerProps {
  open: boolean;
  eyebrow?: string;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  triggerRef?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  testId?: string;
}

/** Contextual Settings editor that keeps the page visible and draft state mounted. */
export function SettingsEditDrawer({
  open,
  eyebrow = 'Edit settings',
  title,
  description,
  onClose,
  children,
  footer,
  triggerRef,
  initialFocusRef,
  testId = 'settings-edit-drawer',
}: SettingsEditDrawerProps) {
  const drawerRef = useRef<HTMLElement>(null);
  const wasOpenRef = useRef(false);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const drawer = drawerRef.current;
    if (!drawer) return undefined;
    (drawer as HTMLElement & { inert?: boolean }).inert = !open;
    if (open && !wasOpenRef.current) {
      restoreFocusRef.current = triggerRef?.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      const preferred = initialFocusRef?.current;
      const firstField = drawer.querySelector<HTMLElement>('[data-settings-drawer-autofocus]');
      const firstInput = drawer.querySelector<HTMLElement>(
        'input:not([disabled]), select:not([disabled]), textarea:not([disabled])'
      );
      (preferred ?? firstField ?? firstInput ?? drawer.querySelector<HTMLElement>(FOCUSABLE))?.focus();
    } else if (!open && wasOpenRef.current) {
      (triggerRef?.current ?? restoreFocusRef.current)?.focus();
    }
    wasOpenRef.current = open;
    if (!open) return undefined;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(drawer.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => element.getAttribute('aria-hidden') !== 'true' && !element.closest('[hidden]')
      );
      if (focusable.length === 0) {
        event.preventDefault();
        drawer.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [initialFocusRef, onClose, open, triggerRef]);

  const closeFromBackdrop = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  return (
    <div className={`settings__edit-drawer-layer${open ? ' is-open' : ''}`} data-testid={`${testId}-layer`}>
      <button
        type="button"
        className="settings__edit-drawer-backdrop"
        aria-label="Close editor"
        tabIndex={open ? 0 : -1}
        hidden={!open}
        onClick={closeFromBackdrop}
      />
      <aside
        ref={drawerRef}
        className="settings__edit-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        aria-hidden={!open}
        hidden={!open}
        tabIndex={-1}
        data-testid={testId}
      >
        <header className="settings__edit-drawer-header">
          <div>
            <p className="settings__edit-drawer-eyebrow">{eyebrow}</p>
            <h2 id={titleId}>{title}</h2>
            {description && <p id={descriptionId}>{description}</p>}
          </div>
          <button
            type="button"
            className="icon-btn settings__edit-drawer-close"
            aria-label="Close editor"
            data-settings-drawer-close
            onClick={onClose}
          >
            <X size={17} aria-hidden />
          </button>
        </header>
        <div className="settings__edit-drawer-body">{children}</div>
        {footer && <footer className="settings__edit-drawer-footer">{footer}</footer>}
      </aside>
    </div>
  );
}
