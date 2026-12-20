// The editor of a faceplate instance: the version of its type it draws, and the tag bound to each
// key the views of that version present. The version is changed on its own, because the keys to
// bind are the ones of the version the instance draws.

import { useState } from 'react';
import { RotateCcw, Save } from 'lucide-react';
import { mayEngineer, useController } from './bridge';
import {
  ACCESS_WORDS,
  bindingViews,
  bindingsFor,
  declaredKeys,
  isInstanceDirty,
  useFaceplates,
  type ResolvedInstance,
} from './faceplates';

/** What the version of an instance is, in words. */
export function versionWords(instance: Pick<ResolvedInstance, 'typeVersion'>, activeVersion: number | null): string {
  if (instance.typeVersion !== null) {
    const later = activeVersion !== null && activeVersion > instance.typeVersion ? `; v${activeVersion} is released` : '';
    return `Frozen to v${instance.typeVersion}${later}.`;
  }
  if (activeVersion === null) {
    return 'Follows the released version. The type has not been released, so the runtime draws nothing of this instance yet; its bindings are checked against the draft.';
  }
  return `Follows the released version, v${activeVersion}.`;
}

export function FaceplateInstanceEditor({
  instanceId,
  openEditor,
}: {
  instanceId: string;
  openEditor: (kind: string, id: string) => void;
}) {
  const phase = useFaceplates((state) => state.phase);
  const error = useFaceplates((state) => state.error);
  const instance = useFaceplates((state) => state.instances.find((candidate) => candidate.id === instanceId));
  const draft = useFaceplates((state) => state.draftInstances.find((candidate) => candidate.id === instanceId));
  const type = useFaceplates((state) =>
    instance ? state.types.find((candidate) => candidate.id === instance.typeId) : undefined
  );
  const edit = useFaceplates((state) => state.instanceEdits[instanceId]);
  const editInstance = useFaceplates((state) => state.editInstance);
  const saveInstance = useFaceplates((state) => state.saveInstance);
  const discard = useFaceplates((state) => state.closeInstance);
  const setInstanceVersion = useFaceplates((state) => state.setInstanceVersion);
  const configured = useController((state) => state.configuredTags);
  const [pending, setPending] = useState<string | null>(null);
  const [versionBusy, setVersionBusy] = useState(false);
  const [versionRefusal, setVersionRefusal] = useState<string | null>(null);

  if (phase === 'idle' || phase === 'loading') {
    return <p className="editor__loading muted">Reading the faceplate instance…</p>;
  }
  if (phase === 'unreadable') {
    return (
      <div className="notice notice--bad" role="alert" data-testid="faceplate-instance-read-error">
        The faceplates could not be read: {error}
      </div>
    );
  }
  if (!instance) {
    return (
      <p className="editor__empty muted" data-testid="faceplate-instance-gone">
        This faceplate instance is no longer in the project.
      </p>
    );
  }

  const may = mayEngineer();
  const views = bindingViews(instance, draft);
  const keys = views ? declaredKeys(views) : [];
  const bindings = edit?.bindings ?? bindingsFor(
    keys.map((entry) => entry.key),
    instance.bindings
  );
  const dirty = isInstanceDirty(instance, edit);
  const busy = edit?.busy === true;
  const undeclared = instance.bindings.filter(
    (binding) => binding.tagUri !== '' && !keys.some((entry) => entry.key === binding.faceplateKey)
  );
  const activeVersion = type?.activeVersion ?? null;
  const current = instance.typeVersion === null ? 'follow' : String(instance.typeVersion);
  const chosen = pending ?? current;
  const versions = activeVersion === null ? [] : Array.from({ length: activeVersion }, (_, i) => activeVersion - i);

  const changeVersion = async () => {
    setVersionBusy(true);
    setVersionRefusal(null);
    const refusal = await setInstanceVersion(instanceId, chosen === 'follow' ? null : Number(chosen));
    setVersionBusy(false);
    if (refusal === null) setPending(null);
    else setVersionRefusal(refusal);
  };

  return (
    <div className="editor__column" data-testid="faceplate-instance-editor">
      <div className="editor__tools">
        {may && (
          <button
            type="button"
            className="btn btn--primary"
            data-testid="faceplate-instance-save"
            disabled={!dirty || busy}
            onClick={() => void saveInstance(instanceId)}
          >
            <Save size={13} aria-hidden /> {busy ? 'Saving…' : 'Save bindings'}
          </button>
        )}
        {may && (
          <button
            type="button"
            className="btn"
            data-testid="faceplate-instance-discard"
            disabled={!dirty || busy}
            onClick={() => discard(instanceId)}
          >
            <RotateCcw size={13} aria-hidden /> Discard changes
          </button>
        )}
        {dirty && (
          <span className="badge badge--warn" data-testid="faceplate-instance-unsaved">
            UNSAVED CHANGES
          </span>
        )}
        {!may && (
          <span className="muted" data-testid="faceplate-instance-read-only">
            Only an engineer changes faceplate instances.
          </span>
        )}
      </div>
      {edit?.refusal && (
        <div className="notice notice--bad" role="alert" data-testid="faceplate-instance-refused">
          The controller refused it: {edit.refusal}
        </div>
      )}
      {instance.warnings.length > 0 && (
        <div className="notice notice--warn" data-testid="faceplate-instance-warnings">
          {instance.warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </div>
      )}
      <div className="editor__scroll fp-editor">
        {may && (
          <p className="muted editor__footnote" data-testid="faceplate-instance-live">
            A saved binding or version is not held for a release: the released screens that place this instance draw it
            at once.
          </p>
        )}
        <div className="form-grid">
          <div className="field">
            <span className="field__label">Faceplate type</span>
            <span>
              <button
                type="button"
                className="btn btn--flat"
                data-testid="faceplate-instance-type"
                onClick={() => openEditor('faceplate-type', instance.typeId)}
              >
                {type?.name ?? instance.typeId}
              </button>
            </span>
          </div>
          <div className="field">
            <span className="field__label">Version</span>
            <span data-testid="faceplate-instance-version">{versionWords(instance, activeVersion)}</span>
          </div>
        </div>
        {may && (
          <div className="fp-version">
            <select
              aria-label="Version it draws"
              value={chosen}
              disabled={versionBusy}
              onChange={(event) => {
                setPending(event.target.value);
                setVersionRefusal(null);
              }}
            >
              <option value="follow">Follow the released version</option>
              {versions.map((version) => (
                <option key={version} value={String(version)}>
                  Freeze to v{version}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn"
              data-testid="faceplate-instance-set-version"
              disabled={chosen === current || dirty || versionBusy}
              title={dirty ? 'Save or discard the changed bindings first' : undefined}
              onClick={() => void changeVersion()}
            >
              {versionBusy ? 'Changing…' : 'Change version'}
            </button>
            {versionRefusal && (
              <span className="field__error" role="alert" data-testid="faceplate-instance-version-refused">
                The controller refused it: {versionRefusal}
              </span>
            )}
          </div>
        )}

        <h3 className="editor__section">Tags bound to its keys</h3>
        {views === null ? (
          <p className="muted editor__footnote" data-testid="faceplate-instance-no-keys">
            The version this instance draws could not be read, so its keys are not known.
          </p>
        ) : keys.length === 0 ? (
          <p className="muted editor__footnote" data-testid="faceplate-instance-no-keys">
            The views of this version present nothing, so there is nothing to bind. Add bindings to the views of the type,
            and release it.
          </p>
        ) : (
          <table className="grid grid--form fp-table" aria-label="Tags bound to the keys">
            <thead>
              <tr>
                <th>Key</th>
                <th>Presents</th>
                <th>Access</th>
                <th>Tag</th>
              </tr>
            </thead>
            <tbody>
              {keys.map(({ key, binding }) => {
                const tag = bindings.find((candidate) => candidate.faceplateKey === key)?.tagUri ?? '';
                const missing = tag !== '' && !configured.includes(tag);
                return (
                  <tr key={key} data-testid="faceplate-instance-binding">
                    <td className="mono">{key}</td>
                    <td className="mono">
                      {binding.udtProperty}
                      {binding.unit ? ` (${binding.unit})` : ''}
                    </td>
                    <td>{ACCESS_WORDS[binding.access]}</td>
                    <td className="grow">
                      <select
                        className="mono"
                        aria-label={`Tag bound to ${key}`}
                        value={tag}
                        disabled={!may || busy}
                        onChange={(event) =>
                          editInstance(
                            instanceId,
                            bindings.map((candidate) =>
                              candidate.faceplateKey === key ? { ...candidate, tagUri: event.target.value } : candidate
                            )
                          )
                        }
                      >
                        <option value="">(not bound)</option>
                        {configured.map((uri) => (
                          <option key={uri} value={uri}>
                            {uri}
                          </option>
                        ))}
                        {missing && <option value={tag}>{tag} — provided by nothing in this project</option>}
                      </select>
                      {missing && (
                        <span className="field__error" role="alert" data-testid="faceplate-tag-not-configured">
                          No connection or program of this project provides this tag.
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {undeclared.length > 0 && (
          <div className="notice notice--warn" data-testid="faceplate-instance-undeclared">
            Bound, but not presented by the version this instance draws:{' '}
            {undeclared.map((binding) => `${binding.faceplateKey} → ${binding.tagUri}`).join(', ')}. Saving the bindings
            drops them.
          </div>
        )}
      </div>
    </div>
  );
}
