import { useId, useRef, useState } from 'react';
import { Bell, Check, ChevronDown, ChevronUp } from 'lucide-react';
import { api, hasRole, type AlarmSnapshot, type IoStatus } from '../api/client';
import { useSession } from '../data/session';
import { currentAlarmReport, useAlarms } from '../data/alarms';
import { useController } from '../data/controller';
import { formatClock } from '../data/quality';

function tone(severity: string): 'bad' | 'warn' | 'neutral' {
  if (severity === 'CRITICAL' || severity === 'MAJOR') return 'bad';
  if (severity === 'WARNING') return 'warn';
  return 'neutral';
}

function needsAck(alarm: AlarmSnapshot) {
  return !alarm.acknowledged && (alarm.state === 'Active' || alarm.state === 'ClearedUnacknowledged');
}

// Simulation is an explicit connection mode. A substitute quality by itself proves nothing.
function simulatedSources(io: IoStatus | null) {
  return io?.connections.filter((source) => source.mode === 'manual_simulation') ?? [];
}

function mayAcknowledge(alarm: AlarmSnapshot) {
  const report = useAlarms.getState();
  const controller = useController.getState();
  return currentAlarmReport(report) && report.runtimeStatus?.degraded === false &&
    report.alarms.includes(alarm) && needsAck(alarm) && alarm.quality === 'GOOD' &&
    controller.io !== null && !controller.error &&
    !simulatedSources(controller.io).some((source) => source.tags.includes(alarm.tag)) &&
    hasRole(useSession.getState().user?.role, 'operator');
}

/** Controller-wide alarm status, independent of the telemetry stream and module renderer. */
export function AlarmBanner() {
  const report = useAlarms();
  const { alarms, error, runtimeStatus, receivedAtMs } = report;
  const user = useSession((state) => state.user);
  const io = useController((state) => state.io);
  const controllerError = useController((state) => state.error);
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const banner = useRef<HTMLElement>(null);
  const simulated = simulatedSources(io);
  const current = currentAlarmReport(report);
  const offline = !current && receivedAtMs === null;
  const degraded = current && runtimeStatus?.degraded;
  const active = alarms.filter((alarm) => alarm.state === 'Active').length;
  const unacknowledged = alarms.filter(needsAck).length;
  const shelved = alarms.filter((alarm) => alarm.state === 'Shelved').length;
  const bad = alarms.filter((alarm) => alarm.quality.startsWith('BAD')).length;
  const uncertain = alarms.filter((alarm) => alarm.quality !== 'GOOD').length - bad;
  const attention = alarms.filter((alarm) => alarm.state !== 'Normal' || alarm.quality !== 'GOOD');

  if (receivedAtMs === null && error === null && !simulated.length) return null;
  if (current && !alarms.length && !degraded && !simulated.length && !failure) return null;

  const acknowledge = async (alarm: AlarmSnapshot) => {
    if (sending.current || !mayAcknowledge(alarm)) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await api.acknowledgeAlarm(alarm.id);
      if (banner.current) await useAlarms.getState().refresh();
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : String(cause);
      setFailure(`Acknowledgement of ${alarm.id} was not confirmed. ${why}`);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const feed = current ? 'LIVE' : offline ? (error === null ? 'CONNECTING' : 'OFFLINE') : 'STALE';
  const severity = !current || unacknowledged || bad ? 'bad'
    : degraded || uncertain || simulated.length || attention.length ? 'warn' : 'normal';
  return (
    <section
      ref={banner}
      className={`alarm-banner alarm-banner--${severity}`}
      aria-label="Controller alarms"
      data-testid="alarm-banner"
    >
      <div className="alarm-banner__summary">
        <Bell size={15} aria-hidden />
        <div role="status" className="alarm-banner__counts">
          <strong>Alarm feed {feed}</strong>
          {receivedAtMs !== null && (
            <>
              {!current && <strong>Last known at {formatClock(receivedAtMs)}</strong>}
              <span>{active} active</span>
              {unacknowledged > 0 && <span>{unacknowledged} unacknowledged</span>}
              {shelved > 0 && <span>{shelved} shelved</span>}
              {bad > 0 && <strong>{bad} BAD quality</strong>}
              {uncertain > 0 && <strong>{uncertain} uncertain or unknown</strong>}
            </>
          )}
          {simulated.length > 0 && <strong className="badge badge--warn">SIMULATION · {simulated.map((source) => source.id).join(', ')}</strong>}
        </div>
        {attention.length > 0 && (
          <button
            type="button"
            className="icon-btn alarm-banner__toggle"
            aria-label={expanded ? 'Collapse alarms' : 'Show alarms'}
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>
        )}
      </div>
      {error !== null && <div className="alarm-banner__notice" role="alert">Alarm updates unavailable. {error}</div>}
      {degraded && <div className="alarm-banner__notice" role="alert">Alarm runtime degraded. Some scanner observations were not accepted.</div>}
      {current && unacknowledged > 0 && (!io || controllerError) && (
        <div className="alarm-banner__notice" role="status">I/O status unknown. Acknowledgement is unavailable.</div>
      )}
      {failure && <div className="alarm-banner__notice" role="alert">{failure}</div>}
      {attention.length > 0 && (
        <div className="alarm-banner__list" hidden={!expanded} id={listId}>
          {expanded && attention.map((alarm) => (
            <div className="alarm-banner__row" key={alarm.id}>
              <span className={`badge badge--${tone(alarm.severity)}`}>{alarm.severity}</span>
              <span className="alarm-banner__name">{alarm.id}</span>
              <span>{alarm.state === 'ClearedUnacknowledged' ? 'Cleared · unacknowledged' : alarm.state}</span>
              <span className="mono alarm-banner__tag" title={alarm.tag}>{alarm.tag}</span>
              <span className="alarm-banner__quality">{current ? '' : 'Last known '}{alarm.quality || 'UNKNOWN'}</span>
              {hasRole(user?.role, 'operator') && needsAck(alarm) && (
                <button
                  type="button"
                  aria-label={`Acknowledge alarm ${alarm.id}`}
                  className="btn btn--flat alarm-banner__ack"
                  disabled={busy || !mayAcknowledge(alarm)}
                  onClick={() => void acknowledge(alarm)}
                >
                  <Check size={13} aria-hidden /> Acknowledge
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
