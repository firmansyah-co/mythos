import { useEffect, useState } from 'react';
import { Archive, CheckCircle2, Download, FileUp, GitBranch, RefreshCw, Search, Settings2, Shield, ShieldCheck, Trash2 } from 'lucide-react';
import { api, type PairedNode } from '../../api/client';
import { isDirty, useIoConfig } from '../../data/ioConfig';
import { useModuleUi } from '../../modules/registry';
import { describeError, formatTime } from './format';
import { GitRecovery } from './GitRecovery';
import { SettingsEditDrawer } from './SettingsEditDrawer';

const modes = {
  replicated: 'Local + one assigned remote node',
  local: 'Local only',
  mirror: 'Local + all assigned remote nodes',
  custom: 'Local + selected paired nodes',
};
type Mode = keyof typeof modes;
type Policy = { mode: Mode; peers: string[]; key_id: string; before_deploy: boolean };
type Entry = { id: string; project: string; created_unix_ms: number; source: string | null; key_id: string; host_version: string; error?: string };
type Preview = {
  archive: Entry; restored: boolean; revision: string;
  projects: { source: string; destination: string; version: string; files: number; stopped: string[] }[];
  devices: { id: string; name: string; node: string | null }[];
};
type Task = { kind: 'configure' | 'disable' } | { kind: 'restore'; archive?: Entry } | { kind: 'remove'; archive: Entry };
type Backup = { complete: boolean; archive: Entry; copies: { node: string; stored: boolean; error?: string }[] };

function download(value: unknown, name: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function read(file: File | undefined, max: number) {
  if (!file || file.size > max) throw new Error('Choose a valid recovery file within the size limit.');
  try { return JSON.parse(await file.text()) as unknown; }
  catch { throw new Error('Cannot read this recovery file.'); }
}


function RecoveryForm({ task, project, policy, peers, from, finish, disable }: {
  task: Task; project: string; policy: Policy | null; peers: PairedNode[]; from?: string;
  finish: (message?: string) => void; disable: () => void;
}) {
  const [mode, setMode] = useState<Mode>(policy?.mode ?? 'replicated');
  const [targets, setTargets] = useState(policy?.peers ?? []);
  const [automatic, setAutomatic] = useState(policy?.before_deploy ?? true);
  const [kit, setKit] = useState<File>();
  const [file, setFile] = useState<File>();
  const [destination, setDestination] = useState('');
  const [device, setDevice] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [devices, setDevices] = useState<Preview['devices']>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const configure = task.kind === 'configure';
  const restore = task.kind === 'restore';
  const title = { configure: 'Backup policy', restore: 'Restore a copy', disable: 'Disable backups', remove: 'Remove archive' }[task.kind];
  const valid = configure ? kit && (mode !== 'custom' || targets.length > 0)
    : restore ? kit && (task.archive || file) && destination.trim() : true;

  async function perform(work: () => Promise<void>) {
    setError('');
    setBusy(true);
    try { await work(); }
    catch (cause) { setError(describeError(cause)); }
    finally { setBusy(false); }
  }

  async function submit() {
    if (task.kind === 'remove') {
      await api.recovery({ action: 'remove', id: task.archive.id, confirm: true });
      finish('Local archive removed.');
    } else if (task.kind === 'disable') {
      await api.recovery({ action: 'disable', project, confirm: true });
      finish('Backup policy disabled. Existing archives are unchanged.');
    } else if (task.kind === 'configure') {
      const key = await read(kit, 16384) as { public?: { recipient: string; signer: string }; identity?: string };
      if (!key?.public?.recipient || !key.public.signer || !key.identity) throw new Error('Choose a recovery kit.');
      await api.recovery({ action: 'configure', project, policy: {
        public: { recipient: key.public.recipient, signer: key.public.signer },
        mode, peers: mode === 'custom' ? targets : [], before_deploy: automatic,
      } });
      finish('Backup policy saved. Back up now to create an archive.');
    } else if (task.kind === 'restore') {
      const source = task.archive ? { id: task.archive.id, from } : { archive: await read(file, 60 * 1024 * 1024) };
      const result = await api.recovery<Preview>({ action: 'restore', ...source, key: await read(kit, 16384),
        destination: destination.trim(), device: device || undefined, confirm: !!preview, revision: preview?.revision });
      if (result.restored) {
        finish(`Restored ${destination.trim()} as an inactive copy. Review I/O, dependencies and assignments before commissioning.`);
      } else {
        setDevices(result.devices);
        setPreview(result);
      }
    }
  }

  const close = () => { if (!busy) finish(); };
  return <SettingsEditDrawer open onClose={close} eyebrow="Recovery" title={title}
    description={restore ? 'Restore on this controller. The active project stays unchanged.' : project}
    footer={<div className="portal__actions">
      <button className="btn btn--flat" disabled={busy} onClick={close}>Cancel</button>
      <button className={configure || restore ? 'btn btn--primary' : 'btn deploy-danger'} disabled={busy || !valid}
        onClick={() => void perform(submit)}>{busy ? 'Working…' : configure ? 'Save policy' : restore ? preview ? 'Restore inactive copy' : 'Verify and preview' : title}</button>
    </div>}>
    <div className="settings__edit-form deploy-form">
      {configure && <>
        <div className="deploy-line">
          <button className="btn" disabled={busy} onClick={() => void perform(async () => {
            download(await api.recovery({ action: 'key' }), `mythos-${project}-recovery-key.json`);
          })}><Download size={14} aria-hidden /> Generate and download kit</button>
        </div>
        <p className="muted">Keep the kit offline, separate from backups. Select it below to confirm you saved it. Keep old kits for earlier archives.</p>
        <label className="form__row">Backup locations
          <select aria-label="Backup locations" value={mode} disabled={busy} onChange={(e) => setMode(e.target.value as Mode)}>
            {Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {mode === 'custom' && <div>
          {peers.length === 0 && <p className="muted">Pair another node first.</p>}
          {peers.map((p) => <label key={p.id} className="deploy-line"><input type="checkbox" checked={targets.includes(p.id)} disabled={busy}
            onChange={(e) => setTargets(e.target.checked ? [...targets, p.id] : targets.filter((id) => id !== p.id))} />{p.name} · {p.id}</label>)}
        </div>}
        <label className="deploy-line"><input type="checkbox" checked={automatic} disabled={busy}
          onChange={(e) => setAutomatic(e.target.checked)} />Require backup before device or plant deployment</label>
        {automatic && <small className="muted">Deployment stops if a required location is unavailable or full.</small>}
      </>}
      {restore && <>
        {task.archive ? <div className="deploy-context"><strong>{task.archive.project}</strong>
          <code>{task.archive.id.slice(0, 16)}</code></div> :
          <label className="form__row">Encrypted archive · up to 60 MiB
            <input type="file" disabled={busy} onChange={(e) => { setFile(e.target.files?.[0]); setDevices([]); setDevice(''); setPreview(undefined); }} />
          </label>}
        <label className="form__row">New project ID
          <input aria-label="New project ID" disabled={busy} value={destination} placeholder="Line_recovered" onChange={(e) => { setDestination(e.target.value); setPreview(undefined); }} />
        </label>
        <label className="form__row">Device ID · optional
          <input list="recovery-devices" disabled={busy} value={device} placeholder="Entire plant" onChange={(e) => { setDevice(e.target.value); setPreview(undefined); }} />
          <datalist id="recovery-devices">{devices.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</datalist>
          <small className="muted">Leave empty for all projects or enter one device ID to extract a standalone copy.</small>
        </label>
      </>}
      {(configure || restore) && <label className="form__row">Recovery kit
        <input type="file" aria-label="Recovery kit" disabled={busy} onChange={(e) => { setKit(e.target.files?.[0]); setPreview(undefined); }} />
        {restore && <small className="muted">Only use a trusted destination. It receives the key to decrypt the archive locally.</small>}
      </label>}
      {configure && policy && <div className="recovery-disable">
        <button className="btn btn--flat deploy-danger" disabled={busy} onClick={disable}>Disable backups</button>
      </div>}
      {preview && <section className="deploy-panel" aria-label="Restore preview">
        <header><h3>Verified · {preview.archive.project}</h3><span>MythOS {preview.archive.host_version}</span></header>
        {preview.projects.map((p) => <div className="deploy-row" key={p.source}><div className="deploy-copy">
          <strong>{p.source} → {p.destination}</strong><p>v{p.version} · {p.files} files</p>
          {!!p.stopped.length && <p>Automatic RUN disabled for {p.stopped.join(', ')}</p>}
        </div></div>)}
        <footer><strong>Original devices</strong>
          {devices.map((d) => <p key={d.id}>{d.name} ({d.id}) · {d.node || 'Unassigned'}</p>)}
          <small>Node assignments will be cleared. No deployment or activation.</small>
        </footer>
      </section>}
      {task.kind === 'remove' && <p>Permanently remove local archive <code>{task.archive.id}</code>? Other replicas are unchanged.</p>}
      {task.kind === 'disable' && <p>Remove the policy for {project}? Deployments will proceed without a required backup.</p>}
      {error && <p className="form__error" role="alert">{error}</p>}
    </div>
  </SettingsEditDrawer>;
}

export function Recovery({ current }: { current?: string }) {
  const [project, setProject] = useState(current ?? '');
  const [projects, setProjects] = useState<string[]>([]);
  const [peers, setPeers] = useState<PairedNode[]>([]);
  const [git, setGit] = useState(false);
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('');
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [task, setTask] = useState<Task>();
  const [reload, setReload] = useState(0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [policyKnown, setPolicyKnown] = useState(false);
  const [archivesKnown, setArchivesKnown] = useState(false);
  const [loading, setLoading] = useState(true);
  const ioDirty = useIoConfig(isDirty);
  const modulesDirty = useModuleUi((s) => Object.keys(s.unsaved).length > 0);
  const refresh = () => setReload((n) => n + 1);

  useEffect(() => {
    let live = true;
    const fail = (e: unknown) => { if (live) setError(describeError(e)); };
    setError('');
    setLoading(true);
    setEntries([]);
    setPolicy(null);
    setPolicyKnown(false);
    setArchivesKnown(false);
    void Promise.allSettled([
      api.listProjectIds().then((ids) => {
        if (live) { setProjects(ids); if (!project && ids[0]) setProject(ids[0]); }
      }).catch(fail),
      api.listPairings().then((data) => { if (live) setPeers(data.peers); }).catch(fail),
      project && api.recovery<Policy | null>({ action: 'policy', project }).then((p) => { if (live) { setPolicy(p); setPolicyKnown(true); } }).catch(fail),
      api.recovery<{ archives: Entry[] }>({ action: 'list', from: source || undefined }).then((data) => {
        if (live) { setEntries(data.archives); setArchivesKnown(true); }
      }).catch(fail),
    ]).then(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [project, source, reload]);

  async function execute(work: () => Promise<void>) {
    setError('');
    setMessage('');
    setBusy(true);
    try { await work(); }
    catch (e) { setError(describeError(e)); }
    finally { setBusy(false); }
  }

  async function backup() {
    const result = await api.recovery<Backup>({ action: 'backup', project });
    const copies = result.copies.map((v) => `${v.node} · ${v.stored ? 'stored' : v.error}`).join(' · ');
    setMessage(`${result.complete ? 'Backup complete' : 'Replication incomplete. Check paired nodes'} · local archive ${result.archive.id.slice(0, 12)}${copies ? ` · ${copies}` : ''}`);
    setSource('');
    setQuery('');
    refresh();
  }


  if (git) return <GitRecovery project={project} back={() => { setGit(false); setMessage(''); refresh(); }} />;

  const filter = query.trim().toLowerCase();
  const visible = entries.filter((entry) => [entry.project, entry.id, entry.key_id, entry.source]
    .some((value) => value?.toLowerCase().includes(filter)));
  const dirty = ioDirty || modulesDirty;
  const ShieldIcon = policy ? ShieldCheck : Shield;
  return <div className="recovery">
    <section className="deploy-panel recovery-policy" aria-label="Backup policy">
      <div className="recovery-bar">
        <span className="recovery-symbol"><ShieldIcon size={21} aria-hidden /></span>
        <div className="recovery-title">
          <h3>Project backup</h3>
          <p>Includes the saved project and its devices.</p>
        </div>
        <div className="deploy-actions">
          <button className="btn" disabled={!project || !policyKnown || loading || busy}
            onClick={() => setTask({ kind: 'configure' })}><Settings2 size={15} aria-hidden />Configure</button>
          {policy && <button className="btn btn--primary" disabled={loading || busy || dirty}
            onClick={() => void execute(backup)}><Archive size={15} aria-hidden />Back up now</button>}
        </div>
      </div>
      <div className="recovery-facts">
        <label>Project
          <select aria-label="Backup project" disabled={busy || !projects.length} value={project}
            onChange={(e) => { setProject(e.target.value); setMessage(''); }}>
            {!projects.length && <option value="">No saved projects</option>}
            {projects.map((id) => <option key={id}>{id}</option>)}
          </select>
        </label>
        <div><span>Backup locations</span>
          <strong>{loading ? 'Checking…' : !project ? 'Select a project' : !policyKnown ? 'UNKNOWN' : policy ? modes[policy.mode] : 'No backup policy'}</strong>
        </div>
        {policy ? <>
          <div><span>Trigger</span><strong>{policy.before_deploy ? 'Before deployment' : 'Manual only'}</strong></div>
          <div><span>Key ID</span><code title={policy.key_id}>{policy.key_id.slice(0, 12)}</code></div>
        </> : project && policyKnown && <p>Configure a recovery kit to start saving encrypted archives.</p>}
      </div>
      {dirty && <footer>Save pending changes before backing up.</footer>}
    </section>
    {message && <div className="deploy-feedback recovery-notice" role="status">
      {!message.startsWith('Replication incomplete') && <CheckCircle2 size={15} aria-hidden />}{message}
    </div>}
    {error && <p className="form__error" role="alert">{error}</p>}
    <section className="deploy-panel recovery-archives" aria-label="Recovery archives">
      <div className="recovery-bar">
        <span className="recovery-symbol"><Archive size={20} aria-hidden /></span>
        <div className="recovery-title">
          <h3>Restore a copy</h3>
          <p>Choose an archive, a file or a Git commit. The active project stays unchanged.</p>
        </div>
        <div className="deploy-actions">
          <button className="btn" disabled={busy} onClick={() => setTask({ kind: 'restore' })}><FileUp size={15} aria-hidden />Restore from file</button>
          <button className="btn" disabled={busy} onClick={() => setGit(true)}><GitBranch size={15} aria-hidden />Git / GitHub</button>
        </div>
      </div>
      <div className="recovery-tools">
        <h4>Archives {archivesKnown && <span>{entries.length}</span>}</h4>
        <label className="deploy-search"><Search size={15} aria-hidden />
          <input type="search" aria-label="Search archives" placeholder="Search archives" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <select disabled={busy} aria-label="Archive location" value={source} onChange={(e) => { setSource(e.target.value); setQuery(''); }}>
          <option value="">This controller</option>
          {peers.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
        </select>
        <button className="btn" disabled={busy || loading} aria-label="Refresh archives" title="Refresh archives" onClick={refresh}><RefreshCw size={14} aria-hidden /></button>
      </div>
      {!visible.length ? <div className="recovery-empty">
        <Archive size={24} aria-hidden />
        <strong>{loading ? 'Reading archives…' : !archivesKnown ? 'Archives unavailable' : filter ? 'No matching archives' : 'No archives at this location'}</strong>
        {filter && <button className="btn btn--flat" onClick={() => setQuery('')}>Clear search</button>}
      </div> : <>
        <div className="recovery-columns" aria-hidden><span>Project / archive</span><span>Created</span><span>Key ID</span><span>Actions</span></div>
        {visible.map((entry) => <div className="deploy-row recovery-entry" key={entry.id}>
          <div><strong>{entry.error ? 'Unreadable archive' : entry.project}</strong>
            <code title={entry.id}>{entry.id.slice(0, 12)}</code></div>
          {entry.error ? <span className="recovery-issue">{entry.error}</span> : <>
            <div>{formatTime(entry.created_unix_ms / 1000)}<small title={entry.source ?? undefined}>Source {entry.source?.slice(0, 12) || 'UNKNOWN'}</small></div>
            <code title={entry.key_id}>{entry.key_id.slice(0, 12)}</code>
          </>}
          <div className="deploy-actions">
            <button className="btn" disabled={busy || !!entry.error} onClick={() => setTask({ kind: 'restore', archive: entry })}>Restore</button>
            <button className="btn btn--flat" disabled={busy || !!entry.error} title="Export archive" aria-label="Export archive" onClick={() => void execute(async () => {
              const data = await api.recovery({ action: 'export', id: entry.id, from: source || undefined });
              download(data, `mythos-${entry.id}.json`);
            })}><Download size={15} aria-hidden /></button>
            {!source && <button className="btn btn--flat" title="Remove archive" aria-label="Remove archive" disabled={busy}
              onClick={() => setTask({ kind: 'remove', archive: entry })}><Trash2 size={15} aria-hidden /></button>}
          </div>
        </div>)}
      </>}
    </section>
    {task && <RecoveryForm key={task.kind} task={task} project={project} policy={policy} peers={peers} from={source || undefined}
      disable={() => setTask({ kind: 'disable' })}
      finish={(notice) => { setTask(undefined); if (notice) { setMessage(notice); refresh(); } }} />}
  </div>;
}
