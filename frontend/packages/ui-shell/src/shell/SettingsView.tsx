import { ArrowLeft, ChevronRight, LogOut, Menu, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { hasRole } from '../api/client';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { SETTINGS_GROUPS, SETTINGS_SECTIONS } from './settings/sections';

/** Settings uses a grouped navigation spine and one focused content surface. */
export function SettingsView() {
  const user = useSession((state) => state.user);
  const signOut = useSession((state) => state.signOut);
  const current = useWorkbench((state) => state.settingsSection);
  const showSettings = useWorkbench((state) => state.showSettings);
  const closeSettings = useWorkbench((state) => state.closeSettings);
  const returnTo = useWorkbench((state) => state.settingsReturn);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLElement>(null);

  // Without accounts (a server built without them) everything is open.
  const sections = SETTINGS_SECTIONS.filter(
    (s) => s.minRole === null || !user || hasRole(user.role, s.minRole)
  );
  const section = sections.find((s) => s.id === current) ?? sections[0];
  const Body = section?.component;
  const deployment = section?.group === 'deployment';
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [section?.id]);

  useEffect(() => {
    if (!navigationOpen) return undefined;

    // Keep keyboard users in the same context as pointer users. The close
    // control is the first useful action after the drawer opens, and Escape
    // returns focus to the control that opened it.
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setNavigationOpen(false);
        menuButtonRef.current?.focus();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(
        drawerRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled])'
        ) ?? []
      ).filter((element) => element.getAttribute('aria-hidden') !== 'true');
      if (focusable.length === 0) return;
      const first = focusable.at(0);
      const last = focusable.at(-1);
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
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [navigationOpen]);

  const choose = (id: string) => {
    showSettings(id);
    setNavigationOpen(false);
    menuButtonRef.current?.focus();
  };

  const closeNavigation = () => {
    setNavigationOpen(false);
    menuButtonRef.current?.focus();
  };

  return (
    <div className="portal settings-view" data-testid="settings-view">
      <button
        type="button"
        className={`settings__backdrop${navigationOpen ? ' is-visible' : ''}`}
        aria-label="Close settings navigation"
        aria-hidden={!navigationOpen}
        tabIndex={navigationOpen ? 0 : -1}
        onClick={closeNavigation}
      />
      <aside
        ref={drawerRef}
        id="settings-navigation-drawer"
        className={`portal__side settings__side${navigationOpen ? ' is-open' : ''}`}
        aria-label="Settings navigation"
      >
        <div className="portal__brand settings__brand">
          <img src="/favicon.svg" alt="" />
          <div>
            <div className="portal__product">Settings</div>
            {user && <div className="portal__version">{user.display_name} · {user.role}</div>}
          </div>
          <button
            type="button"
            className="settings__close-nav icon-btn"
            aria-label="Close settings navigation"
            onClick={closeNavigation}
            ref={closeButtonRef}
          >
            <X size={16} aria-hidden />
          </button>
        </div>
        <nav className="portal__nav settings__nav" aria-label="Settings" id="settings-navigation">
          {SETTINGS_GROUPS.map((group) => {
            const items = sections.filter((item) => item.group === group.id);
            if (items.length === 0) return null;
            return (
              <div key={group.id} className="settings__nav-group">
                <div className="portal__nav-title">{group.label}</div>
                {items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`portal__nav-item settings__nav-item${item.id === section?.id ? ' is-active' : ''}`}
                      aria-current={item.id === section?.id}
                      onClick={() => choose(item.id)}
                    >
                      <Icon size={16} aria-hidden />
                      <span className="settings__nav-copy">
                        <strong>{item.label}</strong>
                        <small>{item.description}</small>
                      </span>
                      <ChevronRight className="settings__nav-arrow" size={14} aria-hidden />
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>
        <div className="settings__side-actions">
          {user && (
            <button type="button" className="portal__back" onClick={() => void signOut()}>
              <LogOut size={14} aria-hidden /> Sign out
            </button>
          )}
          <button type="button" className="portal__back" onClick={closeSettings}>
            <ArrowLeft size={14} aria-hidden /> Back to {returnTo === 'project' ? 'the project' : 'the start page'}
          </button>
        </div>
      </aside>
      <main ref={mainRef} className="portal__main settings__main">
        <header className="settings__topbar">
          <button
            type="button"
            className="btn settings__menu-button"
            aria-expanded={navigationOpen}
            aria-controls="settings-navigation-drawer"
            ref={menuButtonRef}
            onClick={() => setNavigationOpen(true)}
          >
            <Menu size={15} aria-hidden /> Settings menu
          </button>
          <div className="settings__breadcrumb" aria-label="Settings location">
            <span>Settings</span>
            <ChevronRight size={14} aria-hidden />
            <strong>{deployment ? 'Deployment' : section?.label ?? 'Overview'}</strong>
          </div>
        </header>
        {!deployment && <div className="settings__section-summary">
          {section && <section.icon size={20} aria-hidden />}
          <div>
            <div className="settings__summary-label">{section?.label ?? 'Settings'}</div>
            <p>{section?.description ?? 'Configure this controller.'}</p>
          </div>
        </div>}
        <section className="portal__panel settings__panel">{Body && <Body />}</section>
      </main>
    </div>
  );
}
