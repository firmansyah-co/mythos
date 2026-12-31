import { useEffect, useRef, useState } from 'react';
import { Cpu, Download, FileUp, RefreshCw } from 'lucide-react';
import { api, type ArtifactKey, type EmbeddedAction, type EmbeddedSlot, type EmbeddedStatus, type EmbeddedTarget, type SignedProgram } from '../../api/client';
import { SettingsEditDrawer } from './SettingsEditDrawer';
import { readPackage, reviewMessage, signLocally } from './embeddedSigning';
import { describeError } from './format';
import '../../styles/embedded.css';

interface Props {
  project?: string;
  keys: ArtifactKey[];
  mayManage: boolean;
}

export function EmbeddedTrials({ project, keys, mayManage }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState<EmbeddedTarget>('rp2040');
  const close = () => { if (!busy) setOpen(false); };
  return (
    <section className="settings__overview-card settings__block artifact-card" aria-label="Embedded programs">
      <Cpu size={19} aria-hidden />
      <div className="settings__card-copy">
        <h3>Embedded program trials</h3>
        <p className="muted">{project
          ? 'Sign and test a saved Logic program in isolated A/B slots. No board or field devices are accessed.'
          : 'Open a project to test signed Logic programs for RP2040 and ESP32.'}</p>
      </div>
      <button type="button" className="btn" disabled={!project} onClick={() => setOpen(true)}>Open trials</button>
      <SettingsEditDrawer open={open} onClose={close} title="Embedded program trials" testId="embedded-trials"
        eyebrow={project} description="Controller simulation · One bounded scan with initial values. No hardware I/O or firmware flashing."
        footer={open && <button type="button" className="btn" disabled={busy} onClick={close}>Close trials</button>}>
        {open && project && <>
          <label className="form__row"><span>Target profile</span>
            <select aria-label="Target profile" value={target} disabled={busy} onChange={(e) => setTarget(e.target.value as EmbeddedTarget)}>
              <option value="rp2040">RP2040</option><option value="esp32">ESP32</option>
            </select>
          </label>
          <TrialPanel key={target} project={project} target={target} keys={keys.filter((key) => !key.revoked)}
            mayManage={mayManage} busy={busy} setBusy={setBusy} />
        </>}
      </SettingsEditDrawer>
    </section>
  );
}

function Slot({ bank, status }: { bank: 'A' | 'B'; status: EmbeddedStatus }) {
  const active = status.active?.bank === bank;
  const other = status.other?.bank === bank ? status.other : null;
  const slot: EmbeddedSlot | null = active ? status.active : other;
  const label = active ? 'Confirmed' : other ? { staged: 'Staged', trial: 'Interrupted', previous: 'Previous' }[other.phase] : 'Empty';
  return (
    <article className="trial-slot" data-active={active && slot?.verified} data-testid={`slot-${bank}`}>
      <strong>Slot {bank}</strong> · {label}
      {slot && <>
        <h4>Revision {slot.revision}</h4>
        {slot.verified ? <>
          <span className="mono">{slot.program}</span>
          <span className="muted">Build {slot.version}</span>
          <span className="muted">Budget · {slot.budget} instructions</span>
          <span className="trial-verified">Verified · {slot.key_id}</span>
        </> : <span className="form__error">Blocked · {slot.error ?? 'Verification unavailable'}</span>}
      </>}
    </article>
  );
}

function saveFile(artifact: SignedProgram, filename: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(artifact)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type TrialProps = Required<Props> & { target: EmbeddedTarget; busy: boolean; setBusy: (value: boolean) => void };

function TrialPanel({ project, target, keys, mayManage, busy, setBusy }: TrialProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<EmbeddedStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [programs, setPrograms] = useState<string[] | null>(null);
  const [program, setProgram] = useState('');
  const [producer, setProducer] = useState(keys[0]?.key_id ?? '');
  const [secret, setSecret] = useState('');
  const [revision, setRevision] = useState('');
  const [budget, setBudget] = useState('100000');
  const [candidate, setCandidate] = useState<{ artifact: SignedProgram; name: string; version: string; revision: number; budget: number } | null>(null);
  const [confirm, setConfirm] = useState<EmbeddedAction | null>(null);

  useEffect(() => {
    let live = true;
    api.embeddedStatus(project, target).then((s) => { if (live) setStatus(s); })
      .catch((e) => { if (live) setError(describeError(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [project, target]);

  const reset = () => {
    setConfirm(null);
    setPrograms(null);
    setCandidate(null);
    setSecret('');
    setError('');
  };
  const perform = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await work(); }
    catch (e) { setError(describeError(e)); }
    finally { setBusy(false); }
  };
  const refresh = async () => {
    reset();
    setStatus(null);
    setStatus(await api.embeddedStatus(project, target));
  };
  const apply = async (action: EmbeddedAction) => {
    if (!mayManage) return;
    reset();
    try { setStatus(await api.embeddedAction(project, target, action)); }
    catch (e) {
      // A failed scan may already have recovered the previous bank.
      setStatus(null);
      try { setStatus(await api.embeddedStatus(project, target)); } catch { /* status stays unknown */ }
      throw e;
    }
  };
  const build = async () => {
    const key = keys.find((k) => k.key_id === producer);
    const rev = Number(revision);
    const limit = Number(budget);
    if (!status || !program || !secret.trim()) return;
    if (!key) throw new Error('Select a trusted producer key.');
    if (!Number.isSafeInteger(rev) || rev <= status.highest_revision) throw new Error('Enter a revision above the highest used number.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > status.limits.budget) throw new Error(`Enter a budget from 1 to ${status.limits.budget}.`);
    setSecret('');
    const prepared = await api.prepareEmbedded(project, target, program, rev, limit);
    const message = reviewMessage(prepared.message_b64, status);
    if (message.name !== prepared.name || message.version !== prepared.version || message.revision !== rev || message.budget !== limit) {
      throw new Error('The prepared program does not match the request.');
    }
    const signature = await signLocally(key, secret, message.bytes);
    setCandidate({ artifact: { key_id: producer, message_b64: prepared.message_b64, signature_b64: signature },
      name: message.name, version: message.version, revision: rev, budget: limit });
    setPrograms(null);
  };
  const other = status?.other;
  const result = status?.result;
  const notes = {
    discard: 'Discard the staged program? Its revision will remain reserved.',
    boot: 'Test the confirmed slot again? A failed boot selects the previous slot only if it passes verification and a scan.',
    activate: 'Test the staged revision? A successful scan makes this the confirmed slot.',
    rollback: 'Restore the previous revision? The current revision will be retired.',
    stage: 'Replace the inactive slot? This removes any previous fallback.',
  };
  return (
    <div className="trial-panel" aria-busy={busy}>
      <div className="trial-row">
        <strong>{status ? `Highest revision · ${status.highest_revision}` : loading || busy ? 'Loading slots…' : 'Status unknown'}</strong>
        <button type="button" className="btn btn--flat" disabled={loading || busy} onClick={() => void perform(refresh)}>
          <RefreshCw size={14} aria-hidden /> Refresh
        </button>
      </div>
      {error && <p className="form__error" role="alert">{error}</p>}
      {status && <>
        <div className="trial-slots"><Slot bank="A" status={status} /><Slot bank="B" status={status} /></div>
        {result && <div className="trial-result" role="status" data-testid="trial-outcome">
          {result.outcome.replaceAll('_', ' ')}
          {result.instructions !== undefined && <> · {result.instructions} instructions</>}
          {result.reason && <p>{result.reason}</p>}
        </div>}
        {other?.phase === 'trial' && <p role="alert">Interrupted trial. Test boot to discard the unconfirmed revision.</p>}
        {!mayManage ? <p className="muted">Only engineers and administrators can manage these slots.</p>
          : confirm ? <div className="trial-review">
            <strong>{notes[confirm.operation]}</strong>
            <p>{target.toUpperCase()} · {confirm.operation === 'boot' ? 'Highest revision' : 'Revision'}{' '}
              {'revision' in confirm ? confirm.revision : candidate?.revision}</p>
            <div className="trial-actions">
              <button type="button" className="btn" onClick={() => setConfirm(null)}>Cancel</button>
              <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void perform(() => apply(confirm))}>
                Confirm {confirm.operation}
              </button>
            </div>
          </div>
          : candidate ? <div className="trial-review">
            <strong>{candidate.name} · Revision {candidate.revision}</strong>
            <p>Build {candidate.version} · Budget {candidate.budget} · Producer {candidate.artifact.key_id}</p>
            <p className="muted">The controller verifies this package before staging.</p>
            <div className="trial-actions">
              <button type="button" className="btn" onClick={reset}>Cancel</button>
              <button type="button" className="btn" onClick={() => saveFile(candidate.artifact, `${target}-${candidate.revision}.json`)}>
                <Download size={14} aria-hidden /> Download
              </button>
              <button type="button" className="btn btn--primary" onClick={() => setConfirm({ operation: 'stage', artifact: candidate.artifact })}>Stage package</button>
            </div>
          </div>
          : programs ? <div className="settings__edit-form">
            <label className="form__row"><span>Saved program</span>
              <select aria-label="Saved program" disabled={busy} value={program} onChange={(e) => setProgram(e.target.value)}>
                {programs.map((p) => <option key={p}>{p}</option>)}
              </select>
            </label>
            <div className="trial-slots">
              <label className="form__row"><span>Revision</span><input type="number" disabled={busy} min={status.highest_revision + 1} value={revision} onChange={(e) => setRevision(e.target.value)} /></label>
              <label className="form__row"><span>Scan budget (instructions)</span><input type="number" disabled={busy} min={1} max={status.limits.budget} value={budget} onChange={(e) => setBudget(e.target.value)} /></label>
            </div>
            <label className="form__row"><span>Producer</span><select disabled={busy} value={producer} onChange={(e) => setProducer(e.target.value)}>
              {keys.map((k) => <option key={k.key_id}>{k.key_id}</option>)}
            </select></label>
            <label className="form__row"><span>Private key · Base64 PKCS#8</span>
              <input type="password" aria-label="Local signing key" autoComplete="off" value={secret} disabled={busy} onChange={(e) => setSecret(e.target.value)} />
              <span className="field__hint">Signing happens in this browser. Only the signed package is submitted.</span>
            </label>
            <div className="trial-actions">
              <button type="button" className="btn" disabled={busy} onClick={reset}>Cancel</button>
              <button type="button" className="btn btn--primary" disabled={busy || !secret.trim()} onClick={() => void perform(build)}>Sign locally</button>
            </div>
          </div>
          : <div className="trial-controls">
            {other?.phase === 'staged' && <>
              <button type="button" className="btn btn--primary" disabled={busy || !other.verified} onClick={() => setConfirm({ operation: 'activate', revision: other.revision })}>Test &amp; activate</button>
              <button type="button" className="btn" disabled={busy} onClick={() => setConfirm({ operation: 'discard', revision: other.revision })}>Discard</button>
            </>}
            {other?.phase === 'previous' && <button type="button" className="btn" disabled={busy || !other.verified}
              onClick={() => setConfirm({ operation: 'rollback', revision: other.revision })}>Roll back</button>}
            {(status.active || other?.phase === 'trial') && <button type="button" className="btn" disabled={busy}
              onClick={() => setConfirm({ operation: 'boot', revision: status.highest_revision })}>Test boot</button>}
            {(!other || other.phase === 'previous') && <>
              <button type="button" className="btn btn--primary" disabled={busy || !keys.length} onClick={() => void perform(async () => {
                const names = (await api.embeddedPrograms(project)).programs.map((p) => p.name);
                if (!names.length) throw new Error('Save a Logic program in this project first.');
                setProgram(names[0]!);
                setPrograms(names);
                setRevision(String(status.highest_revision + 1));
              })}>Build &amp; sign</button>
              {!keys.length && <span className="muted">Add a trusted producer key first.</span>}
              <button type="button" className="btn" disabled={busy} onClick={() => fileInput.current?.click()}>
                <FileUp size={14} aria-hidden /> Import signed package
              </button>
              <input ref={fileInput} type="file" hidden accept=".json" aria-label="Signed package" disabled={busy}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void perform(async () => {
                    if (file.size > 2 * 1024 * 1024) throw new Error('The package exceeds 2 MiB.');
                    const artifact = readPackage(await file.text());
                    const { name, version, revision: rev, budget: limit } = reviewMessage(artifact.message_b64, status);
                    setCandidate({ artifact, name, version, revision: rev, budget: limit });
                  });
                }} />
            </>}
          </div>}
      </>}
    </div>
  );
}
