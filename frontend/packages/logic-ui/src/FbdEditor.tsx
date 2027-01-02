// The Function Block Diagram editor (ADR-013 §2.8, §2.16, L3c-2), an engineer's; everyone else
// gets the read-only view. It follows the Ladder Diagram editor (LadderEditor.tsx), which follows
// the TIA Portal's workflow by the owner's decision (2026-11-18): networks with a number, a title,
// a label and a comment; the Instructions task card and a favourites bar; symbolic operands with
// completion, declared where they are typed; online monitoring. Standard FBD, as TIA's FBD
// editor: each network one tree laid out by the editor, not placed freely (a CFC mode is later).
//
// The document is the model (fbdmodel.ts) written back into the TC6 text after every edit, and
// each network is drawn by the view (`FbdPouView`) from that text, with the live values the view
// draws: what is on screen is what is saved and what compiles. The program is unsaved until
// Save, as Structured Text is.
//
// Keys, while the editor has the focus (ADR-013 §2.8 says why these):
//   Shift+F2 AND · Shift+F3 OR · Shift+F7 assignment · Shift+F5 call picker
//   Shift+F8 one more assignment from the selected box · Shift+F9 one more input (AND, OR, XOR)
//   Ctrl+R a network after the selected one · Alt+↑/↓ move the network
//   ←/→ the previous or next element of the network · ↑/↓ the previous or next network
//   Enter the first field of the selection · Delete it
//   Ctrl+Z undo · Ctrl+Y or Ctrl+Shift+Z redo · Ctrl+S save

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useBranchGuard } from './BranchRoute';
import { LooseWire, outline, useWire, WireTools, type Wire } from './WireEdit';
import { NetworkHeader, focusLabel } from './NetworkHeader';
import { Plus, Redo, Trash2, Undo } from 'lucide-react';
import { CallCatalog } from './CallCatalog';
import { instanceName, type CallChoice } from './calls';
import { treeCall } from './treeCall';
import type { Diagnostic } from './bridge';
import { readFbd, type FbdPou } from './fbd';
import { EXTENSIBLE, findFbdBox } from './fbdcatalog';
import {
  addInput,
  addNetwork,
  addSink,
  boxesOf,
  check,
  concrete,
  declarationFor,
  declareVariable,
  findBoxIn,
  FBD_BOXES,
  insert,
  moveNetwork,
  moveWire,
  wireRoute,
  type FbdSocket,
  operands,
  orAt,
  pinOfOperand,
  remove,
  setBoxType,
  setHeader,
  setInstance,
  setLabel,
  setNegated,
  setPinOperand,
  setSinkText,
  sinksOf,
  type Edited,
  type Problems,
  type Sel,
} from './fbdedit';
import { allFbdInstructions, useFbdPalette, FBD_KIT, type FbdInstruction } from './FbdInstructions';
import { open, varsOfPou, write, type Box, type DocModel, type Drawn, type Network, type Root, type Sink, type Source } from './fbdmodel';
import { FbdPouView, inPoint, outPoint, sizeOf, type FbdLive } from './FbdView';
import type { BoxDef } from './ldcatalog';
import { ownBoxes } from './ldmodel';
import type { Ids, Section, VarInfo } from './ldmodel';
import { callable, dragged, Favourites, useLibraryBoxes } from './LdInstructions';
import { declaredType, type LibraryBoxes } from './libraryblocks';
import { DeclareOffer, OperandField } from './LadderEditor';
import { declareWith, INSTANCE_BLOCK_SECTION, mayBeInstanceBlock } from './instanceblocks';
import { useLibrary } from './librarystore';

interface Session {
  source: Source;
  ids: Ids;
  history: DocModel[];
  at: number;
  /** The text the model was last written to: what the program holds now. */
  text: string;
  drawn: Drawn[][];
}

const idsOf = (source: Source): Ids => ({ next: source.firstFree, used: new Set() });

function start(text: string, before: Session | null): Session | string {
  const opened = open(text);
  if (!opened.ok) return opened.error;
  const ids = idsOf(opened.source);
  // An id given out in this editor is not given out again, even after a discard.
  if (before) ids.next = Math.max(ids.next, before.ids.next);
  return { source: opened.source, ids, history: [opened.model], at: 0, text, drawn: write(opened.source, opened.model, idsOf(opened.source)).drawn };
}

/** One network of the written document, as a POU of its own for the view, moved to the top. */
function networkPou(pou: FbdPou, drawn: Drawn): { view: FbdPou; dy: number } {
  const ids = new Set(drawn.ids);
  const own = pou.elements.filter((e) => ids.has(e.localId) && e.kind !== 'comment' && e.kind !== 'label');
  const top = own.length > 0 ? Math.min(...own.map((e) => e.y)) : 0;
  const dy = own.length > 0 ? 20 - top : 0;
  return { view: { ...pou, elements: own.map((e) => ({ ...e, y: e.y + dy })), notDrawn: [] }, dy };
}

/** The key of the field that takes the focus: a box's type or instance, an input, an assignment. */
type FieldKey = string;
const typeKey = (id: number) => `type:${id}`;
const instanceKey = (id: number) => `instance:${id}`;
const pinKey = (box: number, formal: string) => `pin:${box}:${formal}`;
const sinkKey = (id: number) => `sink:${id}`;

/** The field a new element, or the selection on Enter, takes the focus at. */
function firstField(root: Root | null, sel: Sel, own: readonly BoxDef[]): FieldKey | null {
  if (sel.kind === 'pin') return pinKey(sel.box, sel.formal);
  if (sel.kind !== 'element') return null;
  const box = findBoxIn(root, sel.id);
  if (box) {
    if (box.typeName === '') return typeKey(box.id);
    if (findFbdBox(box.typeName, own)?.kind === 'functionBlock') return instanceKey(box.id);
    // The first input that reads nothing, else the first with an operand.
    const free = box.inputs.find((p) => p.src === null) ?? box.inputs.find((p) => p.src?.t === 'operand');
    return free ? pinKey(box.id, free.formal) : typeKey(box.id);
  }
  return sinkKey(sel.id);
}

/** The elements of a network in the order ← and → go through them: what a box reads before it, its assignments after. */
function order(root: Root | null): number[] {
  if (!root) return [];
  if (root.t === 'sink') return [root.sink.id];
  const out: number[] = [];
  const visit = (b: Box) => {
    for (const p of b.inputs) if (p.src?.t === 'box') visit(p.src.box);
    out.push(b.id);
    for (const o of b.outputs) out.push(...o.to.map((s) => s.id));
  };
  visit(root.box);
  return out;
}

export function FbdEditor({
  text,
  onText,
  onSave,
  live,
  program,
  diagnostics,
  outputTypes,
  fallback,
}: {
  text: string;
  onText: (text: string) => void;
  onSave: () => void;
  /** What is drawn live on the PROGRAM; `null` when nothing is. */
  live: FbdLive | null;
  program: string | null;
  diagnostics: Diagnostic[];
  /**
   * The type of each output of the PROGRAM's boxes as the compiler gives it (`<localId>:<FORMAL>`),
   * from the check of the text as it is now; empty when there is none.
   */
  outputTypes: Map<string, string>;
  fallback?: ReactNode;
}) {
  const link = useWire(text);
  const wire = link.wire;
  const [pinKey, setPinKey] = useState('');
  const pending = !!wire?.cut;
  useBranchGuard(pending);
  const [catalogAt, setCatalogAt] = useState<{ selection: Sel; source: string } | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [unreadable, setUnreadable] = useState<string | null>(null);
  const [pouIndex, setPouIndex] = useState(0);
  const [sel, setSel] = useState<Sel | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  /** What an edit did beside the document, said until the next edit: an instance data block saved to the project. */
  const [note, setNote] = useState<string | null>(null);
  const [focusReq, setFocusReq] = useState<{ key: FieldKey; token: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

  useEffect(() => {
    const now = sessionRef.current;
    if (now !== null && now.text === text) return;
    const next = start(text, now);
    if (typeof next === 'string') {
      setUnreadable(next);
      setSession(null);
      return;
    }
    setCatalogAt(null);
    setUnreadable(null);
    setSession(next);
    setSel(null);
    setPouIndex((at) => {
      if (next.source.pous[at]?.fbd) return at;
      const prog = next.source.pous.findIndex((p) => p.fbd !== null && p.pouType === 'program');
      return Math.max(0, prog >= 0 ? prog : next.source.pous.findIndex((p) => p.fbd !== null));
    });
  }, [text]);

  const model = session ? (session.history[session.at] as DocModel) : null;
  const fbdPous = useMemo(() => (session ? session.source.pous.map((p, i) => ({ i, p })).filter(({ p }) => p.fbd !== null) : []), [session]);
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
  const libraryRef = useRef<LibraryBoxes>(library);
  libraryRef.current = library;
  const own = useMemo(() => callable(documentOwn, library), [documentOwn, library]);
  const vars: VarInfo[] = useMemo(() => (session && model ? varsOfPou(session.source, model, pouIndex) : []), [session, model, pouIndex]);
  const suggestions = useMemo(() => operands(vars, own), [vars, own]);
  const problems = useMemo(() => (pou ? check(pou, vars, own, library) : null), [pou, vars, own, library]);
  const read = useMemo(() => (session ? readFbd(session.text) : null), [session]);
  const drawnPou = read?.ok ? (read.pous.find((p) => p.name === pouSource?.name) ?? null) : null;

  const commit = useCallback(
    (make: (m: DocModel, ids: Ids) => Edited, focus = false, reconnecting = false): string | null => {
      if (pending && !reconnecting) {
        const why = 'Reconnect or cancel the wire first.';
        setMessage(why);
        return why;
      }
      const now = sessionRef.current;
      if (!now) return 'The document is not open.';
      setNote(null);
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
      if (focus && edited.sel) {
        const s = edited.sel;
        const rootNow = edited.model.pous[s.pou]?.networks[s.net]?.root ?? null;
        const ownNow = callable(
          ownBoxes(now.source).filter((d) => d.name.toLowerCase() !== (now.source.pous[s.pou]?.name ?? '').toLowerCase()),
          libraryRef.current
        );
        const key = firstField(rootNow, s, ownNow);
        if (key) setFocusReq({ key, token: Date.now() });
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
      if (pending) return;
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
    [onText, pending]
  );

  const backToDiagram = useCallback(() => root.current?.focus(), []);

  const place = useCallback(
    (instruction: FbdInstruction, where: Sel | null, choice?: CallChoice) => {
      if (!sessionRef.current) return;
      if (pending) return refuse('Reconnect or cancel the wire first.');
      link.set(null);
      const s = where ?? sel;
      if (instruction.id === 'box') {
        const target = s ?? { kind: 'network' as const, pou: pouIndex, net: 0 };
        setCatalogAt({ selection: target, source: sessionRef.current.text });
        return;
      }
      const spec = instruction.spec;
      if (spec === 'label') {
        if (!s) {
          setMessage('Select the network the label is for.');
          return;
        }
        focusLabel(root.current, s.net+1);
        return;
      }
      if (spec === 'insert-input') {
        commit((m) => addInput(m, s), true);
        return;
      }
      if (spec === 'fbd-branch') {
        commit((m, ids) => insert(m, ids, s, { kind: 'assign' }, own), true);
        return;
      }
      const def = spec.kind === 'box' ? findFbdBox(spec.type, own) : null;
      if (def?.kind === 'functionBlock' && pou?.pouType === 'function') {
        return refuse('A stateless function cannot own a function block instance.');
      }
      commit((m, ids) => {
        const first = choice && s?.kind === 'network' && !m.pous[s.pou]?.networks.length ? addNetwork(m, s.pou, 0) : null;
        if (first && !first.ok) return first;
        const edited = insert(first?.model ?? m, ids, s, spec, own);
        if (!edited.ok || def?.kind !== 'functionBlock' || edited.sel?.kind !== 'element') return edited;
        const name = choice?.instance ?? instanceName(def.name, vars);
        const named = setInstance(edited.model, ids, edited.sel.pou, edited.sel.net, edited.sel.id, name);
        if (!named.ok) return named;
        if (choice?.declare) {
          const declared = declareVariable(named.model, edited.sel.pou, { name, type: def.name, section: 'localVars' }, vars);
          if (!declared.ok) return declared;
          return { ...declared, sel: edited.sel };
        }
        return { ...named, sel: edited.sel };
      }, true);
    },
    [sel, own, vars, commit, pouIndex, pou?.pouType, refuse, pending, link.set]
  );

  const all = useMemo(() => allFbdInstructions(own), [own]);
  const placeRef = useRef(place);
  placeRef.current = place;
  const editable = session !== null;
  useEffect(() => {
    if (!editable) return undefined;
    useFbdPalette.setState({ place: (x) => placeRef.current(x as FbdInstruction, null) });
    return () => useFbdPalette.setState({ place: null });
  }, [editable]);
  useEffect(() => {
    useFbdPalette.setState({ own: documentOwn });
  }, [documentOwn]);

  function cancelWire() {
    link.set(null);
    setMessage(null);
    root.current?.focus({ preventScroll: true });
  }
  function disconnect() {
    setPinKey('');
    if (wire) link.set({ ...wire, cut: true });
    root.current?.focus({ preventScroll: true });
  }
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!session || !model || !pou) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (wire && (e.key === 'Escape' || (pending && ctrl && e.key.toLowerCase() === 'z'))) {
      e.preventDefault();
      e.stopPropagation();
      return cancelWire();
    }
    if (pending) {
      if (ctrl && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
      }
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
    if (wire && (key === 'Delete' || key === 'Backspace')) return run(disconnect);
    if (wire && key.startsWith('Arrow')) link.set(null);
    if (fav) return run(() => place(fav, null));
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
          if (!sel) return;
          const k = firstField(pou.networks[sel.net]?.root ?? null, sel, own);
          if (k) setFocusReq({ key: k, token: Date.now() });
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
      case 'ArrowRight': {
        const net = sel?.net ?? 0;
        const list = order(pou.networks[net]?.root ?? null);
        const by = key === 'ArrowLeft' ? -1 : 1;
        return run(() => {
          const now = sel?.kind === 'element' ? list.indexOf(sel.id) : sel?.kind === 'pin' ? list.indexOf(sel.box) : by > 0 ? -1 : list.length;
          const next = list[now + by];
          if (next !== undefined) setSel({ kind: 'element', pou: pouIndex, net, id: next });
        });
      }
      default:
        return undefined;
    }
  };

  if (unreadable !== null) {
    return (
      <>
        <div className="notice notice--bad" role="alert" data-testid="fbd-editor-unreadable">
          <p>The diagram cannot be edited: {unreadable}.</p>
        </div>
        {fallback}
      </>
    );
  }
  if (!session || !model || !pou || !pouSource) return <p className="muted">Reading the diagram…</p>;
  if (!pouSource.fbd) {
    return (
      <>
        <p className="muted" data-testid="fbd-editor-no-body">
          The document has no Function Block Diagram body to edit.
        </p>
        {fallback}
      </>
    );
  }

  const isProgram = program !== null ? pou.name.toLowerCase() === program.toLowerCase() : pou.pouType === 'program';
  const types = { own, vars, compiled: isProgram ? outputTypes : new Map<string, string>() };
  const wireRoot = wire && pou.networks[wire.net]?.root;
  const route = wire && wireRoot && wireRoute(wireRoot, wire, types);
  const previewPin = route?.options.find((pin) => socketKey(pin) === pinKey);
  function reconnect(target: FbdSocket) {
    if (wire?.cut && !commit((m) => moveWire(m, pouIndex, wire, target, types), false, true)) cancelWire();
  }
  const drawnOf = session.drawn[pouIndex] ?? [];

  return (
    <div className="ld-editor fbd-editor" data-testid="fbd-editor" tabIndex={0} ref={root} onKeyDown={onKey} aria-keyshortcuts="Alt+W Alt+Shift+W" aria-label="Function Block Diagram editor">
      {catalogAt && catalogAt.source === text && (
        <CallCatalog
          site="fbd"
          vars={vars}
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
      <div className="toolbar ld-editor__bar" inert={pending} role="toolbar" aria-label="Favourites" data-testid="fbd-favourites">
        <Favourites kit={FBD_KIT} />
        <span className="toolbar__sep" aria-hidden />
        <button type="button" className="btn" data-testid="fbd-undo" disabled={pending || session.at === 0} onClick={() => travel(-1)} title="Undo (Ctrl+Z)">
          <Undo size={13} aria-hidden /> Undo
        </button>
        <button type="button" className="btn" data-testid="fbd-redo" disabled={pending || session.at >= session.history.length - 1} onClick={() => travel(1)} title="Redo (Ctrl+Y)">
          <Redo size={13} aria-hidden /> Redo
        </button>
        <button
          type="button"
          className="btn"
          data-testid="fbd-add-network"
          disabled={pending}
          onClick={() => commit((m) => addNetwork(m, pouIndex, sel ? sel.net + 1 : pou.networks.length))}
          title="Add a network after the selected one (Ctrl+R)"
        >
          <Plus size={13} aria-hidden /> Network
        </button>
      </div>
      {note && (
        <p className="muted" role="status" data-testid="fbd-edit-note">
          {note}
        </p>
      )}
      {message && (
        <p className="form__error" role="alert" data-testid="fbd-edit-error">
          {message}
        </p>
      )}
      <div className="ld-editor__body">
        <div className="ld-editor__networks" data-testid="fbd-networks">
          {fbdPous.length > 1 && (
            <div className="inspector__tabs" role="tablist" aria-label="POUs of the document">
              {fbdPous.map(({ i, p }) => (
                <button
                  key={p.name}
                  type="button"
                  role="tab"
                  aria-selected={i === pouIndex}
                  className="inspector__tab"
                  data-testid="fbd-pou-tab"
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
            <p className="muted" data-testid="fbd-pou-not-live">
              A {pou.pouType === 'function' ? 'function' : 'function block'} has no state of its own to draw: each call or instance has its own.
            </p>
          )}
          {pou.networks.length === 0 && (
            <p className="muted" data-testid="fbd-no-networks">
              No network yet. Add one (Ctrl+R).
            </p>
          )}
          {pou.networks.map((net, n) => {
            const drawn = drawnOf.find((d) => d.key === net.key) ?? { key: net.key, ids: [], top: 0, bottom: 0 };
            const mine = sel?.pou === pouIndex && sel.net === n ? sel : null;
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
                sel={mine}
                problems={problems}
                count={pou.networks.length}
                pending={pending}
                cut={wire?.cut && wire.net === n ? wire : null}
                route={wire?.net === n ? route ?? null : null}
                previewPin={previewPin}
                onReconnect={cancelWire}
                onMoveWire={reconnect}
                onMissWire={() => {
                  setPinKey('');
                  refuse('Drop on a highlighted + or use the pin list. The connection is still open.');
                }}
                onWire={(e) => {
                  if (pending) return true;
                  if (!net.root || !link.select(e, n)) return false;
                  setSel(null);
                  setMessage(null);
                  root.current?.focus({ preventScroll: true });
                  return true;
                }}
                onSelect={(s) => {
                  if (pending) return;
                  link.set(null);
                  setSel(s);
                  setMessage(null);
                  root.current?.focus({ preventScroll: true });
                }}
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
                  if (x) place(x as FbdInstruction, s);
                }}
                onHeader={(what, value) =>
                  commit((m, ids) => (what === 'label' ? setLabel(m, ids, pouIndex, n, value) : setHeader(m, ids, pouIndex, n, what, value)))
                }
                onMove={(by) => commit((m) => moveNetwork(m, pouIndex, n, by))}
                onDelete={() => commit((m) => remove(m, { kind: 'network', pou: pouIndex, net: n }))}
                onInsertAbove={() => commit((m) => addNetwork(m, pouIndex, n))}
              >
                {wire?.net === n && (
                  <WireTools
                    wire={wire}
                    label={route ? `${route.source} → ${route.destination}` : undefined}
                    hint={route?.side === 'input' ? 'No compatible input is free in this network.'
                      : route?.side === 'output' ? 'No other compatible output is available in this network.'
                      : 'This wire can only reconnect to its original pins.'}
                    disconnect={disconnect}
                    reconnect={cancelWire}
                    cancel={cancelWire}
                  >
                    {route && route.options.length > 0 ? (
                      <WirePicker side={route.side} options={route.options} selected={previewPin} preview={(key) => { setMessage(null); setPinKey(key); }} move={reconnect} restore={cancelWire} />
                    ) : undefined}
                  </WireTools>
                )}
                {mine && mine.kind !== 'network' && net.root && (
                  <Fields
                    root={net.root}
                    sel={mine}
                    focus={focusReq}
                    onFocused={() => setFocusReq(null)}
                    suggestions={suggestions}
                    vars={vars}
                    own={own}
                    problems={problems}
                    compiler={diagnostics.filter((d) => d.element?.pou === pou.name)}
                    outputTypes={isProgram ? outputTypes : new Map()}
                    onEdit={(f, focus) => commit(f, focus)}
                    onSelect={(s) => setSel(s)}
                    onDeclare={(name, type, section) =>
                      declareWith(
                        projectId,
                        { name, type, section },
                        () => commit((m) => declareVariable(m, pouIndex, { name, type, section }, pouSource.vars)),
                        refuse,
                        setNote
                      )
                    }
                    isProgram={pou.pouType === 'program'}
                    onLeave={backToDiagram}
                  />
                )}
              </NetworkView>
            );
          })}
          <button type="button" className="btn btn--flat" onClick={() => commit((m) => addNetwork(m, pouIndex, pou.networks.length))} data-testid="fbd-add-network-end" disabled={pending}>
            <Plus size={13} aria-hidden /> Add network
          </button>
        </div>
      </div>
    </div>
  );
}

const socketKey = (o: FbdSocket) => `${o.box}:${o.formal}`;

function WirePicker({ side, options, selected, preview, move, restore }: {
  selected: FbdSocket | undefined;
  preview: (key: string) => void;
  side: string;
  options: FbdSocket[];
  move: (socket: FbdSocket) => void;
  restore: () => void;
}) {
  return (
    <>
      <span>{side === 'input' ? 'Moving leaves this input empty.' : 'Choose a different output.'}</span>
      <select className="wire-choose" aria-label={`New ${side}`} value={selected ? socketKey(selected) : ''} onChange={(e) => preview(e.target.value)}>
        <option value="">Original {side}</option>
        {options.map((o) => <option key={socketKey(o)} value={socketKey(o)}>{o.label}</option>)}
      </select>
      <button type="button" className="btn btn--primary" onClick={() => selected ? move(selected) : restore()}>
        {selected ? 'Move wire' : 'Reconnect'}
      </button>
    </>
  );
}

/** One network: its number, title, label and comment, its drawing, and the fields of its selection. */
function NetworkView({
  n,
  net,
  drawn,
  pouIndex,
  drawnPou,
  live,
  diagnostics,
  sel,
  problems,
  count,
  pending,
  cut,
  route,
  previewPin,
  onWire,
  onReconnect,
  onMoveWire,
  onMissWire,
  onSelect,
  onDrop,
  onHeader,
  onMove,
  onDelete,
  onInsertAbove,
  children,
}: {
  n: number;
  net: Network;
  drawn: Drawn;
  pouIndex: number;
  drawnPou: FbdPou | null;
  live: FbdLive | null;
  diagnostics: Diagnostic[];
  sel: Sel | null;
  problems: Problems | null;
  count: number;
  pending: boolean;
  cut: Wire | null;
  route: ReturnType<typeof wireRoute>;
  previewPin: FbdSocket | undefined;
  onWire: (e: React.MouseEvent) => boolean;
  onReconnect: () => void;
  onMoveWire: (target: FbdSocket) => void;
  onMissWire: () => void;
  onSelect: (s: Sel) => void;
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
  const view = drawnPou && drawn.ids.length > 0 ? networkPou(drawnPou, drawn) : null;
  useLayoutEffect(() => {
    const found = holder.current?.querySelector<SVGSVGElement>('svg[data-testid="fbd-diagram"]') ?? null;
    const now = found ? `${found.getAttribute('viewBox')}|${found.getAttribute('width')}|${found.getAttribute('height')}` : '';
    if (found !== svg) setSvg(found);
    if (now !== box) setBox(now);
  });
  const number = n + 1;
  const tree = net.root;
  const at = new Map<number, { x: number; y: number; w: number; h: number; caption: string | null }>();
  for (const e of view?.view.elements ?? []) at.set(e.localId, { x: e.x, y: e.y, ...sizeOf(e), caption: e.instanceName });
  /** What a click on a drawn element selects: a box or an assignment itself, an operand the input it feeds. */
  const selectionOf = (id: number): Sel | null => {
    if (!tree) return null;
    if (findBoxIn(tree, id) || sinksOf(tree).some((s) => s.id === id)) return { kind: 'element', pou: pouIndex, net: n, id };
    const pin = pinOfOperand(tree, id);
    return pin ? { kind: 'pin', pou: pouIndex, net: n, ...pin } : null;
  };
  const selectAt = (target: Element) => {
    const g = target.closest('[data-testid="fbd-element"]');
    const id = g ? Number(g.getAttribute('data-local-id')) : NaN;
    const s = Number.isFinite(id) ? selectionOf(id) : null;
    onSelect(s ?? { kind: 'network', pou: pouIndex, net: n });
  };
  // Where each input can be selected: at a box's pins, and at an assignment that is the whole tree.
  const targets: Array<{ box: number; formal: string; x: number; y: number }> = [];
  if (tree?.t === 'box') {
    for (const b of boxesOf(tree)) {
      const p = at.get(b.id);
      const drawnEl = view?.view.elements.find((element) => element.localId === b.id);
      if (p) {
        b.inputs.forEach((pin, i) => {
          const py = drawnEl ? inPoint(drawnEl, i).y : p.y + 30 + 20 * i;
          targets.push({ box: b.id, formal: pin.formal, x: p.x - 6, y: py });
        });
      }
    }
  } else if (tree?.t === 'sink') {
    const p = at.get(tree.sink.id);
    if (p) targets.push({ box: tree.sink.id, formal: '', x: p.x - 6, y: p.y + p.h / 2 });
  }
  // Leave room for the pin names. For a very short line, keep the two
  // sockets separated. Memoize the points so a monitor refresh keeps a tap armed.
  const loose = useMemo(() => {
    if (!cut) return null;
    const gap = Math.min(10, Math.max(0, (cut.end.x - cut.start.x - 24) / 2));
    return {
      ...cut,
      start: { x: cut.start.x + gap, y: cut.start.y },
      end: { x: cut.end.x - gap, y: cut.end.y },
    };
  }, [cut]);
  const moves = loose && route && route.options.length ? {
    fixed: route.side === 'input' ? loose.start : loose.end,
    preview: previewPin ? route.options.indexOf(previewPin) : undefined,
    ports: route.options.flatMap((o, value) => {
      const e = view?.view.elements.find((element) => element.localId === o.box);
      if (!e) return [];
      const point = route.side === 'input'
        ? inPoint(e, e.inputs.findIndex((p) => p.formal === o.formal))
        : outPoint(e, o.formal.toUpperCase());
      return [{ x: point.x + (route.side === 'input' ? -10 : 10), y: point.y, value, label: o.label }];
    }),
    choose: (index: number) => onMoveWire(route.options[index]!),
    missed: onMissWire,
  } : undefined;
  const selected = sel?.kind === 'element' ? [sel.id] : [];
  const marked = [...(problems?.elements.keys() ?? [])].filter((id) => drawn.ids.includes(id));
  return (
    <section
      className={`ld-network${sel ? ' is-selected' : ''}`}
      data-testid="fbd-network-edit"
      data-network={number}
      data-kept={net.why !== null ? 'true' : undefined}
      aria-label={`Network ${number}${net.title ? `: ${net.title}` : ''}`}
    >
      <NetworkHeader
        locked={pending}
        language="fbd"
        number={number}
        count={count}
        net={net}
        onSelect={() => onSelect({ kind: 'network', pou: pouIndex, net: n })}
        onHeader={onHeader}
        onMove={onMove}
        onDelete={onDelete}
        onInsertAbove={onInsertAbove}
      />
      {net.why !== null && (
        <p className="muted" data-testid="fbd-network-kept">
          Kept as the document has it: {net.why}. It can be moved, deleted, titled, labelled and commented; its elements are written back as they are.
        </p>
      )}
      <div
        className="ld-network__diagram"
        role="group"
        aria-label={`Network ${number} diagram`}
        tabIndex={0}
        ref={holder}
        data-testid="fbd-network-diagram"
        onPointerEnter={(e) => e.currentTarget.toggleAttribute('data-mouse', e.pointerType === 'mouse')}
        onPointerLeave={(e) => e.currentTarget.removeAttribute('data-mouse')}
        onClick={(e) => {
          if (!onWire(e)) selectAt(e.target as Element);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const g = (e.target as Element).closest('[data-testid="fbd-element"]');
          const id = g ? Number(g.getAttribute('data-local-id')) : NaN;
          onDrop((Number.isFinite(id) ? selectionOf(id) : null) ?? { kind: 'network', pou: pouIndex, net: n });
        }}
      >
        {view ? (
          <FbdPouView pou={view.view} live={live} diagnostics={diagnostics.map((d) => (d.element ? { ...d, element: { ...d.element, y: (d.element.y ?? 0) + view.dy } } : d))} />
        ) : (
          <p className="muted ld-network__empty" data-testid="fbd-network-empty">
            Empty: put a box or an assignment here.
          </p>
        )}
        {svg && view && (
          <svg
            className="ld-overlay"
            data-testid="fbd-overlay"
            viewBox={svg.getAttribute('viewBox') ?? undefined}
            width={svg.getAttribute('width') ?? undefined}
            height={svg.getAttribute('height') ?? undefined}
            aria-hidden
          >
            {selected.map((id) => {
              const p = at.get(id);
              return p ? <rect key={`sel${id}`} data-testid="fbd-selected" data-local-id={id} {...outline(p, p.caption, 6)} rx={4} fill="none" stroke="var(--c-focus)" strokeWidth={2} /> : null;
            })}
            {marked.map((id) => {
              const p = at.get(id);
              return p ? (
                <rect key={`p${id}`} data-testid="fbd-problem" data-local-id={id} {...outline(p, p.caption, 3)} rx={4} fill="none" stroke="var(--c-warn)" strokeDasharray="3 2">
                  <title>{(problems?.elements.get(id) ?? []).join(' ')}</title>
                </rect>
              ) : null;
            })}
            {loose && <LooseWire wire={loose} connect={onReconnect} moves={moves} />}
            {!pending && targets.map((t) => {
              const chosen = sel?.kind === 'pin' && sel.box === t.box && sel.formal === t.formal;
              return (
                <rect
                  key={`t${t.box}:${t.formal}`}
                  className="ld-gap"
                  data-testid="fbd-pin-target"
                  data-box={t.box}
                  data-formal={t.formal}
                  data-selected={chosen ? 'true' : undefined}
                  x={t.x - 4}
                  y={t.y - 4}
                  width={8}
                  height={8}
                  rx={2}
                  fill={chosen ? 'var(--c-focus)' : 'var(--c-surface)'}
                  stroke="var(--c-text-muted)"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect({ kind: 'pin', pou: pouIndex, net: n, box: t.box, formal: t.formal });
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onDrop({ kind: 'pin', pou: pouIndex, net: n, box: t.box, formal: t.formal });
                  }}
                >
                  <title>{t.formal === '' ? 'Its input' : `Input ${t.formal}`}</title>
                </rect>
              );
            })}
          </svg>
        )}
      </div>
      {(problems?.networks.get(n) ?? []).map((p) => (
        <p key={p} className="muted" data-testid="fbd-network-problem">
          {p}
        </p>
      ))}
      {children}
    </section>
  );
}

/** The fields of what is selected: a box with its inputs and outputs, or an assignment, jump or return. */
function Fields({
  root,
  sel,
  focus,
  onFocused,
  suggestions,
  vars,
  own,
  problems,
  compiler,
  outputTypes,
  onEdit,
  onSelect,
  onDeclare,
  isProgram,
  onLeave,
}: {
  root: Root;
  sel: Exclude<Sel, { kind: 'network' }>;
  focus: { key: FieldKey; token: number } | null;
  onFocused: () => void;
  suggestions: VarInfo[];
  vars: VarInfo[];
  own: BoxDef[];
  problems: Problems | null;
  compiler: Diagnostic[];
  outputTypes: Map<string, string>;
  onEdit: (f: (m: DocModel, ids: Ids) => Edited, focus?: boolean) => void;
  onSelect: (s: Sel) => void;
  onDeclare: (name: string, type: string, section: Section) => void;
  /** Whether the POU is a program: only a program declares a data block. */
  isProgram: boolean;
  onLeave: () => void;
}) {
  const { pou, net } = sel;
  const token = (key: FieldKey) => (focus?.key === key ? focus.token : 0);
  const undeclared = (text: string) =>
    /^[A-Za-z_]\w*$/.test(text.trim()) && !vars.some((v) => v.name.toLowerCase() === text.trim().toLowerCase()) ? text.trim() : null;
  const offer = (text: string, where: Parameters<typeof declarationFor>[0], instanceBlock = false) => {
    const name = undeclared(text);
    if (!name) return null;
    const proposed = declarationFor(where);
    return (
      <DeclareOffer
        name={name}
        // As TIA Portal's call options have it: the instance data block is the first choice.
        proposed={instanceBlock ? { ...proposed, section: INSTANCE_BLOCK_SECTION } : proposed}
        fixedType={where.instance !== undefined}
        instanceBlock={instanceBlock}
        onDeclare={(type, section) => onDeclare(name, type, section)}
      />
    );
  };
  const declareNow = (text: string, where: Parameters<typeof declarationFor>[0]) => {
    const name = undeclared(text);
    const proposed = declarationFor(where);
    if (name && proposed.type !== '') onDeclare(name, proposed.type, proposed.section);
  };
  const said = (id: number) => [
    ...(problems?.elements.get(id) ?? []),
    ...compiler.filter((d) => d.element?.local_id === id).map((d) => `The compiler: ${d.message}`),
  ];
  const told = (id: number) =>
    said(id).map((p) => (
      <p key={p} className="form__error" data-testid="fbd-element-problem" data-local-id={id}>
        {p}
      </p>
    ));

  /** An assignment's variable, a jump's label, or a return. */
  const sinkFields = (s: Sink, outType: string | null) => (
    <span key={s.id} className="ld-pin" data-testid="fbd-sink" data-local-id={s.id} data-kind={s.kind}>
      {s.kind === 'return' ? (
        <span className="mono">RETURN</span>
      ) : (
        <>
          <span className="mono">{s.kind === 'assign' ? (s.negated ? '/=' : '=') : '>>'}</span>
          <OperandField
            label={s.kind === 'assign' ? `Variable assignment ${s.id} writes` : `Label jump ${s.id} goes to`}
            testId="fbd-sink-operand"
            value={s.text}
            suggestions={s.kind === 'assign' ? suggestions : []}
            focusToken={token(sinkKey(s.id))}
            onFocused={onFocused}
            onCommit={(text) => onEdit((m, ids) => setSinkText(m, ids, pou, net, s.id, text))}
            onDeclare={
              s.kind === 'assign'
                ? (text) => {
                    onEdit((m, ids) => setSinkText(m, ids, pou, net, s.id, text));
                    declareNow(text, { assign: outType });
                  }
                : undefined
            }
            onLeave={onLeave}
          />
        </>
      )}
      {s.kind === 'assign' && (
        <label className="muted">
          <input
            type="checkbox"
            data-testid="fbd-sink-negated"
            checked={s.negated}
            onChange={(e) => onEdit((m, ids) => setNegated(m, ids, pou, net, { sink: s.id }, e.target.checked))}
          />{' '}
          negated
        </label>
      )}
      <button type="button" className="icon-btn" aria-label={`Delete ${s.kind} ${s.id}`} title="Delete" onClick={() => onEdit((m) => remove(m, { kind: 'element', pou, net, id: s.id }))}>
        <Trash2 size={12} aria-hidden />
      </button>
      {s.kind === 'assign' && offer(s.text, { assign: outType })}
      {told(s.id)}
    </span>
  );

  // An assignment, jump or return that is the network's whole tree.
  if (root.t === 'sink') {
    const s = root.sink;
    const src = root.src;
    return (
      <div className="ld-fields" data-testid="fbd-fields" data-local-id={s.id}>
        <span className="ld-pin" data-testid="fbd-pin" data-formal="">
          <span className="mono">reads</span>
          <OperandField
            label={`Operand ${s.kind} ${s.id} reads`}
            testId="fbd-pin-operand"
            value={src?.text ?? ''}
            suggestions={suggestions}
            focusToken={token(pinKey(s.id, ''))}
            onFocused={onFocused}
            onCommit={(text) => onEdit((m, ids) => setPinOperand(m, ids, { kind: 'pin', pou, net, box: s.id, formal: '' }, text))}
            onLeave={onLeave}
          />
          {src && offer(src.text, { pinType: s.kind === 'assign' ? '' : 'BOOL' })}
        </span>
        {sinkFields(s, null)}
      </div>
    );
  }
  // A box: the selected one, or the one an input or an assignment of it belongs to.
  const boxId = sel.kind === 'pin' ? sel.box : (findBoxIn(root, sel.id)?.id ?? boxesOf(root).find((b) => b.outputs.some((o) => o.to.some((t) => t.id === sel.id)))?.id);
  const box = boxId !== undefined ? findBoxIn(root, boxId) : null;
  if (!box) return null;
  const def = findFbdBox(box.typeName, own);
  const boxes = [...own, ...FBD_BOXES].map((d) => ({ name: d.name, type: d.kind === 'functionBlock' ? 'function block' : 'function', section: '' }));
  const pinSel = (formal: string): Extract<Sel, { kind: 'pin' }> => ({ kind: 'pin', pou, net, box: box.id, formal });
  return (
    <div className="ld-fields" data-testid="fbd-fields" data-local-id={box.id}>
      <OperandField
        label={`Type of box ${box.id}`}
        testId="fbd-box-type"
        value={box.typeName}
        suggestions={boxes}
        focusToken={token(typeKey(box.id))}
        onFocused={onFocused}
        onCommit={(text) => {
          const d = findFbdBox(text, own);
          onEdit((m, ids) => {
            const typed = setBoxType(m, ids, pou, net, box.id, text, own);
            if (!typed.ok || d?.kind !== 'functionBlock' || box.instance !== '') return typed;
            return setInstance(typed.model, ids, pou, net, box.id, instanceName(d.name, vars));
          });
        }}
        onLeave={onLeave}
      />
      {/* A function's box shows the instance it still keeps (its block was a function block), so it can be cleared. */}
      {def !== null && (def.kind === 'functionBlock' || box.instance !== '') && (
        <OperandField
          label={`Instance of box ${box.id}`}
          testId="fbd-box-instance"
          value={box.instance}
          suggestions={def.kind === 'functionBlock' ? suggestions.filter((v) => v.type.toUpperCase() === def.name.toUpperCase()) : []}
          focusToken={token(instanceKey(box.id))}
          onFocused={onFocused}
          declareOnEnter={def.kind === 'functionBlock'}
          onCommit={(text) => onEdit((m, ids) => setInstance(m, ids, pou, net, box.id, text))}
          onDeclare={
            def.kind === 'functionBlock'
              ? (text) => {
                  onEdit((m, ids) => setInstance(m, ids, pou, net, box.id, text));
                  declareNow(text, { instance: def.name });
                }
              : undefined
          }
          onLeave={onLeave}
        />
      )}
      {def?.kind === 'functionBlock' && box.instance !== '' && offer(box.instance, { instance: def.name }, mayBeInstanceBlock(def, isProgram))}
      {box.inputs.map((p) => {
        const chosen = sel.kind === 'pin' && sel.formal === p.formal;
        return (
          <span key={`in${p.formal}`} className={`ld-pin${chosen ? ' is-selected' : ''}`} data-testid="fbd-pin" data-formal={p.formal}>
            <button type="button" className="btn btn--flat mono" onClick={() => onSelect(pinSel(p.formal))} title={`Select ${p.formal}: a box put now goes into it`}>
              {p.formal}
            </button>
            {p.src?.t === 'box' ? (
              <>
                <span className="muted" data-testid="fbd-pin-from">
                  from block {p.src.box.id} ({p.src.box.typeName || '??'}) {p.src.output}
                </span>
                <button type="button" className="btn btn--flat" data-testid="fbd-or-here" title="Join this input with a second signal in an OR box" onClick={() => onEdit((m, ids) => orAt(m, ids, pinSel(p.formal), own), true)}>
                  Join with OR
                </button>
              </>
            ) : (
              <OperandField
                label={`${p.formal} of box ${box.id}`}
                testId="fbd-pin-operand"
                value={p.src?.text ?? ''}
                suggestions={suggestions}
                focusToken={token(pinKey(box.id, p.formal))}
                onFocused={onFocused}
                onCommit={(text) => onEdit((m, ids) => setPinOperand(m, ids, pinSel(p.formal), text))}
                onDeclare={(text) => {
                  onEdit((m, ids) => setPinOperand(m, ids, pinSel(p.formal), text));
                  declareNow(text, { pinType: declaredType(def, 'inputs', p.formal, p.type) });
                }}
                onLeave={onLeave}
              />
            )}
            <label className="muted">
              <input
                type="checkbox"
                data-testid="fbd-pin-negated"
                checked={p.negated}
                onChange={(e) => onEdit((m, ids) => setNegated(m, ids, pou, net, { box: box.id, input: p.formal }, e.target.checked))}
              />{' '}
              negated
            </label>
            {p.src?.t === 'operand' && offer(p.src.text, { pinType: declaredType(def, 'inputs', p.formal, p.type) })}
          </span>
        );
      })}
      {EXTENSIBLE.has(box.typeName.toUpperCase()) && (
        <button type="button" className="btn btn--flat" data-testid="fbd-add-input" onClick={() => onEdit((m) => addInput(m, { kind: 'element', pou, net, id: box.id }), true)}>
          <Plus size={12} aria-hidden /> Input
        </button>
      )}
      {box.outputs.map((o) => {
        const compiled = outputTypes.get(`${box.id}:${o.formal.toUpperCase()}`) ?? null;
        return (
          <div key={`out${o.formal}`} className="ld-pin" data-testid="fbd-output" data-formal={o.formal}>
            <span className="mono">{o.formal}</span>
            {/* The type is the compiler's (ADR-013 §2.16), never the editor's guess. */}
            <span className="muted" data-testid="fbd-output-type">
              {compiled ?? 'type UNKNOWN until the program compiles'}
            </span>
            <label className="muted">
              <input
                type="checkbox"
                data-testid="fbd-output-negated"
                checked={o.negated}
                onChange={(e) => onEdit((m, ids) => setNegated(m, ids, pou, net, { box: box.id, output: o.formal }, e.target.checked))}
              />{' '}
              negated
            </label>
            {o.to.map((s) => {
              const declared = declaredType(def, 'outputs', o.formal, o.type);
              return sinkFields(s, compiled ?? (concrete(declared) ? declared : null));
            })}
            <button
              type="button"
              className="btn btn--flat"
              data-testid="fbd-add-assignment"
              title={`Assign ${o.formal} to a variable`}
              onClick={() => onEdit((m, ids) => addSink(m, ids, pou, net, box.id, o.formal), true)}
            >
              <Plus size={12} aria-hidden /> =
            </button>
          </div>
        );
      })}
      {told(box.id)}
    </div>
  );
}
