import { useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';

export interface MenuItem {
  label: string;
  run: () => void;
  disabled?: boolean;
  /** For toggles: whether the option is currently on. */
  checked?: boolean;
}

export interface Menu {
  label: string;
  items: MenuItem[];
}

/** The menu bar. Every entry does something: nothing is listed that is not implemented. */
export function MenuBar({ menus }: { menus: Menu[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const [focusedMenu, setFocusedMenu] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const titleRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const itemRefs = useRef<Array<Array<HTMLButtonElement | null>>>([]);
  const focusFirstOnOpen = useRef<number | null>(null);

  const focusMenu = (index: number, keepOpen = false) => {
    if (menus.length === 0) return;
    const next = (index + menus.length) % menus.length;
    setFocusedMenu(next);
    titleRefs.current[next]?.focus();
    if (keepOpen) setOpen(next);
  };

  useEffect(() => {
    if (open === null || focusFirstOnOpen.current !== open) return;
    focusFirstOnOpen.current = null;
    itemRefs.current[open]?.find((item) => item && !item.disabled)?.focus();
  }, [open]);

  useEffect(() => {
    if (open === null) return;
    const close = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(null);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="menubar" role="menubar" ref={root}>
      {menus.map((menu, index) => (
        <div key={menu.label} className="menubar__menu">
          <button
            type="button"
            role="menuitem"
            tabIndex={focusedMenu === index ? 0 : -1}
            aria-haspopup="menu"
            aria-expanded={open === index}
            className={`menubar__title${open === index ? ' is-open' : ''}`}
            ref={(button) => { titleRefs.current[index] = button; }}
            onFocus={() => setFocusedMenu(index)}
            onClick={() => {
              setFocusedMenu(index);
              setOpen(open === index ? null : index);
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight') {
                event.preventDefault();
                focusMenu(index + 1, open !== null);
              } else if (event.key === 'ArrowLeft') {
                event.preventDefault();
                focusMenu(index - 1, open !== null);
              } else if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                if (open !== index) {
                  focusFirstOnOpen.current = index;
                  setOpen(index);
                } else {
                  itemRefs.current[index]?.find((item) => item && !item.disabled)?.focus();
                }
              } else if (event.key === 'Escape' && open === index) {
                event.preventDefault();
                setOpen(null);
              }
            }}
            onMouseEnter={() => open !== null && setOpen(index)}
          >
            {menu.label}
          </button>
          {open === index && (
            <div className="menubar__list" role="menu" aria-label={menu.label}>
              {menu.items.map((item, itemIndex) => (
                <button
                  key={item.label}
                  type="button"
                  role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
                  aria-checked={item.checked}
                  disabled={item.disabled}
                  className="menubar__item"
                  ref={(button) => {
                    itemRefs.current[index] ??= [];
                    itemRefs.current[index]![itemIndex] = button;
                  }}
                  onKeyDown={(event) => {
                    const enabled = menu.items
                      .map((candidate, candidateIndex) => ({ candidate, candidateIndex }))
                      .filter(({ candidate }) => !candidate.disabled)
                      .map(({ candidateIndex }) => candidateIndex);
                    const position = enabled.indexOf(itemIndex);
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
                      event.preventDefault();
                      const nextPosition = event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? enabled.length - 1
                          : (position + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length;
                      itemRefs.current[index]?.[enabled[nextPosition] ?? itemIndex]?.focus();
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      setOpen(null);
                      titleRefs.current[index]?.focus();
                    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                      event.preventDefault();
                      setOpen(null);
                      focusMenu(index + (event.key === 'ArrowRight' ? 1 : -1));
                    }
                  }}
                  onClick={() => {
                    setOpen(null);
                    item.run();
                  }}
                >
                  <span className="menubar__check">{item.checked ? <Check size={13} /> : null}</span>
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
