import { useState } from 'react';
import { Cpu, Monitor, PackagePlus, Play, RotateCcw, Server, Square } from 'lucide-react';
import { api, type DeploymentDiscovery, type DeploymentProfile, type ManagedRuntime, type RuntimeAction, type RuntimeAnswer } from '../../api/client';
import { SettingsEditDrawer } from './SettingsEditDrawer';
import { describeError } from './format';

const labels: Record<RuntimeAction, string> = {
  start: 'Start', stop: 'Stop', restart: 'Restart', rollback: 'Roll back', uninstall: 'Uninstall',
};

function actions(runtime: ManagedRuntime): RuntimeAction[] {
  if (runtime.state === 'running' || runtime.state === 'unhealthy') return ['restart', 'stop'];
  if (runtime.state === 'stopped' || runtime.state === 'failed') {
    return runtime.previous ? ['start', 'rollback', 'uninstall'] : ['start', 'uninstall'];
  }
  return [];
}

export function RuntimeManagement({ inventory, target, remote, mayChange, refresh, onUpdate, install }: {
  inventory: DeploymentDiscovery;
  target: string;
  remote: boolean;
  mayChange: boolean;
  refresh: () => void;
  install: () => void;
  onUpdate: (profile: DeploymentProfile) => void;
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
      if (answer.target !== target || answer.profile !== pending.row.profile || answer.action !== pending.action) {
        throw new Error('The runtime response did not match the requested action. Refresh the target before retrying.');
      }
      setResult(answer);
      // Keep the one-time code in the confirmation drawer until acknowledged.
      if (!answer.setup_code) {
        setPending(null);
        refresh();
      }
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setBusy(false);
    }
  };
  if (inventory.can_manage === false) return <p className="deploy-empty">Select the parent controller to manage this service.</p>;
  if (!inventory.managed) return <p className="deploy-empty">This controller does not report managed services.</p>;
  const title = (id: string) => inventory.profiles.find((p) => p.id === id)?.title ?? id;
  const name = inventory.target?.name || inventory.node?.name || target;
  const dismiss = () => {
    if (busy) return;
    if (result?.setup_code || problem) refresh();
    close();
  };

  return (
    <section className="deploy-panel" aria-label="Managed runtimes">
      <header>
        <h3>Installed services <span>{inventory.managed.length}</span></h3>
        {mayChange && <button className="btn btn--primary" type="button" onClick={install}>
          <PackagePlus size={15} aria-hidden />Install runtime
        </button>}
      </header>
      {!inventory.managed.length && <p className="deploy-empty">No managed runtimes installed. Install a runtime from Packages in Deployment Center.</p>}
      {inventory.managed.map((row) => {
        const profile = inventory.profiles.find((p) => p.id === row.profile);
        const Icon = row.profile === 'logic-runtime' ? Cpu : row.profile === 'hmi-runtime' ? Monitor : Server;
        return (
          <article key={row.profile} className="deploy-row deploy-service" aria-label={title(row.profile)}>
            <span className="deploy-icon"><Icon size={19} aria-hidden /></span>
            <div className="deploy-copy">
              <div className="deploy-line">
                <strong>{title(row.profile)}</strong>
                <span className="deploy-status" data-tone={row.state === 'running' ? 'good' : row.state === 'stopped' ? 'neutral' : 'bad'}>
                  {row.state || 'UNKNOWN'}
                </span>
              </div>
              <div className="deploy-meta">
                <span>Version {row.version ?? 'UNKNOWN'}</span>
                {row.pid != null && <span>PID {row.pid}</span>}
                {row.endpoint && <span>HTTPS {row.endpoint.https_port}</span>}
                {row.previous && <span>Previous {row.previous}</span>}
              </div>
              {row.problem && <p className="form__error">{row.problem}</p>}
              {row.endpoint && <details><summary>Runtime identity</summary>
                <dl className="deploy-facts">
                  <dt>Node ID</dt><dd>{row.endpoint.id}</dd>
                  <dt>Local HTTP</dt><dd>{row.endpoint.http_port}</dd>
                  <dt>SHA-256</dt><dd>{row.endpoint.fingerprint}</dd>
                </dl>
              </details>}
            </div>
            {mayChange && <div className="deploy-actions">
              {actions(row).map((action) => (
                <button type="button" key={action}
                  className={action === 'start' ? 'btn btn--primary' : action === 'uninstall' ? 'btn btn--flat deploy-danger' : 'btn'}
                  disabled={busy} onClick={() => { setResult(null); setPending({ row, action }); }}>
                  {action === 'start' && <Play size={13} aria-hidden />}
                  {action === 'restart' && <RotateCcw size={13} aria-hidden />}
                  {action === 'stop' && <Square size={12} aria-hidden />}
                  {labels[action]}
                </button>
              ))}
              {(row.state === 'stopped' || row.state === 'failed') && profile?.support === 'ready' &&
                <button type="button" className="btn" disabled={busy} onClick={() => onUpdate(profile)}>Update</button>}
            </div>}
          </article>
        );
      })}
      {result && !pending && <p role="status" className="deploy-feedback">{title(result.profile)} · {result.action === 'uninstall' ? 'uninstalled' : result.runtime?.state ?? 'UNKNOWN'}</p>}
      <footer>Refresh to check server health. Stop a service before updating, rolling back or uninstalling it.</footer>
      <SettingsEditDrawer open={!!pending} title={pending ? `${labels[pending.action]} ${title(pending.row.profile)}` : 'Runtime'}
        eyebrow="Runtime Management" onClose={dismiss} testId="runtime-action-drawer"
        footer={<div className="portal__actions">
          <button type="button" className="btn btn--flat" disabled={busy} onClick={dismiss}>{result || problem ? 'Close' : 'Cancel'}</button>
          {pending && !result && !problem && <button className="btn btn--primary" type="button" disabled={busy || !mayChange} onClick={() => void apply()}>
            {busy ? 'Working…' : `Confirm ${labels[pending.action]}`}
          </button>}
        </div>}>
        {pending && <div className="deploy-form">
          <div className="deploy-context"><span>Target</span><strong>{name}</strong><code>{target}</code></div>
          {result?.setup_code ? <div role="status">
            <p>Runtime started on HTTPS port {result.runtime?.endpoint?.https_port}. Save the first administrator setup code before closing.</p>
            <p className="settings__secret"><code>{result.setup_code}</code></p>
          </div> : <>
            <dl className="deploy-facts">
              <dt>Current state</dt><dd>{pending.row.state}</dd>
              <dt>Version</dt><dd>{pending.row.version ?? 'UNKNOWN'}</dd>
              {pending.action === 'rollback' && <><dt>Restore version</dt><dd>{pending.row.previous}</dd></>}
            </dl>
            {pending.action === 'uninstall' && <p>Remove all installed versions. Projects and accounts are retained on this target.</p>}
            {pending.action === 'rollback' && <p>The runtime stays stopped after rollback.</p>}
            {pending.action === 'start' && <p>Start the service with its own projects and network listeners. Configured field I/O may resume.</p>}
            {(pending.action === 'restart' || pending.action === 'stop') && <p>This interrupts the runtime and field I/O. Verify that the equipment can be stopped safely.</p>}
          </>}
          {problem && <p role="alert" className="form__error">{problem}</p>}
        </div>}
      </SettingsEditDrawer>
    </section>
  );
}
