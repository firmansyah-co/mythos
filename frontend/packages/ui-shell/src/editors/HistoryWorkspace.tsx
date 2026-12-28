import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BarChart3, RefreshCw } from 'lucide-react';
import { startHistoryPolling, stopHistoryPolling, useHistory } from '../data/history';

function formatTime(ns: number): string {
  const date = new Date(ns / 1_000_000);
  return Number.isNaN(date.getTime()) ? 'UNKNOWN TIME' : date.toLocaleString();
}

function quality(code: number): string {
  return code === 0x00c0 ? 'GOOD' : `QUALITY 0x${code.toString(16).padStart(4, '0')}`;
}

export function HistoryWorkspace() {
  const [draftUri, setDraftUri] = useState('');
  const samples = useHistory((state) => state.samples);
  const events = useHistory((state) => state.events);
  const status = useHistory((state) => state.status);
  const uri = useHistory((state) => state.uri);
  const loading = useHistory((state) => state.loading);
  const lastUpdatedAtMs = useHistory((state) => state.lastUpdatedAtMs);
  const partialErrors = useHistory((state) => state.partialErrors);
  const error = useHistory((state) => state.error);
  const refresh = useHistory((state) => state.refresh);

  useEffect(() => {
    startHistoryPolling();
    return stopHistoryPolling;
  }, []);

  const points = useMemo(() => samples.slice(-120), [samples]);
  const values = points.map((sample) => (typeof sample.value === 'number' ? sample.value : null));
  const numeric = values.filter((value): value is number => value !== null);
  const min = numeric.length ? Math.min(...numeric) : 0;
  const max = numeric.length ? Math.max(...numeric) : 1;
  const span = max - min || 1;

  return (
    <section className="history-workspace" aria-label="Historian and alarm history" data-testid="history-workspace">
      <header className="history-workspace__header">
        <div>
          <div className="eyebrow">RUNTIME HISTORY</div>
          <h2>Trends & alarm history</h2>
          <p className="muted">Scanner-sourced values with explicit quality and source time.</p>
        </div>
        <button className="btn btn--flat" type="button" disabled={loading} onClick={() => void refresh(draftUri.trim())}>
          <RefreshCw size={14} aria-hidden /> {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>

      {error && <div className="history-workspace__unavailable" role="alert"><AlertTriangle size={16} /> History unavailable: {error}</div>}
      {!error && partialErrors.length > 0 && (
        <div className="history-workspace__unavailable" role="status">
          <AlertTriangle size={16} /> Partial history data. {partialErrors.join(' · ')}
        </div>
      )}
      {status && (
        <div className="history-workspace__status" role="status" data-testid="history-status">
          <span className={`badge badge--${status.available && status.dropped_batches === 0 && status.write_errors === 0 ? 'online' : 'bad'}`}>
            {status.available && status.dropped_batches === 0 && status.write_errors === 0 ? 'AVAILABLE' : 'DEGRADED'}
          </span>
          <span>{status.accepted} samples persisted</span>
          {status.dropped_batches > 0 && <span className="history-workspace__warning">{status.dropped_batches} batches dropped</span>}
          {status.write_errors > 0 && <span className="history-workspace__warning">{status.write_errors} write errors</span>}
          {lastUpdatedAtMs !== null && <span className="history-workspace__updated">updated {new Date(lastUpdatedAtMs).toLocaleTimeString()}</span>}
        </div>
      )}
      {!status && !error && <div className="history-workspace__status" role="status">Historian status: UNKNOWN</div>}

      <label className="history-workspace__filter">
        Tag URI
        <input value={draftUri} onChange={(event) => setDraftUri(event.target.value)} placeholder="external.Area.Tag.pv" aria-label="Tag URI filter" />
      </label>
      {uri && <p className="history-workspace__scope">Showing samples for <span className="mono">{uri}</span></p>}

      <div className="history-workspace__grid">
        <article className="history-card history-card--trend">
          <header className="history-card__header"><BarChart3 size={16} /><strong>Trend preview</strong><span>{points.length} points</span></header>
          {points.length === 0 ? <p className="muted">No historian samples match this filter.</p> : (
            <div className="history-chart" role="img" aria-label={`Trend preview with ${points.length} historian samples`}>
              {points.map((sample, index) => {
                const value = typeof sample.value === 'number' ? sample.value : null;
                const left = points.length === 1 ? 50 : (index / (points.length - 1)) * 100;
                const bottom = value === null ? 0 : ((value - min) / span) * 86 + 7;
                const noValue = value === null;
                return (
                  <span
                    key={`${sample.seq}-${index}`}
                    className={`history-chart__point${sample.quality_code === 0x00c0 ? '' : ' is-bad'}${noValue ? ' is-no-value' : ''}`}
                    style={noValue ? { left: `${left}%` } : { left: `${left}%`, bottom: `${bottom}%` }}
                    title={`${formatTime(sample.timestamp_ns)} · ${sample.value ?? 'NO VALUE'} · ${quality(sample.quality_code)}`}
                  >
                    {noValue ? 'NO VALUE' : null}
                  </span>
                );
              })}
            </div>
          )}
        </article>

        <article className="history-card">
          <header className="history-card__header"><strong>Latest samples</strong><span>source order</span></header>
          <div className="history-table-wrap"><table className="history-table" data-testid="history-samples"><thead><tr><th>Time</th><th>Tag</th><th>Value</th><th>Quality</th></tr></thead><tbody>
            {samples.slice(-12).reverse().map((sample) => <tr key={sample.seq}><td>{formatTime(sample.timestamp_ns)}</td><td className="mono">{sample.uri}</td><td>{sample.value ?? 'NO VALUE'}</td><td>{quality(sample.quality_code)}</td></tr>)}
          </tbody></table></div>
        </article>

        <article className="history-card">
          <header className="history-card__header"><strong>Alarm history</strong><span>{events.length} records</span></header>
          <div className="history-table-wrap"><table className="history-table" data-testid="history-events"><thead><tr><th>Time</th><th>Alarm</th><th>Event</th><th>Sequence</th></tr></thead><tbody>
            {events.slice(-12).reverse().map((event) => <tr key={`${event.sequence}-${event.id}`}><td>{new Date(event.at_unix_ms).toLocaleString()}</td><td>{event.id}</td><td>{event.event}</td><td>{event.sequence}</td></tr>)}
          </tbody></table></div>
        </article>
      </div>
    </section>
  );
}
