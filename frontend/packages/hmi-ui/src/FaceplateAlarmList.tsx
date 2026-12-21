// A faceplate's alarm list (M4): opened from a faceplate drawn in the operator runtime or the draft
// preview, it lists, for each key the alarm view of the version the instance draws presents, the
// tag bound to it and each alarm the controller defines on that tag, as the alarm banner's report
// has it: severity, state, quality and when it last changed. It only reads: an alarm is
// acknowledged in the banner, and nothing is written from a faceplate.
//
// It follows the library as the faceplate on the screen does, and the alarm report as the banner
// does: a report that is no longer current is shown as last known, and none is shown before the
// first.

import type { AlarmReport } from '@mythos/workbench-sdk';
import { alarmStateWords, severityTone } from '@mythos/workbench-sdk/alarms';
import { formatClock } from '@mythos/workbench-sdk/quality';
import { useAlarmReport } from './bridge';
import { drawingOf } from './FaceplateElement';
import { alarmKeys, alarmsWithheld, alarmTone, lastKnownAt, type AlarmKey } from './alarmView';
import { PopupFrame } from './PopupFrame';
import { useFaceplates } from './faceplates';
import { useRuntimeScope } from './scope';

/** The alarm feed as the banner names it: LIVE, STALE, OFFLINE or CONNECTING, and what follows from it. */
function FeedLine({ report }: { report: AlarmReport }) {
  const [word, words] = report.current
    ? ['LIVE', 'The alarms below are as the controller reports them now.']
    : report.receivedAtMs !== null
      ? ['STALE', `The alarms below are as the controller last reported them, at ${lastKnownAt(report)}.`]
      : report.error !== null
        ? ['OFFLINE', 'No alarm is known: the controller has not answered.']
        : ['CONNECTING', 'No alarm is known yet.'];
  return (
    <p data-testid="faceplate-alarms-feed" data-state={word.toLowerCase()}>
      Alarm feed <strong>{word}</strong>. {words}
      {report.error !== null && ` ${report.error}`}
    </p>
  );
}

/** The rows of one key: one an alarm of its tag, or one that says why it has none. */
function KeyRows({ alarmKey, current }: { alarmKey: AlarmKey; current: boolean }) {
  const { binding, tag, alarms } = alarmKey;
  const member = <th scope="row">{binding.udtProperty}</th>;
  if (tag === '') {
    return (
      <tr className="faceplate-popup__row" data-testid="faceplate-alarms-row" data-key={binding.faceplateKey} data-state="not-bound">
        {member}
        <td colSpan={6}>
          <span className="faceplate__state">NOT BOUND</span>
        </td>
      </tr>
    );
  }
  if (alarms.length === 0) {
    return (
      <tr className="faceplate-popup__row" data-testid="faceplate-alarms-row" data-key={binding.faceplateKey} data-state="none-defined">
        {member}
        <td className="mono faceplate-popup__tag">{tag}</td>
        <td colSpan={5} className="muted">
          No alarm is defined on this tag.
        </td>
      </tr>
    );
  }
  return (
    <>
      {alarms.map((alarm) => (
        <tr
          key={alarm.id}
          className={`faceplate-popup__row faceplate-popup__row--${alarmTone(alarm)}`}
          data-testid="faceplate-alarms-row"
          data-key={binding.faceplateKey}
          data-alarm={alarm.id}
          data-state={alarm.state}
        >
          {member}
          <td className="mono faceplate-popup__tag">{tag}</td>
          <td className="mono">{alarm.id}</td>
          <td>
            <span className={`badge badge--${severityTone(alarm.severity)}`}>{alarm.severity}</span>
          </td>
          <td>{alarmStateWords(alarm)}</td>
          <td>
            {current ? '' : 'Last known '}
            {alarm.quality || 'UNKNOWN'}
          </td>
          <td className="mono">{alarm.updated_unix_ms > 0 ? formatClock(alarm.updated_unix_ms) : 'Time unknown'}</td>
        </tr>
      ))}
    </>
  );
}

export function FaceplateAlarmsPopup({ instanceId, trigger, close }: { instanceId: string; trigger: HTMLElement; close: () => void }) {
  const phase = useFaceplates((state) => state.phase);
  const unreadable = useFaceplates((state) => state.error !== null);
  const instance = useFaceplates((state) => state.instances.find((candidate) => candidate.id === instanceId));
  const typeName = useFaceplates((state) => state.types.find((type) => type.id === instance?.typeId)?.name);
  const report = useAlarmReport();
  const withheld = alarmsWithheld(useRuntimeScope());

  const drawing = drawingOf(instanceId, phase, unreadable, instance, 'ALARM');

  return (
    <PopupFrame
      trigger={trigger}
      close={close}
      title={`Alarms of ${instance?.name ?? instanceId}`}
      testId="faceplate-alarms-popup"
      closeTestId="faceplate-alarms-close"
      state={drawing.drawn ? 'drawn' : drawing.state}
    >
      {!drawing.drawn ? (
        <div className="faceplate-popup__unshown" role="status" data-testid="faceplate-alarms-why">
          <span className="faceplate__state">{drawing.word}</span> {drawing.why}
        </div>
      ) : (
        <>
          <p className="muted" data-testid="faceplate-alarms-version">
            Alarm view of {typeName ?? 'its type'} v{drawing.instance.resolvedVersion}
            {drawing.instance.frozen ? ', to which this instance is frozen' : ', the released version'}.
          </p>
          {drawing.instance.warnings.map((warning) => (
            <p key={warning} className="faceplate-popup__warning" role="note">
              {warning}
            </p>
          ))}
          {drawing.view.bindings.length === 0 ? (
            <p className="faceplate__why">The alarm view presents nothing.</p>
          ) : withheld ? (
            <div className="faceplate-popup__unshown" role="status" data-testid="faceplate-alarms-withheld">
              <span className="faceplate__state">{withheld.words}</span> {withheld.why}
            </div>
          ) : (
            <>
              <FeedLine report={report} />
              {report.degraded === true && (
                <p className="faceplate-popup__warning" role="note" data-testid="faceplate-alarms-degraded">
                  The alarm runtime is degraded: it did not accept some observations of the tags, so an alarm may be
                  behind its tag.
                </p>
              )}
              {report.receivedAtMs !== null && (
                <table className="faceplate-popup__table" aria-label={`The alarms of ${drawing.instance.name}`}>
                  <thead>
                    <tr>
                      <th scope="col">Member</th>
                      <th scope="col">Tag</th>
                      <th scope="col">Alarm</th>
                      <th scope="col">Severity</th>
                      <th scope="col">State</th>
                      <th scope="col">Quality</th>
                      <th scope="col">Changed at</th>
                    </tr>
                  </thead>
                  <tbody>
                    {alarmKeys(drawing.instance, drawing.view.bindings, report).map((alarmKey) => (
                      <KeyRows key={alarmKey.binding.faceplateKey} alarmKey={alarmKey} current={report.current} />
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
          <p className="muted" data-testid="faceplate-alarms-read-only">
            An alarm is acknowledged in the controller’s alarm banner: nothing is written from a faceplate.
          </p>
        </>
      )}
    </PopupFrame>
  );
}
