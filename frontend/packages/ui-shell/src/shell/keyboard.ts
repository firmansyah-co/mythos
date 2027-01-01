// The keyboard of the workbench's lists, trees and tab rows (HIG §9, WAI-ARIA). One model for
// every list of things a click selects: Tab enters the list once, on the item selected, and leaves
// it; the arrows, Home and End move; Space selects, as a click does; Enter opens, as a double click
// does. A tab row is one stop too, and its arrows go round.

import { useEffect } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

export interface ListKeys {
  /** What an item is, inside the list: `'[role="treeitem"]'`, or `'tbody > tr'` for a table. */
  item: string;
  /**
   * A tree: ArrowRight goes from an open node to the first node under it, and ArrowLeft from a
   * node to the node it is under, by `aria-level`. A node opens and closes itself on those keys,
   * and opens its editor on Enter.
   */
  tree?: boolean;
}

function levelOf(item: HTMLElement): number {
  return Number(item.getAttribute('aria-level')) || 0;
}

/**
 * Gives `list` the keyboard of a list. The modules draw their own nodes into the project tree,
 * each in its own React root, so this works on the page as drawn, not on React's props: it keeps
 * one item in the Tab order, and reads a key before any item's own handler has acted on it.
 */
export function useListKeyboard(list: HTMLElement | null, { item: selector, tree = false }: ListKeys): void {
  useEffect(() => {
    if (!list) return;
    const itemsOf = () => [...list.querySelectorAll<HTMLElement>(selector)]
      .filter((item) => !tree || !item.closest('[hidden]'));
    let last: HTMLElement | null = null;

    // One item is in the Tab order: the one focused; with the focus elsewhere, the one selected,
    // else the last one focused, else the first.
    const settle = () => {
      const items = itemsOf();
      const stop =
        items.find((candidate) => candidate === document.activeElement) ??
        items.find((candidate) => candidate.getAttribute('aria-selected') === 'true') ??
        (last && items.includes(last) ? last : undefined) ??
        items[0];
      for (const candidate of items) {
        const index = candidate === stop ? 0 : -1;
        if (candidate.tabIndex !== index) candidate.tabIndex = index;
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement;
      if (target.matches(selector)) {
        last = target;
        settle();
      }
    };

    // In the capture phase: a module's node, in a React root below this list, has acted on the
    // key by the time it bubbles here, and a node it opened would already read as open.
    const onKeyDown = (event: KeyboardEvent) => {
      const at = event.target as HTMLElement;
      if (!at.matches(selector) || event.altKey || event.ctrlKey || event.metaKey) return;
      const items = itemsOf();
      const index = items.indexOf(at);
      let to: HTMLElement | undefined;
      switch (event.key) {
        case 'ArrowDown':
          to = items[index + 1];
          break;
        case 'ArrowUp':
          to = items[index - 1];
          break;
        case 'Home':
          to = items[0];
          break;
        case 'End':
          to = items[items.length - 1];
          break;
        case 'ArrowRight': {
          // A closed node opens itself; an open one leads to the first node under it.
          if (!tree || at.getAttribute('aria-expanded') !== 'true') return;
          const next = items[index + 1];
          if (next && levelOf(next) > levelOf(at)) to = next;
          break;
        }
        case 'ArrowLeft': {
          // An open node closes itself; any other leads to the node it is under.
          if (!tree || at.getAttribute('aria-expanded') === 'true') return;
          const level = levelOf(at);
          if (level <= 1) return;
          to = items
            .slice(0, index)
            .reverse()
            .find((candidate) => levelOf(candidate) > 0 && levelOf(candidate) < level);
          break;
        }
        case ' ':
          event.preventDefault();
          at.click();
          return;
        case 'Enter':
          if (tree) return;
          event.preventDefault();
          at.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
          return;
        default:
          return;
      }
      event.preventDefault();
      to?.focus();
    };

    // Items come and go (a node opened, a module's section drawn, rows read), and the selection
    // moves: the stop follows. A row's changing values are left alone.
    const drawn = new MutationObserver(settle);
    drawn.observe(list, { childList: true, subtree: tree });
    const selected = new MutationObserver(settle);
    selected.observe(list, { subtree: true, attributeFilter: tree ? ['aria-selected', 'hidden'] : ['aria-selected'] });
    list.addEventListener('focusin', onFocusIn);
    list.addEventListener('keydown', onKeyDown, true);
    settle();
    return () => {
      drawn.disconnect();
      selected.disconnect();
      list.removeEventListener('focusin', onFocusIn);
      list.removeEventListener('keydown', onKeyDown, true);
    };
  }, [list, selector, tree]);
}

/**
 * The arrows of a row of tabs (WAI-ARIA tabs): Left and Right move to the tab before and after,
 * round the ends, Home and End to the first and the last. Only the tab shown is in the Tab order
 * (`tabIndex` 0, the others -1). Returns the tab reached, focused, for a row whose tabs show their
 * panel as they are reached.
 */
export function moveInTabRow(event: ReactKeyboardEvent<HTMLElement>): HTMLElement | null {
  const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
  const index = tabs.indexOf(event.target as HTMLElement);
  if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return null;
  const to =
    event.key === 'ArrowRight'
      ? tabs[(index + 1) % tabs.length]
      : event.key === 'ArrowLeft'
        ? tabs[(index - 1 + tabs.length) % tabs.length]
        : event.key === 'Home'
          ? tabs[0]
          : event.key === 'End'
            ? tabs[tabs.length - 1]
            : undefined;
  if (!to) return null;
  event.preventDefault();
  to.focus();
  return to;
}
