// The Ladder Diagram editor (ADR-013 §2.8, §2.15, L3b-2b), an engineer's; everyone else gets
// the read-only view. The owner decided (2026-11-18) that the IEC 61131-3 editors follow the
// TIA Portal's workflow and conventions as closely as they can, with artwork of our own:
// networks, each with a title and a comment; an instruction palette and a favourites bar,
// used by click or by drag; symbolic operands typed with completion from the program's
// variables, and declared from where they are typed; online monitoring with power-flow
// colours. Its visual design is the owner's to lead: it uses the workbench's classes and
// tokens, and decides nothing past clarity.
//
// The document is the model (ldmodel.ts) written back into the TC6 text after every edit, and
// what is drawn is that text as the viewer reads it (`PouView`, network by network): what is on
// screen is the source plus any temporary wiring overlay. Only completed edits enter the source.
//
// Keys, while the editor has the focus (TIA's for the favourites):
//   Shift+F2 normally open contact · Shift+F3 normally closed contact · Shift+F7 coil
//   Shift+F5 call picker · Shift+F8 open a branch · Shift+F9 close it
//   Ctrl+R a network after the selected one · Alt+↑/↓ move the network
//   ←/→ the previous or next element · Shift+←/→ widen the selection along its series
//   ↑/↓ the previous or next network · Enter the operand of the selection · Delete it
//   Ctrl+Z undo · Ctrl+Y or Ctrl+Shift+Z redo · Ctrl+S save
// In an operand field: ↑/↓ choose a suggestion · Enter take it · Ctrl+Enter take it and
// declare it as proposed · Escape back to the diagram.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { NetworkHeader, focusLabel } from './NetworkHeader';
import { EyeOff, Plus, Redo, Undo } from 'lucide-react';
import { BlockCanvasBadges, BlockParamsControl, BlockPinsControl } from './BlockControls';
import { DiagramInspectorPortal } from './diagramInspector';
import { anchorToPixels, BlockParamsPopover, BlockPinsMenuPopover, ElementContextMenu, type AnchorBox, type ContextAction, type PinMenuEntry } from './DiagramPopover';
import { useBranchGuard, type End } from './BranchRoute';
import { outline, useWire, LooseWire, WireTools, type Wire } from './WireEdit';
import { contact, ladderDestination, openPath, ladderTrack, joinPath, type LadderBranch } from './ldbranch';
import { LadderBranchBar, LadderBranchTrace, type LadderDraft } from './LadderBranch';
import { CallCatalog } from './CallCatalog';
import { instanceName, type CallChoice } from './calls';
import { treeCall } from './treeCall';
import type { Diagnostic } from './bridge';
import { findBox, type BoxDef } from './ldcatalog';
import {
  addNetwork,
  canHidePin,
  moveInstruction,
  reorderRange,
  check,
  declarationFor,
  declareVariable,
  elementsOf,
  findEl,
  hiddenPinsOf,
  hidePin,
  hideUnusedPins,
  insert,
  locate,
  moveNetwork,
  operands,
  remove,
  seriesAt,
  setBoxType,
  setHeader,
  setInstance,
  setInstanceParam,
  setLabel,
  setOperand,
  setPin,
  setVariant,
  showAllPins,
  showPin,
  STANDARD_BOXES,
  type Edited,
  type Sel,
} from './ldedit';
import { idsFor, open, ownBoxes, paramsOfInstance, write, type DocModel, type Drawn, type El, type Ids, type Item, type Section, type Source, type VarInfo } from './ldmodel';
import { readLadder, type LdElement, type LdPou } from './ladder';
import { allInstructions, callable, dragged, Favourites, useLdPalette, useLibraryBoxes, type Instruction } from './LdInstructions';
import { PouView, type LadderLive } from './LadderView';
import { declareWith, INSTANCE_BLOCK_OPTION, INSTANCE_BLOCK_SECTION, mayBeInstanceBlock } from './instanceblocks';
import { useLibrary } from './librarystore';

// ---------------------------------------------------------------------------------------------
// The session: the document as opened, the models it went through, the ids given out
// ---------------------------------------------------------------------------------------------

interface Session {
  source: Source;
  ids: Ids;
  history: DocModel[];
  at: number;
  /** The text the model was last written to: what the program holds now. */
  text: string;
  drawn: Drawn[][];
}

function start(text: string, before: Session | null): Session | string {
  const opened = open(text);
  if (!opened.ok) return opened.error;
  const ids = idsFor(opened.source);
  // An id given out in this editor is not given out again, even after a discard.
  if (before) ids.next = Math.max(ids.next, before.ids.next);
  return { source: opened.source, ids, history: [opened.model], at: 0, text, drawn: write(opened.source, opened.model, idsFor(opened.source)).drawn };
}

// ---------------------------------------------------------------------------------------------
// Drawing a network with the viewer
// ---------------------------------------------------------------------------------------------

/** The viewer's size of an element, where the document gives none. */
function boxOf(e: LdElement): { x: number; y: number; w: number; h: number } {
  const n = Math.max(1, e.inputs.length, e.outputs.length);
  const w = e.width ?? (e.kind === 'contact' || e.kind === 'coil' ? 30 : e.kind === 'block' ? 100 : 80);
  const h = e.height ?? (e.kind === 'block' ? 20 + 20 * n : 20);
  return { x: e.x, y: e.y, w, h };
}

/** One network of the written document, as a POU of its own for the viewer, moved to the top. */
function networkPou(pou: LdPou, drawn: Drawn): { view: LdPou; dy: number } {
  const ids = new Set(drawn.ids);
  const own = pou.elements.filter((e) => ids.has(e.localId));
  const top = own.length > 0 ? Math.min(...own.map((e) => e.y)) : 0;
  const bottom = own.length > 0 ? Math.max(...own.map((e) => boxOf(e).y + boxOf(e).h)) : 30;
  const dy = own.length > 0 ? 40 - top : 0;
  const moved = own.map((e) => ({ ...e, y: e.y + dy }));
  // The rails of the body, drawn the height of this network: TC6 has one pair for all.
  const rails = pou.elements
    .filter((e) => e.kind === 'leftPowerRail' || e.kind === 'rightPowerRail')
    .map((e) => ({ ...e, y: 10, height: bottom + dy + 30 - 10 }));
  return { view: { ...pou, elements: [...rails, ...moved], notDrawn: [] }, dy };
}

function describeConnection(rung: Item[], wire: Wire, drawing: LdPou | null) {
  const instructions = elementsOf(rung);
  const from = instructions.find((el) => el.id === wire.from);
  const to = instructions.find((el) => el.id === wire.to);
  const rail = (id: number, kind: 'leftPowerRail' | 'rightPowerRail') =>
    !!drawing?.elements.some((el) => el.localId === id && el.kind === kind);
  const power =
    (from ? from.kind !== 'block' || from.powerOut.toUpperCase() === wire.output.toUpperCase() : rail(wire.from, 'leftPowerRail')) &&
    (to ? to.kind !== 'block' || to.powerIn.toUpperCase() === wire.input.toUpperCase() : rail(wire.to, 'rightPowerRail'));
  const describe = (el: El | undefined, id: number, pin: string) => {
    const name = el?.instance || el?.operand || el?.typeName || drawing?.elements.find((e) => e.localId === id)?.variable || '#' + id;
    return pin ? name + '.' + pin : name;
  };
  return { power, label: describe(from, wire.from, wire.output) + ' → ' + describe(to, wire.to, wire.input) };
}

interface Gap {
  path: number[];
  index: number;
  x: number;
  y: number;
}

/** The points of a rung where an instruction can go, from where its elements are drawn. */
function gapsOf(rung: Item[], at: Map<number, { x: number; y: number; w: number; h: number; line: number }>, railRight: number): Gap[] {
  const out: Gap[] = [];
  const left = (item: Item): number =>
    item.t === 'el' ? (at.get(item.el.id)?.x ?? 0) : Math.min(...item.branches.flatMap((b) => b.map(left)), Infinity);
  const right = (item: Item): number =>
    item.t === 'el' ? ((at.get(item.el.id)?.x ?? 0) + (at.get(item.el.id)?.w ?? 0)) : Math.max(...item.branches.flatMap((b) => b.map(right)), -Infinity);
  const lineOf = (item: Item): number => (item.t === 'el' ? (at.get(item.el.id)?.line ?? 0) : lineOf((item.branches[0] ?? [])[0] as Item));
  const bottom = (item: Item): number =>
    item.t === 'el' ? ((at.get(item.el.id)?.y ?? 0) + (at.get(item.el.id)?.h ?? 0)) : Math.max(...item.branches.flatMap((b) => b.map(bottom)), -Infinity);
  const walk = (series: Item[], path: number[], from: number, line: number) => {
    if (series.length === 0) {
      out.push({ path, index: 0, x: from + 20, y: line });
      return;
    }
    const y = lineOf(series[0] as Item);
    series.forEach((item, i) => {
      const before = i === 0 ? from : right(series[i - 1] as Item);
      out.push({ path, index: i, x: (before + left(item)) / 2, y });
      if (item.t === 'par') {
        let below = y;
        item.branches.forEach((b, k) => {
          if (b.length === 0) out.push({ path: [...path, i, k], index: 0, x: left(item) + 10, y: below + 30 });
          else {
            walk(b, [...path, i, k], left(item) - 10, lineOf(b[0] as Item));
            below = Math.max(below, ...b.map(bottom));
          }
        });
      }
    });
    out.push({ path, index: series.length, x: right(series[series.length - 1] as Item) + 15, y });
  };
  walk(rung, [], railRight, 50);
  return out.filter((g) => Number.isFinite(g.x) && Number.isFinite(g.y));
}

type DragOrigin = { path: number[]; index: number; first: number; last: number; el: El };

function dropTarget(from: DragOrigin, gap: Gap) {
  if (from.path.join() !== gap.path.join())
    return { error: from.path.length ? 'Use Move branch to move the whole path, or choose a gap in this path.' : 'Choose a gap on the same path.' };
  const to = gap.index > from.index ? gap.index - 1 : gap.index;
  if (to < from.first || to > from.last) return { error: 'An instruction cannot move through an output or a branch.' };
  return { to };
}

const sameGap = (sel: Sel | null, g: Gap) => sel?.kind === 'gap' && sel.index === g.index && sel.path.join() === g.path.join();

/** The overlay over a network's drawing: the selection, the problems found here, the insertion points. */
function Overlay({
  svg,
  children,
}: {
  svg: SVGSVGElement | null;
  children: ReactNode;
}) {
  if (!svg) return null;
  return (
    <svg
      className="ld-overlay"
      data-testid="ld-overlay"
      viewBox={svg.getAttribute('viewBox') ?? undefined}
      width={svg.getAttribute('width') ?? undefined}
      height={svg.getAttribute('height') ?? undefined}
      aria-hidden
    >
      {children}
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------
// An operand field with completion
// ---------------------------------------------------------------------------------------------

export function OperandField({
  label,
  value,
  testId,
  suggestions,
  focusToken,
  onFocused,
  onCommit,
  onDeclare,
  declareOnEnter = false,
  onLeave,
}: {
  label: string;
  value: string;
  testId: string;
  suggestions: VarInfo[];
  /** Above 0: the field takes the focus, once for each new value. */
  focusToken: number;
  onFocused?: () => void;
  onCommit: (text: string) => void;
  /** Take the text and declare it as proposed (Ctrl+Enter). */
  onDeclare?: (text: string) => void;
  /** Enter declares as well (an instance's field: TIA asks for the instance there). */
  declareOnEnter?: boolean;
  onLeave: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  // What the field holds now, and what it last gave as its operand: a blur after Enter or
  // Escape gives nothing again, and never an older text.
  const latest = useRef(value);
  const sent = useRef(value);
  useEffect(() => {
    setDraft(value);
    latest.current = value;
    sent.current = value;
  }, [value]);
  useEffect(() => {
    if (focusToken > 0) {
      input.current?.focus();
      input.current?.select();
      onFocused?.();
    }
    // Only a new request moves the focus.
  }, [focusToken]);
  const listOf = (text: string) => {
    const query = text.trim().toLowerCase();
    return suggestions.filter((v) => query === '' || v.name.toLowerCase().startsWith(query)).slice(0, 12);
  };
  const shown = listOf(draft);
  // A suggestion is taken with Enter only once the arrows went into the list: Enter takes what
  // was typed otherwise.
  const navigated = useRef(false);
  const commit = (text: string) => {
    setOpen(false);
    latest.current = text;
    if (text === sent.current) return;
    sent.current = text;
    onCommit(text);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      const first = !navigated.current;
      navigated.current = true;
      setPick((p) => (first ? 0 : Math.max(0, Math.min(shown.length - 1, p + (e.key === 'ArrowDown' ? 1 : -1)))));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const list = listOf(latest.current);
      const chosen = navigated.current && list[pick] ? list[pick].name : latest.current;
      navigated.current = false;
      setDraft(chosen);
      if ((e.ctrlKey || e.metaKey || declareOnEnter) && onDeclare) {
        setOpen(false);
        latest.current = chosen;
        sent.current = chosen;
        onDeclare(chosen);
      } else commit(chosen);
      onLeave();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      latest.current = sent.current;
      setDraft(sent.current);
      setOpen(false);
      onLeave();
    }
  };
  return (
    <span className="ld-operand">
      <input
        ref={input}
        className="mono"
        aria-label={label}
        data-testid={testId}
        value={draft}
        role="combobox"
        aria-expanded={open && shown.length > 0}
        aria-autocomplete="list"
        onChange={(e) => {
          latest.current = e.target.value;
          navigated.current = false;
          setDraft(e.target.value);
          setOpen(true);
          setPick(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => commit(latest.current)}
        onKeyDown={onKey}
      />
      {open && shown.length > 0 && (
        <ul className="ld-suggestions" role="listbox" data-testid="ld-suggestions" aria-label={`Variables for ${label}`}>
          {shown.map((v, i) => (
            <li
              key={v.name}
              role="option"
              aria-selected={i === pick}
              className={i === pick ? 'is-picked' : undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                setDraft(v.name);
                commit(v.name);
              }}
            >
              <span className="mono">{v.name}</span> <span className="muted">{v.type}</span>
            </li>
          ))}
        </ul>
      )}
    </span>
  );
}

const SECTIONS: Array<[Section, string]> = [
  ['inputVars', 'Input (VAR_INPUT)'],
  ['outputVars', 'Output (VAR_OUTPUT)'],
  ['localVars', 'Local (VAR)'],
];
const TYPES = ['BOOL', 'INT', 'DINT', 'LINT', 'SINT', 'REAL', 'LREAL', 'TIME', 'STRING'];

/** "x is not declared": declare it here, in a section, with a type. */
export function DeclareOffer({
  name,
  proposed,
  fixedType,
  instanceBlock = false,
  onDeclare,
}: {
  name: string;
  proposed: { type: string; section: Section };
  fixedType: boolean;
  /** The instance of a call that may keep its state in a data block of the project: that is offered, first. */
  instanceBlock?: boolean;
  onDeclare: (type: string, section: Section) => void;
}) {
  const sections: Array<[Section, string]> = instanceBlock ? [[INSTANCE_BLOCK_SECTION, INSTANCE_BLOCK_OPTION], ...SECTIONS] : SECTIONS;
  const [type, setType] = useState(proposed.type);
  const [section, setSection] = useState<Section>(proposed.section);
  useEffect(() => {
    setType(proposed.type);
    setSection(proposed.section);
  }, [name, proposed.type, proposed.section]);
  return (
    <span className="ld-declare" data-testid="ld-declare-offer">
      <span>
        <span className="mono">{name}</span> is not declared. Declare it as
      </span>
      {fixedType ? (
        <span className="mono">{type}</span>
      ) : (
        <select aria-label={`Type of ${name}`} value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">choose a type</option>
          {TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      )}
      <select aria-label={`Section of ${name}`} value={section} onChange={(e) => setSection(e.target.value as Section)}>
        {sections.map(([s, text]) => (
          <option key={s} value={s}>
            {text}
          </option>
        ))}
      </select>
      <button type="button" className="btn" data-testid="ld-declare" disabled={type === ''} onClick={() => onDeclare(type, section)}>
        Declare
      </button>
    </span>
  );
}

// ---------------------------------------------------------------------------------------------
// The editor
// ---------------------------------------------------------------------------------------------

const variantOf = (el: El): string =>
  el.kind === 'contact'
    ? el.negated
      ? 'nc'
      : el.edge === 'rising'
        ? 'p'
        : el.edge === 'falling'
          ? 'n'
          : 'no'
    : el.storage === 'set'
      ? 's'
      : el.storage === 'reset'
        ? 'r'
        : el.negated
          ? 'neg'
          : el.edge === 'rising'
            ? 'p'
            : el.edge === 'falling'
              ? 'n'
              : 'plain';

const VARIANTS: Record<string, Array<[string, string, Pick<El, 'negated' | 'edge' | 'storage'>]>> = {
  contact: [
    ['no', 'Normally open -| |-', { negated: false, edge: null, storage: null }],
    ['nc', 'Normally closed -|/|-', { negated: true, edge: null, storage: null }],
    ['p', 'Positive edge -|P|-', { negated: false, edge: 'rising', storage: null }],
    ['n', 'Negative edge -|N|-', { negated: false, edge: 'falling', storage: null }],
  ],
  coil: [
    ['plain', 'Coil -( )-', { negated: false, edge: null, storage: null }],
    ['neg', 'Negated -(/)-', { negated: true, edge: null, storage: null }],
    ['s', 'Set -(S)-', { negated: false, edge: null, storage: 'set' }],
    ['r', 'Reset -(R)-', { negated: false, edge: null, storage: 'reset' }],
    ['p', 'Positive edge -(P)-', { negated: false, edge: 'rising', storage: null }],
    ['n', 'Negative edge -(N)-', { negated: false, edge: 'falling', storage: null }],
  ],
};

export function LadderEditor({
  text,
  onText,
  onSave,
  live,
  program,
  diagnostics,
  fallback,
}: {
  /** What is shown under the reason when the document cannot be edited: the read-only view. */
  fallback?: ReactNode;
  /** The program's text now. */
  text: string;
  /** The text after an edit. */
  onText: (text: string) => void;
  onSave: () => void;
  /** What is drawn live on the PROGRAM; `null` when nothing is. */
  live: LadderLive | null;
  /** The PROGRAM's name, when a check says it. */
  program: string | null;
  diagnostics: Diagnostic[];
}) {
  const [catalogAt, setCatalogAt] = useState<{ selection: Sel; source: string } | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [unreadable, setUnreadable] = useState<string | null>(null);
  const [pouIndex, setPouIndex] = useState(0);
  const [sel, setSel] = useState<Sel | null>(null);
  const [draft, setDraft] = useState<LadderBranch | null>(null);
  const link = useWire(text);
  const pending = !!draft || !!link.wire?.cut;
  useBranchGuard(pending);
  const [message, setMessage] = useState<string | null>(null);
  /** What an edit did beside the document, said until the next edit: an instance data block saved to the project. */
  const [note, setNote] = useState<string | null>(null);
  /** The element whose first field takes the focus: one just put, or the selection on Enter. */
  const [focusReq, setFocusReq] = useState<{ id: number; token: number } | null>(null);
  const [popover, setPopover] = useState<
    | { kind: 'params'; net: number; id: number; anchor: AnchorBox }
    | { kind: 'pins'; net: number; id: number; anchor: AnchorBox }
    | { kind: 'ctx'; net: number; id: number; anchor: AnchorBox }
    | null
  >(null);
  const [inlineEdit, setInlineEdit] = useState<{ net: number; id: number; token: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

  // The text is opened again whenever it is not the one this editor wrote: saved elsewhere,
  // read again, or discarded.
  useEffect(() => {
    const now = sessionRef.current;
    if (now !== null && now.text === text) return;
    setDraft(null);
    const next = start(text, now);
    if (typeof next === 'string') {
      setUnreadable(next);
      setSession(null);
      return;
    }
    setCatalogAt(null);
    setPopover(null);
    setInlineEdit(null);
    setUnreadable(null);
    setSession(next);
    setSel(null);
    // The POU shown stays while the document has it as an LD body; else the PROGRAM's.
    setPouIndex((at) => {
      if (next.source.pous[at]?.ld) return at;
      const program = next.source.pous.findIndex((p) => p.ld !== null && p.pouType === 'program');
      return Math.max(0, program >= 0 ? program : next.source.pous.findIndex((p) => p.ld !== null));
    });
  }, [text]);

  const model = session ? (session.history[session.at] as DocModel) : null;
  const ldPous = useMemo(() => (session ? session.source.pous.map((p, i) => ({ i, p })).filter(({ p }) => p.ld !== null) : []), [session]);
  const pou = model?.pous[pouIndex] ?? null;
  const pouSource = session?.source.pous[pouIndex] ?? null;
  const documentOwn = useMemo(
    () => (session ? ownBoxes(session.source).filter((d) => d.name.toLowerCase() !== (pouSource?.name ?? '').toLowerCase()) : []),
    [session, pouSource]
  );
  // The library's blocks follow its stored check: a change is taken without opening the text
  // again, so the undo history stays, and the document is not rewritten.
  const library = useLibraryBoxes();
  const projectId = useLibrary((state) => state.projectId);
  const own = useMemo(() => callable(documentOwn, library), [documentOwn, library]);
  const vars: VarInfo[] = useMemo(
    () => [...(pouSource?.vars ?? []), ...(pou?.declared ?? []).map((d) => ({ name: d.name, type: d.type, section: d.section }))],
    [pouSource, pou]
  );
  const stagedVars = [
    ...vars,
    ...(draft?.parts.flatMap(({ call }) => (call?.instance && call.declare ? [{ name: call.instance, type: call.def.name, section: 'localVars' }] : [])) ?? []),
  ];
  const suggestions = useMemo(() => operands(vars, own), [vars, own]);
  const problems = useMemo(() => (pou ? check(pou, vars, own, library) : null), [pou, vars, own, library]);
  const ladder = useMemo(() => (session ? readLadder(session.text) : null), [session]);
  const drawnPou = ladder?.ok ? (ladder.pous.find((p) => p.name === pouSource?.name) ?? null) : null;

  /**
   * Make an edit of the model as it is now: each edit takes the one before it, so two made in
   * one event (an operand and its declaration) both stay.
   */
  const commit = useCallback(
    (make: (m: DocModel, ids: Ids) => Edited, focus = false, joining = false): string | null => {
      const now = sessionRef.current;
      if (!now) return 'The document is not open.';
      setNote(null);
      if (pending && !joining) {
        const why = 'Finish or cancel the open connection first.';
        setMessage(why);
        return why;
      }
      const edited = make(now.history[now.at] as DocModel, now.ids);
      if (!edited.ok) {
        setMessage(edited.error);
        return edited.error;
      }
      setMessage(null);
      const history = [...now.history.slice(0, now.at + 1), edited.model];
      const written = write(now.source, edited.model, now.ids);
      const next: Session = { ...now, history, at: history.length - 1, text: written.text, drawn: written.drawn };
      sessionRef.current = next;
      setSession(next);
      if (edited.sel) setSel(edited.sel);
      const chosen = edited.sel;
      if (focus && chosen?.kind === 'element') {
        const elKind = findEl(edited.model, chosen.pou, chosen.id)?.el.kind;
        if (elKind === 'contact' || elKind === 'coil' || elKind === 'jump') {
          setInlineEdit({ net: chosen.net, id: chosen.id, token: Date.now() });
        } else {
          setFocusReq({ id: chosen.id, token: Date.now() });
        }
      }
      onText(written.text);
      return null;
    },
    [onText, pending]
  );

  /** An edit that was not made, and why: no note of an earlier one stays beside it. */
  const refuse = useCallback((why: string) => {
    setNote(null);
    setMessage(why);
  }, []);

  const travel = useCallback(
    (by: -1 | 1) => {
      const now = sessionRef.current;
      if (!now) return;
      const at = now.at + by;
      if (at < 0 || at >= now.history.length) return;
      const m = now.history[at] as DocModel;
      const written = write(now.source, m, now.ids);
      const next: Session = { ...now, at, text: written.text, drawn: written.drawn };
      sessionRef.current = next;
      setSession(next);
      setSel(null);
      setMessage(null);
      setNote(null);
      onText(written.text);
    },
    [onText]
  );

  const backToDiagram = useCallback(() => root.current?.focus(), []);

  function cancel() {
    setDraft(null);
    link.set(null);
    setMessage(null);
    setCatalogAt(null);
    root.current?.focus({ preventScroll: true });
  }
  function startPath(s: Sel | null, move = false, cut?: End) {
    const rung = s && pou?.networks[s.net]?.rung;
    if (!s || !rung) return refuse('Select a point in an editable network.');
    const plan = openPath(rung, s, move);
    if (typeof plan === 'string') return refuse(plan);
    setSel(s);
    changeDraft(cut ? { ...plan, picking: cut, to: cut === 'to' ? null : plan.to, loose: cut } : plan);
    if (!cut) link.set(null);
    root.current?.focus({ preventScroll: true });
  }
  // A variable attached to a block belongs to a data pin, even when the
  // block is the first or last instruction of a parallel path.
  const wire = link.wire;
  const wireRung = wire && pou?.networks[wire.net]?.rung;
  const connection = wire && wireRung && describeConnection(wireRung, wire, drawnPou);
  function disconnect() {
    const w = wire;
    const rung = wireRung;
    if (!w) return;
    root.current?.focus({ preventScroll: true });
    link.set({ ...w, cut: true });
    if (!rung || !connection?.power) return;
    for (const end of ['from', 'to'] as const) {
      const id = end === 'from' ? w.to : w.from;
      const at = locate(rung, id);
      if (!at?.path.length) continue;
      const lane = seriesAt(rung, at.path);
      if (lane && at.index === (end === 'from' ? 0 : lane.length - 1)) {
        startPath({ kind: 'element', id, to: null, net: w.net, pou: pouIndex }, true, end);
        return;
      }
    }
  }
  function changeDraft(plan: LadderBranch) {
    const rung = pou?.networks[plan.net]?.rung;
    const problem = plan.to !== null && rung ? ladderTrack(rung, plan)?.problem(plan.from, plan.to) : null;
    setDraft(problem ? { ...plan, to: null, picking: 'to', waiting: false } : plan);
    setMessage(problem ?? null);
  }
  function choose(end: End, index: number) {
    if (!draft || index < 0) return;
    const original = pou?.networks[draft.net]?.rung;
    const stops = original && ladderTrack(original, draft);
    if (!stops || index > stops.track.length || (end === 'from' && index === stops.track.length)) return refuse('Pick a highlighted point on this path.');
    if (end === 'to' && index <= draft.from) return refuse('Choose a join after the start on this path.');
    if (end === 'from' && !stops.starts.some((s) => s.value === index)) return refuse('Choose a start with a compatible join.');
    if (end === 'to') {
      const problem = stops.problem(draft.from, index);
      if (problem) return refuse(problem);
    }
    const loose = draft.loose === end ? undefined : draft.loose;
    const next = {
      ...draft,
      loose,
      waiting: false,
      picking: loose ?? ('to' as const),
      ...(end === 'from' ? { from: index, to: draft.to !== null && draft.to > index && !stops.problem(index, draft.to) ? draft.to : null } : { to: index }),
    };
    changeDraft(next);
    if (link.wire?.cut && !loose && next.to !== null) finish(next);
  }
  function appendInput(plan: LadderBranch) {
    return plan.input.operand.trim() ? [...plan.parts, plan.input] : plan.parts;
  }
  function append() {
    if (!draft || !draft.input.operand.trim()) return;
    changeDraft({ ...draft, parts: appendInput(draft), input: contact() });
    root.current?.focus({ preventScroll: true });
  }
  function finish(plan: LadderBranch, parts = appendInput(plan), focus = false) {
    if (plan.moving && !plan.loose && plan.from === plan.moving.at && plan.to === plan.moving.join) return cancel();
    if (plan.loose) return refuse('Connect the loose end before applying.');
    if (plan.to === null && !plan.moving) {
      if (plan.parts.length && !plan.input.operand.trim()) return refuse('Choose a point to rejoin the rung.');
      append();
      return;
    }
    const why = commit((m, ids) => joinPath(m, ids, plan, vars, parts), focus, true);
    if (!why) cancel();
  }
  function place(instruction: Instruction, where: Sel | null, choice?: CallChoice) {
    if (!sessionRef.current) return;
    const s = where ?? sel;
    if (!pending) link.set(null);
    if (instruction.spec === 'branch-open') return pending ? refuse('Finish or cancel the draft first.') : startPath(s);
    if (instruction.spec === 'branch-close') {
      if (link.wire?.cut && !draft) return refuse('Reconnect the highlighted ports first.');
      if (!draft) {
        if (s?.kind !== 'element') return refuse('Select a run of instructions first.');
        const rung = pou?.networks[s.net]?.rung;
        if (!rung) return;
        const plan = openPath(rung, s);
        if (typeof plan === 'string') return refuse(plan);
        changeDraft({ ...plan, to: plan.to ?? plan.from + 1, waiting: true });
        return;
      }
      const next = { ...draft, to: draft.to ?? draft.from + 1 };
      if (!draft.moving && !appendInput(next).length) return changeDraft({ ...next, waiting: true });
      return finish(next);
    }
    if (draft?.moving || link.wire?.cut) return refuse('Finish or cancel this connection first.');
    if (instruction.id === 'box' || (draft && !choice && typeof instruction.spec === 'object' && instruction.spec.kind === 'box' && !instruction.spec.type)) {
      const target = s ?? { kind: 'network' as const, pou: pouIndex, net: 0 };
      setCatalogAt({ selection: target, source: sessionRef.current.text });
      return;
    }
    if (draft) {
      const spec = instruction.spec;
      if (typeof spec !== 'object' || spec.kind === 'return' || spec.kind === 'jump') return refuse('Use a contact, call or coil in this branch.');
      const parts = appendInput(draft);
      if (parts.at(-1)?.spec.kind === 'coil') return refuse('The coil ends this path.');
      if (spec.kind === 'box') {
        const def = findBox(spec.type, own);
        if (!def || (pou?.pouType === 'function' && def.kind === 'functionBlock')) return refuse('Select a compatible function.');
        const fb = def.kind === 'functionBlock';
        const call = choice?.instance ? choice : { def, instance: fb ? instanceName(def.name, stagedVars) : undefined, declare: fb, text: '' };
        const part = { spec, call, operand: '' };
        if (draft.waiting) return finish(draft, [...parts, part], true);
        changeDraft({ ...draft, parts: [...parts, part], input: contact() });
      } else {
        const input = { spec, operand: '' };
        if (draft.waiting) return finish(draft, [...parts, input], true);
        changeDraft({ ...draft, parts, input });
        queueMicrotask(() => root.current?.querySelector<HTMLInputElement>('[aria-label="Parallel operand"]')?.focus());
      }
      return;
    }
    if (instruction.spec === 'label') {
      if (!s) {
        setMessage('Select the network the label is for.');
        return;
      }
      focusLabel(root.current, s.net + 1);
      return;
    }
    const spec = instruction.spec;
    const def = spec.kind === 'box' ? findBox(spec.type, own) : null;
    if (def?.kind === 'functionBlock' && pou?.pouType === 'function') {
      return refuse('A stateless function cannot own a function block instance.');
    }
    commit((m, ids) => {
      const first = choice && s?.kind === 'network' && !m.pous[s.pou]?.networks.length ? addNetwork(m, s.pou, 0) : null;
      if (first && !first.ok) return first;
      const edited = insert(first?.model ?? m, ids, s, spec, own);
      if (!edited.ok || def?.kind !== 'functionBlock' || edited.sel?.kind !== 'element') return edited;
      const name = choice?.instance ?? instanceName(def.name, vars);
      const named = setInstance(edited.model, ids, edited.sel.pou, edited.sel.id, name);
      if (!named.ok) return named;
      if (choice?.declare) {
        const declared = declareVariable(named.model, edited.sel.pou, { name, type: def.name, section: 'localVars' }, vars);
        if (!declared.ok) return declared;
        return { ...declared, sel: edited.sel };
      }
      return { ...named, sel: edited.sel };
    }, true);
  }

  const all: Instruction[] = useMemo(() => allInstructions(own), [own]);

  // The Instructions task card and the favourites bar put through this editor while it is open
  // and can take an instruction: at the selection, as a click on the diagram would.
  const placeRef = useRef(place);
  placeRef.current = place;
  const editable = session !== null;
  useEffect(() => {
    if (!editable) return undefined;
    useLdPalette.setState({ place: (x) => placeRef.current(x, null) });
    return () => useLdPalette.setState({ place: null });
  }, [editable]);
  useEffect(() => {
    useLdPalette.setState({ own: documentOwn });
  }, [documentOwn]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!session || !model || !pou) return;
    if (e.key === 'Escape' && !catalogAt && (pending || link.wire)) {
      e.preventDefault();
      cancel();
      return;
    }
    if (pending && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const target = e.target as HTMLElement;
    if (target !== root.current && target.closest('input, textarea, select, button, dialog')) return;
    if (!pending && link.cycle(e)) {
      setSel(null);
      setMessage(null);
      return;
    }
    const key = `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${e.key}`;
    const fav = all.find((x) => x.key === key);
    const run = (f: () => void) => {
      e.preventDefault();
      f();
    };
    if (!pending && link.wire && (key === 'Delete' || key === 'Backspace')) return run(disconnect);
    if (link.wire && !pending && key.startsWith('Arrow')) link.set(null);
    if (fav) return run(() => place(fav, null));
    if (pending) {
      if (key === 'Ctrl+z' || key === 'Ctrl+Z') return run(cancel);
      if (key === 'Enter' && draft) return run(() => finish(draft));
      if (key === 'Ctrl+s' || key === 'Ctrl+S' || key === 'Delete') return run(() => refuse('Finish or cancel the draft first.'));
      return;
    }
    const net = sel?.net ?? 0;
    switch (key) {
      case 'Ctrl+z':
      case 'Ctrl+Z':
        return run(() => travel(-1));
      case 'Ctrl+y':
      case 'Ctrl+Y':
      case 'Ctrl+Shift+z':
      case 'Ctrl+Shift+Z':
        return run(() => travel(1));
      case 'Ctrl+s':
      case 'Ctrl+S':
        return run(onSave);
      case 'Ctrl+r':
      case 'Ctrl+R':
        return run(() => commit((m) => addNetwork(m, pouIndex, sel ? sel.net + 1 : pou.networks.length)));
      case 'Delete':
        return run(() => commit((m) => remove(m, sel)));
      case 'Enter':
        return run(() => {
          if (sel?.kind !== 'element') return;
          const elKind = findEl(model, sel.pou, sel.id)?.el.kind;
          if (elKind === 'contact' || elKind === 'coil' || elKind === 'jump') {
            setInlineEdit({ net: sel.net, id: sel.id, token: Date.now() });
          } else {
            setFocusReq({ id: sel.id, token: Date.now() });
          }
        });
      case 'Alt+ArrowUp':
      case 'Alt+ArrowDown':
        return run(() => sel && commit((m) => moveNetwork(m, pouIndex, sel.net, key === 'Alt+ArrowUp' ? -1 : 1)));
      case 'ArrowUp':
      case 'ArrowDown': {
        const to = Math.max(0, Math.min(pou.networks.length - 1, (sel ? sel.net : -1) + (key === 'ArrowUp' ? -1 : 1)));
        return run(() => pou.networks[to] && setSel({ kind: 'network', pou: pouIndex, net: to }));
      }
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'Shift+ArrowLeft':
      case 'Shift+ArrowRight': {
        const rung = pou.networks[net]?.rung;
        if (!rung) return;
        const by = key.endsWith('Left') ? -1 : 1;
        return run(() => {
          if (key.startsWith('Shift') && sel?.kind === 'element') {
            const at = locate(rung, sel.to ?? sel.id);
            const series = at ? seriesAt(rung, at.path) : null;
            const next = at && series ? series[at.index + by] : undefined;
            if (next?.t === 'el') setSel({ ...sel, to: next.el.id });
            return;
          }
          const order = elementsOf(rung);
          const now = sel?.kind === 'element' ? order.findIndex((x) => x.id === (sel.to ?? sel.id)) : by > 0 ? -1 : order.length;
          const next = order[now + by];
          if (next) setSel({ kind: 'element', pou: pouIndex, net, id: next.id, to: null });
        });
      }
      default:
        return undefined;
    }
  };

  if (unreadable !== null) {
    return (
      <>
        <div className="notice notice--bad" role="alert" data-testid="ld-editor-unreadable">
          <p>The diagram cannot be edited: {unreadable}.</p>
        </div>
        {fallback}
      </>
    );
  }
  if (!session || !model || !pou || !pouSource) return <p className="muted">Reading the diagram…</p>;

  const isProgram = program !== null ? pou.name.toLowerCase() === program.toLowerCase() : pou.pouType === 'program';
  const drawnOf = session.drawn[pouIndex] ?? [];
  function selectPoint(s: Sel) {
    if (draft) {
      const rung = pou?.networks[draft.net]?.rung;
      const target = rung && ladderDestination(rung, draft, s);
      if (target == null) return refuse('Choose a point on the same path.');
      choose(draft.picking, target);
    } else if (link.wire?.cut) {
      if (s.kind === 'element' && s.net === link.wire.net && (s.id === link.wire.from || s.id === link.wire.to)) cancel();
      else refuse('Reconnect the highlighted ports first.');
    } else {
      link.set(null);
      setSel(s);
      setMessage(null);
    }
    root.current?.focus({ preventScroll: true });
  }
  const rung = draft && pou.networks[draft.net]?.rung;
  const track = rung && draft && ladderTrack(rung, draft);
  const editing: LadderDraft | null =
    draft && track
      ? {
          plan: draft,
          track,
          vars: suggestions,
          choose,
          update: changeDraft,
          cancel,
          append,
          finish: () => finish(draft),
          call: () => setCatalogAt({ selection: sel ?? { kind: 'network', pou: pouIndex, net: draft.net }, source: text }),
        }
      : null;

  return (
    <div className="ld-editor" data-testid="ld-editor" tabIndex={0} ref={root} onKeyDown={onKey} aria-keyshortcuts="Alt+W Alt+Shift+W" aria-label="Ladder Diagram editor">
      {catalogAt && catalogAt.source === text && (
        <CallCatalog
          site="ld"
          vars={stagedVars}
          own={own}
          exclude={pouSource.name}
          stateless={pou.pouType === 'function'}
          close={() => setCatalogAt(null)}
          onPick={(choice) =>
            place(
              {
                id: 'box:' + choice.def.name,
                name: choice.def.name,
                symbol: choice.def.name,
                spec: { kind: 'box', type: choice.def.name },
              },
              catalogAt.selection,
              choice
            )
          }
        />
      )}
      <div className="toolbar ld-editor__bar" role="toolbar" aria-label="Favourites" data-testid="ld-favourites">
        <Favourites />
        <span className="toolbar__sep" aria-hidden />
        <button type="button" className="btn" data-testid="ld-undo" disabled={pending || session.at === 0} onClick={() => travel(-1)} title="Undo (Ctrl+Z)">
          <Undo size={13} aria-hidden /> Undo
        </button>
        <button
          type="button"
          className="btn"
          data-testid="ld-redo"
          disabled={pending || session.at >= session.history.length - 1}
          onClick={() => travel(1)}
          title="Redo (Ctrl+Y)"
        >
          <Redo size={13} aria-hidden /> Redo
        </button>
        <button
          type="button"
          className="btn"
          data-testid="ld-add-network"
          disabled={pending}
          onClick={() => commit((m) => addNetwork(m, pouIndex, sel ? sel.net + 1 : pou.networks.length))}
          title="Add a network after the selected one (Ctrl+R)"
        >
          <Plus size={13} aria-hidden /> Network
        </button>
      </div>
      {note && (
        <p className="muted" role="status" data-testid="ld-edit-note">
          {note}
        </p>
      )}
      {message && (
        <p className="form__error" role="alert" data-testid="ld-edit-error">
          {message}
        </p>
      )}
      <div className="ld-editor__body">
        <div className="ld-editor__networks" data-testid="ld-networks">
          {ldPous.length > 1 && (
            <div className="inspector__tabs" role="tablist" aria-label="POUs of the document">
              {ldPous.map(({ i, p }) => (
                <button
                  key={p.name}
                  type="button"
                  role="tab"
                  aria-selected={i === pouIndex}
                  className="inspector__tab"
                  data-testid="ld-pou-tab"
                  disabled={pending}
                  onClick={() => {
                    link.set(null);
                    setPouIndex(i);
                    setSel(null);
                  }}
                >
                  {p.name} <span className="muted">{p.pouType}</span>
                </button>
              ))}
            </div>
          )}
          {!isProgram && (
            <p className="muted" data-testid="ld-pou-not-live">
              A {pou.pouType === 'function' ? 'function' : 'function block'} has no state of its own to draw: each call or instance has its own.
            </p>
          )}
          {pou.networks.length === 0 && (
            <p className="muted" data-testid="ld-no-networks">
              No network yet. Add one (Ctrl+R).
            </p>
          )}
          {pou.networks.map((net, n) => {
            const drawn = drawnOf.find((d) => d.key === net.key) ?? { key: net.key, ids: [], top: 0, bottom: 0 };
            return (
              <NetworkView
                key={net.key}
                n={n}
                net={net}
                drawn={drawn}
                pouIndex={pouIndex}
                drawnPou={drawnPou}
                live={isProgram ? live : null}
                diagnostics={diagnostics.filter((d) => d.element?.pou === pou.name && d.element.local_id != null && drawn.ids.includes(d.element.local_id))}
                sel={sel?.pou === pouIndex && sel.net === n ? sel : null}
                own={own}
                baseVars={pouSource.vars}
                pou={pou}
                problems={problems}
                count={pou.networks.length}
                onSelect={(s) => {
                  setPopover(null);
                  setInlineEdit(null);
                  selectPoint(s);
                }}
                onInlineEdit={(id) => {
                  setPopover(null);
                  selectPoint({ kind: 'element', pou: pouIndex, net: n, id, to: null });
                  setInlineEdit({ net: n, id, token: Date.now() });
                }}
                onOpenParams={(id, anchor) => {
                  setInlineEdit(null);
                  selectPoint({ kind: 'element', pou: pouIndex, net: n, id, to: null });
                  setPopover((cur) => (cur?.kind === 'params' && cur.id === id ? null : { kind: 'params', net: n, id, anchor }));
                }}
                onOpenPins={(id, anchor) => {
                  setInlineEdit(null);
                  selectPoint({ kind: 'element', pou: pouIndex, net: n, id, to: null });
                  setPopover((cur) => (cur?.kind === 'pins' && cur.id === id ? null : { kind: 'pins', net: n, id, anchor }));
                }}
                onOpenCtx={(id, anchor) => {
                  setInlineEdit(null);
                  selectPoint({ kind: 'element', pou: pouIndex, net: n, id, to: null });
                  setPopover({ kind: 'ctx', net: n, id, anchor });
                }}
                popover={popover?.net === n ? popover : null}
                onClosePopover={() => setPopover(null)}
                inlineEdit={inlineEdit?.net === n ? inlineEdit : null}
                onCloseInline={() => {
                  setInlineEdit(null);
                  backToDiagram();
                }}
                suggestions={suggestions}
                vars={vars}
                onEdit={(f) => commit(f)}
                onDeclare={(name, type, section) =>
                  declareWith(
                    projectId,
                    { name, type, section },
                    () => commit((m) => declareVariable(m, pouIndex, { name, type, section }, pouSource.vars)),
                    refuse,
                    setNote
                  )
                }
                locked={pending}
                draft={editing?.plan.net === n ? editing : null}
                cut={link.wire?.cut && link.wire.net === n && !draft ? link.wire : null}
                onReconnect={cancel}
                onWire={(e) => {
                  if (pending || !net.rung || !link.select(e, n)) return false;
                  setSel(null);
                  setMessage(null);
                  root.current?.focus({ preventScroll: true });
                  return true;
                }}
                onStart={(s, move) => startPath(s, move)}
                onSpan={(first, last) => !pending && startPath({ kind: 'element', pou: pouIndex, net: n, id: first, to: last })}
                onInvalidDrop={refuse}
                onReorder={(id, destination) => commit((m) => moveInstruction(m, { kind: 'element', pou: pouIndex, net: n, id, to: null }, destination))}
                onDrop={(s) => {
                  const fromTree = treeCall.current;
                  if (fromTree) {
                    treeCall.current = null;
                    const def = own.find((d) => d.name === fromTree && d.name.toUpperCase() !== pouSource.name.toUpperCase());
                    if (!def) return refuse('The project library must check successfully before this call can be placed.');
                    place({ id: 'box:' + def.name, name: def.name, symbol: def.name, spec: { kind: 'box', type: def.name } }, s, {
                      def,
                      declare: def.kind === 'functionBlock',
                      text: '',
                    });
                    return;
                  }
                  const x = dragged.current;
                  dragged.current = null;
                  if (x) place(x, s);
                }}
                onHeader={(what, value) =>
                  commit((m, ids) => (what === 'label' ? setLabel(m, ids, pouIndex, n, value) : setHeader(m, ids, pouIndex, n, what, value)))
                }
                onMove={(by) => commit((m) => moveNetwork(m, pouIndex, n, by))}
                onDelete={() => commit((m) => remove(m, { kind: 'network', pou: pouIndex, net: n }))}
                onInsertAbove={() => commit((m) => addNetwork(m, pouIndex, n))}
              >
                {link.wire?.net === n && !draft && <WireTools wire={link.wire} label={connection?.label} disconnect={disconnect} reconnect={cancel} cancel={cancel} />}
              </NetworkView>
            );
          })}
          {!pending && sel?.pou === pouIndex && (sel.kind === 'element' || sel.kind === 'gap') && (() => {
            const net = pou.networks[sel.net];
            if (!net?.rung) return null;
            if (sel.kind === 'gap') {
              return (
                <DiagramInspectorPortal selectionKey={`ld:${pouIndex}:${sel.net}:gap:${sel.path.join('.')}:${sel.index}`} title={`Network ${sel.net + 1} · Insertion point`} badge="LD">
                  <div className="diag-props" data-testid="ld-fields">
                    <div className="diag-props__header">
                      <span className="diag-props__identity">
                        <strong>Insertion point</strong>
                        <span className="muted">Network {sel.net + 1}</span>
                      </span>
                      <div className="ld-selection-tools diag-props__actions">
                        <button className="btn" type="button" onClick={() => startPath(sel, false)}>
                          Branch here
                        </button>
                      </div>
                    </div>
                  </div>
                </DiagramInspectorPortal>
              );
            }
            const el = findEl(model, pouIndex, sel.id)?.el ?? null;
            if (!el) return null;
            const atLoc = locate(net.rung, el.id);
            const series = atLoc ? seriesAt(net.rung, atLoc.path) : null;
            const range = atLoc && series ? reorderRange(series, atLoc.index) : null;
            const elTitle =
              el.kind === 'block'
                ? `${el.typeName || 'Box'}${el.instance ? ` · ${el.instance}` : ''}`
                : el.kind === 'contact' || el.kind === 'coil' || el.kind === 'jump'
                  ? `${el.kind[0]!.toUpperCase()}${el.kind.slice(1)}${el.operand ? ` · ${el.operand}` : ''}`
                  : 'Return';
            const selectionTools =
              atLoc && ['block', 'contact'].includes(el.kind) ? (
                <div className="ld-selection-tools diag-props__actions">
                  <button className="btn" type="button" onClick={() => startPath(sel, false)}>
                    Branch
                  </button>
                  {atLoc.path.length > 0 && (
                    <button className="btn" type="button" onClick={() => startPath(sel, true)}>
                      Move branch
                    </button>
                  )}
                  <button className="btn" type="button" disabled={!range || atLoc.index === range.first} onClick={() => commit((m) => moveInstruction(m, sel, atLoc.index - 1))}>
                    Move left
                  </button>
                  <button className="btn" type="button" disabled={!range || atLoc.index === range.last} onClick={() => commit((m) => moveInstruction(m, sel, atLoc.index + 1))}>
                    Move right
                  </button>
                </div>
              ) : el.kind === 'coil' && atLoc && atLoc.path.length > 0 ? (
                <div className="ld-selection-tools diag-props__actions">
                  <button className="btn" type="button" onClick={() => startPath(sel, true)}>
                    Move branch
                  </button>
                </div>
              ) : null;
            return (
              <DiagramInspectorPortal
                selectionKey={`ld:${pouIndex}:${sel.net}:${el.id}`}
                title={elTitle}
                badge="LD"
                needsFocus={focusReq?.id === el.id && inlineEdit?.id !== el.id}
              >
                <ElementFields
                  key={`${el.id}`}
                  el={el}
                  focus={focusReq?.id === el.id && inlineEdit?.id !== el.id ? focusReq.token : 0}
                  onFocused={() => setFocusReq(null)}
                  inlineActive={inlineEdit?.id === el.id}
                  paramsPopoverOpen={popover?.kind === 'params' && popover.id === el.id}
                  selectionTools={selectionTools}
                  suggestions={suggestions}
                  vars={vars}
                  own={own}
                  problems={problems?.elements.get(el.id) ?? []}
                  compiler={diagnostics.filter((d) => d.element?.pou === pou.name && d.element.local_id === el.id).map((d) => d.message)}
                  onEdit={(f) => commit(f)}
                  onDeclare={(name, type, section) =>
                    declareWith(
                      projectId,
                      { name, type, section },
                      () => commit((m) => declareVariable(m, pouIndex, { name, type, section }, pouSource.vars)),
                      refuse,
                      setNote
                    )
                  }
                  pouIndex={pouIndex}
                  isProgram={pou.pouType === 'program'}
                  paramOverrides={paramsOfInstance(pouSource.vars, pou, el.instance)}
                  onLeave={backToDiagram}
                />
              </DiagramInspectorPortal>
            );
          })()}
          <button
            type="button"
            className="btn btn--flat"
            onClick={() => commit((m) => addNetwork(m, pouIndex, pou.networks.length))}
            data-testid="ld-add-network-end"
            disabled={pending}
          >
            <Plus size={13} aria-hidden /> Add network
          </button>
        </div>
      </div>
    </div>
  );
}

/** One network: its number, title, label and comment, and its clean schematic drawing with on-canvas popovers. */
function NetworkView({
  n,
  net,
  drawn,
  pouIndex,
  drawnPou,
  live,
  diagnostics,
  sel,
  own,
  baseVars,
  pou,
  problems,
  count,
  onSelect,
  onInlineEdit,
  onOpenParams,
  onOpenPins,
  onOpenCtx,
  popover,
  onClosePopover,
  inlineEdit,
  onCloseInline,
  suggestions,
  vars,
  onEdit,
  onDeclare,
  locked,
  draft,
  cut,
  onReconnect,
  onWire,
  onStart,
  onSpan,
  onInvalidDrop,
  onReorder,
  onDrop,
  onHeader,
  onMove,
  onDelete,
  onInsertAbove,
  children,
}: {
  n: number;
  net: DocModel['pous'][number]['networks'][number];
  drawn: Drawn;
  pouIndex: number;
  drawnPou: LdPou | null;
  live: LadderLive | null;
  diagnostics: Diagnostic[];
  sel: Sel | null;
  own: BoxDef[];
  baseVars: readonly VarInfo[];
  pou: DocModel['pous'][number];
  problems: ReturnType<typeof check> | null;
  count: number;
  onSelect: (s: Sel) => void;
  onInlineEdit: (id: number) => void;
  onOpenParams: (id: number, anchor: AnchorBox) => void;
  onOpenPins: (id: number, anchor: AnchorBox) => void;
  onOpenCtx: (id: number, anchor: AnchorBox) => void;
  popover:
    | { kind: 'params'; net: number; id: number; anchor: AnchorBox }
    | { kind: 'pins'; net: number; id: number; anchor: AnchorBox }
    | { kind: 'ctx'; net: number; id: number; anchor: AnchorBox }
    | null;
  onClosePopover: () => void;
  inlineEdit: { net: number; id: number; token: number } | null;
  onCloseInline: () => void;
  suggestions: VarInfo[];
  vars: VarInfo[];
  onEdit: (f: (m: DocModel, ids: Ids) => Edited) => void;
  onDeclare: (name: string, type: string, section: Section) => void;
  locked: boolean;
  draft: LadderDraft | null;
  cut: Wire | null;
  onReconnect: () => void;
  onWire: (e: React.MouseEvent) => boolean;
  onStart: (s: Sel, move: boolean) => void;
  onSpan: (first: number, last: number) => void;
  onInvalidDrop: (reason: string) => void;
  onReorder: (id: number, destination: number) => void;
  onDrop: (s: Sel) => void;
  onHeader: (what: 'title' | 'comment' | 'label', value: string) => void;
  onMove: (by: -1 | 1) => void;
  onDelete: () => void;
  onInsertAbove: () => void;
  children: ReactNode;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState<SVGSVGElement | null>(null);
  const [box, setBox] = useState('');
  const view = drawnPou ? networkPou(drawnPou, drawn) : null;
  useLayoutEffect(() => {
    const found = holder.current?.querySelector<SVGSVGElement>('svg[data-testid="ld-diagram"]') ?? null;
    const now = found ? `${found.getAttribute('viewBox')}|${found.getAttribute('width')}|${found.getAttribute('height')}` : '';
    if (found !== svg) setSvg(found);
    if (now !== box) setBox(now);
  });
  const number = n + 1;
  const selectAt = (target: Element, shift: boolean) => {
    const g = target.closest('[data-testid="ld-element"]');
    const id = g ? Number(g.getAttribute('data-local-id')) : NaN;
    const rung = net.rung;
    if (rung && Number.isFinite(id)) {
      const owner = elementsOf(rung).find((e) => e.id === id || e.outputs.some((p) => p.varId === id) || e.inputs.some((p) => p.varId === id));
      if (owner) {
        onSelect(
          shift && sel?.kind === 'element' ? { ...sel, to: owner.id } : { kind: 'element', pou: pouIndex, net: n, id: owner.id, to: null }
        );
        return;
      }
    }
    const link = target.closest('[data-testid="ld-link"]');
    const to = link ? Number(link.getAttribute('data-to')) : NaN;
    const at = rung && Number.isFinite(to) ? locate(rung, to) : null;
    if (at) {
      onSelect({ kind: 'gap', pou: pouIndex, net: n, path: at.path, index: at.index });
      return;
    }
    onSelect({ kind: 'network', pou: pouIndex, net: n });
  };
  // Where each element of the rung is drawn, in the drawing's coordinates.
  const captions = new Map<number, string>();
  const places = new Map<number, { x: number; y: number; w: number; h: number; line: number }>();
  for (const e of view?.view.elements ?? []) {
    const b = boxOf(e);
    const caption = e.kind === 'block' ? e.instanceName : e.kind === 'contact' || e.kind === 'coil' ? e.variable : null;
    if (caption) captions.set(e.localId, caption);
    const pin = e.kind === 'block' ? 30 : b.h / 2;
    places.set(e.localId, { ...b, line: b.y + (e.inputs[0]?.at?.y ?? pin) });
  }
  if (net.rung) {
    for (const el of elementsOf(net.rung)) {
      const p = places.get(el.id);
      const drawnEl = view?.view.elements.find((element) => element.localId === el.id);
      if (p && el.kind === 'block') {
        const idx = Math.max(0, el.inputs.findIndex((i) => i.formal === el.powerIn));
        p.line = p.y + (drawnEl?.inputs[idx]?.at?.y ?? 30 + 20 * idx);
      }
    }
  }
  const leftRail = view?.view.elements.find((e) => e.kind === 'leftPowerRail');
  const railRight = leftRail ? leftRail.x + (leftRail.width ?? 3) : 3;
  const gaps = net.rung ? gapsOf(net.rung, places, railRight) : [];
  const selected =
    sel?.kind === 'element' && net.rung
      ? (() => {
          const at = locate(net.rung, sel.id);
          const end = locate(net.rung, sel.to ?? sel.id);
          const series = at ? seriesAt(net.rung, at.path) : null;
          if (!at || !end || !series || at.path.join() !== end.path.join()) return [sel.id];
          const [a, b] = [Math.min(at.index, end.index), Math.max(at.index, end.index)];
          return series.slice(a, b + 1).flatMap((item) => (item.t === 'el' ? [item.el.id] : item.branches.flatMap(elementsOf).map((e) => e.id)));
        })()
      : [];
  const preview = !!draft || !!cut;
  const start = useRef<(DragOrigin & { pointer: number; x: number; y: number }) | null>(null);
  const suppress = useRef(false);
  const [dragging, setDragging] = useState<DragOrigin | null>(null);
  const lifted = new Set<number>();
  const held = draft?.track.held;
  for (const el of held ? elementsOf(held) : dragging ? [dragging.el] : []) {
    lifted.add(el.id);
    for (const pin of [...el.inputs, ...el.outputs]) if (pin.varId !== null) lifted.add(pin.varId);
  }
  // Reuse the lane that just opened up instead of leaving an empty row.
  let bottom = 50;
  if (draft) {
    for (const e of view?.view.elements ?? []) {
      if (held && (lifted.has(e.localId) || e.kind === 'leftPowerRail' || e.kind === 'rightPowerRail')) continue;
      const p = places.get(e.localId)!;
      bottom = Math.max(bottom, p.y + p.h);
    }
  }
  const stopDrag = useCallback(() => {
    const drag = start.current;
    start.current = null;
    const node = holder.current;
    if (drag && node?.hasPointerCapture(drag.pointer)) node.releasePointerCapture(drag.pointer);
    node?.style.removeProperty('--ld-drag');
    node?.querySelector('.ld-target')?.classList.remove('ld-target');
    setDragging(null);
  }, []);
  useLayoutEffect(() => {
    if (!dragging) return;
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      stopDrag();
    };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', stopDrag);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', stopDrag);
    };
  }, [dragging, stopDrag]);
  useLayoutEffect(() => stopDrag(), [net, locked, stopDrag]);
  const nearest = (x: number, y: number) => {
    const bounds = svg?.getBoundingClientRect();
    if (!bounds || !svg || !bounds.width || !bounds.height) return;
    const view = svg.viewBox.baseVal;
    const localX = view.x + ((x - bounds.left) * view.width) / bounds.width;
    const localY = view.y + ((y - bounds.top) * view.height) / bounds.height;
    return gaps
      .filter((g) => Math.abs(g.x - localX) < 23 && Math.abs(g.y - localY) < 25)
      .sort((a, b) => Math.hypot(a.x - localX, a.y - localY) - Math.hypot(b.x - localX, b.y - localY))[0];
  };
  const ownProblems = net.rung ? elementsOf(net.rung).filter((e) => (problems?.elements.get(e.id) ?? []).length > 0) : [];
  return (
    <section
      className={`ld-network${sel ? ' is-selected' : ''}`}
      data-testid="ld-network"
      data-network={number}
      data-kept={net.rung === null ? 'true' : undefined}
      aria-label={`Network ${number}${net.title ? `: ${net.title}` : ''}`}
    >
      <NetworkHeader
        locked={locked}
        language="ld"
        number={number}
        count={count}
        net={net}
        onSelect={() => onSelect({ kind: 'network', pou: pouIndex, net: n })}
        onHeader={onHeader}
        onMove={onMove}
        onDelete={onDelete}
        onInsertAbove={onInsertAbove}
      />
      {net.rung === null && (
        <p className="muted" data-testid="ld-network-kept">
          Kept as the document has it: {net.why}. It can be moved, deleted, titled and commented; its elements are written back as they are.
        </p>
      )}
      <div
        style={draft ? { paddingBottom: held ? 36 : 64 } : undefined}
        className={dragging ? 'ld-network__diagram ld-moving' : 'ld-network__diagram'}
        role="group"
        aria-label={`Network ${number} diagram`}
        tabIndex={0}
        ref={holder}
        onPointerEnter={(e) => e.currentTarget.toggleAttribute('data-mouse', e.pointerType === 'mouse')}
        onPointerLeave={(e) => e.currentTarget.removeAttribute('data-mouse')}
        onClick={(e) => {
          if (suppress.current) {
            suppress.current = false;
            return;
          }
          if (!onWire(e)) selectAt(e.target as Element, e.shiftKey);
        }}
        onDoubleClick={(e) => {
          if (locked || !net.rung) return;
          const g = (e.target as Element).closest('[data-testid="ld-element"]');
          const id = g ? Number(g.getAttribute('data-local-id')) : NaN;
          if (!Number.isFinite(id)) return;
          const hit = elementsOf(net.rung).find((x) => x.id === id);
          if (!hit) return;
          if (hit.kind === 'contact' || hit.kind === 'coil' || hit.kind === 'jump') {
            e.stopPropagation();
            onInlineEdit(hit.id);
          }
        }}
        onContextMenu={(e) => {
          if (locked || !net.rung) return;
          const g = (e.target as Element).closest('[data-testid="ld-element"]');
          const id = g ? Number(g.getAttribute('data-local-id')) : NaN;
          if (!Number.isFinite(id)) return;
          const hit = elementsOf(net.rung).find((x) => x.id === id);
          if (!hit) return;
          e.preventDefault();
          e.stopPropagation();
          const hostRect = holder.current?.getBoundingClientRect();
          const anchor: AnchorBox = {
            x: e.clientX - (hostRect?.left ?? 0),
            y: e.clientY - (hostRect?.top ?? 0),
            w: 0,
            h: 0,
            pixel: true,
          };
          if (hit.kind === 'block') onOpenPins(hit.id, anchor);
          else onOpenCtx(hit.id, anchor);
        }}
        onPointerDown={(e) => {
          suppress.current = false;
          if (e.pointerType !== 'mouse' || e.button !== 0 || !net.rung || locked) return;
          const target = (e.target as Element).closest('[data-testid="ld-element"]');
          const id = Number(target?.getAttribute('data-local-id'));
          const origin = target && locate(net.rung, id);
          if (!origin) return;
          const series = seriesAt(net.rung, origin.path);
          const item = series?.[origin.index];
          const bounds = series && reorderRange(series, origin.index);
          if (!bounds || item?.t !== 'el') return;
          start.current = { ...origin, ...bounds, el: item.el, pointer: e.pointerId, x: e.clientX, y: e.clientY };
        }}
        onPointerMove={(e) => {
          const s = start.current;
          if (!s || s.pointer !== e.pointerId || !e.buttons || !net.rung) return;
          if (!dragging) {
            if (Math.hypot(e.clientX - s.x, e.clientY - s.y) < 6) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            suppress.current = true;
            setDragging(s);
          }
          e.currentTarget.style.setProperty('--ld-drag', `translate(${e.clientX - s.x}px, ${e.clientY - s.y - 46}px)`);
          const at = nearest(e.clientX, e.clientY);
          const to = at && dropTarget(s, at).to;
          e.currentTarget
            .querySelectorAll('.ld-gap')
            .forEach((el) =>
              el.classList.toggle(
                'ld-target',
                at !== undefined && to !== undefined && to !== s.index &&
                  el.getAttribute('data-path') === at.path.join('.') &&
                  el.getAttribute('data-index') === String(at.index)
              )
            );
        }}
        onLostPointerCapture={stopDrag}
        onPointerCancel={stopDrag}
        onPointerUp={(e) => {
          const from = start.current;
          if (!from || e.pointerId !== from.pointer) return;
          const captured = e.currentTarget.hasPointerCapture(e.pointerId);
          stopDrag();
          if (!net.rung || !captured) return;
          const dest = nearest(e.clientX, e.clientY);
          if (!dest) return;
          const result = dropTarget(from, dest);
          if (result.to === undefined) return onInvalidDrop(result.error);
          if (result.to !== from.index) onReorder(from.el.id, result.to);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const g = (e.target as Element).closest('[data-testid="ld-element"]');
          const id = g ? Number(g.getAttribute('data-local-id')) : NaN;
          const owner = net.rung && Number.isFinite(id) ? elementsOf(net.rung).find((x) => x.id === id) : undefined;
          onDrop(owner ? { kind: 'element', pou: pouIndex, net: n, id: owner.id, to: null } : { kind: 'network', pou: pouIndex, net: n });
        }}
      >
        {view && (
          <PouView
            lifted={lifted}
            dragging={!!dragging}
            pou={view.view}
            live={live}
            diagnostics={diagnostics.map((d) => (d.element ? { ...d, element: { ...d.element, y: (d.element.y ?? 0) + view.dy } } : d))}
          />
        )}
        <Overlay svg={svg}>
          {selected.map((id) => {
            if (lifted.has(id)) return null;
            const p = places.get(id);
            return p ? <rect key={`sel${id}`} data-testid="ld-selected" data-local-id={id} {...outline(p, captions.get(id), 6)} rx={4} fill="none" stroke="var(--c-focus)" strokeWidth={2} /> : null;
          })}
          {ownProblems.map((e) => {
            if (lifted.has(e.id)) return null;
            const p = places.get(e.id);
            return p ? (
              <rect key={`p${e.id}`} data-testid="ld-problem" data-local-id={e.id} {...outline(p, captions.get(e.id), 3)} rx={4} fill="none" stroke="var(--c-warn)" strokeDasharray="3 2">
                <title>{(problems?.elements.get(e.id) ?? []).join(' ')}</title>
              </rect>
            ) : null;
          })}
          {!preview &&
            net.rung &&
            elementsOf(net.rung)
              .filter((e) => e.kind === 'block' && !lifted.has(e.id))
              .map((e) => {
                const p = places.get(e.id);
                if (!p) return null;
                const def = findBox(e.typeName, own);
                const paramsTotal = def?.parameters?.length ?? 0;
                const overrides = paramsTotal > 0 ? paramsOfInstance(baseVars, pou, e.instance) : {};
                const paramsSet = (def?.parameters ?? []).filter((param) =>
                  Object.keys(overrides).some((k) => k.toLowerCase() === param.name.toLowerCase() && (overrides[k] ?? '') !== '')
                ).length;
                const hid = hiddenPinsOf(e, def);
                return (
                  <BlockCanvasBadges
                    key={`b${e.id}`}
                    id={e.id}
                    x={p.x}
                    y={p.y}
                    w={p.w}
                    h={p.h}
                    paramsTotal={paramsTotal}
                    paramsSet={paramsSet}
                    hiddenPins={hid.inputs.length + hid.outputs.length}
                    onOpenParams={() => onOpenParams(e.id, { x: p.x, y: p.y, w: p.w, h: p.h })}
                    onSelectBox={() => onOpenPins(e.id, { x: p.x, y: p.y, w: p.w, h: p.h })}
                  />
                );
              })}
          {draft && <LadderBranchTrace draft={draft} places={places} bottom={bottom} rail={railRight} />}
          {cut && <LooseWire wire={cut} connect={onReconnect} />}
          {!preview &&
            gaps.map((g) => (
              <rect
                key={`g${g.path.join('.')}:${g.index}`}
                className="ld-gap"
                data-testid="ld-gap"
                onPointerDown={(e) => {
                  if (e.pointerType !== 'mouse' || e.button !== 0 || !net.rung) return;
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerUp={(e) => {
                  if (e.pointerType !== 'mouse' || !e.currentTarget.hasPointerCapture(e.pointerId) || !net.rung) return;
                  const dest = nearest(e.clientX, e.clientY);
                  if (!dest || g.index === dest.index || g.path.join() !== dest.path.join()) return;
                  const lane = seriesAt(net.rung, g.path);
                  const a = lane?.[Math.min(g.index, dest.index)],
                    b = lane?.[Math.max(g.index, dest.index) - 1];
                  if (a?.t === 'el' && b?.t === 'el') {
                    suppress.current = true;
                    onSpan(a.el.id, b.el.id);
                  }
                }}
                display={dragging && (dropTarget(dragging, g).to ?? dragging.index) === dragging.index ? 'none' : undefined}
                data-path={g.path.join('.')}
                data-index={g.index}
                data-selected={sameGap(sel, g) ? 'true' : undefined}
                x={g.x - 5}
                y={g.y - 5}
                width={10}
                height={10}
                rx={2.5}
                fill={sameGap(sel, g) ? 'var(--c-focus)' : 'var(--c-surface)'}
                stroke="var(--c-text-muted)"
                onClick={(e) => {
                  e.stopPropagation();
                  if (suppress.current) {
                    suppress.current = false;
                    return;
                  }
                  onSelect({ kind: 'gap', pou: pouIndex, net: n, path: g.path, index: g.index });
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onDrop({ kind: 'gap', pou: pouIndex, net: n, path: g.path, index: g.index });
                }}
              >
                <title>Insert here</title>
              </rect>
            ))}
        </Overlay>
        {!preview && inlineEdit && net.rung && (() => {
          const hit = elementsOf(net.rung).find((x) => x.id === inlineEdit.id);
          const p = places.get(inlineEdit.id);
          if (!hit || !p || (hit.kind !== 'contact' && hit.kind !== 'coil' && hit.kind !== 'jump')) return null;
          const px = anchorToPixels(p, holder.current, svg);
          const bools = suggestions.filter((v) => v.type.toUpperCase() === 'BOOL');
          const declareNow = (text: string) => {
            const name =
              /^[A-Za-z_]\w*$/.test(text.trim()) && !vars.some((v) => v.name.toLowerCase() === text.trim().toLowerCase()) ? text.trim() : null;
            if (!name) return;
            const proposed = declarationFor(hit, {}, own);
            if (proposed.type !== '') onDeclare(name, proposed.type, proposed.section);
          };
          return (
            <div
              className="canvas-inline"
              data-testid="ld-inline-operand"
              style={{ left: `${Math.max(4, Math.round(px.left - 18))}px`, top: `${Math.max(4, Math.round(px.top - 26))}px` }}
              onClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
            >
              <OperandField
                label={`Operand of ${hit.kind} ${hit.id}`}
                testId="ld-operand"
                value={hit.operand}
                suggestions={hit.kind === 'jump' ? [] : bools.length > 0 ? bools : suggestions}
                focusToken={inlineEdit.token}
                onCommit={(text) => onEdit((m, ids) => setOperand(m, ids, pouIndex, hit.id, text))}
                onDeclare={
                  hit.kind === 'jump'
                    ? undefined
                    : (text) => {
                        onEdit((m, ids) => setOperand(m, ids, pouIndex, hit.id, text));
                        declareNow(text);
                      }
                }
                onLeave={onCloseInline}
              />
            </div>
          );
        })()}
        {!preview && popover && net.rung && (() => {
          const hit = elementsOf(net.rung).find((x) => x.id === popover.id);
          if (!hit) return null;
          const atLoc = locate(net.rung, hit.id);
          const series = atLoc ? seriesAt(net.rung, atLoc.path) : null;
          const range = atLoc && series ? reorderRange(series, atLoc.index) : null;
          const hitSel: Sel = { kind: 'element', pou: pouIndex, net: n, id: hit.id, to: null };
          if (popover.kind === 'params' && hit.kind === 'block') {
            const def = findBox(hit.typeName, own);
            if (!def || !def.parameters?.length) return null;
            const liveBox = places.get(hit.id);
            const liveAnchor = !popover.anchor.pixel && liveBox ? { x: liveBox.x, y: liveBox.y, w: liveBox.w, h: liveBox.h } : popover.anchor;
            return (
              <BlockParamsPopover
                anchor={liveAnchor}
                container={holder.current}
                svg={svg}
                def={def}
                instance={hit.instance}
                vars={vars}
                overrides={paramsOfInstance(baseVars, pou, hit.instance)}
                onSetParam={(param, val) => onEdit((m) => setInstanceParam(m, pouIndex, hit.instance, param, val))}
                onClose={onClosePopover}
              />
            );
          }
          if (popover.kind === 'pins' && hit.kind === 'block') {
            const def = findBox(hit.typeName, own);
            const hid = hiddenPinsOf(hit, def);
            const overrides = paramsOfInstance(baseVars, pou, hit.instance);
            const paramsTotal = def?.parameters?.length ?? 0;
            const paramsSet = (def?.parameters ?? []).filter((param) =>
              Object.keys(overrides).some((k) => k.toLowerCase() === param.name.toLowerCase() && (overrides[k] ?? '') !== '')
            ).length;
            const pins: PinMenuEntry[] = def
              ? [
                  ...def.inputs.map((pin) => {
                    const visible = hit.inputs.some((p) => p.formal.toUpperCase() === pin.name.toUpperCase());
                    const hideable = visible && canHidePin(hit, 'inputs', pin.name, def);
                    return {
                      side: 'inputs' as const,
                      pin,
                      visible,
                      canHide: hideable,
                      reason: pin.name.toUpperCase() === hit.powerIn?.toUpperCase() ? 'Power rail pin cannot be hidden' : 'Clear operand before hiding',
                    };
                  }),
                  ...def.outputs.map((pin) => {
                    const visible = hit.outputs.some((p) => p.formal.toUpperCase() === pin.name.toUpperCase());
                    const hideable = visible && canHidePin(hit, 'outputs', pin.name, def);
                    return {
                      side: 'outputs' as const,
                      pin,
                      visible,
                      canHide: hideable,
                      reason: pin.name.toUpperCase() === hit.powerOut?.toUpperCase() ? 'Power rail pin cannot be hidden' : 'Clear operand before hiding',
                    };
                  }),
                ]
              : [];
            const hideableCount = pins.filter((p) => p.visible && p.canHide).length;
            const actions: ContextAction[] = [
              { label: 'Branch', onClick: () => onStart(hitSel, false) },
              ...(atLoc && atLoc.path.length > 0 ? [{ label: 'Move branch', onClick: () => onStart(hitSel, true) }] : []),
              {
                label: 'Move left',
                disabled: !atLoc || !range || atLoc.index === range.first,
                onClick: () => atLoc && onReorder(hit.id, atLoc.index - 1),
              },
              {
                label: 'Move right',
                disabled: !atLoc || !range || atLoc.index === range.last,
                onClick: () => atLoc && onReorder(hit.id, atLoc.index + 1),
              },
              { label: 'Delete block', danger: true, onClick: () => onEdit((m) => remove(m, hitSel)) },
            ];
            const liveBox = places.get(hit.id);
            const liveAnchor = !popover.anchor.pixel && liveBox ? { x: liveBox.x, y: liveBox.y, w: liveBox.w, h: liveBox.h } : popover.anchor;
            return (
              <BlockPinsMenuPopover
                anchor={liveAnchor}
                container={holder.current}
                svg={svg}
                title={hit.typeName || 'Box'}
                subtitle={hit.instance || undefined}
                pins={pins}
                hideableCount={hideableCount}
                hiddenCount={hid.inputs.length + hid.outputs.length}
                paramsTotal={paramsTotal}
                paramsSet={paramsSet}
                onTogglePin={(side, formal, nextVisible) =>
                  onEdit((m, ids) =>
                    nextVisible ? showPin(m, ids, pouIndex, hit.id, side, formal, own) : hidePin(m, ids, pouIndex, hit.id, side, formal, own)
                  )
                }
                onHideUnused={() => onEdit((m, ids) => hideUnusedPins(m, ids, pouIndex, hit.id, own))}
                onShowAll={() => onEdit((m, ids) => showAllPins(m, ids, pouIndex, hit.id, own))}
                onOpenParams={
                  paramsTotal > 0
                    ? () => {
                        const p = places.get(hit.id);
                        onOpenParams(hit.id, p ? { x: p.x, y: p.y, w: p.w, h: p.h } : popover.anchor);
                      }
                    : undefined
                }
                actions={actions}
                onClose={onClosePopover}
              />
            );
          }
          if (popover.kind === 'ctx') {
            const actions: ContextAction[] = [];
            if (hit.kind === 'contact' || hit.kind === 'coil' || hit.kind === 'jump') {
              actions.push({ label: 'Edit operand inline', onClick: () => onInlineEdit(hit.id) });
            }
            if (hit.kind === 'contact') actions.push({ label: 'Branch', onClick: () => onStart(hitSel, false) });
            if (atLoc && atLoc.path.length > 0 && (hit.kind === 'contact' || hit.kind === 'coil')) {
              actions.push({ label: 'Move branch', onClick: () => onStart(hitSel, true) });
            }
            if (hit.kind === 'contact' && atLoc && range) {
              actions.push(
                { label: 'Move left', disabled: atLoc.index === range.first, onClick: () => onReorder(hit.id, atLoc.index - 1) },
                { label: 'Move right', disabled: atLoc.index === range.last, onClick: () => onReorder(hit.id, atLoc.index + 1) }
              );
            }
            actions.push({ label: `Delete ${hit.kind}`, danger: true, onClick: () => onEdit((m) => remove(m, hitSel)) });
            return (
              <ElementContextMenu
                anchor={popover.anchor}
                container={holder.current}
                svg={svg}
                title={hit.kind[0]!.toUpperCase() + hit.kind.slice(1)}
                subtitle={hit.operand || undefined}
                actions={actions}
                onClose={onClosePopover}
              />
            );
          }
          return null;
        })()}
      </div>
      {(problems?.networks.get(n) ?? []).map((p) => (
        <p key={p} className="muted" data-testid="ld-network-problem">
          {p}
        </p>
      ))}
      {draft && <LadderBranchBar draft={draft} />}
      {children}
    </section>
  );
}

/** The structured Inspector → Properties sheet of the selected LD element. */
function ElementFields({
  el,
  focus,
  onFocused,
  inlineActive,
  paramsPopoverOpen,
  selectionTools,
  suggestions,
  vars,
  own,
  problems,
  compiler,
  onEdit,
  onDeclare,
  pouIndex,
  isProgram,
  paramOverrides,
  onLeave,
}: {
  el: El | null;
  focus: number;
  onFocused: () => void;
  inlineActive: boolean;
  paramsPopoverOpen: boolean;
  selectionTools: ReactNode;
  suggestions: VarInfo[];
  vars: VarInfo[];
  own: BoxDef[];
  problems: string[];
  compiler: string[];
  onEdit: (f: (m: DocModel, ids: Ids) => Edited) => void;
  onDeclare: (name: string, type: string, section: Section) => void;
  pouIndex: number;
  /** Whether the POU is a program: only a program declares a data block. */
  isProgram: boolean;
  paramOverrides: Record<string, string>;
  onLeave: () => void;
}) {
  if (!el) return null;
  const bools = suggestions.filter((v) => v.type.toUpperCase() === 'BOOL');
  const undeclared = (text: string) =>
    /^[A-Za-z_]\w*$/.test(text.trim()) && !vars.some((v) => v.name.toLowerCase() === text.trim().toLowerCase()) ? text.trim() : null;
  const offer = (text: string, where: Parameters<typeof declarationFor>[1], instanceBlock = false) => {
    const name = undeclared(text);
    if (!name) return null;
    const proposed = declarationFor(el, where, own);
    return (
      <DeclareOffer
        name={name}
        // As TIA Portal's call options have it: the instance data block is the first choice.
        proposed={instanceBlock ? { ...proposed, section: INSTANCE_BLOCK_SECTION } : proposed}
        fixedType={where.instance === true}
        instanceBlock={instanceBlock}
        onDeclare={(type, section) => onDeclare(name, type, section)}
      />
    );
  };
  const declareNow = (text: string, where: Parameters<typeof declarationFor>[1]) => {
    const name = undeclared(text);
    const proposed = declarationFor(el, where, own);
    if (name && proposed.type !== '') onDeclare(name, proposed.type, proposed.section);
  };
  let body: ReactNode = null;
  let heading = el.kind === 'block' ? (el.typeName || 'Box') : el.kind[0]!.toUpperCase() + el.kind.slice(1);
  let subHeading = el.kind === 'block' ? el.instance : el.operand;
  if (el.kind === 'contact' || el.kind === 'coil') {
    body = (
      <div className="diag-props__section">
        <div className="diag-props__section-head"><span>General</span></div>
        <div className="diag-props__row--single">
          <label className="diag-props__pin-label">
            <span className="muted">Operand</span>
            <OperandField
              label={`Operand of ${el.kind} ${el.id}`}
              testId={inlineActive ? 'ld-inspector-operand' : 'ld-operand'}
              value={el.operand}
              suggestions={bools.length > 0 ? bools : suggestions}
              focusToken={inlineActive ? 0 : focus}
              onFocused={onFocused}
              onCommit={(text) => onEdit((m, ids) => setOperand(m, ids, pouIndex, el.id, text))}
              onDeclare={(text) => {
                onEdit((m, ids) => setOperand(m, ids, pouIndex, el.id, text));
                declareNow(text, {});
              }}
              onLeave={onLeave}
            />
          </label>
          <label className="diag-props__pin-label">
            <span className="muted">Variant</span>
            <select
              aria-label={`Kind of ${el.kind} ${el.id}`}
              data-testid="ld-variant"
              value={variantOf(el)}
              onChange={(e) => {
                const v = VARIANTS[el.kind]?.find(([k]) => k === e.target.value);
                if (v) onEdit((m, ids) => setVariant(m, ids, pouIndex, el.id, v[2]));
              }}
            >
              {(VARIANTS[el.kind] ?? []).map(([k, text]) => (
                <option key={k} value={k}>
                  {text}
                </option>
              ))}
            </select>
          </label>
          {offer(el.operand, {})}
        </div>
      </div>
    );
  } else if (el.kind === 'jump') {
    body = (
      <div className="diag-props__section">
        <div className="diag-props__section-head"><span>Jump target</span></div>
        <div className="diag-props__row--single">
          <OperandField
            label={`Label jump ${el.id} goes to`}
            testId={inlineActive ? 'ld-inspector-operand' : 'ld-operand'}
            value={el.operand}
            suggestions={[]}
            focusToken={inlineActive ? 0 : focus}
            onFocused={onFocused}
            onCommit={(text) => onEdit((m, ids) => setOperand(m, ids, pouIndex, el.id, text))}
            onLeave={onLeave}
          />
        </div>
      </div>
    );
  } else if (el.kind === 'block') {
    const def = findBox(el.typeName, own);
    const boxes = [...own, ...STANDARD_BOXES].map((d) => ({ name: d.name, type: d.kind === 'functionBlock' ? 'function block' : 'function', section: '' }));
    const needsType = el.typeName === '';
    const dataInputs = el.inputs.filter((p) => p.formal !== el.powerIn);
    const dataOutputs = el.outputs.filter((p) => p.formal !== el.powerOut);
    const hideableCount =
      el.inputs.filter((p) => canHidePin(el, 'inputs', p.formal, def)).length +
      el.outputs.filter((p) => canHidePin(el, 'outputs', p.formal, def)).length;
    const hidden = hiddenPinsOf(el, def);
    body = (
      <div className="diag-props__grid">
        <div className="diag-props__section">
          <div className="diag-props__section-head">
            <span>Block &amp; Pins</span>
            <BlockPinsControl
              hideableCount={hideableCount}
              hidden={hidden}
              onHideUnused={() => onEdit((m, ids) => hideUnusedPins(m, ids, pouIndex, el.id, own))}
              onShowPin={(which, formal) => onEdit((m, ids) => showPin(m, ids, pouIndex, el.id, which, formal, own))}
              onShowAll={() => onEdit((m, ids) => showAllPins(m, ids, pouIndex, el.id, own))}
            />
          </div>
          <div className="diag-props__row--single">
            <label className="diag-props__pin-label">
              <span className="muted">Type</span>
              <OperandField
                label={`Type of box ${el.id}`}
                testId="ld-box-type"
                value={el.typeName}
                suggestions={boxes}
                focusToken={needsType ? focus : 0}
                onFocused={onFocused}
                onCommit={(text) => {
                  const d = findBox(text, own);
                  onEdit((m, ids) => {
                    const typed = setBoxType(m, ids, pouIndex, el.id, text, own);
                    if (!typed.ok || d?.kind !== 'functionBlock' || el.instance !== '') return typed;
                    return setInstance(typed.model, ids, pouIndex, el.id, instanceName(d.name, vars));
                  });
                }}
                onLeave={onLeave}
              />
            </label>
            {def !== null && (def.kind === 'functionBlock' || el.instance !== '') && (
              <label className="diag-props__pin-label">
                <span className="muted">Instance</span>
                <OperandField
                  label={`Instance of box ${el.id}`}
                  testId="ld-box-instance"
                  value={el.instance}
                  suggestions={def.kind === 'functionBlock' ? suggestions.filter((v) => v.type.toUpperCase() === def.name.toUpperCase()) : []}
                  focusToken={needsType ? 0 : focus}
                  onFocused={onFocused}
                  declareOnEnter={def.kind === 'functionBlock'}
                  onCommit={(text) => onEdit((m, ids) => setInstance(m, ids, pouIndex, el.id, text))}
                  onDeclare={
                    def.kind === 'functionBlock'
                      ? (text) => {
                          onEdit((m, ids) => setInstance(m, ids, pouIndex, el.id, text));
                          declareNow(text, { instance: true });
                        }
                      : undefined
                  }
                  onLeave={onLeave}
                />
              </label>
            )}
            {def?.kind === 'functionBlock' && el.instance !== '' && offer(el.instance, { instance: true }, mayBeInstanceBlock(def, isProgram))}
          </div>
          {dataInputs.map((p) => (
            <div key={`in${p.formal}`} className="diag-props__row ld-pin" data-testid="ld-pin" data-formal={p.formal}>
              <span className="mono diag-props__pin-label">{p.formal}</span>
              <span className="diag-props__pin-meta">
                <OperandField
                  label={`${p.formal} of box ${el.id}`}
                  testId="ld-pin-operand"
                  value={p.operand}
                  suggestions={suggestions}
                  focusToken={0}
                  onCommit={(text) => onEdit((m, ids) => setPin(m, ids, pouIndex, el.id, 'inputs', p.formal, text))}
                  onLeave={onLeave}
                />
                {offer(p.operand, { pin: p.formal, which: 'inputs' })}
              </span>
              {canHidePin(el, 'inputs', p.formal, def) ? (
                <button
                  type="button"
                  className="icon-btn"
                  data-testid="box-hide-pin"
                  data-side="inputs"
                  data-pin={p.formal}
                  title={`Hide unused pin ${p.formal}`}
                  aria-label={`Hide pin ${p.formal}`}
                  onClick={() => onEdit((m, ids) => hidePin(m, ids, pouIndex, el.id, 'inputs', p.formal, own))}
                >
                  <EyeOff size={12} aria-hidden />
                </button>
              ) : (
                <span />
              )}
            </div>
          ))}
          {dataOutputs.map((p) => (
            <div key={`out${p.formal}`} className="diag-props__row ld-pin" data-testid="ld-pin" data-formal={p.formal}>
              <span className="mono diag-props__pin-label">{p.formal}</span>
              <span className="diag-props__pin-meta">
                <OperandField
                  label={`${p.formal} of box ${el.id}`}
                  testId="ld-pin-operand"
                  value={p.operand}
                  suggestions={suggestions}
                  focusToken={0}
                  onCommit={(text) => onEdit((m, ids) => setPin(m, ids, pouIndex, el.id, 'outputs', p.formal, text))}
                  onLeave={onLeave}
                />
                {offer(p.operand, { pin: p.formal, which: 'outputs' })}
              </span>
              {canHidePin(el, 'outputs', p.formal, def) ? (
                <button
                  type="button"
                  className="icon-btn"
                  data-testid="box-hide-pin"
                  data-side="outputs"
                  data-pin={p.formal}
                  title={`Hide unused pin ${p.formal}`}
                  aria-label={`Hide pin ${p.formal}`}
                  onClick={() => onEdit((m, ids) => hidePin(m, ids, pouIndex, el.id, 'outputs', p.formal, own))}
                >
                  <EyeOff size={12} aria-hidden />
                </button>
              ) : (
                <span />
              )}
            </div>
          ))}
        </div>
        <BlockParamsControl
          def={def}
          instance={el.instance}
          vars={vars}
          overrides={paramOverrides}
          hideTestId={paramsPopoverOpen}
          onSetParam={(param, val) => onEdit((m) => setInstanceParam(m, pouIndex, el.instance, param, val))}
        />
      </div>
    );
  } else {
    heading = 'Return';
    subHeading = '';
    body = <p className="muted" style={{ margin: 0 }}>A return leaves the POU when its rung has power.</p>;
  }
  return (
    <div className="diag-props" data-testid="ld-fields" data-local-id={el.id}>
      <div className="diag-props__header">
        <span className="diag-props__identity">
          <strong className="mono">{heading}</strong>
          {subHeading && <span className="diag-insp__badge">{subHeading}</span>}
        </span>
        {selectionTools}
      </div>
      {body}
      {[...problems, ...compiler.map((c) => `The compiler: ${c}`)].map((p) => (
        <p key={p} className="form__error" data-testid="ld-element-problem">
          {p}
        </p>
      ))}
    </div>
  );
}
