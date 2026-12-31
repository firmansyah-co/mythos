import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Boxes, CheckCircle2, CircleAlert, Download, Network, RefreshCw, ServerCog, X } from 'lucide-react';
import { ApiError, api, hasRole, type DeploymentCatalog, type DeploymentDiscovery, type DeploymentProfile, type ModuleList, type NodeInfo, type RuntimeList } from '../../api/client';
import { useSession } from '../../data/session';
import { describeError } from './format';
import { ManagedRuntimes, TargetPicker } from './DeploymentTargets';
import { SettingsEditDrawer } from './SettingsEditDrawer';

type ReadState = {
  profiles: DeploymentProfile[] | null;
  installer: DeploymentCatalog['installer'] | null;
  discovery: DeploymentDiscovery | null;
  modules: ModuleList | null;
  runtimes: RuntimeList | null;
  node: NodeInfo | null;
  errors: string[];
};

const UNKNOWN = 'UNKNOWN';

function valueOrUnknown(value: string | null | undefined): string {
  return typeof value === 'string' && value.trim() !== '' ? value : UNKNOWN;
}

function profileStatus(profile: DeploymentProfile): 'available' | 'unsupported' {
  return profile.support === 'ready' ? 'available' : 'unsupported';
}

function statusLabel(profile: DeploymentProfile): string {
  return profile.support === 'ready' ? 'Catalog ready' : profile.support === 'planned' ? 'Unsupported' : profile.support.toUpperCase();
}

function statusClass(profile: DeploymentProfile): string {
  return profile.support === 'ready'
    ? 'deployment__status deployment__status--available'
    : 'deployment__status deployment__status--bad';
}

function profileDescription(profile: DeploymentProfile): string {
  return profile.description || 'The controller did not provide a description for this profile.';
}

function discoveredRows(state: ReadState) {
  const rows: Array<{ id: string; name: string; type: string; version: string; state: string; protocol?: string | null }> = [];
  for (const row of state.discovery?.runtimes ?? []) {
    rows.push({ id: row.id, name: row.name, type: 'runtime', version: valueOrUnknown(row.version), state: valueOrUnknown(row.state) });
  }
  for (const row of state.discovery?.connectors ?? []) {
    if (rows.some((candidate) => candidate.id === row.id)) continue;
    rows.push({ id: row.id, name: row.name, type: 'connector', version: valueOrUnknown(row.version), state: valueOrUnknown(row.state), protocol: row.protocol });
  }
  for (const row of state.discovery?.modules ?? []) {
    if (rows.some((candidate) => candidate.id === row.id)) continue;
    rows.push({ id: row.id, name: row.name, type: row.kind, version: valueOrUnknown(row.version), state: row.enabled ? 'enabled' : 'disabled' });
  }
  for (const driver of state.discovery?.drivers ?? []) {
    if (rows.some((candidate) => candidate.id === driver)) continue;
    rows.push({ id: driver, name: driver, type: 'connector', version: UNKNOWN, state: 'discovered' });
  }
  for (const runtime of state.runtimes?.runtimes ?? []) {
    if (rows.some((candidate) => candidate.id === runtime.id)) continue;
    rows.push({ id: runtime.id, name: runtime.program || runtime.id, type: 'runtime instance', version: valueOrUnknown(runtime.version), state: valueOrUnknown(runtime.mode) });
  }
  for (const row of state.modules?.modules ?? []) {
    if (rows.some((candidate) => candidate.id === row.id)) continue;
    rows.push({ id: row.id, name: row.name, type: row.kind, version: valueOrUnknown(row.version), state: row.enabled ? 'enabled' : 'disabled' });
  }
  return rows;
}

function TargetSummary({ state }: { state: ReadState }) {
  const discovered = state.discovery?.target;
  const target = state.discovery?.node;
  const node = state.node;
  const id = discovered?.id ?? target?.id ?? node?.id;
  const name = discovered?.name ?? target?.name ?? node?.name;
  const role = discovered?.role ?? target?.role ?? node?.role;
  const version = discovered?.version ?? target?.version ?? node?.version;
  const platform = discovered?.platform;
  const architecture = discovered?.architecture;
  return (
    <section className="deployment__target" aria-label="Deployment target">
      <div className="deployment__target-icon"><ServerCog size={21} aria-hidden /></div>
      <div className="deployment__target-copy">
        <p className="deployment__eyebrow">Connected target</p>
        <h3>{valueOrUnknown(name)}</h3>
        <p className="muted mono">{valueOrUnknown(id)}</p>
      </div>
      <dl className="deployment__facts">
        <div><dt>Role</dt><dd>{valueOrUnknown(role)}</dd></div>
        <div><dt>Version</dt><dd>{valueOrUnknown(version)}</dd></div>
        <div><dt>Platform</dt><dd>{valueOrUnknown(platform)}</dd></div>
        <div><dt>Architecture</dt><dd>{valueOrUnknown(architecture)}</dd></div>
      </dl>
      {state.discovery && <span className={`deployment__reachability ${(discovered?.reachable ?? state.discovery.discovery.local) ? 'is-good' : 'is-bad'}`}>{(discovered?.reachable ?? state.discovery.discovery.local) ? 'reachable' : 'unreachable'}</span>}
    </section>
  );
}

function InstallDrawer({
  open,
  profile,
  target,
  mayChange,
  onClose,
  onInstalled,
  remote,
  update,
}: {
  open: boolean;
  profile: DeploymentProfile | null;
  target: string | null;
  mayChange: boolean;
  onClose: () => void;
  onInstalled: (message: string) => void;
  remote: boolean;
  update: boolean;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [source, setSource] = useState('');
  const [sha256, setSha256] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setMessage(null);
    setError(null);
    setSource('');
    setSha256('');
  }, [open, profile?.id]);

  const valid = !!source.trim() && (!remote || /^https?:\/\//.test(source.trim())) && /^[a-f0-9]{64}$/i.test(sha256.trim());
  const install = async () => {
    if (!profile || !target || !valid || !mayChange) return;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const result = await api.installDeploymentProfile({
        profile: profile.id,
        target,
        source: source.trim(),
        sha256: sha256.trim(),
      }, remote);
      if (result.status !== 'installed') {
        setError(`${result.status.toUpperCase()}: ${result.message ?? result.error ?? 'The controller did not install this profile.'}`);
        return;
      }
      setMessage(result.message ?? `${profile.title} installed.`);
      onInstalled(result.message ?? '');
    } catch (cause) {
      const words = cause instanceof ApiError && cause.status === 404
        ? 'The Deployment API is unavailable on this controller.'
        : describeError(cause);
      setError(words);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsEditDrawer
      open={open}
      onClose={() => { if (!busy) onClose(); }}
      triggerRef={triggerRef}
      eyebrow="Deployment Center"
      title={profile ? `${update ? 'Update' : 'Install'} ${profile.title}` : 'Install profile'}
      description="Install a checksum-verified component profile on the selected target. Installation never starts a service silently."
      testId="deployment-install-drawer"
      footer={<button type="button" className="btn btn--flat" disabled={busy} onClick={onClose}><X size={14} aria-hidden /> Close</button>}
    >
      <div className="deployment__drawer-body">
        <dl className="deployment__drawer-facts">
          <div><dt>Profile</dt><dd>{profile?.title ?? UNKNOWN} <span className="mono">{profile?.id ?? UNKNOWN}</span></dd></div>
          <div><dt>Target</dt><dd className="mono">{valueOrUnknown(target)}</dd></div>
        </dl>
        <p className="muted">{remote ? 'Use an HTTP(S) URL the paired node can reach.' : 'Enter a file path on the controller or an HTTP(S) URL.'} Verify the SHA-256 against the publisher before continuing.</p>
        <label className="form__row">
          <span>Package source</span>
          <input aria-label="Package source" placeholder="https://…/mythos-logic-runtime.zip" value={source} onChange={(event) => setSource(event.target.value)} />
        </label>
        <label className="form__row">
          <span>SHA-256 <small className="muted">required for package verification</small></span>
          <input aria-label="Deployment artifact SHA-256" className="mono" placeholder="64 hexadecimal characters" value={sha256} onChange={(event) => setSha256(event.target.value)} />
        </label>
        {!mayChange && <p className="form__error" role="alert">Only an administrator can install a profile.</p>}
        {error && <p className="form__error" role="alert">{error}</p>}
        {message && <div className="notice" role="status">{message}</div>}
        <div className="portal__actions">
          <button type="button" className="btn btn--primary" disabled={!profile || !target || !valid || !mayChange || busy} onClick={() => void install()}>
            <Download size={14} aria-hidden /> {busy ? 'Installing…' : update ? 'Update profile' : 'Install profile'}
          </button>
          <button type="button" className="btn btn--flat" disabled={busy} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </SettingsEditDrawer>
  );
}

/** One place to discover targets and install separately versioned MythOS products. */
export function DeploymentCenterSettings() {
  const user = useSession((state) => state.user);
  const mayChange = !user || hasRole(user.role, 'admin');
  const [state, setState] = useState<ReadState>({ profiles: null, installer: null, discovery: null, modules: null, runtimes: null, node: null, errors: [] });
  const [local, setLocal] = useState<DeploymentDiscovery | null>(null);
  const [peer, setPeer] = useState('');
  const generation = useRef(0);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<DeploymentProfile | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loadVersion, setLoadVersion] = useState(0);

  const load = useCallback(async () => {
    const revision = ++generation.current;
    setLoading(true);
    const [profiles, discovery, modules, runtimes, node, remote] = await Promise.allSettled([
      peer ? null : api.getDeploymentProfiles(),
      api.getDeploymentDiscovery(),
      peer ? null : api.listModules(),
      peer ? null : api.listRuntimes(),
      peer ? null : api.getNode(),
      peer ? api.pairedDeployment(peer) : null,
    ]);
    if (revision !== generation.current) return;
    const errors: string[] = [];
    const take = <T,>(result: PromiseSettledResult<T>, label: string): T | null => {
      if (result.status === 'fulfilled') return result.value;
      errors.push(`${label}: ${describeError(result.reason)}`);
      return null;
    };
    const profileAnswer = take(profiles, 'Profiles');
    const here = take(discovery, 'Target discovery');
    setLocal(here);
    const selectedTarget = peer ? take(remote, 'Paired target') : here;
    setState({
      profiles: peer ? selectedTarget?.profiles ?? null : profileAnswer?.profiles ?? null,
      installer: profileAnswer?.installer ?? null,
      discovery: selectedTarget,
      modules: take(modules, 'Installed components'),
      runtimes: take(runtimes, 'Logic runtimes'),
      node: take(node, 'Node identity'),
      errors,
    });
    setLoading(false);
  }, [peer, loadVersion]);

  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);

  const refresh = () => setLoadVersion((version) => version + 1);
  const rows = useMemo(() => discoveredRows(state), [state]);
  const targetId = state.discovery?.target?.id ?? state.discovery?.node?.id ?? null;
  const installed = (id: string) => state.discovery?.managed?.find((row) => row.profile === id);
  const selectPeer = (id: string) => {
    setSelected(null);
    setNotice(null);
    setPeer(id);
    setState({ profiles: null, installer: null, discovery: null, modules: null, runtimes: null, node: null, errors: [] });
  };
  const profileUnavailable = state.profiles === null;
  const deploymentProblem = state.discovery?.problem ?? state.discovery?.discovery.reason;

  return (
    <>
      <div className="settings__heading deployment__heading">
        <div>
          <h2>Deployment Center</h2>
          <p className="muted">Discover runtime and connector components, inspect target capabilities, and install verified profiles from one place.</p>
        </div>
        <button type="button" className="btn btn--flat" onClick={() => setLoadVersion((version) => version + 1)} disabled={loading}>
          <RefreshCw size={13} aria-hidden /> {loading ? 'Scanning…' : 'Scan again'}
        </button>
      </div>
      <TargetPicker local={local} peer={peer} onChange={selectPeer} mayChange={mayChange} refresh={refresh} loading={loading} />
      <TargetSummary state={state} />
      {notice && <div className="notice deployment__notice" role="status">{notice}</div>}
      {state.discovery && targetId && <ManagedRuntimes key={targetId} inventory={state.discovery} target={targetId} remote={!!peer}
        mayChange={mayChange && !loading} refresh={refresh} onUpdate={(id) => setSelected(state.profiles?.find((p) => p.id === id) ?? null)} />}
      {deploymentProblem && <p className="form__error" role="alert">Target discovery: {deploymentProblem}</p>}
      {state.errors.length > 0 && (
        <div className="deployment__notices" role="status">
          <CircleAlert size={16} aria-hidden />
          <div><strong>Some deployment data is unavailable.</strong><ul>{state.errors.map((error) => <li key={error}>{error}</li>)}</ul></div>
        </div>
      )}
      <section className="deployment__section" aria-labelledby="deployment-profiles-title">
        <div className="deployment__section-heading"><div><p className="deployment__eyebrow">Product profiles</p><h3 id="deployment-profiles-title">Installable products</h3></div><Boxes size={19} aria-hidden /></div>
        {loading && <p className="muted">Reading the release component catalog…</p>}
        {!loading && profileUnavailable && <p className="deployment__empty"><CircleAlert size={16} aria-hidden /> The controller did not expose a Deployment profile catalog. Profile installation is unavailable here.</p>}
        {!loading && state.profiles && state.profiles.length === 0 && <p className="deployment__empty">The controller reported no installable profile.</p>}
        {state.profiles && state.profiles.length > 0 && (
          <div className="deployment__profile-grid">
            {state.profiles.map((profile) => (
              <article className="deployment__profile-card" key={profile.id} data-testid="deployment-profile-card">
                <div className="deployment__profile-card-head"><div><h4>{profile.title}</h4><span className="mono muted">{profile.id}</span></div><span className={statusClass(profile)}>{statusLabel(profile)}</span></div>
                <p>{profileDescription(profile)}</p>
                <div className="deployment__profile-meta"><span>Support <strong className="mono">{profile.support}</strong></span><span>Targets <strong>{profile.targets.length > 0 ? profile.targets.join(', ') : UNKNOWN}</strong></span></div>
                <div className="deployment__profile-components">{profile.components.length > 0 ? profile.components.map((component) => <span key={component}>{component}</span>) : <span>{UNKNOWN} components</span>}</div>
                <button type="button" className="btn btn--primary" disabled={profileStatus(profile) !== 'available' || !targetId || !mayChange || loading || !!installed(profile.id) || (profile.kind === 'runtime' && state.discovery?.can_manage === false)} onClick={() => setSelected(profile)}><Download size={13} aria-hidden /> {installed(profile.id) ? 'Installed' : 'Install'}</button>
              </article>
            ))}
          </div>
        )}
      </section>
      <section className="deployment__section" aria-labelledby="deployment-components-title">
        <div className="deployment__section-heading"><div><p className="deployment__eyebrow">Auto-discovery</p><h3 id="deployment-components-title">Runtime and connector inventory</h3></div><Network size={19} aria-hidden /></div>
        {rows.length === 0 ? <p className="deployment__empty"><CircleAlert size={16} aria-hidden /> No runtime or connector was reported by this target.</p> : (
          <div className="deployment__inventory" role="table" aria-label="Discovered runtime and connector components">
            <div className="deployment__inventory-row deployment__inventory-head" role="row"><span>Component</span><span>Type</span><span>Version</span><span>State</span></div>
            {rows.map((row) => <div className="deployment__inventory-row" role="row" key={row.id}><span><strong>{row.name}</strong><small className="mono muted">{row.id}</small></span><span>{row.type}{row.protocol ? ` · ${row.protocol}` : ''}</span><span className="mono">{row.version}</span><span className="deployment__inventory-state">{row.state}</span></div>)}
          </div>
        )}
        {state.modules?.problems && state.modules.problems.length > 0 && <p className="muted deployment__problem-line">{state.modules.problems.length} installed component(s) could not be used. Open Settings → Modules for details.</p>}
      </section>
      <section className="deployment__section deployment__next-step" aria-label="Deployment workflow">
        <div><p className="deployment__eyebrow">Workflow</p><h3>One deployment door</h3><p className="muted">Use this GUI for verified profile installation. Headless environments use <span className="mono">mythosctl</span> against the same component manifest. Microcontrollers require a target adapter and signed artifact, not an OS installer.</p>{state.installer?.one_line && <code className="deployment__command">{state.installer.command}</code>}</div>
        <div className="deployment__workflow-pills"><span><CheckCircle2 size={14} aria-hidden /> HTTPS management</span><span><CheckCircle2 size={14} aria-hidden /> Capability negotiation</span><span><CheckCircle2 size={14} aria-hidden /> Explicit service start</span></div>
      </section>
      <InstallDrawer open={selected !== null} profile={selected} target={targetId} mayChange={mayChange}
        remote={!!peer} update={!!selected && !!installed(selected.id)} onClose={() => setSelected(null)}
        onInstalled={(message) => { setNotice(`Profile installation completed. ${message}`); setSelected(null); refresh(); }} />
    </>
  );
}
