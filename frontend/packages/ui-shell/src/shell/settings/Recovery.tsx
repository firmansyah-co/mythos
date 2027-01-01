import { useEffect, useState } from 'react';
import { Archive, Download, FileUp, GitBranch, RefreshCw, ShieldCheck } from 'lucide-react';
import { api, type PairedNode } from '../../api/client';
import { isDirty, useIoConfig } from '../../data/ioConfig';
import { useModuleUi } from '../../modules/registry';
import { describeError, formatTime } from './format';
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


type GitResult = {
  repo?: string; project?: string; reference?: string; commit?: string; branch?: string;
  remote?: string; github_url?: string; diff?: string; truncated?: boolean;
  xml?: { safe: boolean; files: string[]; errors?: { path: string; error: string }[] };
  restored?: boolean; revision?: string; projects?: Preview['projects'];
};

function highlightedDiff(diff: string) {
  return diff.split('\n').map((line, index) => {
    const tone = line.startsWith('+++') || line.startsWith('---') ? 'git-diff__meta'
      : line.startsWith('+') ? 'git-diff__add'
        : line.startsWith('-') ? 'git-diff__remove'
          : line.startsWith('@@') ? 'git-diff__hunk' : undefined;
    return <span key={index} className={tone}>{line || ' '}{'\n'}</span>;
  });
}

function GitRecovery({ project }: { project: string }) {
  const [repo, setRepo] = useState('');
  const [path, setPath] = useState(project);
  const [reference, setReference] = useState('HEAD');
  const [base, setBase] = useState('');
  const [destination, setDestination] = useState('');
  const [result, setResult] = useState<GitResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<GitResult>();
  const request = async (body: Record<string, unknown>) => {
    setBusy(true); setError('');
    try { return await api.recoveryGit<GitResult>(body); }
    catch (cause) { setError(describeError(cause)); throw cause; }
    finally { setBusy(false); }
  };
  const inspect = () => void request({ action: 'inspect', repo, project: path, reference: reference || undefined }).then(setResult).catch(() => undefined);
  const showDiff = () => void request({ action: 'diff', repo, project: path, reference: reference || undefined, base: base || undefined }).then(setResult).catch(() => undefined);
  const fetchRemote = () => void request({ action: 'fetch', repo, reference, remote: 'origin' }).then(setResult).catch(() => undefined);
  const restore = () => void request({ action: 'restore', repo, project: path, reference: reference || undefined, destination: destination.trim(), revision: preview?.revision, confirm: !!preview }).then((value) => { setPreview(value); setResult(value); }).catch(() => undefined);
  const xml = result?.xml;
  return <section className="deploy-panel" aria-label="Git recovery" data-testid="git-recovery">
    <header><h3><GitBranch size={18} aria-hidden /> Git / GitHub recovery</h3>
      <span className="muted">Read-only inspection, diff and reviewed restore</span></header>
    <div className="deploy-row deploy-form">
      <label className="form__row"><span>Repository path</span><input aria-label="Git repository path" value={repo} disabled={busy} placeholder="/engineering/mythos-project" onChange={(e) => setRepo(e.target.value)} /></label>
      <label className="form__row"><span>Project path</span><input aria-label="Git project path" value={path} disabled={busy} onChange={(e) => setPath(e.target.value)} /></label>
      <label className="form__row"><span>Commit or ref</span><input aria-label="Git reference" value={reference} disabled={busy} onChange={(e) => setReference(e.target.value)} /></label>
      <label className="form__row"><span>Diff base · optional</span><input aria-label="Git diff base" value={base} disabled={busy} placeholder="previous commit or branch" onChange={(e) => setBase(e.target.value)} /></label>
      <div className="deploy-actions">
        <button className="btn" disabled={busy || !repo || !path} onClick={inspect}>Inspect</button>
        <button className="btn" disabled={busy || !repo || !path} onClick={showDiff}>Show diff</button>
        <button className="btn" disabled={busy || !repo || !reference} onClick={fetchRemote}>Fetch origin</button>
      </div>
    </div>
    {result && <div className="deploy-extra">
      <div className="deploy-meta"><strong>{result.commit?.slice(0, 12) ?? 'No commit'}</strong>{result.branch && <span>branch {result.branch}</span>}{result.remote && <span>{result.remote}</span>}{result.github_url && <a href={result.github_url} target="_blank" rel="noreferrer">Open GitHub</a>}</div>
      {xml && <div className="deploy-meta" data-testid="git-xml-safety"><span>XML files {xml.files.length}</span><strong className={xml.safe ? '' : 'deploy-danger'}>{xml.safe ? 'XML validated' : 'XML rejected'}</strong></div>}
      {result.diff !== undefined && <pre className="git-diff" aria-label="Git diff" tabIndex={0}><code>{result.diff ? highlightedDiff(result.diff) : 'No changes in this diff.'}</code></pre>}
      {result.truncated && <p className="muted">Diff was capped at 1.5 MiB. Inspect the commit in Git for the complete change.</p>}
      {!!xml?.errors?.length && <ul className="form__error">{xml.errors.map((item) => <li key={item.path}>{item.path}: {item.error}</li>)}</ul>}
      <div className="deploy-line">
        <input aria-label="Git restore destination" value={destination} disabled={busy} placeholder="Recovered_from_git" onChange={(e) => { setDestination(e.target.value); setPreview(undefined); }} />
        <button className="btn" disabled={busy || !destination.trim() || !repo || !path || !xml?.safe} onClick={restore}>{preview ? 'Restore inactive copy' : 'Preview Git restore'}</button>
      </div>
      {preview && <p className="deploy-feedback" role="status">Verified commit {preview.commit?.slice(0, 12)}. Restore revision {preview.revision}. The active project remains unchanged.</p>}
    </div>}
    {error && <p className="form__error" role="alert">{error}</p>}
  </section>;
}

function RecoveryForm({ task, project, policy, peers, from, finish }: {
  task: Task; project: string; policy: Policy | null; peers: PairedNode[]; from?: string;
  finish: (message?: string) => void;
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
  const [source, setSource] = useState('');
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [task, setTask] = useState<Task>();
  const [reload, setReload] = useState(0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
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
    void Promise.allSettled([
      api.listProjectIds().then((ids) => {
        if (live) { setProjects(ids); if (!project && ids[0]) setProject(ids[0]); }
      }).catch(fail),
      api.listPairings().then((data) => { if (live) setPeers(data.peers); }).catch(fail),
      project && api.recovery<Policy | null>({ action: 'policy', project }).then((p) => { if (live) setPolicy(p); }).catch(fail),
      api.recovery<{ archives: Entry[] }>({ action: 'list', from: source || undefined }).then((data) => {
        if (live) setEntries(data.archives);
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
    setMessage(`${result.complete ? 'Backup complete' : 'Replication incomplete. Check paired nodes'} · local archive ${result.archive.id.slice(0, 12)} · ${copies}`);
    setSource('');
    refresh();
  }

  return <>
    <section className="deploy-panel" aria-label="Backup policy">
      <header><h3>Project backup</h3>
        <label className="deploy-select">Project
          <select disabled={busy || !projects.length} value={project} onChange={(e) => { setProject(e.target.value); setMessage(''); }}>
            {!projects.length && <option value="">No saved projects</option>}
            {projects.map((id) => <option key={id}>{id}</option>)}
          </select>
        </label>
      </header>
      <div className="deploy-row"><span className="deploy-icon"><ShieldCheck size={18} aria-hidden /></span>
        <div className="deploy-copy">
          <strong>{loading ? 'Checking policy…' : policy ? modes[policy.mode] : 'No backup policy'}</strong>
          <p>{policy ? `Key ${policy.key_id.slice(0, 12)} · ${policy.before_deploy ? 'Required before deployment' : 'Manual backups'}` : 'Select a saved plant to include its device projects.'}</p>
        </div>
        <div className="deploy-actions">
          {policy && <button className="btn btn--flat" disabled={busy} onClick={() => setTask({ kind: 'disable' })}>Disable</button>}
          <button className="btn" disabled={!project || loading || busy} onClick={() => setTask({ kind: 'configure' })}>Configure</button>
          <button className="btn btn--primary" disabled={!policy || loading || busy || ioDirty || modulesDirty} onClick={() => void execute(backup)}>Back up now</button>
        </div>
      </div>
      {(ioDirty || modulesDirty) && <footer>Save pending changes before backing up.</footer>}
    </section>
    {message && <p className="deploy-feedback" role="status">{message}</p>}
    <GitRecovery project={project} />
    {error && <p className="form__error" role="alert">{error}</p>}
    <section className="deploy-panel" aria-label="Recovery archives">
      <header><h3>Archives <span>{entries.length}</span></h3>
        <div className="deploy-actions">
          <label className="deploy-select">Source<select disabled={busy} value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">This controller</option>
            {peers.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
          </select></label>
          <button className="btn" disabled={busy || loading} aria-label="Refresh archives" onClick={refresh}><RefreshCw size={14} aria-hidden /></button>
          <button className="btn" disabled={busy} onClick={() => setTask({ kind: 'restore' })}><FileUp size={14} aria-hidden />Restore from file</button>
        </div>
      </header>
      {!entries.length && <p className="deploy-empty">{loading ? 'Reading archives…' : 'No archives available at this location.'}</p>}
      {entries.map((entry) => <div className="deploy-row" key={entry.id}>
        <span className="deploy-icon"><Archive size={17} aria-hidden /></span>
        <div className="deploy-copy"><strong>{entry.error ? 'Unreadable archive' : entry.project}</strong>
          <p>{entry.error || `${formatTime(entry.created_unix_ms / 1000)} · Key ${entry.key_id.slice(0, 12)} · ${entry.source ?? 'Unknown source'}`}</p>
          <code title={entry.id}>{entry.id.slice(0, 16)}</code>
        </div>
        <div className="deploy-actions">
          <button className="btn" disabled={busy || !!entry.error} onClick={() => void execute(async () => {
            const data = await api.recovery({ action: 'export', id: entry.id, from: source || undefined });
            download(data, `mythos-${entry.id}.json`);
          })}>Export</button>
          <button className="btn" disabled={busy || !!entry.error} onClick={() => setTask({ kind: 'restore', archive: entry })}>Restore</button>
          {!source && <button className="btn btn--flat deploy-danger" disabled={busy} onClick={() => setTask({ kind: 'remove', archive: entry })}>Remove</button>}
        </div>
      </div>)}
    </section>
    {task && <RecoveryForm task={task} project={project} policy={policy} peers={peers} from={source || undefined}
      finish={(notice) => { setTask(undefined); if (notice) { setMessage(notice); refresh(); } }} />}
  </>;
}
