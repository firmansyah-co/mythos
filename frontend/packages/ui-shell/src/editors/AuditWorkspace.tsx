import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Archive, RefreshCw, ShieldCheck } from 'lucide-react';
import { api, hasRole, type AuditRecord } from '../api/client';
import { useSession } from '../data/session';
import { useConfirmDialog } from '../shell/ConfirmDialog';

function formatTime(timestamp: number): string {
  const value = new Date(timestamp);
  return Number.isNaN(value.getTime()) ? 'UNKNOWN TIME' : value.toLocaleString();
}

function ArchiveDetails({ record }: { record: AuditRecord }) {
  const link = record.value as Record<string, unknown> | null;
  return (
    <details className="audit-workspace__archive">
      <summary>{record.target}</summary>
      <p>Reason · {typeof link?.reason === 'string' ? link.reason : 'UNKNOWN'}</p>
      <p>Last archived sequence · {typeof link?.previous_seq === 'number' ? link.previous_seq : 'UNKNOWN'}</p>
      <p>Last archived hash · {typeof link?.previous_hash === 'string' ? link.previous_hash : 'UNKNOWN'}</p>
    </details>
  );
}

/** Active ledger of this controller, across projects. Past records cannot be edited. */
export function AuditWorkspace() {
  const [records, setRecords] = useState<AuditRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [rotating, setRotating] = useState(false);
  const [reason, setReason] = useState('');
  const [archive, setArchive] = useState<string | null>(null);
  const [rotationError, setRotationError] = useState<string | null>(null);
  const mayRotate = useSession((state) => state.phase === 'signed-in' && hasRole(state.user?.role, 'engineer'));
  const { ask, dialog } = useConfirmDialog();
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);

  const refresh = async () => {
    setLoading(true);
    try {
      setRecords(await api.listAuditRecords(200));
      setError(null);
      setRotationError(null);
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

  const head = newest[0];
  const canArchive = head && !(records.length === 1 && head.action === 'audit_rotate');
  const rotate = async () => {
    if (!mayRotate || !canArchive || loading || rotating || rotationError || !reason.trim()) return;
    setRotating(true);
    try {
      if (!await ask({
        title: 'Archive this controller’s audit ledger?',
        message: `All ${head.seq + 1} active records across all projects will move into an archive on this controller. The new ledger will link to record #${head.seq} (${head.hash.slice(0, 12)}…). Reason — ${reason.trim()}`,
        confirmLabel: 'Archive and rotate',
      })) return;
      setArchive(null);
      const result = await api.rotateAudit(reason.trim(), head.hash);
      setArchive(result.archive);
      setReason('');
      await refresh();
    } catch (cause) {
      setRotationError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRotating(false);
    }
  };

  return (
    <section className="audit-workspace" aria-label="Audit ledger" data-testid="audit-workspace">
      <header className="audit-workspace__header">
        <div>
          <div className="eyebrow">SYSTEM AUDIT</div>
          <h2>Audit ledger</h2>
          <p className="muted">All projects on this controller · Active segment limit of 16 MiB or 100,000 records.</p>
        </div>
        <button className="btn btn--flat" type="button" disabled={loading || rotating} onClick={() => void refresh()}>
          <RefreshCw size={14} aria-hidden /> {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>

      {dialog}
      {archive && <p className="audit-workspace__notice" role="status">Archived on this controller in .mythos-system/audit-archives/{archive}</p>}
      {rotationError && <p className="audit-workspace__notice audit-workspace__notice--bad" role="alert">
        Rotation unconfirmed. {rotationError} Refresh and review the newest record before retrying.
      </p>}
      {error && <div className="audit-workspace__notice audit-workspace__notice--bad" role="alert"><AlertTriangle size={16} /> Audit unavailable: {error}</div>}
      {!error && (
        <div className="audit-workspace__notice" role="status">
          <ShieldCheck size={16} />
          <span>{loading ? 'Reading active records…' : head ? `Newest ${records.length} of ${head.seq + 1} active records` : 'Active ledger'}</span>
          <span className="audit-workspace__muted">Integrity chain is tamper-evident, but records are not cryptographically signed.</span>
          {lastUpdated !== null && <span className="audit-workspace__updated">updated {new Date(lastUpdated).toLocaleTimeString()}</span>}
        </div>
      )}

      {mayRotate && !error && canArchive && (
        <form className="audit-workspace__rotate" onSubmit={(event) => { event.preventDefault(); void rotate(); }}>
          <label className="field">
            <span className="field__label">Rotation reason</span>
            <input type="text" maxLength={240} required value={reason} disabled={loading || rotating}
              onChange={(event) => setReason(event.target.value)} />
          </label>
          <button type="submit" className="btn" disabled={loading || rotating || !!rotationError || !reason.trim()}>
            <Archive size={14} aria-hidden /> {rotating ? 'Awaiting rotation…' : 'Archive and rotate…'}
          </button>
        </form>
      )}
      {!loading && !error && records.length === 0 && <p className="muted" data-testid="audit-empty">No audit records are available.</p>}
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
                  <td className="mono">{record.action === 'audit_rotate' ? <ArchiveDetails record={record} /> : record.target}</td>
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
