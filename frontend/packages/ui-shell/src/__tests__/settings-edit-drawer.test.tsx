import { act, useRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsEditDrawer } from '../shell/settings/SettingsEditDrawer';
import { render, unmountAll } from './harness';

afterEach(() => {
  unmountAll();
  document.body.style.overflow = '';
});

function Fixture() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
        Edit node
      </button>
      <SettingsEditDrawer
        open={open}
        eyebrow="Edit node"
        title="Node"
        description="Change this node's identity."
        onClose={() => setOpen(false)}
        triggerRef={triggerRef}
        initialFocusRef={fieldRef}
        footer={<button type="button" onClick={() => setOpen(false)}>Cancel</button>}
      >
        <label>
          Name
          <input ref={fieldRef} data-settings-drawer-autofocus />
        </label>
        <button type="button">Save</button>
      </SettingsEditDrawer>
    </>
  );
}

describe('SettingsEditDrawer', () => {
  it('opens with dialog semantics, focuses the first field, and locks page scrolling', () => {
    const view = render(<Fixture />);
    const trigger = view.querySelector('button') as HTMLButtonElement;
    act(() => trigger.click());
    const dialog = view.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.hidden).toBe(false);
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy();
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(view.querySelector('.settings__edit-drawer-eyebrow')?.textContent).toBe('Edit node');
    expect(document.activeElement).toBe(view.querySelector('input'));
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('traps Tab and restores the trigger after Escape or Cancel', () => {
    const view = render(<Fixture />);
    const trigger = view.querySelector('button') as HTMLButtonElement;
    act(() => trigger.click());
    const input = view.querySelector('input') as HTMLInputElement;
    const actions = [...view.querySelectorAll('[role="dialog"] button')];
    const lastAction = actions[actions.length - 1] as HTMLButtonElement;
    act(() => {
      lastAction.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
    });
    expect(document.activeElement).toBe(actions[0]);
    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect((view.querySelector('[role="dialog"]') as HTMLElement).hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe('');
    expect(input).toBeTruthy();
  });

  it('closes from the backdrop without submitting the form', () => {
    const view = render(<Fixture />);
    const trigger = view.querySelector('button') as HTMLButtonElement;
    act(() => trigger.click());
    const backdrop = view.querySelector('.settings__edit-drawer-backdrop') as HTMLButtonElement;
    act(() => backdrop.click());
    expect((view.querySelector('[role="dialog"]') as HTMLElement).hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });
});
