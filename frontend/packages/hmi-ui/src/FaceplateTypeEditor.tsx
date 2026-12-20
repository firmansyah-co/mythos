// The editor of a faceplate type: its name, the UDT it is built on, and what each of its views
// presents. It edits the type's draft. Releasing the saved draft gives it a new version, which
// every instance that follows the type draws from then on; an instance frozen to an earlier
// version stays on it, and the release says which.

import { useEffect } from 'react';
import { Plus, RotateCcw, Save, Send, Trash2 } from 'lucide-react';
import { mayEngineer } from './bridge';
import {
  ACCESS_WORDS,
  VIEW_KINDS,
  VIEW_WORDS,
  bindableNames,
  isTypeDirty,
  useFaceplates,
  type BindingAccess,
  type FaceplateBinding,
  type FaceplateReleaseResult,
  type FaceplateType,
  type FaceplateTypeSummary,
  type ViewKind,
} from './faceplates';

/** The IEC 61131-3 elementary types a UDT member is offered as. A stored other type is kept. */
export const MEMBER_TYPES = [
  'BOOL',
  'SINT',
  'INT',
  'DINT',
  'LINT',
  'USINT',
  'UINT',
  'UDINT',
  'ULINT',
  'REAL',
  'LREAL',
  'BYTE',
  'WORD',
  'DWORD',
  'LWORD',
  'TIME',
  'STRING',
];

/** What the editor marks before the module is asked: each field's problem, by its place. */
export function problemsOf(type: FaceplateType): Map<string, string> {
  const problems = new Map<string, string>();
  if (type.name.trim() === '') problems.set('name', 'A faceplate type needs a name');
  if (type.udt.name.trim() === '') problems.set('udt', 'The UDT needs a name');
  if (type.udt.kind === 'STRUCT') {
    const seen = new Set<string>();
    type.udt.members.forEach((member, index) => {
      const name = member.name.trim();
      if (name === '') problems.set(`member:${index}`, 'A member needs a name');
      else if (seen.has(name)) problems.set(`member:${index}`, 'Another member has this name');
      seen.add(name);
    });
  }
  if (type.views.length === 0) problems.set('views', 'A faceplate type needs at least one view');
  const bindable = new Set(bindableNames(type.udt));
  type.views.forEach((view, v) => {
    const keys = new Set<string>();
    view.bindings.forEach((binding, b) => {
      const key = binding.faceplateKey.trim();
      if (key === '') problems.set(`key:${v}:${b}`, 'A binding needs a key');
      else if (keys.has(key)) problems.set(`key:${v}:${b}`, 'This view has another binding with this key');
      keys.add(key);
      if (binding.udtProperty === '') problems.set(`property:${v}:${b}`, 'Choose the UDT member it presents');
      else if (!bindable.has(binding.udtProperty))
        problems.set(`property:${v}:${b}`, `${binding.udtProperty} is not a member of ${type.udt.name}`);
    });
  });
  return problems;
}

/** The type's release state, as the badge says it. */
function stateOf(summary: FaceplateTypeSummary | undefined): { label: string; tone: string } {
  if (!summary) return { label: 'RELEASE STATE UNKNOWN', tone: 'neutral' };
  if (summary.activeVersion === null) return { label: 'NOT RELEASED', tone: 'warn' };
  if (summary.hasDraft) return { label: `v${summary.activeVersion} RELEASED, DRAFT SAVED SINCE`, tone: 'warn' };
  return { label: `v${summary.activeVersion} RELEASED`, tone: 'good' };
}

export function releaseWords(result: FaceplateReleaseResult): string {
  const follow =
    result.instancesAffected === 0
      ? 'No instance follows this type.'
      : result.instancesAffected === 1
        ? `1 instance follows it and draws v${result.version} now.`
        : `${result.instancesAffected} instances follow it and draw v${result.version} now.`;
  const stranded = result.strandedInstances.length
    ? ` Frozen to an earlier version, and left there: ${result.strandedInstances
        .map((instance) => `${instance.name} (v${instance.typeVersion})`)
        .join(', ')}.`
    : '';
  return `Released v${result.version}. ${follow}${stranded}`;
}

function FieldError({ problem, id }: { problem: string | undefined; id: string }) {
  if (!problem) return null;
  return (
    <span className="field__error" id={id} role="alert">
      {problem}
    </span>
  );
}

export function FaceplateTypeEditor({
  typeId,
  openEditor,
}: {
  typeId: string;
  openEditor: (kind: string, id: string) => void;
}) {
  const doc = useFaceplates((state) => state.typeDocs[typeId]);
  const summary = useFaceplates((state) => state.types.find((type) => type.id === typeId));
  const allInstances = useFaceplates((state) => state.instances);
  const libraryReady = useFaceplates((state) => state.phase === 'ready');
  const openType = useFaceplates((state) => state.openType);
  const editType = useFaceplates((state) => state.editType);
  const saveType = useFaceplates((state) => state.saveType);
  const releaseType = useFaceplates((state) => state.releaseType);
  const discardType = useFaceplates((state) => state.discardType);

  useEffect(() => {
    if (libraryReady) void openType(typeId);
  }, [libraryReady, openType, typeId]);

  if (!doc || doc.phase === 'loading') return <p className="editor__loading muted">Reading the faceplate type…</p>;
  if (doc.phase === 'unreadable' || !doc.edited) {
    return (
      <div className="notice notice--bad" role="alert" data-testid="faceplate-type-read-error">
        The faceplate type could not be read: {doc.readError}
      </div>
    );
  }

  const type = doc.edited;
  const may = mayEngineer();
  const dirty = isTypeDirty(doc);
  const busy = doc.busy !== null;
  // Nothing is edited while the draft is saved or released: what is sent is what is shown.
  const locked = !may || busy;
  const problems = problemsOf(type);
  const state = stateOf(summary);
  const releasable = summary !== undefined && (summary.activeVersion === null || summary.hasDraft);
  const instances = allInstances.filter((instance) => instance.typeId === typeId);
  const change = (edit: (type: FaceplateType) => FaceplateType) => editType(typeId, edit);
  const bindable = bindableNames(type.udt);
  const struct = type.udt.kind === 'STRUCT';
  const missingViews = VIEW_KINDS.filter((kind) => !type.views.some((view) => view.kind === kind));

  const setBinding = (v: number, b: number, edit: Partial<FaceplateBinding>) =>
    change((t) => ({
      ...t,
      views: t.views.map((view, vi) =>
        vi !== v
          ? view
          : { ...view, bindings: view.bindings.map((binding, bi) => (bi === b ? { ...binding, ...edit } : binding)) }
      ),
    }));

  return (
    <div className="editor__column" data-testid="faceplate-type-editor">
      <div className="editor__tools">
        {may && (
          <button
            type="button"
            className="btn btn--primary"
            data-testid="faceplate-type-save"
            disabled={!dirty || busy || problems.size > 0}
            title={problems.size > 0 ? 'Correct the marked fields first' : undefined}
            onClick={() => void saveType(typeId)}
          >
            <Save size={13} aria-hidden /> {doc.busy === 'saving' ? 'Saving…' : 'Save'}
          </button>
        )}
        {may && (
          <button
            type="button"
            className="btn"
            disabled={!dirty || busy}
            data-testid="faceplate-type-discard"
            onClick={() => discardType(typeId)}
          >
            <RotateCcw size={13} aria-hidden /> Discard changes
          </button>
        )}
        {may && <span className="toolbar__sep" aria-hidden />}
        {may && (
          <button
            type="button"
            className="btn"
            data-testid="faceplate-type-release"
            disabled={dirty || busy || !releasable}
            title={
              dirty
                ? 'Save the changes first: a release takes the saved draft'
                : !releasable
                  ? 'The saved draft is the released version'
                  : 'Give the saved draft a new version, which the instances that follow this type draw'
            }
            onClick={() => void releaseType(typeId)}
          >
            <Send size={13} aria-hidden /> {doc.busy === 'releasing' ? 'Releasing…' : 'Release'}
          </button>
        )}
        {dirty && (
          <span className="badge badge--warn" data-testid="faceplate-type-unsaved">
            UNSAVED CHANGES
          </span>
        )}
        <span className={`badge badge--${state.tone}`} data-testid="faceplate-type-state">
          {state.label}
        </span>
        {!may && (
          <span className="muted" data-testid="faceplate-type-read-only">
            Only an engineer changes faceplate types.
          </span>
        )}
        {may && dirty && problems.size > 0 && (
          <span className="muted" data-testid="faceplate-type-problems">
            Correct the {problems.size === 1 ? 'marked field' : `${problems.size} marked fields`} to save.
          </span>
        )}
      </div>
      {doc.readError && (
        <div className="notice notice--warn" role="alert" data-testid="faceplate-type-reread-failed">
          The draft could not be read again, so what is shown may not be the stored draft: {doc.readError}
        </div>
      )}
      {doc.refusal && (
        <div className="notice notice--bad" role="alert" data-testid="faceplate-type-refused">
          The controller refused it: {doc.refusal}
        </div>
      )}
      {doc.released && (
        <div className="notice" role="status" data-testid="faceplate-type-released">
          {releaseWords(doc.released)}
        </div>
      )}
      <div className="editor__scroll fp-editor">
        <div className="form-grid">
          <label className={`field${problems.has('name') ? ' has-error' : ''}`}>
            <span className="field__label">Name</span>
            <input
              value={type.name}
              disabled={locked}
              aria-invalid={problems.has('name')}
              onChange={(event) => change((t) => ({ ...t, name: event.target.value }))}
            />
            <FieldError problem={problems.get('name')} id="fp-name-error" />
          </label>
          <label className={`field${problems.has('udt') ? ' has-error' : ''}`}>
            <span className="field__label">UDT</span>
            <input
              className="mono"
              value={type.udt.name}
              disabled={locked}
              aria-invalid={problems.has('udt')}
              onChange={(event) => change((t) => ({ ...t, udt: { ...t.udt, name: event.target.value } }))}
            />
            <FieldError problem={problems.get('udt')} id="fp-udt-error" />
          </label>
          <div className="field">
            <span className="field__label">UDT kind</span>
            <span className="mono" data-testid="faceplate-udt-kind">
              {type.udt.kind}
            </span>
          </div>
        </div>

        <h3 className="editor__section">Members of the UDT</h3>
        {struct ? (
          <>
            {type.udt.members.length === 0 ? (
              <p className="muted editor__footnote" data-testid="faceplate-members-none">
                The UDT has no members yet. A view presents members, so add the ones it shows.
              </p>
            ) : (
              <table className="grid grid--form fp-table" aria-label="Members of the UDT">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Data type</th>
                    <th aria-label="Remove" />
                  </tr>
                </thead>
                <tbody>
                  {type.udt.members.map((member, index) => {
                    const problem = problems.get(`member:${index}`);
                    const types = MEMBER_TYPES.includes(member.dataType)
                      ? MEMBER_TYPES
                      : [...MEMBER_TYPES, member.dataType];
                    return (
                      <tr key={index} data-testid="faceplate-member">
                        <td className="grow">
                          <input
                            className="mono"
                            aria-label={`Name of member ${index + 1}`}
                            value={member.name}
                            disabled={locked}
                            aria-invalid={problem !== undefined}
                            onChange={(event) =>
                              change((t) => ({
                                ...t,
                                udt: {
                                  ...t.udt,
                                  members: t.udt.members.map((m, i) =>
                                    i === index ? { ...m, name: event.target.value } : m
                                  ),
                                },
                              }))
                            }
                          />
                          <FieldError problem={problem} id={`fp-member-${index}-error`} />
                        </td>
                        <td>
                          <select
                            className="mono"
                            aria-label={`Data type of member ${index + 1}`}
                            value={member.dataType}
                            disabled={locked}
                            onChange={(event) =>
                              change((t) => ({
                                ...t,
                                udt: {
                                  ...t.udt,
                                  members: t.udt.members.map((m, i) =>
                                    i === index ? { ...m, dataType: event.target.value } : m
                                  ),
                                },
                              }))
                            }
                          >
                            {types.map((name) => (
                              <option key={name} value={name}>
                                {name}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td>
                          {may && (
                            <button
                              type="button"
                              className="btn btn--flat"
                              aria-label={`Remove member ${member.name || index + 1}`}
                              disabled={busy}
                              onClick={() =>
                                change((t) => ({
                                  ...t,
                                  udt: { ...t.udt, members: t.udt.members.filter((_, i) => i !== index) },
                                }))
                              }
                            >
                              <Trash2 size={13} aria-hidden />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {may && (
              <p className="fp-actions">
                <button
                  type="button"
                  className="btn"
                  data-testid="faceplate-add-member"
                  disabled={busy}
                  onClick={() =>
                    change((t) => ({
                      ...t,
                      udt: { ...t.udt, members: [...t.udt.members, { name: '', dataType: 'BOOL' }] },
                    }))
                  }
                >
                  <Plus size={13} aria-hidden /> Add member
                </button>
              </p>
            )}
          </>
        ) : (
          <p className="muted editor__footnote" data-testid="faceplate-members-other-kind">
            {type.udt.kind === 'ENUM'
              ? `The UDT is an ENUM. A binding presents one of its constants: ${type.udt.enumConstants.join(', ') || 'it has none'}.`
              : `The UDT is an ALIAS${type.udt.baseType ? ` of ${type.udt.baseType}` : ''}, which has no member a binding can present.`}{' '}
            The workbench edits the members of a STRUCT only.
          </p>
        )}

        {problems.has('views') && (
          <p className="notice notice--bad" role="alert">
            {problems.get('views')}
          </p>
        )}
        {type.views.map((view, v) => {
          const words = VIEW_WORDS[view.kind];
          return (
            <section key={view.kind} className="fp-view" data-testid="faceplate-view" aria-label={words.label}>
              <h3 className="editor__section">
                {words.label}
                <span className="muted fp-view__purpose">{words.purpose}</span>
                {may && (
                  <button
                    type="button"
                    className="btn btn--flat editor__section-action"
                    disabled={type.views.length === 1 || busy}
                    title={type.views.length === 1 ? 'A faceplate type needs at least one view' : undefined}
                    aria-label={`Remove the ${words.label} view`}
                    onClick={() => change((t) => ({ ...t, views: t.views.filter((_, i) => i !== v) }))}
                  >
                    <Trash2 size={13} aria-hidden />
                  </button>
                )}
              </h3>
              {view.bindings.length === 0 ? (
                <p className="muted editor__footnote" data-testid="faceplate-view-empty">
                  This view presents nothing yet.
                </p>
              ) : (
                <table className="grid grid--form fp-table" aria-label={`What the ${words.label} presents`}>
                  <thead>
                    <tr>
                      <th>Key</th>
                      <th>UDT member</th>
                      <th>Access</th>
                      <th>Unit</th>
                      <th aria-label="Remove" />
                    </tr>
                  </thead>
                  <tbody>
                    {view.bindings.map((binding, b) => {
                      const keyProblem = problems.get(`key:${v}:${b}`);
                      const propertyProblem = problems.get(`property:${v}:${b}`);
                      const names =
                        binding.udtProperty === '' || bindable.includes(binding.udtProperty)
                          ? bindable
                          : [...bindable, binding.udtProperty];
                      return (
                        <tr key={b} data-testid="faceplate-binding">
                          <td className="grow">
                            <input
                              className="mono"
                              aria-label={`Key of binding ${b + 1} of the ${words.label}`}
                              value={binding.faceplateKey}
                              disabled={locked}
                              aria-invalid={keyProblem !== undefined}
                              onChange={(event) => setBinding(v, b, { faceplateKey: event.target.value })}
                            />
                            <FieldError problem={keyProblem} id={`fp-key-${v}-${b}-error`} />
                          </td>
                          <td>
                            <select
                              className="mono"
                              aria-label={`UDT member of binding ${b + 1} of the ${words.label}`}
                              value={binding.udtProperty}
                              disabled={locked}
                              aria-invalid={propertyProblem !== undefined}
                              onChange={(event) => setBinding(v, b, { udtProperty: event.target.value })}
                            >
                              <option value="">(choose a member)</option>
                              {names.map((name) => (
                                <option key={name} value={name}>
                                  {name}
                                </option>
                              ))}
                            </select>
                            <FieldError problem={propertyProblem} id={`fp-property-${v}-${b}-error`} />
                          </td>
                          <td>
                            <select
                              aria-label={`Access of binding ${b + 1} of the ${words.label}`}
                              value={binding.access}
                              disabled={locked}
                              onChange={(event) => setBinding(v, b, { access: event.target.value as BindingAccess })}
                            >
                              {(Object.keys(ACCESS_WORDS) as BindingAccess[]).map((access) => (
                                <option key={access} value={access}>
                                  {ACCESS_WORDS[access]}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <input
                              className="fp-unit"
                              aria-label={`Unit of binding ${b + 1} of the ${words.label}`}
                              value={binding.unit ?? ''}
                              disabled={locked}
                              onChange={(event) =>
                                setBinding(v, b, { unit: event.target.value === '' ? undefined : event.target.value })
                              }
                            />
                          </td>
                          <td>
                            {may && (
                              <button
                                type="button"
                                className="btn btn--flat"
                                aria-label={`Remove binding ${binding.faceplateKey || b + 1} of the ${words.label}`}
                                disabled={busy}
                                onClick={() =>
                                  change((t) => ({
                                    ...t,
                                    views: t.views.map((other, vi) =>
                                      vi === v ? { ...other, bindings: other.bindings.filter((_, bi) => bi !== b) } : other
                                    ),
                                  }))
                                }
                              >
                                <Trash2 size={13} aria-hidden />
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
              {may && (
                <p className="fp-actions">
                  <button
                    type="button"
                    className="btn"
                    data-testid="faceplate-add-binding"
                    disabled={busy}
                    onClick={() =>
                      change((t) => ({
                        ...t,
                        views: t.views.map((other, vi) =>
                          vi === v
                            ? {
                                ...other,
                                bindings: [...other.bindings, { faceplateKey: '', udtProperty: '', access: 'READ_ONLY' }],
                              }
                            : other
                        ),
                      }))
                    }
                  >
                    <Plus size={13} aria-hidden /> Add binding
                  </button>
                </p>
              )}
            </section>
          );
        })}
        {may && missingViews.length > 0 && (
          <p className="fp-actions">
            <label className="fp-add-view">
              <span>Add a view</span>
              <select
                aria-label="Add a view"
                value=""
                disabled={busy}
                onChange={(event) => {
                  const kind = event.target.value as ViewKind;
                  if (!kind) return;
                  change((t) => ({
                    ...t,
                    views: VIEW_KINDS.filter((k) => k === kind || t.views.some((view) => view.kind === k)).map(
                      (k) => t.views.find((view) => view.kind === k) ?? { kind: k, bindings: [] }
                    ),
                  }));
                }}
              >
                <option value="">(choose)</option>
                {missingViews.map((kind) => (
                  <option key={kind} value={kind}>
                    {VIEW_WORDS[kind].label}
                  </option>
                ))}
              </select>
            </label>
          </p>
        )}

        <h3 className="editor__section">Instances</h3>
        {instances.length === 0 ? (
          <p className="muted editor__footnote" data-testid="faceplate-type-no-instances">
            No instance is placed from this type. Add one in the project tree, under the type.
          </p>
        ) : (
          <ul className="fp-instances" data-testid="faceplate-type-instances">
            {instances.map((instance) => (
              <li key={instance.id}>
                <button type="button" className="btn btn--flat" onClick={() => openEditor('faceplate-instance', instance.id)}>
                  {instance.name}
                </button>
                <span className="muted">
                  {instance.typeVersion === null
                    ? 'follows the released version'
                    : `frozen to v${instance.typeVersion}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
