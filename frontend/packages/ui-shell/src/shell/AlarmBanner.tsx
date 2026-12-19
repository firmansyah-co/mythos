import { useState } from 'react';
import { Bell, Check, ChevronDown, ChevronUp } from 'lucide-react';
import { api, hasRole } from '../api/client';
import { useSession } from '../data/session';
import { useAlarms } from '../data/alarms';

const ACTIVE_STATES = new Set(['Active', 'Shelved']);

function tone(severity: string): 'bad' | 'warn' | 'neutral' {
  if (severity === 'CRITICAL' || severity === 'MAJOR') return 'bad';
  if (severity === 'WARNING') return 'warn';
  return 'neutral';
}

/** Compact operator alarm surface shared by the engineering and HMI views. */
export function AlarmBanner() {
  const alarms = useAlarms((state) => state.alarms);
  const error = useAlarms((state) => state.error);
  const runtimeStatus = useAlarms((state) => state.runtimeStatus);
  const user = useSession((state) => state.user);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const active = alarms.filter((alarm) => ACTIVE_STATES.has(alarm.state));
  const unacknowledged = active.filter((alarm) => !alarm.acknowledged);
  const mayOperate = !user || hasRole(user.role, 'operator');

  if (error || (active.length === 0 && !runtimeStatus?.degraded)) return null;

  return (
    <section
      className={`alarm-banner alarm-banner--${unacknowledged.length > 0 ? 'bad' : 'warn'}`}
      aria-label="Runtime alarms"
      data-testid="alarm-banner"
    >
      {runtimeStatus?.degraded && (
        <div className="alarm-banner__degraded" role="status">
          Alarm runtime degraded. Some scanner observations were not accepted.
        </div>
      )}
      <div className="alarm-banner__summary">
        <Bell size={15} aria-hidden />
        <strong>{active.length} active alarm{active.length === 1 ? '' : 's'}</strong>
        {unacknowledged.length > 0 && <span>{unacknowledged.length} unacknowledged</span>}
        <button
          type="button"
          className="icon-btn alarm-banner__toggle"
          aria-label={expanded ? 'Collapse alarms' : 'Show alarms'}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
      </div>
      {expanded && (
        <div className="alarm-banner__list">
          {active.map((alarm) => (
            <div className="alarm-banner__row" key={alarm.id}>
              <span className={`badge badge--${tone(alarm.severity)}`}>{alarm.severity}</span>
              <span className="alarm-banner__name">{alarm.id}</span>
              <span className="mono alarm-banner__tag">{alarm.tag}</span>
              <span className="alarm-banner__quality">{alarm.quality}</span>
              {mayOperate && !alarm.acknowledged && (
                <button
                  type="button"
                  className="btn btn--flat alarm-banner__ack"
                  disabled={busy === alarm.id}
                  onClick={async () => {
                    setBusy(alarm.id);
                    try {
                      await api.acknowledgeAlarm(alarm.id);
                      await useAlarms.getState().refresh();
                    } finally {
                      setBusy(null);
                    }
                  }}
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
