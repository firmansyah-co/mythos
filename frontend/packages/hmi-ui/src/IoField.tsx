// The I/O field: one tag's value on a screen, in the editor and the operator runtime alike.

import { viewTag, type QualityTone } from '@mythos/workbench-sdk/quality';
import { useProjectIo } from './scope';
import type { IoFieldElement } from './screenModel';
import { host, useController, useTelemetry } from './bridge';
import { ForcedMark, TagValue } from '@mythos/workbench-sdk/react';
import { useContext } from 'react';
import { RuntimeWriteContext, canWrite } from './RuntimeWrites';

/**
 * How a reading is worded: its tone, and the word that says why a value is not current. A value
 * is current only when GOOD and online.
 */
export function readingOf(view: ReturnType<typeof viewTag>): { tone: QualityTone | 'offline'; word: string | null } {
  const tone: QualityTone | 'offline' =
    view.kind === 'live'
      ? 'good'
      : view.kind === 'stale' || view.kind === 'never-read'
        ? view.tone
        : 'offline';
  const word =
    view.kind === 'stale' || view.kind === 'never-read'
      ? view.qualityLabel
      : view.kind === 'no-data'
        ? 'NO DATA'
        : view.kind === 'offline'
          ? 'OFFLINE'
          : null;
  return { tone, word };
}

/**
 * An I/O field as it is drawn. The value obeys the same rule as everywhere else: shown as
 * current only when GOOD and online. What the field is bound to is always legible, so a field
 * with no value still says which tag it is waiting for.
 */
export function IoField({ element }: { element: IoFieldElement }) {
  const io = useProjectIo();
  const sample = useTelemetry((state) => (element.tag ? state.tags.get(element.tag) : undefined));
  const stream = useTelemetry((state) => state.stream);
  const forcedTags = useController((state) => state.forcedTags);
  const metadata = useController((state) => state.tagMeta.get(element.tag));
  const writes = useContext(RuntimeWriteContext);

  if (element.tag === '') {
    return (
      <div className="iofield iofield--unbound" data-testid="io-field" data-state="not-bound">
        {element.label && <span className="iofield__label">{element.label}</span>}
        <span className="iofield__state">NOT BOUND</span>
      </div>
    );
  }

  // Values exist only for the project the controller runs. For any other project the field is
  // offline whatever the stream holds, because the stream is another project's.
  const view = viewTag(sample, io ? stream : 'IDLE');
  const { tone, word } = readingOf(view);

  return (
    <div className={`iofield iofield--${tone}`} data-testid="io-field" data-state={view.kind}>
      <span className="iofield__label" title={element.tag}>
        {element.label || element.tag}
      </span>
      {/* It clips itself, with an ellipsis: cut short, it says so (`ScreenElements.tsx`). */}
      <span className="iofield__value" data-must-fit>
        <TagValue sample={sample} stream={io ? stream : 'IDLE'} />
        {element.unit && view.kind === 'live' && <span className="iofield__unit">{element.unit}</span>}
        {/* The controller's forces are its running project's: another project's field shows no value to mark. */}
        {io && <ForcedMark uri={element.tag} forcedTags={forcedTags} />}
      </span>
      {word && <span className="iofield__state">{word}</span>}
      {writes?.hasSource(element.tag) && io && canWrite(element, sample, stream, forcedTags, metadata, host().user()) && (
        <button
          type="button"
          className="iofield__write"
          aria-label={`Set value for ${element.label || element.tag}`}
          aria-haspopup="dialog"
          aria-disabled={writes.pending}
          data-testid="io-field-write"
          onClick={(event) => writes.open(element, sample.type, event.currentTarget)}
        >
          Set value
        </button>
      )}
    </div>
  );
}
