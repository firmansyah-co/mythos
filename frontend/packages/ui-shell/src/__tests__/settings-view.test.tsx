import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSession } from '../data/session';
import { SettingsView } from '../shell/SettingsView';
import { render, resetStores, unmountAll } from './harness';

const signedIn = () =>
  useSession.setState({
    phase: 'signed-in',
    user: { username: 'admin', display_name: 'Admin', role: 'admin', via: 'session' },
  });

beforeEach(() => {
  resetStores();
  signedIn();
  // Navigation tests do not exercise section requests. Keep them pending so
  // an asynchronous account request cannot update React after an assertion.
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('Settings navigation', () => {
  it('groups settings into a clear navigation spine', () => {
    const view = render(<SettingsView />);
    expect(view.querySelectorAll('.settings__nav-group')).toHaveLength(5);
    expect(view.textContent).toContain('General');
    expect(view.textContent).toContain('Connectivity');
    expect(view.textContent).toContain('Deployment');
    expect(view.textContent).toContain('Runtime');
    expect(view.textContent).toContain('System');
    expect(view.querySelector('.settings__summary-label')?.textContent).toBe('Account');
  });

  it('opens the responsive navigation drawer and Escape closes it', () => {
    const view = render(<SettingsView />);
    const menu = view.querySelector('.settings__menu-button');
    expect(menu).not.toBeNull();
    const menuButton = menu as HTMLButtonElement;
    act(() => menuButton.click());
    expect(view.querySelector('.settings__side')?.classList.contains('is-open')).toBe(true);
    expect(view.querySelector('.settings__close-nav')).toBe(document.activeElement);
    expect(menuButton.getAttribute('aria-controls')).toBe('settings-navigation-drawer');
    expect(view.querySelector('.settings__backdrop')?.getAttribute('aria-hidden')).toBe('false');
    const lastNavigationAction = view.querySelector('.settings__side-actions button:last-child') as HTMLButtonElement;
    act(() => {
      lastNavigationAction.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
    });
    expect(document.activeElement).toBe(view.querySelector('.settings__close-nav'));
    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(view.querySelector('.settings__side')?.classList.contains('is-open')).toBe(false);
    expect(menuButton).toBe(document.activeElement);
    expect(view.querySelector('.settings__backdrop')?.getAttribute('aria-hidden')).toBe('true');
  });
});
