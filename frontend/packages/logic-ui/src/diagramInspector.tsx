// Shared Inspector → Properties portal bridge for graphical diagram editors (LD, FBD, SFC).
// Keeps the diagram canvas 100% uncluttered (TIA Portal / CODESYS style): selecting an element
// projects its structured property sheet into the Workbench's Inspector → Properties pane, while
// letting the user switch cleanly between the selected element and Program settings.

import { useEffect, useLayoutEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { host } from './bridge';

export interface DiagramSelectionInfo {
  /** Stable identifier for the selected element (used to switch Inspector → Properties on new picks). */
  key: string;
  /** Human-readable label shown on the Inspector header tab, e.g. "MotorDrive · drv1". */
  title: string;
  /** Short language / kind pill, e.g. "LD", "FBD", "SFC". */
  badge: string;
}

interface DiagramInspectorState {
  slot: HTMLDivElement | null;
  /** Number of active Workbench editors (ProgramEditor / LibraryEditor) hosting an Inspector panel. */
  hosts: number;
  selection: DiagramSelectionInfo | null;
  view: 'element' | 'program';
  setSlot: (slot: HTMLDivElement | null) => void;
  registerHost: () => () => void;
  setSelection: (selection: DiagramSelectionInfo | null) => void;
  setView: (view: 'element' | 'program') => void;
}

export const useDiagramInspector = create<DiagramInspectorState>((set) => ({
  slot: null,
  hosts: 0,
  selection: null,
  view: 'element',
  setSlot: (slot) => set({ slot }),
  registerHost: () => {
    set((s) => ({ hosts: s.hosts + 1 }));
    return () => set((s) => ({ hosts: Math.max(0, s.hosts - 1) }));
  },
  setSelection: (selection) =>
    set((state) => {
      if (selection === null) return { selection: null };
      const changed = state.selection?.key !== selection.key;
      return { selection, view: changed ? 'element' : state.view };
    }),
  setView: (view) => set({ view }),
}));

/**
 * Portals a diagram element's structured property sheet into the Workbench's Inspector → Properties
 * tab. When a new element is selected, switches the Inspector to Properties; when `needsFocus` is
 * true (e.g. a newly inserted box requesting instance focus), also ensures the Inspector is open
 * so the real portaled input mounts and takes focus without losing focus across a fallback remount.
 */
export function DiagramInspectorPortal({
  selectionKey,
  title,
  badge,
  needsFocus = false,
  children,
}: {
  selectionKey: string;
  title: string;
  badge: string;
  needsFocus?: boolean;
  children: ReactNode;
}) {
  const slot = useDiagramInspector((s) => s.slot);
  const hosts = useDiagramInspector((s) => s.hosts);
  const active = useDiagramInspector((s) => s.selection?.key === selectionKey && s.view === 'element');

  useLayoutEffect(() => {
    const prev = useDiagramInspector.getState().selection?.key;
    useDiagramInspector.getState().setSelection({ key: selectionKey, title, badge });
    if (prev !== selectionKey || needsFocus) {
      const mobile = typeof window !== 'undefined' && window.innerWidth <= 620;
      try {
        host().showProperties?.(needsFocus || mobile);
      } catch {
        // Standalone test without an activated WorkbenchHost.
      }
    }
  }, [selectionKey, title, badge, needsFocus]);

  useEffect(() => {
    return () => {
      const cur = useDiagramInspector.getState().selection;
      if (cur?.key === selectionKey) useDiagramInspector.getState().setSelection(null);
    };
  }, [selectionKey]);

  // Wait until the Inspector slot is BOTH mounted and visible (`active`), so autofocus on
  // newly inserted elements never fires inside a hidden (`display: none`) container.
  if (slot && active) return createPortal(children, slot);
  // While a Workbench editor host is registered, wait for the Inspector Properties slot to mount
  // (1 micro-tick after showProperties) instead of flashing and unmounting inside a fallback div.
  if (hosts > 0) return null;
  // Fallback only when rendered completely standalone (e.g., isolated unit test without ProgramEditor).
  return (
    <div className="diag-insp__fallback" data-testid="diagram-inspector-fallback">
      {children}
    </div>
  );
}

/**
 * Call to focus the Inspector → Properties tab explicitly (e.g. from a block context menu
 * "Properties…" action), expanding the Inspector if collapsed.
 */
export function openDiagramProperties(): void {
  useDiagramInspector.getState().setView('element');
  try {
    host().showProperties?.(true);
  } catch {
    // Standalone test without an activated WorkbenchHost.
  }
}
