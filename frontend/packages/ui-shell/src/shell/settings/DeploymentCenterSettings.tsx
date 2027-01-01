import { useEffect, useState } from 'react';
import { Boxes, ChevronRight, Cpu, Download, Layers, Network, Package, Radar, RefreshCw, Server } from 'lucide-react';
import { api, hasRole, type DeploymentDiscovery, type DeploymentProfile, type ModuleList, type RuntimeList } from '../../api/client';
import { useSession } from '../../data/session';
import { useWorkbench } from '../../data/workbench';
import { describeError } from './format';
import { SettingsEditDrawer } from './SettingsEditDrawer';
import { RuntimeManagement } from './RuntimeManagement';
import { DeviceDiscovery } from './DeviceDiscovery';
import { ProjectDeployment } from './ProjectDeployment';
import { Recovery } from './Recovery';

type Page = 'project' | 'packages' | 'inventory' | 'recovery';
type Selection = { profile: DeploymentProfile; update: boolean };

function PackageDrawer({ selection, target, name, remote, canInstall, onClose, onInstalled }: {
  selection: Selection | null;
  target: string;
  name: string;
  remote: boolean;
  canInstall: boolean;
  onClose: () => void;
  onInstalled: (message: string) => void;
}) {
  const [source, setSource] = useState('');
  const [sha, setSha] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const profile = selection?.profile;
  const action = selection?.update ? 'Update' : 'Install';
  const sourceValid = !!source.trim() && (!remote || /^https?:\/\/\S+$/i.test(source.trim()));
  const hashValid = /^[a-f0-9]{64}$/i.test(sha.trim());

  useEffect(() => {
    setSource('');
    setSha('');
    setError(null);
  }, [selection]);

  const install = async () => {
    if (busy || !canInstall || !profile || !target || !sourceValid || !hashValid) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.installDeploymentProfile({
        profile: profile.id, target, source: source.trim(), sha256: sha.trim(),
      }, remote);
      if (result.status !== 'installed' || result.target !== target || result.profile !== profile.id) {
        setError(result.error ?? result.message ?? 'The target did not confirm this installation.');
        return;
      }
      const pending = result.module_activation?.status === 'pending';
      onInstalled(pending ? `Activation pending. ${result.module_activation?.error ?? result.message ?? ''}`
        : `Profile installation completed. ${result.message ?? profile.title}`);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsEditDrawer
      open={!!profile}
      onClose={() => { if (!busy) onClose(); }}
      eyebrow={selection?.update ? 'Runtime Management' : 'Deployment Center'}
      title={profile ? `${action} ${profile.title}` : 'Package'}
      description={profile?.kind === 'runtime' ? 'Start the service separately after installation.' : profile?.description}
      testId="deployment-install-drawer"
      footer={<div className="portal__actions">
        <button type="button" className="btn btn--flat" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" className="btn btn--primary" disabled={!canInstall || !sourceValid || !hashValid || busy} onClick={() => void install()}>
          <Download size={14} aria-hidden /> {busy ? 'Installing…' : `${action} profile`}
        </button>
      </div>}
    >
      {profile && <div className="settings__edit-form deploy-form">
        <div className="deploy-context"><span>Target</span><strong>{name}</strong><code>{target}</code></div>
        <label className="form__row">
          <span>Package source</span>
          <input aria-label="Package source" placeholder={remote ? 'HTTPS package URL' : 'URL or path on target'} value={source} onChange={(e) => setSource(e.target.value)} />
          <small className="muted">{remote ? 'Use an HTTP(S) URL the paired node can reach.' : 'The controller reads the file from its own filesystem or downloads the URL.'}</small>
        </label>
        <label className="form__row">
          <span>SHA-256</span>
          <input aria-label="Deployment artifact SHA-256" className="mono" spellCheck={false} placeholder="64 hexadecimal characters" value={sha} onChange={(e) => setSha(e.target.value)} />
          <small className={sha && !hashValid ? 'form__error' : 'muted'}>{sha && !hashValid ? 'Enter exactly 64 hexadecimal characters.' : 'Use the checksum supplied by the publisher.'}</small>
        </label>
        <details><summary>Package contents</summary>
          <ul className="mono">{profile.components.map((item) => <li key={item}>{item}</li>)}</ul>
        </details>
        {error && <p className="form__error" role="alert">{error}</p>}
      </div>}
    </SettingsEditDrawer>
  );
}

function PackageCatalog({ profiles, inventory, command, canInstall, onInstall, manage }: {
  profiles: DeploymentProfile[] | null; inventory: DeploymentDiscovery;
  command?: string; canInstall: boolean;
  onInstall: (profile: DeploymentProfile) => void; manage: () => void;
}) {
  if (!profiles) return <p className="deploy-empty">The controller did not expose a Deployment profile catalog.</p>;
  const ready = profiles.filter((p) => p.support === 'ready');
  const unavailable = profiles.filter((p) => p.support !== 'ready');
  return (
    <section className="deploy-panel" aria-label="Package catalog">
      <header><h3>Package catalog</h3><span className="muted">{ready.length} supported</span></header>
      {!ready.length && <p className="deploy-empty">No supported packages on this target.</p>}
      {ready.map((p) => {
        const installed = inventory.managed?.find((row) => row.profile === p.id);
        const Icon = p.kind === 'connector' ? Network : p.id === 'controller' ? Server : p.id === 'logic-runtime' ? Cpu : Layers;
        const blocked = p.kind === 'runtime' && inventory.can_manage === false;
        return (
          <article key={p.id} className="deploy-row" data-profile={p.id} data-testid="deployment-profile-card">
            <span className="deploy-icon"><Icon size={18} aria-hidden /></span>
            <div className="deploy-copy">
              <strong>{p.title}</strong>
              <p>{p.description}</p>
              <details><summary>Package details</summary>
                <p>Platforms · {p.targets.join(', ') || 'UNKNOWN'}</p>
                <p className="mono">{p.components.join(' · ') || 'UNKNOWN'}</p>
              </details>
            </div>
            {installed ? <button type="button" className="btn btn--flat" onClick={manage}>
              Installed {installed.version && `· v${installed.version}`}<ChevronRight size={14} aria-hidden />
            </button> : blocked ? <span className="muted">Requires parent controller</span> :
              <button className="btn" type="button" disabled={!canInstall} onClick={() => onInstall(p)}>
                <Download size={14} aria-hidden />Install
              </button>}
          </article>
        );
      })}
      {unavailable.length > 0 && <details className="deploy-extra">
        <summary>Unsupported or unavailable packages ({unavailable.length})</summary>
        {unavailable.map((p) => <div className="deploy-line" key={p.id}><strong>{p.title}</strong>
          <span className="muted">{p.support === 'planned' ? 'Planned' : p.support}</span></div>)}
      </details>}
      {command && <details className="deploy-extra"><summary>Command line installation</summary><code>{command}</code></details>}
    </section>
  );
}

function Components({ inventory, modules, runtimes }: {
  inventory: DeploymentDiscovery; modules?: ModuleList; runtimes?: RuntimeList;
}) {
  const components = new Map<string, { name: string; kind: string; version?: string | null; state: string }>();
  for (const row of [...(modules?.modules ?? []), ...inventory.modules]) {
    components.set(row.id, { name: row.name, kind: row.kind, version: row.version, state: row.enabled ? 'Enabled' : 'Disabled' });
  }
  for (const row of inventory.runtimes ?? []) {
    if (!components.has(row.id)) components.set(row.id, { ...row, kind: 'Runtime' });
  }
  for (const name of inventory.drivers) {
    if (!inventory.modules.some((m) => m.kind === 'driver' && m.provides === name)) {
      components.set(`driver:${name}`, { name, kind: 'Driver', state: 'Discovered' });
    }
  }
  for (const row of inventory.connectors ?? []) {
    if (!inventory.modules.some((m) => m.kind === 'driver' && m.provides === row.id)) {
      components.set(`driver:${row.id}`, { ...row, kind: 'Connector' });
    }
  }
  for (const row of runtimes?.runtimes ?? []) {
    components.set(`instance:${row.id}`, { name: row.program || row.id, kind: 'Program', version: row.version, state: row.mode });
  }
  return (
    <section className="deploy-panel" aria-label="Installed components">
      <header><h3>Target inventory</h3><span className="muted">{components.size} {components.size === 1 ? 'component' : 'components'}</span></header>
      {components.size === 0 && <p className="deploy-empty">No components reported by the target.</p>}
      {Array.from(components, ([id, row]) => <div className="deploy-row" key={id}>
        <span className="deploy-icon"><Package size={17} aria-hidden /></span>
        <div className="deploy-copy"><strong>{row.name}</strong><p className="mono">{id}</p></div>
        <span>{row.kind}</span><span className="mono">{row.version || 'UNKNOWN'}</span>
        <span className="deploy-status">{row.state || 'UNKNOWN'}</span>
      </div>)}
      {modules?.problems?.map((p) => <p className="form__error" key={p.path}>{p.message}</p>)}
    </section>
  );
}

type TargetState = {
  local?: DeploymentDiscovery;
  inventory?: DeploymentDiscovery;
  profiles: DeploymentProfile[] | null;
  command?: string;
  modules?: ModuleList;
  runtimes?: RuntimeList;
  errors: string[];
};

function TargetWorkspace({ peer, select, mode, switchPage, mayChange }: {
  peer: string; select: (peer: string) => void; mode: 'packages' | 'inventory' | 'services';
  switchPage: (view: 'packages' | 'services') => void; mayChange: boolean;
}) {
  const [state, setState] = useState<TargetState>({ profiles: null, errors: [] });
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [notice, setNotice] = useState('');
  const refresh = () => setRevision((v) => v + 1);

  useEffect(() => {
    let active = true;
    setLoading(true);
    const errors: string[] = [];
    async function read<T>(request: Promise<T>, label: string) {
      try { return await request; }
      catch (cause) { errors.push(`${label}: ${describeError(cause)}`); return undefined; }
    }
    const extras = !peer && mode === 'inventory';
    void Promise.all([
      read(api.getDeploymentDiscovery(), 'Target discovery'),
      peer ? read(api.pairedDeployment(peer), 'Paired target') : undefined,
      !peer && mode === 'packages' ? read(api.getDeploymentProfiles(), 'Profiles') : undefined,
      extras ? read(api.listModules(), 'Modules') : undefined,
      extras ? read(api.listRuntimes(), 'Programs') : undefined,
    ]).then(([local, remote, catalog, modules, runtimes]) => {
      if (!active) return;
      // Only the requested identity may supply components or accept commands.
      const inventory = peer ? remote : local;
      const id = inventory?.target?.id ?? inventory?.node?.id;
      const mismatch = !!peer && !!inventory && id !== peer;
      if (mismatch) errors.push('The target identity differs from the selected pairing.');
      const pairingMissing = !!peer && !local?.peers?.some((p) => p.id === peer);
      if (pairingMissing) errors.push('The selected pairing could not be verified. Check Device Discovery.');
      if (inventory?.problem) errors.push(inventory.problem);
      setState({ local, inventory: mismatch || pairingMissing ? undefined : inventory, errors, modules, runtimes,
        profiles: (peer ? remote?.profiles : catalog?.profiles) ?? null,
        command: catalog?.installer?.one_line ? catalog.installer.command : undefined });
      setLoading(false);
    });
    return () => { active = false; };
  }, [peer, revision, mode]);

  const { local, inventory } = state;
  const target = inventory?.target;
  const id = target?.id ?? inventory?.node?.id;
  const name = target?.name || inventory?.node?.name || 'UNKNOWN';
  const peers = local?.peers ?? [];
  const enabled = mayChange && !loading && !!id && target?.reachable !== false && !inventory?.problem;
  const openInstall = (profile: DeploymentProfile, update = false) => setSelection({ profile, update });

  return (
    <>
      <section className="deploy-target" aria-label="Deployment target">
        <div className="deploy-line">
          <label className="deploy-select">
            <Server size={16} aria-hidden />Target
            <select aria-label="Deployment node" disabled={!mayChange || loading} value={peer}
              onChange={(e) => select(e.target.value)}>
              <option value="">{local?.target?.name || local?.node?.name || 'Connected controller'} · local</option>
              {peer && !peers.some((p) => p.id === peer) && <option value={peer}>{peer} · unavailable</option>}
              {peers.map((p) => <option key={p.id} value={p.id}>{p.name || p.id} · {p.address || p.id}</option>)}
            </select>
          </label>
          {target && !loading && <span className="deploy-status" data-tone={target.reachable ? 'good' : 'bad'}>
            {target.reachable ? 'Reachable' : 'Unreachable'}</span>}
          <button className="btn btn--flat" type="button" onClick={refresh} disabled={loading}>
            <RefreshCw size={14} aria-hidden />{loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
        {inventory && <div className="deploy-meta">
          <span>{target?.role ?? inventory.node?.role ?? 'UNKNOWN'}</span>
          <span>{target?.platform ?? 'UNKNOWN'} · {target?.architecture ?? 'UNKNOWN'}</span>
          <span>Version {target?.version ?? inventory.node?.version ?? 'UNKNOWN'}</span>
          <code>{id || 'UNKNOWN'}</code>
        </div>}
      </section>
      {state.errors.map((error) => <p className="form__error" role="alert" key={error}>{error}</p>)}
      {!mayChange && <p className="muted">Administrator access is required to manage packages and services.</p>}
      {notice && <p role="status" className="deploy-feedback">{notice}</p>}
      {inventory && mode === 'services' && id && <RuntimeManagement
        inventory={inventory} target={id} remote={!!peer} mayChange={enabled}
        refresh={refresh} install={() => switchPage('packages')} onUpdate={(p) => openInstall(p, true)} />}
      {inventory && mode === 'inventory' && <Components inventory={inventory} modules={state.modules} runtimes={state.runtimes} />}
      {mode === 'packages' && !loading && (inventory ?
        <PackageCatalog inventory={inventory} profiles={state.profiles} command={state.command} canInstall={enabled}
          onInstall={openInstall} manage={() => switchPage('services')} />
        : <p className="deploy-empty">The controller did not expose a Deployment profile catalog for this target.</p>)}
      {id && <PackageDrawer selection={selection} name={name} target={id} remote={!!peer} canInstall={enabled}
        onClose={() => setSelection(null)} onInstalled={(message) => {
          setNotice(message); setSelection(null); refresh();
        }} />}
    </>
  );
}

/** Selection lives only for this visit to the deployment workspaces. */
export function DeploymentCenterSettings() {
  const user = useSession((s) => s.user);
  const mayChange = !user || hasRole(user.role, 'admin');
  const project = useWorkbench((s) => s.project);
  const section = useWorkbench((s) => s.settingsSection);
  const navigate = useWorkbench((s) => s.showSettings);
  const [peer, setPeer] = useState('');
  const [page, setPage] = useState<Page>(project ? 'project' : 'packages');
  const services = section === 'runtime-management';
  const devices = section === 'device-discovery';
  const mode = services ? 'services' : !project && page === 'project' ? 'packages' : page;
  const title = services ? 'Runtime Management' : devices ? 'Device Discovery' : 'Deployment Center';
  const Icon = services ? Server : devices ? Radar : Boxes;
  const switchPage = (view: 'packages' | 'services') => {
    if (view === 'packages') setPage('packages');
    navigate(view === 'services' ? 'runtime-management' : 'deployment');
  };

  return (
    <div className="deploy" data-testid={devices ? 'device-discovery' : services ? 'runtime-management' : 'deployment-center'}>
      <header className="deploy-heading">
        <span className="deploy-icon"><Icon size={23} aria-hidden /></span>
        <div className="deploy-copy"><h2>{title}</h2>
          <p>{devices ? 'Find MythOS nodes and verify their identities before pairing.'
            : services ? 'Check service health and manage runtime versions on one target.'
            : mode === 'recovery' ? 'Back up saved projects or restore an inactive copy on this controller.'
            : 'Deploy saved project configurations or install packages on a target.'}</p>
        </div>
        {!devices && mode !== 'recovery' && <button type="button" className="btn" onClick={() => navigate('device-discovery')}>
          <Radar size={15} aria-hidden />Find devices</button>}
      </header>
      {devices ? <DeviceDiscovery mayChange={mayChange} manage={(node) => { setPeer(node); switchPage('services'); }} /> : <>
        {!services && <div className="deploy-tabs" role="group" aria-label="Deployment view">
          {project && <button type="button" aria-pressed={page === 'project'} onClick={() => setPage('project')}>Project devices</button>}
          <button type="button" aria-pressed={mode === 'packages'} onClick={() => setPage('packages')}>Packages</button>
          <button type="button" aria-pressed={mode === 'inventory'} onClick={() => setPage('inventory')}>Inventory</button>
          {mayChange && <button type="button" aria-pressed={page === 'recovery'} onClick={() => setPage('recovery')}>Recovery</button>}
        </div>}
        {mode === 'recovery' ? mayChange && <Recovery current={project?.id} /> : mode === 'project' ? project && <ProjectDeployment key={project.id} project={project} /> :
          <TargetWorkspace key={`${mode}:${peer}`} mode={mode} peer={peer} select={setPeer}
            mayChange={mayChange} switchPage={switchPage} />}
      </>}
    </div>
  );
}
