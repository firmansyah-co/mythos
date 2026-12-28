// The open project's faceplate library (M4): faceplate types, each built on a UDT and presented
// by its views, and the instances placed from them with a tag bound to each key. The HMI module
// keeps them (`/api/v1/projects/<id>/hmi/faceplates/…`). A type is edited as a draft and released
// as a numbered version; an instance follows the released version or is frozen to one.

import { refusalText } from '@mythos/workbench-sdk';
import { create } from 'zustand';
import { faceplateApi } from './bridge';

export type BindingAccess = 'READ_ONLY' | 'READ_WRITE';
export type ViewKind = 'PID_SYMBOL' | 'SUMMARY_CARD' | 'DIAGNOSTIC_POPUP' | 'ALARM';
export type UdtKind = 'STRUCT' | 'ENUM' | 'ALIAS';

export interface FaceplateBinding {
  faceplateKey: string;
  udtProperty: string;
  access: BindingAccess;
  unit?: string;
}

export interface FaceplateView {
  kind: ViewKind;
  bindings: FaceplateBinding[];
}

export interface UdtMember {
  name: string;
  dataType: string;
}

export interface UdtDefinition {
  name: string;
  kind: UdtKind;
  members: UdtMember[];
  enumConstants: string[];
  baseType?: string;
}

/** A faceplate type as the module stores it: its draft, or one released version. */
export interface FaceplateType {
  id: string;
  name: string;
  /** The released version; for a draft, the version its release will get (0: never released). */
  version: number;
  udt: UdtDefinition;
  views: FaceplateView[];
}

export interface FaceplateTypeSummary {
  id: string;
  name: string;
  /** The highest released version, or null while the type was never released. */
  activeVersion: number | null;
  /** The draft was saved since the last release (or the type was never released). */
  hasDraft: boolean;
  udtName: string;
  instanceCount: number;
}

export interface InstanceBinding {
  faceplateKey: string;
  /** An absolute tag URI, or empty while the key is bound to nothing. */
  tagUri: string;
}

/** An instance as the module resolves it against its type at one stage. */
export interface ResolvedInstance {
  id: string;
  name: string;
  typeId: string;
  /** null follows the released version; a number freezes the instance to it. */
  typeVersion: number | null;
  /** The version it is drawn with, or null when there is none at that stage. */
  resolvedVersion: number | null;
  frozen: boolean;
  udt: UdtDefinition | null;
  views: FaceplateView[] | null;
  bindings: InstanceBinding[];
  /** Why the type could not be resolved, or what the reader should know, in the module's words. */
  warnings: string[];
}

export interface FaceplateReleaseResult {
  id: string;
  version: number;
  instancesAffected: number;
  strandedInstances: { id: string; name: string; typeVersion: number }[];
}

export const VIEW_KINDS: ViewKind[] = ['PID_SYMBOL', 'SUMMARY_CARD', 'DIAGNOSTIC_POPUP', 'ALARM'];

export const VIEW_WORDS: Record<ViewKind, { label: string; purpose: string }> = {
  PID_SYMBOL: { label: 'P&ID symbol', purpose: 'The symbol on a plant or unit overview.' },
  SUMMARY_CARD: { label: 'Summary card', purpose: 'The card an operator works with on a screen.' },
  DIAGNOSTIC_POPUP: { label: 'Diagnostic popup', purpose: 'The details opened from the symbol or the card.' },
  ALARM: { label: 'Alarm', purpose: 'The members whose alarms the faceplate counts on a screen and lists.' },
};

export const ACCESS_WORDS: Record<BindingAccess, string> = {
  READ_ONLY: 'Read only',
  READ_WRITE: 'Read and write',
};

/**
 * The names a binding may present: a STRUCT's members, an ENUM's constants. An ALIAS has none,
 * as the module holds it (`udt.rs`).
 */
export function bindableNames(udt: UdtDefinition): string[] {
  if (udt.kind === 'STRUCT') return udt.members.map((member) => member.name);
  if (udt.kind === 'ENUM') return udt.enumConstants;
  return [];
}

/**
 * Every key the views of `views` present, each once, with the first view that declares it: the
 * keys an instance binds a tag to.
 */
export function declaredKeys(views: FaceplateView[]): { key: string; binding: FaceplateBinding; view: ViewKind }[] {
  const seen = new Set<string>();
  const keys: { key: string; binding: FaceplateBinding; view: ViewKind }[] = [];
  for (const view of views) {
    for (const binding of view.bindings) {
      if (seen.has(binding.faceplateKey)) continue;
      seen.add(binding.faceplateKey);
      keys.push({ key: binding.faceplateKey, binding, view: view.kind });
    }
  }
  return keys;
}

/**
 * The views an instance's bindings are checked against when it is saved: its frozen version, or
 * the released version it follows, or, for a type never released, the draft (`faceplate.rs`
 * `master_for_validation`). `active` and `draft` are the instance as each stage resolves it; both
 * stages resolve a frozen instance to its own version, so the draft stage only adds the draft of
 * a type that was never released.
 */
export function bindingViews(active: ResolvedInstance | undefined, draft: ResolvedInstance | undefined): FaceplateView[] | null {
  return active?.views ?? draft?.views ?? null;
}

/** Equal JSON, field order aside: what tells an edited copy from the stored one. */
export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sorted(v)])
    );
  }
  return value;
}

/** A faceplate type open in its editor. */
export interface TypeDoc {
  phase: 'loading' | 'ready' | 'unreadable';
  /** The draft as the module holds it. */
  stored: FaceplateType | null;
  /** The draft as the editor changed it. */
  edited: FaceplateType | null;
  busy: 'saving' | 'releasing' | null;
  /** Why the module refused the last save or release, in its words. */
  refusal: string | null;
  /** Why the draft could not be read. */
  readError: string | null;
  /** The last release made from this editor. */
  released: FaceplateReleaseResult | null;
}

/** An instance open in its editor: the bindings being changed. */
export interface InstanceEdit {
  bindings: InstanceBinding[];
  busy: boolean;
  refusal: string | null;
}

export type FaceplatesPhase = 'idle' | 'loading' | 'ready' | 'unreadable';

export interface FaceplatesState {
  projectId: string | null;
  phase: FaceplatesPhase;
  /** Why the library could not be read. */
  error: string | null;
  types: FaceplateTypeSummary[];
  /** The instances as the runtime draws them (the released versions). */
  instances: ResolvedInstance[];
  /** The same instances resolved against the drafts. */
  draftInstances: ResolvedInstance[];
  typeDocs: Record<string, TypeDoc>;
  instanceEdits: Record<string, InstanceEdit>;
  creating: boolean;
  /** Why the last type or instance could not be added. */
  createError: string | null;

  load: (projectId: string) => Promise<void>;
  refresh: () => Promise<void>;
  /** Read the library of `projectId` again, as the operator runtime does with its screens: loaded if it is not the one held. */
  readAgain: (projectId: string) => Promise<void>;
  reset: () => void;
  createType: (name: string) => Promise<string | null>;
  createInstance: (typeId: string, name: string) => Promise<string | null>;

  openType: (typeId: string) => Promise<void>;
  editType: (typeId: string, change: (type: FaceplateType) => FaceplateType) => void;
  saveType: (typeId: string) => Promise<boolean>;
  releaseType: (typeId: string) => Promise<FaceplateReleaseResult | null>;
  /** Put the stored draft back in the editor. */
  discardType: (typeId: string) => void;

  editInstance: (instanceId: string, bindings: InstanceBinding[]) => void;
  saveInstance: (instanceId: string) => Promise<boolean>;
  closeInstance: (instanceId: string) => void;
  /** Follow the released version (null) or freeze to one. Returns why not, or null once done. */
  setInstanceVersion: (instanceId: string, typeVersion: number | null) => Promise<string | null>;
}

export function isTypeDirty(doc: TypeDoc | undefined): boolean {
  return !!doc?.stored && !!doc.edited && !sameJson(doc.stored, doc.edited);
}

/** The bindings an instance stores, one per key its views declare, in their order. */
export function bindingsFor(keys: string[], stored: InstanceBinding[]): InstanceBinding[] {
  return keys.map((key) => ({ faceplateKey: key, tagUri: stored.find((b) => b.faceplateKey === key)?.tagUri ?? '' }));
}

export function isInstanceDirty(instance: ResolvedInstance | undefined, edit: InstanceEdit | undefined): boolean {
  if (!instance || !edit) return false;
  const tagOf = (bindings: InstanceBinding[], key: string) => bindings.find((b) => b.faceplateKey === key)?.tagUri ?? '';
  const keys = new Set([...edit.bindings, ...instance.bindings].map((b) => b.faceplateKey));
  return [...keys].some((key) => tagOf(edit.bindings, key) !== tagOf(instance.bindings, key));
}

const idle = {
  projectId: null,
  phase: 'idle' as FaceplatesPhase,
  error: null,
  types: [],
  instances: [],
  draftInstances: [],
  typeDocs: {},
  instanceEdits: {},
  creating: false,
  createError: null,
};

let readSequence = 0;

export const useFaceplates = create<FaceplatesState>((set, get) => {
  const setDoc = (typeId: string, change: Partial<TypeDoc>) =>
    set((state) => {
      const doc = state.typeDocs[typeId];
      if (!doc) return state;
      return { typeDocs: { ...state.typeDocs, [typeId]: { ...doc, ...change } } };
    });

  const read = async (projectId: string) => {
    const [types, active, draft] = await Promise.all([
      faceplateApi.listTypes(projectId),
      faceplateApi.listInstances(projectId, 'active'),
      faceplateApi.listInstances(projectId, 'draft'),
    ]);
    return { types: types.types, instances: active.instances, draftInstances: draft.instances };
  };

  return {
    ...idle,

    load: async (projectId) => {
      const requestId = ++readSequence;
      set({ ...idle, projectId, phase: 'loading' });
      try {
        const library = await read(projectId);
        if (get().projectId !== projectId || requestId !== readSequence) return;
        set({ ...library, phase: 'ready', error: null });
      } catch (cause) {
        if (get().projectId !== projectId || requestId !== readSequence) return;
        set({ phase: 'unreadable', error: refusalText(cause) });
      }
    },

    refresh: async () => {
      const projectId = get().projectId;
      if (projectId === null) return;
      const requestId = ++readSequence;
      try {
        const library = await read(projectId);
        if (get().projectId !== projectId || requestId !== readSequence) return;
        set({ ...library, phase: 'ready', error: null });
      } catch (cause) {
        if (get().projectId !== projectId || requestId !== readSequence) return;
        set({ error: refusalText(cause) });
      }
    },

    readAgain: (projectId) =>
      get().projectId !== projectId || get().phase === 'idle' ? get().load(projectId) : get().refresh(),

    reset: () => {
      readSequence += 1;
      set(idle);
    },

    createType: async (name) => {
      const projectId = get().projectId;
      if (projectId === null) return null;
      set({ creating: true, createError: null });
      try {
        // A new type is a STRUCT named after it, with no members yet: the editor adds them.
        const created = await faceplateApi.createType(projectId, name, {
          name: name.replace(/[^A-Za-z0-9_]/g, '_'),
          kind: 'STRUCT',
          members: [],
          enumConstants: [],
        });
        if (get().projectId !== projectId) return null;
        set({ creating: false });
        await get().refresh();
        return created.id;
      } catch (cause) {
        if (get().projectId !== projectId) return null;
        set({ creating: false, createError: refusalText(cause) });
        return null;
      }
    },

    createInstance: async (typeId, name) => {
      const projectId = get().projectId;
      if (projectId === null) return null;
      set({ creating: true, createError: null });
      try {
        const created = await faceplateApi.createInstance(projectId, name, typeId);
        if (get().projectId !== projectId) return null;
        set({ creating: false });
        await get().refresh();
        return created.id;
      } catch (cause) {
        if (get().projectId !== projectId) return null;
        set({ creating: false, createError: refusalText(cause) });
        return null;
      }
    },

    openType: async (typeId) => {
      const projectId = get().projectId;
      if (projectId === null) return;
      const before = get().typeDocs[typeId];
      // An editor opened again keeps the change it was making. Without one, the draft is read
      // again: someone else may have changed it meanwhile.
      if (before?.phase === 'ready' && isTypeDirty(before)) return;
      if (before?.phase === 'ready') {
        try {
          const stored = await faceplateApi.readType(projectId, typeId, 'draft');
          const now = get().typeDocs[typeId];
          if (get().projectId !== projectId || !now || isTypeDirty(now)) return;
          setDoc(typeId, { stored, edited: stored, readError: null });
        } catch (cause) {
          if (get().projectId !== projectId) return;
          setDoc(typeId, { readError: refusalText(cause) });
        }
        return;
      }
      set((state) => ({
        typeDocs: {
          ...state.typeDocs,
          [typeId]: {
            phase: 'loading',
            stored: null,
            edited: null,
            busy: null,
            refusal: null,
            readError: null,
            released: null,
          },
        },
      }));
      try {
        const stored = await faceplateApi.readType(projectId, typeId, 'draft');
        if (get().projectId !== projectId) return;
        setDoc(typeId, { phase: 'ready', stored, edited: stored });
      } catch (cause) {
        if (get().projectId !== projectId) return;
        setDoc(typeId, { phase: 'unreadable', readError: refusalText(cause) });
      }
    },

    editType: (typeId, change) => {
      const doc = get().typeDocs[typeId];
      if (!doc?.edited) return;
      setDoc(typeId, { edited: change(doc.edited), refusal: null, released: null });
    },

    saveType: async (typeId) => {
      const projectId = get().projectId;
      const doc = get().typeDocs[typeId];
      if (projectId === null || !doc?.edited || doc.busy) return false;
      const edited = doc.edited;
      setDoc(typeId, { busy: 'saving', refusal: null, released: null });
      try {
        await faceplateApi.saveTypeDraft(projectId, edited);
        // What the module keeps, read back: it numbers the draft, and the editor shows that. The
        // editor takes no edit while it saves.
        const stored = await faceplateApi.readType(projectId, typeId, 'draft');
        if (get().projectId !== projectId) return false;
        setDoc(typeId, { busy: null, stored, edited: stored });
        await get().refresh();
        if (get().projectId !== projectId) return false;
        return true;
      } catch (cause) {
        if (get().projectId !== projectId) return false;
        setDoc(typeId, { busy: null, refusal: refusalText(cause) });
        return false;
      }
    },

    releaseType: async (typeId) => {
      const projectId = get().projectId;
      const doc = get().typeDocs[typeId];
      if (projectId === null || !doc || doc.busy || isTypeDirty(doc)) return null;
      setDoc(typeId, { busy: 'releasing', refusal: null, released: null });
      try {
        const released = await faceplateApi.releaseType(projectId, typeId);
        const stored = await faceplateApi.readType(projectId, typeId, 'draft');
        if (get().projectId !== projectId) return null;
        setDoc(typeId, { busy: null, released, stored, edited: stored });
        await get().refresh();
        if (get().projectId !== projectId) return null;
        return released;
      } catch (cause) {
        if (get().projectId !== projectId) return null;
        setDoc(typeId, { busy: null, refusal: refusalText(cause) });
        return null;
      }
    },

    discardType: (typeId) => {
      const doc = get().typeDocs[typeId];
      if (!doc?.stored || doc.busy) return;
      setDoc(typeId, { edited: doc.stored, refusal: null });
    },

    editInstance: (instanceId, bindings) =>
      set((state) => {
        if (!state.instances.some((candidate) => candidate.id === instanceId)) return state;
        return { instanceEdits: { ...state.instanceEdits, [instanceId]: { bindings, busy: false, refusal: null } } };
      }),

    saveInstance: async (instanceId) => {
      const projectId = get().projectId;
      const edit = get().instanceEdits[instanceId];
      if (projectId === null || !edit || edit.busy) return false;
      const sent = edit.bindings;
      const setEdit = (change: Partial<InstanceEdit>) =>
        set((state) => {
          const current = state.instanceEdits[instanceId];
          if (!current) return state;
          return { instanceEdits: { ...state.instanceEdits, [instanceId]: { ...current, ...change } } };
        });
      setEdit({ busy: true, refusal: null });
      try {
        // The version is left as it is: it is changed on its own, before the bindings.
        await faceplateApi.updateInstance(projectId, instanceId, { bindings: sent });
        if (get().projectId !== projectId) return false;
        await get().refresh();
        if (get().projectId !== projectId) return false;
        // The saved instance is shown; the editor takes no edit while it saves.
        set((state) => {
          const rest = { ...state.instanceEdits };
          delete rest[instanceId];
          return { instanceEdits: rest };
        });
        return true;
      } catch (cause) {
        if (get().projectId !== projectId) return false;
        setEdit({ busy: false, refusal: refusalText(cause) });
        return false;
      }
    },

    setInstanceVersion: async (instanceId, typeVersion) => {
      const projectId = get().projectId;
      if (projectId === null) return 'no project is open';
      try {
        await faceplateApi.updateInstance(projectId, instanceId, { typeVersion });
        if (get().projectId !== projectId) return 'project changed while saving';
        await get().refresh();
        return null;
      } catch (cause) {
        if (get().projectId !== projectId) return 'project changed while saving';
        return refusalText(cause);
      }
    },

    closeInstance: (instanceId) =>
      set((state) => {
        const rest = { ...state.instanceEdits };
        delete rest[instanceId];
        return { instanceEdits: rest };
      }),
  };
});
