import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { ProjectItemCreationResult } from '@mythos/workbench-sdk';
import {
  Check,
  ChevronRight,
  Cpu,
  Database,
  Factory,
  FileCode2,
  FilePlus2,
  Layers,
  MonitorSmartphone,
  Search,
  X,
} from 'lucide-react';

export type ProjectAddCategory = 'logic' | 'hardware' | 'runtime' | 'data' | 'hmi' | 'library';
export type ProgramLanguage = 'st' | 'ld' | 'fbd' | 'sfc';

export interface ProjectAddSelection {
  folder?: string;
  category: ProjectAddCategory;
  type: string;
  name: string;
  /** The editor language for an executable PRG. FC and FB are library declaration kinds. */
  language?: ProgramLanguage;
  source?: string;
}

interface AddType {
  id: string;
  label: string;
  description: string;
  badge?: string;
}

interface AddCategory {
  id: ProjectAddCategory;
  label: string;
  description: string;
  icon: LucideIcon;
  types: AddType[];
  languages?: { id: ProgramLanguage; label: string; description: string; badge: string }[];
}

const CATEGORIES: AddCategory[] = [
  {
    id: 'logic',
    label: 'Logic',
    description: 'Programs and reusable logic units',
    icon: Cpu,
    types: [
      { id: 'program', label: 'Executable program (PRG)', description: 'One runnable IEC 61131-3 program', badge: 'PRG' },
      { id: 'function', label: 'Function (FC)', description: 'Reusable declaration saved in the Logic library', badge: 'FC' },
      { id: 'function-block', label: 'Function block (FB)', description: 'Reusable stateful declaration saved in the Logic library', badge: 'FB' },
      { id: 'interface', label: 'Interface', description: 'Required input and output pins for an ST function block', badge: 'ITF' },
      { id: 'gvl', label: 'Global variable list', description: 'Named variables shared by programs on one runtime', badge: 'GVL' },
    ],
    languages: [
      { id: 'st', label: 'Structured Text', description: 'Text-based program', badge: 'ST' },
      { id: 'ld', label: 'Ladder Diagram', description: 'Contacts and coils', badge: 'LD' },
      { id: 'fbd', label: 'Function Block Diagram', description: 'Blocks connected by signals', badge: 'FBD' },
      { id: 'sfc', label: 'Sequential Function Chart', description: 'Steps and transitions', badge: 'SFC' },
    ],
  },
  {
    id: 'hardware',
    label: 'Hardware',
    description: 'Devices, field connections and plant identity',
    icon: Factory,
    types: [
      { id: 'connection', label: 'Field connection', description: 'Connect a controller or field device through a driver' },
      { id: 'device', label: 'Plant device', description: 'Register a device identity in the plant model' },
    ],
  },
  {
    id: 'runtime',
    label: 'Runtime',
    description: 'Execution targets and scheduling',
    icon: Layers,
    types: [{ id: 'runtime', label: 'Runtime', description: 'Create an execution target and configure its tasks in the Runtime editor' }],
  },
  {
    id: 'data',
    label: 'Data',
    description: 'Types and reusable data blocks',
    icon: Database,
    types: [
      { id: 'type', label: 'User type', description: 'Define a project STRUCT and its members' },
      { id: 'block', label: 'Data block', description: 'Create a persistent data block for programs' },
    ],
  },
  {
    id: 'hmi',
    label: 'HMI',
    description: 'Operator screens and reusable faceplates',
    icon: MonitorSmartphone,
    types: [
      { id: 'screen', label: 'HMI screen', description: 'Create a screen for the operator runtime' },
      { id: 'faceplate-type', label: 'Faceplate type', description: 'Define a reusable equipment view' },
      { id: 'faceplate-instance', label: 'Faceplate instance', description: 'Place a released faceplate in the project' },
    ],
  },
  {
    id: 'library',
    label: 'Import POU',
    description: 'ST or PLCopen XML file',
    icon: FileCode2,
    types: [{ id: 'import-pou', label: 'Import one PRG, FC or FB', description: 'Also accepts an INTERFACE or named VAR_GLOBAL declaration' }],
  },
];

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function AddProjectDrawer({
  initialType,
  initialFolder = '',
  folders,
  open,
  onClose,
  onCreate,
}: {
  initialType?: string;
  initialFolder?: string;
  folders?: string[];
  open: boolean;
  onClose: () => void;
  onCreate: (selection: ProjectAddSelection) => boolean | void | ProjectItemCreationResult | Promise<boolean | void | ProjectItemCreationResult>;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const wasOpenRef = useRef(false);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const [categoryId, setCategoryId] = useState<ProjectAddCategory>('logic');
  const [typeId, setTypeId] = useState('program');
  const [language, setLanguage] = useState<ProgramLanguage>('st');
  const [file, setFile] = useState<File>();
  const [folder, setFolder] = useState('');
  const [name, setName] = useState('');
  const [query, setQuery] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const category = CATEGORIES.find((candidate) => candidate.id === categoryId) ?? CATEGORIES[0]!;
  const selectedType = category.types.find((candidate) => candidate.id === typeId) ?? category.types[0]!;
  const declaration = selectedType.id === 'gvl' || selectedType.id === 'interface';
  const languages = category.languages ?? [];
  const search = query.trim().toLowerCase();
  const visibleCategories = useMemo(
    () => CATEGORIES.filter((candidate) => {
      if (!search) return true;
      return candidate.label.toLowerCase().includes(search)
        || candidate.description.toLowerCase().includes(search)
        || candidate.types.some((type) => `${type.label} ${type.description}`.toLowerCase().includes(search));
    }),
    [search]
  );

  useEffect(() => {
    const drawer = drawerRef.current;
    if (!drawer) return undefined;
    if (open && !wasOpenRef.current) {
      const initial = CATEGORIES.find((c) => c.types.some((t) => t.id === initialType));
      setCategoryId(initial?.id ?? 'logic');
      setTypeId(initialType ?? 'program');
      setLanguage('st');
      setFeedback(null);
      setName('');
      setFolder(initialFolder);
      setFile(undefined);
      setQuery('');
      restoreFocusRef.current = document.activeElement as HTMLElement | null;
      const first = drawer.querySelector<HTMLElement>('[data-add-drawer-autofocus]')
        ?? drawer.querySelector<HTMLElement>(FOCUSABLE);
      first?.focus();
    } else if (!open && wasOpenRef.current) {
      restoreFocusRef.current?.focus();
      restoreFocusRef.current = null;
    }
    wasOpenRef.current = open;
    if (!open) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !drawer) return;
      const focusable = Array.from(drawer.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => !element.hidden);
      if (focusable.length === 0) return;
      const current = document.activeElement as HTMLElement | null;
      const index = focusable.indexOf(current ?? focusable[0]!);
      const next = event.shiftKey
        ? focusable[index <= 0 ? focusable.length - 1 : index - 1]
        : focusable[index === focusable.length - 1 ? 0 : index + 1];
      event.preventDefault();
      next?.focus();
    };
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('keydown', keydown);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose, open, initialType, initialFolder]);

  const chooseCategory = (next: AddCategory) => {
    setCategoryId(next.id);
    if (next.id !== categoryId) setFile(undefined);
    setTypeId(next.types[0]!.id);
    setLanguage(next.languages?.[0]?.id ?? 'st');
    setFeedback(null);
  };

  const importing = selectedType.id === 'import-pou';
  const canPlace = folders && (category.id === 'logic' || category.id === 'data' || importing);
  const missing = importing ? !file : !name.trim();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (missing || submitting) return;
    setSubmitting(true);
    try {
      const completed = await onCreate({
        category: category.id,
        ...(canPlace && folder ? { folder } : {}),
        type: selectedType.id,
        name: importing ? '' : trimmed,
        ...(importing && file ? { source: await file.text() } : {}),
        ...(category.id === 'logic' ? { language } : {}),
      });
      const refused = completed === false || (completed !== null && typeof completed === 'object' && completed.created === false);
      setFeedback(refused
        ? (completed === false
          ? 'This module owns the final creation step. Use its editor after the module is ready.'
          : typeof completed === 'object' && completed && 'message' in completed && completed.message
          ? completed.message
          : 'The owning module could not create this item.')
        : null);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'Could not read the source.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className={`add-drawer-layer${open ? ' is-open' : ''}`} data-testid="project-add-drawer-layer" hidden={!open}>
      <button
        type="button"
        className="add-drawer-backdrop"
        aria-label="Close add project item"
        tabIndex={open ? 0 : -1}
        onClick={onClose}
      />
      <section
        ref={drawerRef}
        className="add-drawer"
        role="dialog"
        aria-modal="true"
        aria-hidden={!open}
        aria-labelledby="project-add-title"
        aria-describedby="project-add-description"
        tabIndex={-1}
        data-testid="project-add-drawer"
      >
        <header className="add-drawer__header">
          <div>
            <p className="add-drawer__eyebrow">Project item</p>
            <h2 id="project-add-title">Add to project</h2>
            <p id="project-add-description">Choose an object type first, then give it an identity before continuing to its editor.</p>
          </div>
          <button type="button" className="icon-btn add-drawer__close" aria-label="Close add project item" onClick={onClose}>
            <X size={17} aria-hidden />
          </button>
        </header>

        <form className="add-drawer__form" onSubmit={submit}>
          <div className="add-drawer__search">
            <Search size={15} aria-hidden />
            <input
              data-add-drawer-autofocus
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search object types"
              aria-label="Search object types"
            />
          </div>

          <div className="add-drawer__workspace">
            <nav className="add-drawer__categories" aria-label="Object categories">
              <p className="add-drawer__section-label">Category</p>
              {visibleCategories.map((candidate) => {
                const Icon = candidate.icon;
                return (
                  <button
                    type="button"
                    key={candidate.id}
                    className={`add-drawer__category${candidate.id === category.id ? ' is-selected' : ''}`}
                    aria-pressed={candidate.id === category.id}
                    disabled={submitting} onClick={() => chooseCategory(candidate)}
                  >
                    <Icon size={16} aria-hidden />
                    <span><strong>{candidate.label}</strong><small>{candidate.description}</small></span>
                    <ChevronRight size={14} aria-hidden />
                  </button>
                );
              })}
              {visibleCategories.length === 0 && <p className="add-drawer__empty">No object types match this search.</p>}
            </nav>

            <div className="add-drawer__types">
              <div className="add-drawer__types-heading">
                <div>
                  <p className="add-drawer__section-label">Object type</p>
                  <h3>{category.label}</h3>
                </div>
                <span className="add-drawer__count">{category.types.length} {category.types.length === 1 ? 'option' : 'options'}</span>
              </div>
              <div className="add-drawer__type-list" role="radiogroup" aria-label={`${category.label} object type`}>
                {category.types.map((type) => (
                  <label key={type.id} className={`add-drawer__type${type.id === selectedType.id ? ' is-selected' : ''}`}>
                    <input
                      type="radio"
                      name="project-object-type"
                      value={type.id}
                      checked={type.id === selectedType.id}
                      onChange={() => { setTypeId(type.id); if (type.id === 'gvl' || type.id === 'interface') setLanguage('st'); setFeedback(null); }}
                    />
                    <span className="add-drawer__type-check"><Check size={13} aria-hidden /></span>
                    <span className="add-drawer__type-copy"><strong>{type.label}</strong><small>{type.description}</small></span>
                    {type.badge && <span className="add-drawer__type-badge">{type.badge}</span>}
                  </label>
                ))}
              </div>

              {category.languages && !declaration && (
                <div className="add-drawer__languages" role="radiogroup" aria-label="Program language">
                  <div className="add-drawer__subheading">
                    <span className="add-drawer__section-label">Language</span>
                    <span className="add-drawer__subhint">
                      {selectedType.id === 'program'
                        ? 'The PRG editor opens in this language.'
                        : 'The FC or FB declaration is saved in this language and opened in the Logic library editor.'}
                    </span>
                  </div>
                  <div className="add-drawer__language-list">
                    {languages.map((option) => (
                      <label key={option.id} className={`add-drawer__language${option.id === language ? ' is-selected' : ''}`}>
                        <input
                          type="radio"
                          name="project-program-language"
                          value={option.id}
                          checked={option.id === language}
                          onChange={() => setLanguage(option.id)}
                        />
                        <span><strong>{option.badge}</strong><small>{option.label}</small></span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <div className="add-drawer__identity">
                {importing ? <label className="field">
                  <span className="field__label">POU file</span>
                  <input type="file" disabled={submitting} accept=".st,.xml" onChange={(event) => {
                    setFile(event.target.files?.[0]);
                    setFeedback(null);
                  }} />
                  <span className="field__hint">One declaration per file. Existing names are protected.</span>
                </label> : <label className="field">
                  <span className="field__label">Name</span>
                  <input
                    value={name}
                    onChange={(event) => { setName(event.target.value); setFeedback(null); }}
                    placeholder={`New ${selectedType.label.toLowerCase()}`}
                    aria-required="true"
                  />
                  <span className="field__hint">Use a clear name that identifies this object in the project tree.</span>
                </label>}
                {canPlace ? <label className="field">
                  <span className="field__label">Project folder</span>
                  <select aria-label="Project folder" value={folder} disabled={submitting} onChange={(e) => setFolder(e.target.value)}>
                    <option value="">Project root</option>
                    {folders.map((path) => <option key={path} value={path}>{path}</option>)}
                  </select>
                  <span className="field__hint">{category.id === 'logic'
                    ? (name.trim() ? `${name.trim()}.${language === 'st' ? 'st' : 'xml'}` : 'One POU per file.')
                    : importing ? 'The declaration determines the file name.' : 'The object is placed on first save.'}</span>
                </label> : <div className="add-drawer__location">
                  <span className="add-drawer__location-icon"><FilePlus2 size={15} aria-hidden /></span>
                  {category.id === 'logic' ? (
                    <span><strong>{selectedType.id === 'program' ? 'Programs' : 'Library'}</strong>
                      <small>{name.trim() ? `${name.trim()}.${language === 'st' ? 'st' : 'xml'}` : 'One POU per file. Its name determines the file name.'}</small>
                    </span>
                  ) : importing ? <span><strong>Automatic file name</strong><small>Programs for PRG, Library for FC and FB.</small></span> : <span><strong>Project root</strong><small>The selected object will appear in its module section.</small></span>}
                </div>}
                {feedback && <p className="add-drawer__feedback" role="status">{feedback}</p>}
              </div>
            </div>
          </div>

          <footer className="add-drawer__footer">
            <span className="add-drawer__summary">{selectedType.label}{category.id === 'logic' ? ` · ${language.toUpperCase()}` : ''} <span aria-hidden>·</span> {importing ? file?.name ?? 'Choose a file' : name.trim() || 'Name required'}</span>
            <div className="add-drawer__actions">
              <button type="button" className="btn" onClick={onClose}>Cancel</button>
              <button type="submit" className="btn btn--primary" disabled={missing || submitting} aria-busy={submitting}>
                {submitting ? 'Creating…' : importing ? 'Import' : 'Continue setup'} {!submitting && <ChevronRight size={14} aria-hidden />}
              </button>
            </div>
          </footer>
        </form>
      </section>
    </div>
  );
}

