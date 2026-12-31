import { useEffect, useRef, useState } from 'react';
import { KeyRound, LockKeyhole, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { api, hasRole, type ArtifactSecurity, type ArtifactKey } from '../../api/client';
import { useSession } from '../../data/session';
import { useWorkbench } from '../../data/workbench';
import { describeError } from './format';
import { EmbeddedTrials } from './EmbeddedTrials';
import { SettingsEditDrawer } from './SettingsEditDrawer';

type Drawer = 'generate' | 'add' | 'sign' | null;

/** Controller-wide runtime artifact trust and producer signing controls. */
export function ArtifactSecuritySettings() {
  const user = useSession((state) => state.user);
  const project = useWorkbench((state) => state.project);
  const mayAdminister = !user || hasRole(user.role, 'admin');
  const maySign = !user || hasRole(user.role, 'engineer');
  const [security, setSecurity] = useState<ArtifactSecurity | null>(null);
  const [drawer, setDrawer] = useState<Drawer>(null);
  const [keyId, setKeyId] = useState('');
  const [publicKey, setPublicKey] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [artifactRevision, setArtifactRevision] = useState('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const load = async () => {
    setError(null);
    try {
      setSecurity(await api.getArtifactSecurity());
    } catch (cause) {
      setError(describeError(cause));
    }
  };

  useEffect(() => { void load(); }, []);

  const close = () => {
    if (busy) return;
    setDrawer(null);
    setKeyId('');
    setPublicKey('');
    setPrivateKey('');
    setError(null);
  };

  const edit = async (change: Parameters<typeof api.editArtifactSecurity>[0]) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.editArtifactSecurity(change);
      setSecurity(result.security);
      if (result.private_key_pkcs8_b64) {
        setPrivateKey(result.private_key_pkcs8_b64);
        setNotice('Key generated. Save the private key before closing this drawer.');
      } else {
        setNotice('Artifact security policy saved.');
        close();
      }
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  const sign = async () => {
    if (!project || !keyId.trim() || !privateKey.trim()) return;
    const revision = Number(artifactRevision);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      setError('Artifact revision must be a positive whole number.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.signProjectRuntimes(project.id, {
        key_id: keyId.trim(),
        private_key_pkcs8_b64: privateKey.trim(),
        artifact_revision: revision,
      });
      setNotice(`Signed runtime configuration saved at revision ${result.revision}.`);
      close();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  const keyRows = security?.keys ?? [];
  return (
    <>
      <div className="settings__heading artifact-heading">
        <div>
          <h2>Artifact Security</h2>
          <p className="muted">Trust producer keys and decide whether runtime activation requires a valid signature.</p>
        </div>
        <button ref={triggerRef} type="button" className="btn btn--primary" disabled={!mayAdminister} onClick={() => setDrawer('generate')}>
          <Plus size={14} aria-hidden /> Generate producer key
        </button>
      </div>
      {error && <p className="form__error" role="alert">{error}</p>}
      {notice && <p className="settings__notice" role="status">{notice}</p>}
      {!security && !error && <p className="muted">Loading artifact trust policy…</p>}
      {security && <>
        <section className="settings__overview-card artifact-card settings__block" aria-label="Signature policy">
          <div className="settings__card-icon"><ShieldCheck size={19} aria-hidden /></div>
          <div className="settings__card-copy">
            <h3>Signed-only activation</h3>
            <p className="muted">When enabled, every program in a runtime must carry a valid Ed25519 signature from a non-revoked trusted key.</p>
          </div>
          <button
            type="button"
            className={`btn ${security.require_signatures ? 'btn--primary' : 'btn--flat'}`}
            disabled={!mayAdminister || busy}
            onClick={() => void edit({ operation: 'set_policy', require_signatures: !security.require_signatures })}
          >
            {security.require_signatures ? 'Required' : 'Allow unsigned'}
          </button>
        </section>
        <section className="settings__block" aria-label="Trusted producer keys">
          <div className="artifact-key-heading"><h3>Trusted producer keys</h3><span className="muted">{keyRows.length} configured</span></div>
          {!keyRows.length && <p className="muted">No producer keys are trusted yet. Generate one here or add a public key from your build system.</p>}
          {keyRows.map((key: ArtifactKey) => <article className="settings__overview-card artifact-card" key={key.key_id} data-testid="artifact-key-row">
            <div className="settings__card-icon"><KeyRound size={18} aria-hidden /></div>
            <div className="settings__card-copy"><h3 className="mono">{key.key_id}</h3><p className="muted mono">{key.public_key_b64}</p></div>
            <span className={key.revoked ? 'settings__status settings__status--bad' : 'settings__status'}>{key.revoked ? 'Revoked' : 'Trusted'}</span>
            <div className="portal__actions">
              <button type="button" className="btn btn--flat" disabled={!mayAdminister || busy} onClick={() => void edit({ operation: 'revoke_key', key_id: key.key_id, revoked: !key.revoked })}>{key.revoked ? 'Restore' : 'Revoke'}</button>
              <button type="button" className="icon-btn" aria-label={`Remove ${key.key_id}`} disabled={!mayAdminister || busy} onClick={() => void edit({ operation: 'remove_key', key_id: key.key_id })}><Trash2 size={15} aria-hidden /></button>
            </div>
          </article>)}
          <button type="button" className="btn btn--flat" disabled={!mayAdminister} onClick={() => setDrawer('add')}><Plus size={14} aria-hidden /> Add public key</button>
        </section>
        <section className="settings__overview-card artifact-card settings__block" aria-label="Sign project runtimes">
          <div className="settings__card-icon"><LockKeyhole size={19} aria-hidden /></div>
          <div className="settings__card-copy">
            <h3>Sign project runtime artifacts</h3>
            <p className="muted">Use a trusted producer key for the open project. The private key is sent for this request and is not stored by the controller.</p>
            <code>{project?.name ?? 'No project open'}</code>
          </div>
          <button type="button" className="btn" disabled={!maySign || !project || busy} onClick={() => setDrawer('sign')}>Sign runtimes</button>
        </section>
        <EmbeddedTrials key={project?.id} project={project?.id} keys={keyRows} mayManage={maySign} />
      </>}
      <SettingsEditDrawer
        open={drawer !== null}
        onClose={close}
        triggerRef={triggerRef}
        eyebrow="Artifact Security"
        title={drawer === 'generate' ? 'Generate producer key' : drawer === 'add' ? 'Add public key' : 'Sign project runtimes'}
        description={drawer === 'generate' ? 'The private key appears once. Store it in your approved build secret manager.' : drawer === 'add' ? 'Import a public Ed25519 key from an external build system.' : 'Sign every program in the open project with a trusted key and explicit monotonic revision.'}
        testId="artifact-security-drawer"
        footer={<div className="portal__actions settings__drawer-actions"><button type="button" className="btn" disabled={busy} onClick={close}>Close</button>
          {drawer === 'generate' && !privateKey && <button type="button" className="btn btn--primary" disabled={!mayAdminister || !keyId.trim() || busy} onClick={() => void edit({ operation: 'generate_key', key_id: keyId.trim() })}>Generate</button>}
          {drawer === 'add' && <button type="button" className="btn btn--primary" disabled={!mayAdminister || !keyId.trim() || !publicKey.trim() || busy} onClick={() => void edit({ operation: 'add_key', key_id: keyId.trim(), public_key_b64: publicKey.trim() })}>Add key</button>}
          {drawer === 'sign' && <button type="button" className="btn btn--primary" disabled={!maySign || !keyId.trim() || !privateKey.trim() || busy} onClick={() => void sign()}>{busy ? 'Signing…' : 'Sign and save'}</button>}
        </div>}
      >
        <div className="settings__edit-form">
          {(drawer === 'generate' || drawer === 'add' || drawer === 'sign') && <label className="form__row"><span>Key ID</span><input aria-label="Artifact key ID" value={keyId} onChange={(event) => setKeyId(event.target.value)} placeholder="plant-release-2026" /></label>}
          {drawer === 'add' && <label className="form__row"><span>Public key, base64</span><textarea aria-label="Artifact public key" rows={4} className="mono" value={publicKey} onChange={(event) => setPublicKey(event.target.value)} /></label>}
          {drawer === 'generate' && privateKey && <label className="form__row"><span>Private key, save now</span><textarea aria-label="Generated private key" readOnly rows={5} className="mono" value={privateKey} /></label>}
          {drawer === 'sign' && <>
            <label className="form__row"><span>Private key, base64 PKCS#8</span><textarea aria-label="Artifact private key" rows={5} className="mono" value={privateKey} onChange={(event) => setPrivateKey(event.target.value)} /></label>
            <label className="form__row"><span>Artifact revision</span><input aria-label="Artifact revision" type="number" min="1" step="1" value={artifactRevision} onChange={(event) => setArtifactRevision(event.target.value)} /></label>
          </>}
          {drawer === 'generate' && privateKey && <p className="form__hint">MythOS has no recovery path for this private key. Save it before closing.</p>}
        </div>
      </SettingsEditDrawer>
    </>
  );
}
