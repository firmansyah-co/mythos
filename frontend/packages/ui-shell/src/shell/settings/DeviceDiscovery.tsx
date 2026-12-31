import { useEffect, useState } from 'react';
import { ChevronRight, Link2, Network, RefreshCw, Search } from 'lucide-react';
import { api, type DeploymentDiscovery } from '../../api/client';
import { useWorkbench } from '../../data/workbench';
import { describeError } from './format';
import { PairWith } from './PairingSettings';

export function DeviceDiscovery({ mayChange, manage }: {
  mayChange: boolean; manage: (node: string) => void;
}) {
  const navigate = useWorkbench((s) => s.showSettings);
  const [report, setReport] = useState<DeploymentDiscovery | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const refresh = () => setRevision((v) => v + 1);

  useEffect(() => {
    let current = true;
    setBusy(true);
    setError('');
    void api.getDeploymentDiscovery().then(
      (response) => { if (current) setReport(response); },
      (cause) => { if (current) { setReport(null); setError(describeError(cause)); } },
    ).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [revision]);

  const network = report?.discovery;
  const listening = network?.network === 'listening';
  const peers = report?.peers ?? [];
  const byId = new Map(peers.map((p) => [p.id, p]));
  const term = query.trim().toLowerCase();
  const candidates = (listening ? network.nodes ?? [] : []).filter((n) => {
    const paired = byId.get(n.id);
    return !paired || paired.fingerprint !== n.fingerprint;
  });
  const visible = candidates.filter((n) => [n.name, n.id, n.role, ...n.addresses].some((s) => s.toLowerCase().includes(term)));
  const trusted = peers.filter((p) => [p.name, p.id, p.role, p.address ?? ''].some((s) => s.toLowerCase().includes(term)));

  return (
    <>
      <div className="deploy-line deploy-tools">
        <label className="deploy-search">
          <Search size={15} aria-hidden />
          <input type="search" aria-label="Filter devices" placeholder="Find by name, address or ID" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button type="button" className="btn" onClick={() => navigate('pairing')}><Link2 size={15} aria-hidden />Pairing settings</button>
        <button type="button" className="btn btn--primary" disabled={busy} onClick={refresh}><RefreshCw size={14} aria-hidden />{busy ? 'Scanning…' : 'Scan again'}</button>
      </div>
      {error && <p role="alert" className="form__error">{error}</p>}
      {notice && <p role="status" className="deploy-feedback">{notice}</p>}
      {report && <section className="deploy-panel" aria-label="Network devices" aria-busy={busy}>
        <header>
          <h3>Network discovery <span>{listening ? visible.length : '—'}</span></h3>
          <span className="deploy-status" data-tone={listening ? 'good' : 'neutral'}>mDNS · {network?.network || 'UNKNOWN'}</span>
        </header>
        {network?.reason && <p className="deploy-empty">{network.reason}</p>}
        {!listening && !network?.reason && <p className="deploy-empty">Network discovery is unavailable on this controller.</p>}
        {listening && visible.length === 0 && <p className="deploy-empty">{term ? 'No matching candidates.' : 'No unpaired nodes detected. Use Pairing settings to enter an address manually.'}</p>}
        {visible.map((n) => {
          const conflict = byId.has(n.id);
          return (
            <article className="deploy-row" key={n.id}>
              <span className="deploy-icon"><Network size={18} aria-hidden /></span>
              <div className="deploy-copy">
                <strong>{n.name || n.id}</strong>
                <div className="deploy-meta">
                  <span>{n.role || 'UNKNOWN'}</span><span>Version {n.version || 'UNKNOWN'}</span>
                  <span className="mono">{n.addresses[0] || 'No address'}</span>
                </div>
                <details>
                  <summary>Identity &amp; addresses ({n.addresses.length})</summary>
                  <dl className="deploy-facts">
                    <dt>Node ID</dt><dd>{n.id}</dd>
                    <dt>HTTPS port</dt><dd>{n.https_port ?? 'UNKNOWN'}</dd>
                    <dt>SHA-256</dt><dd>{n.fingerprint || 'UNKNOWN'}</dd>
                    <dt>Addresses</dt><dd>{n.addresses.length ? n.addresses.map((ip) => <div key={ip}>{ip}</div>) : 'UNKNOWN'}</dd>
                  </dl>
                </details>
              </div>
              <span className="deploy-status" data-tone={conflict ? 'bad' : 'warn'}>{conflict ? 'Certificate mismatch' : 'Unverified candidate'}</span>
              {conflict ? <button type="button" className="btn" onClick={() => navigate('pairing')}>Check pairing</button> :
                mayChange && !busy && <PairWith candidate={n} onPaired={(peer) => { setQuery(''); setNotice(`Paired with ${peer.name || peer.id}.`); refresh(); }} />}
            </article>
          );
        })}
        <footer>Discovery does not assign a device to a project. Compare the certificate on the device before pairing.</footer>
      </section>}
      {report && <section className="deploy-panel" aria-label="Paired nodes">
        <header><h3>Paired nodes <span>{report.peers ? trusted.length : '—'}</span></h3>
          <button type="button" className="btn btn--flat" onClick={() => navigate('fleet')}>Check fleet <ChevronRight size={15} aria-hidden /></button>
        </header>
        {!trusted.length && <p className="deploy-empty">{!report.peers ? 'Pairing data unavailable.' : term ? 'No matching paired nodes.' : 'No paired nodes yet.'}</p>}
        {trusted.map((p) => (
          <div key={p.id} className="deploy-row">
            <span className="deploy-icon"><Link2 size={18} aria-hidden /></span>
            <div className="deploy-copy"><strong>{p.name || p.id}</strong>
              <div className="deploy-meta"><span>{p.role}</span><code>{p.address || p.id}</code></div>
            </div>
            <span className="deploy-status">Paired</span>
            {mayChange && <button className="btn" type="button" disabled={busy} onClick={() => manage(p.id)}>Manage services</button>}
          </div>
        ))}
      </section>}
    </>
  );
}
