// A faceplate's diagnostic popup (M4): opened from a faceplate drawn in the operator runtime or
// the draft preview, it presents every key of the popup view of the version the instance draws,
// the tag bound to each, and that tag's value, quality and time. It only reads: nothing is
// written from a faceplate.
//
// It follows the library as the faceplate on the screen does: a saved instance or a release is
// drawn at once, and nothing is drawn from a library whose last reading failed.

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatTimestampNs } from '@mythos/workbench-sdk/quality';
import { ForcedMark, QualityBadge, TagValue } from '@mythos/workbench-sdk/react';
import { drawingOf, FaceplatePopupContext, useReading, type FaceplatePopupOpener } from './FaceplateElement';
import { ACCESS_WORDS, useFaceplates, type FaceplateBinding } from './faceplates';

/** One popup at a time, outside the scaled canvas, for the faceplates drawn in `children`. */
export function FaceplatePopups({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<{ instanceId: string; trigger: HTMLElement } | null>(null);
  const opener = useMemo<FaceplatePopupOpener>(
    () => ({ open: (instanceId, trigger) => setTarget((open) => open ?? { instanceId, trigger }) }),
    []
  );
  return (
    <FaceplatePopupContext.Provider value={opener}>
      {children}
      {target && (
        <FaceplatePopup instanceId={target.instanceId} trigger={target.trigger} close={() => setTarget(null)} />
      )}
    </FaceplatePopupContext.Provider>
  );
}

/** One key of the popup: the member it presents and the tag bound to it, as it is now. */
function PopupRow({ binding, tag }: { binding: FaceplateBinding; tag: string }) {
  const { io, sample, shown, view, tone, forcedTags } = useReading(tag);
  const bound = tag !== '';
  // A time only beside a value shown: an offline or unread tag has no reading to date.
  const dated = bound && (view.kind === 'live' || view.kind === 'stale');
  const time = dated && sample ? (formatTimestampNs(sample.timestampNs) ?? 'Time unknown') : '';
  return (
    <tr
      className={`faceplate-popup__row faceplate-popup__row--${bound ? tone : 'neutral'}`}
      data-testid="faceplate-popup-row"
      data-key={binding.faceplateKey}
      data-state={bound ? view.kind : 'not-bound'}
    >
      <th scope="row">{binding.udtProperty}</th>
      <td className="faceplate-popup__value">
        {bound ? (
          <>
            <TagValue sample={sample} stream={shown} />
            {binding.unit && view.kind === 'live' && <span className="faceplate__unit">{binding.unit}</span>}
            {io && <ForcedMark uri={tag} forcedTags={forcedTags} />}
          </>
        ) : (
          <span className="faceplate__state">NOT BOUND</span>
        )}
      </td>
      <td>{bound && <QualityBadge view={view} />}</td>
      <td className="mono" data-testid="faceplate-popup-time">
        {time}
      </td>
      <td className="mono faceplate-popup__tag">{bound ? tag : <span className="muted">none</span>}</td>
      <td>{ACCESS_WORDS[binding.access]}</td>
    </tr>
  );
}

function FaceplatePopup({ instanceId, trigger, close }: { instanceId: string; trigger: HTMLElement; close: () => void }) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const phase = useFaceplates((state) => state.phase);
  const unreadable = useFaceplates((state) => state.error !== null);
  const instance = useFaceplates((state) => state.instances.find((candidate) => candidate.id === instanceId));
  const typeName = useFaceplates((state) => state.types.find((type) => type.id === instance?.typeId)?.name);

  useEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    const fallback = trigger.closest('.rt')?.querySelector<HTMLElement>('.rt__exit');
    modal.showModal();
    closer.current?.focus();
    return () => {
      modal.close();
      (trigger.isConnected ? trigger : fallback)?.focus();
    };
  }, [trigger]);

  const drawing = drawingOf(instanceId, phase, unreadable, instance, 'DIAGNOSTIC_POPUP');
  const writable = drawing.drawn && drawing.view.bindings.some((binding) => binding.access === 'READ_WRITE');

  return (
    <dialog
      ref={dialog}
      className="dialog rt__faceplate-popup"
      aria-labelledby={title}
      data-testid="faceplate-popup"
      data-state={drawing.drawn ? 'drawn' : drawing.state}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}
    >
      <h2 id={title}>{instance?.name ?? instanceId}</h2>
      <div className="faceplate-popup__body">
        {!drawing.drawn ? (
          <div className="faceplate-popup__unshown" role="status" data-testid="faceplate-popup-why">
            <span className="faceplate__state">{drawing.word}</span> {drawing.why}
          </div>
        ) : (
          <>
            <p className="muted" data-testid="faceplate-popup-version">
              Diagnostic popup of {typeName ?? 'its type'} v{drawing.instance.resolvedVersion}
              {drawing.instance.frozen ? ', to which this instance is frozen' : ', the released version'}.
            </p>
            {drawing.instance.warnings.map((warning) => (
              <p key={warning} className="faceplate-popup__warning" role="note">
                {warning}
              </p>
            ))}
            {drawing.view.bindings.length === 0 ? (
              <p className="faceplate__why">The diagnostic popup presents nothing.</p>
            ) : (
              <table
                className="faceplate-popup__table"
                aria-label={`What the diagnostic popup of ${drawing.instance.name} presents`}
              >
                <thead>
                  <tr>
                    <th scope="col">Member</th>
                    <th scope="col">Value</th>
                    <th scope="col">Quality</th>
                    <th scope="col">Read at</th>
                    <th scope="col">Tag</th>
                    <th scope="col">Access</th>
                  </tr>
                </thead>
                <tbody>
                  {drawing.view.bindings.map((binding) => (
                    <PopupRow
                      key={binding.faceplateKey}
                      binding={binding}
                      tag={
                        drawing.instance.bindings.find((bound) => bound.faceplateKey === binding.faceplateKey)?.tagUri ?? ''
                      }
                    />
                  ))}
                </tbody>
              </table>
            )}
            {writable && (
              <p className="muted" data-testid="faceplate-popup-read-only">
                Nothing is written from a faceplate: a key its type reads and writes is shown here, not set.
              </p>
            )}
          </>
        )}
      </div>
      <div className="dialog__actions">
        <button ref={closer} type="button" className="btn" data-testid="faceplate-popup-close" onClick={close}>
          Close
        </button>
      </div>
    </dialog>
  );
}
