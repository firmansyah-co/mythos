import { useState } from 'react';
import { Network, ServerCog } from 'lucide-react';
import { api, type DeploymentDiscovery, type ManagedRuntime, type RuntimeAction, type RuntimeAnswer } from '../../api/client';
import { SettingsEditDrawer } from './SettingsEditDrawer';
import { PairWith } from './PairingSettings';
import { describeError } from './format';

export function TargetPicker({ local, peer, onChange, mayChange, refresh, loading }: {
  local: DeploymentDiscovery | null;
  peer: string;
  onChange: (id: string) => void;
  mayChange: boolean;
  refresh: () => void;
  loading: boolean;
}) {
  const peers = local?.peers ?? [];
  const candidates = (local?.discovery.nodes ?? []).filter((node) =>
    !peers.some((trusted) => trusted.id === node.id && trusted.fingerprint === node.fingerprint));
  return (
    <section className="deployment__picker" aria-label="Network devices">
      <label className="deployment__select">
        <Network size={16} aria-hidden />
        Target
        <select aria-label="Deployment node" disabled={!mayChange || loading} value={peer} onChange={(e) => onChange(e.target.value)}>
          <option value="">{local?.target?.name || 'Connected controller'} · local</option>
          {peer && !peers.some((p) => p.id === peer) && <option value={peer}>{peer} · unavailable</option>}
          {peers.map((p) => <option key={p.id} value={p.id}>{p.name || p.id} · {p.address || p.id}</option>)}
        </select>
      </label>
      {local && <details>
        <summary>Network discovery · {local.discovery.network === 'listening'
          ? `${candidates.length} candidates` : local.discovery.network}</summary>
        <p className="muted">Only paired targets can be managed. For deployment, create an admin code in Settings → Pairing on the target. Use Pairing for manual addresses.</p>
        {candidates.map((node) => (
          <div className="deployment__device" key={node.id}>
            <div>
              <strong>{node.name || node.id}</strong>
              <p className="muted mono">{node.role || 'UNKNOWN'} · {node.version || 'UNKNOWN'} · {node.addresses.join(', ') || 'No address'}</p>
              <small>{peers.some((p) => p.id === node.id) ? 'Certificate differs from pairing. Verify device identity.' : 'Unverified candidate'}</small>
            </div>
            {mayChange && <PairWith candidate={node} onPaired={refresh} />}
          </div>
        ))}
      </details>}
    </section>
  );
}

const labels: Record<RuntimeAction, string> = {
  start: 'Start', stop: 'Stop', restart: 'Restart', rollback: 'Roll back', uninstall: 'Uninstall',
};

function actions(runtime: ManagedRuntime): RuntimeAction[] {
  if (runtime.state === 'unknown') return [];
  if (runtime.state === 'running' || runtime.state === 'unhealthy') return ['restart', 'stop'];
  return runtime.previous ? ['start', 'rollback', 'uninstall'] : ['start', 'uninstall'];
}

export function ManagedRuntimes({ inventory, target, remote, mayChange, refresh, onUpdate }: {
  inventory: DeploymentDiscovery;
  target: string;
  remote: boolean;
  mayChange: boolean;
  refresh: () => void;
  onUpdate: (profile: string) => void;
}) {
  const [pending, setPending] = useState<{ row: ManagedRuntime; action: RuntimeAction } | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RuntimeAnswer | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const close = () => {
    if (busy) return;
    setPending(null);
    setProblem(null);
    setResult(null);
  };
  const apply = async () => {
    if (!pending || busy || !mayChange) return;
    setBusy(true);
    setProblem(null);
    try {
      const answer = await api.manageRuntime(target, pending.row.profile, pending.action, remote);
      setResult(answer);
      if (!answer.setup_code) setPending(null);
      refresh();
    } catch (error) {
      setProblem(describeError(error));
      refresh();
    } finally {
      setBusy(false);
    }
  };
  if (inventory.can_manage === false) return <p className="muted">Manage runtime services through this runtime’s parent controller.</p>;
  if (!inventory.managed) return null;
  return (
    <section className="deployment__section" aria-label="Managed runtimes">
      <div className="deployment__section-heading">
        <div><p className="deployment__eyebrow">Runtime management</p><h3>Installed services</h3></div>
        <ServerCog size={19} aria-hidden />
      </div>
      {!inventory.managed.length && <p className="muted">No managed runtimes installed. Choose a runtime below to install it.</p>}
      {inventory.managed.map((row) => (
        <div key={row.profile} className="deployment__device">
          <div>
            <strong>{inventory.profiles.find((p) => p.id === row.profile)?.title ?? row.profile}</strong>
            <span className={`deployment__status deployment__status--${row.state === 'running' ? 'good' : row.state === 'stopped' ? 'muted' : 'bad'}`}>{row.state}</span>
            <p className="muted mono">v{row.version ?? 'UNKNOWN'}{row.pid ? ` · PID ${row.pid}` : ''}{row.endpoint ? ` · HTTPS ${row.endpoint.https_port}` : ''}</p>
            {row.problem && <p className="form__error">{row.problem}</p>}
            {row.endpoint && <details><summary>Runtime identity</summary>
              <p className="mono">{row.endpoint.id}</p>
              <p className="mono">SHA-256 · {row.endpoint.fingerprint}</p>
              <p>Local HTTP port · {row.endpoint.http_port}</p>
            </details>}
          </div>
          {mayChange && <div className="portal__actions">
            {actions(row).map((action) => (
              <button type="button" key={action} className={action === 'start' ? 'btn btn--primary' : 'btn btn--flat'}
                disabled={busy} onClick={() => { setResult(null); setPending({ row, action }); }}>{labels[action]}</button>
            ))}
            {(row.state === 'stopped' || row.state === 'failed') &&
              <button type="button" className="btn" disabled={busy} onClick={() => onUpdate(row.profile)}>Update</button>}
          </div>}
        </div>
      ))}
      {result && !pending && <p role="status" className="notice">{result.profile} · {result.runtime?.state ?? 'uninstalled'}</p>}
      <SettingsEditDrawer open={!!pending} title={pending ? `${labels[pending.action]} ${pending.row.profile}` : 'Runtime'}
        eyebrow={inventory.target?.name ?? target} onClose={close} testId="runtime-action-drawer"
        footer={<div className="portal__actions">
          <button type="button" className="btn btn--flat" disabled={busy} onClick={close}>{result ? 'Close' : 'Cancel'}</button>
          {pending && !result && !problem && <button className="btn btn--primary" type="button" disabled={busy || !mayChange} onClick={() => void apply()}>
            {busy ? 'Working…' : `Confirm ${labels[pending.action]}`}
          </button>}
        </div>}>
        <p className="mono">{target}</p>
        {result?.setup_code ? <div role="status" className="settings__secret">
          <p>Runtime started on HTTPS port {result.runtime?.endpoint?.https_port}. Save the first administrator setup code before closing.</p>
          <code>{result.setup_code}</code>
        </div> : <>
          {pending?.action === 'uninstall' && <p>Remove all installed versions. Projects and accounts are retained on this target.</p>}
          {pending?.action === 'rollback' && <p>Switch from {pending.row.version} to {pending.row.previous}. The runtime stays stopped.</p>}
          {pending?.action === 'start' && <p>Start version {pending.row.version} with its own projects and network listeners. Configured field I/O may resume.</p>}
          {(pending?.action === 'restart' || pending?.action === 'stop') && <p>This interrupts the runtime and field I/O. Verify that the equipment can be stopped safely.</p>}
        </>}
        {problem && <p role="alert" className="form__error">{problem}</p>}
      </SettingsEditDrawer>
    </section>
  );
}
