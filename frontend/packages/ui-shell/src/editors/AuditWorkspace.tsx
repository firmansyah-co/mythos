import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, RefreshCw, ShieldCheck } from 'lucide-react';
import { api, type AuditRecord } from '../api/client';

function formatTime(timestamp: number): string {
  const value = new Date(timestamp);
  return Number.isNaN(value.getTime()) ? 'UNKNOWN TIME' : value.toLocaleString();
}

/** Read-only operator and engineer view of the durable host audit ledger. */
export function AuditWorkspace() {
  const [records, setRecords] = useState<AuditRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);

  const refresh = async () => {
    setLoading(true);
    try {
      setRecords(await api.listAuditRecords(200));
      setError(null);
      setLastUpdated(Date.now());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const newest = useMemo(() => [...records].reverse(), [records]);

  return (
    <section className="audit-workspace" aria-label="Audit ledger" data-testid="audit-workspace">
      <header className="audit-workspace__header">
        <div>
          <div className="eyebrow">SYSTEM AUDIT</div>
          <h2>Audit ledger</h2>
          <p className="muted">Durable host records with a tamper-evident hash chain.</p>
        </div>
        <button className="btn btn--flat" type="button" disabled={loading} onClick={() => void refresh()}>
          <RefreshCw size={14} aria-hidden /> {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>

      {error && <div className="audit-workspace__notice audit-workspace__notice--bad" role="alert"><AlertTriangle size={16} /> Audit unavailable: {error}</div>}
      {!error && (
        <div className="audit-workspace__notice" role="status">
          <ShieldCheck size={16} />
          <span>{records.length} records loaded</span>
          <span className="audit-workspace__muted">Integrity chain is tamper-evident, but records are not cryptographically signed.</span>
          {lastUpdated !== null && <span className="audit-workspace__updated">updated {new Date(lastUpdated).toLocaleTimeString()}</span>}
        </div>
      )}

      {!error && records.length === 0 && <p className="muted" data-testid="audit-empty">No audit records are available.</p>}
      {!error && records.length > 0 && (
        <div className="audit-workspace__table-wrap">
          <table className="audit-workspace__table" data-testid="audit-records">
            <thead><tr><th>Time</th><th>Seq</th><th>Actor</th><th>Action</th><th>Target</th><th>Outcome</th><th>Hash</th></tr></thead>
            <tbody>
              {newest.map((record) => (
                <tr key={`${record.seq}-${record.hash}`}>
                  <td>{formatTime(record.timestamp_ms)}</td>
                  <td className="mono">{record.seq}</td>
                  <td>{record.actor}</td>
                  <td>{record.action}</td>
                  <td className="mono">{record.target}</td>
                  <td>{record.outcome}</td>
                  <td className="mono audit-workspace__hash" title={record.hash}>{record.hash.slice(0, 12)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
