// The I/O field: one tag's value on a screen, in the editor and the operator runtime alike.

import { isGood, viewTag, type QualityTone } from '@mythos/workbench-sdk/quality';
import { useProjectIo } from './scope';
import type { IoFieldElement } from './screenModel';
import { host, useController, useTelemetry, writeTag } from './bridge';
import { ForcedMark, TagValue } from '@mythos/workbench-sdk/react';
import { useState } from 'react';

type WriteState = { kind: 'idle' } | { kind: 'written' } | { kind: 'unknown' } | { kind: 'refused'; message: string };

const numericTypes = new Set(['BYTE', 'INT', 'DINT', 'LINT', 'UINT', 'UDINT', 'ULINT', 'REAL', 'LREAL']);

function parseInput(type: string, raw: string): boolean | number | string | null {
  if (type === 'BOOL') {
    if (raw.trim().toLowerCase() === 'true') return true;
    if (raw.trim().toLowerCase() === 'false') return false;
    return null;
  }
  if (numericTypes.has(type)) {
    const value = Number(raw.trim());
    if (!Number.isFinite(value)) return null;
    if (!['REAL', 'LREAL'].includes(type) && !Number.isInteger(value)) return null;
    return value;
  }
  if (type === 'TEXT') return raw;
  return null;
}

function refusalMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'body' in error) {
    const body = (error as { body?: unknown }).body;
    if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') return body.error;
  }
  return error instanceof Error ? error.message : String(error);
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
  const [draft, setDraft] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [writeState, setWriteState] = useState<WriteState>({ kind: 'idle' });
  const user = host().user();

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

  const writableRole = user?.role === 'operator' || user?.role === 'engineer' || user?.role === 'admin';
  const canWrite =
    writableRole &&
    metadata?.access_mode === 'READ_WRITE' &&
    io !== null &&
    stream === 'OPEN' &&
    sample !== undefined &&
    isGood(sample) &&
    !(forcedTags?.includes(element.tag) ?? false);

  const submitWrite = async () => {
    const value = parseInput(sample?.type ?? '', draft);
    if (value === null) {
      setWriteState({ kind: 'refused', message: `Enter a valid ${sample?.type ?? 'tag'} value.` });
      setConfirming(false);
      return;
    }
    try {
      const answer = (await writeTag(element.tag, value)) as { written?: unknown };
      setWriteState(answer.written === true ? { kind: 'written' } : { kind: 'unknown' });
    } catch (error) {
      const body = error && typeof error === 'object' && 'body' in error ? (error as { body?: unknown }).body : null;
      const written = body && typeof body === 'object' && 'written' in body ? body.written : undefined;
      setWriteState(written === 'unknown' ? { kind: 'unknown' } : { kind: 'refused', message: refusalMessage(error) });
    } finally {
      setConfirming(false);
    }
  };

  return (
    <div className={`iofield iofield--${tone}`} data-testid="io-field" data-state={view.kind}>
      <span className="iofield__label" title={element.tag}>
        {element.label || element.tag}
      </span>
      <span className="iofield__value">
        <TagValue sample={sample} stream={io ? stream : 'IDLE'} />
        {element.unit && view.kind === 'live' && <span className="iofield__unit">{element.unit}</span>}
        {/* The controller's forces are its running project's: another project's field shows no value to mark. */}
        {io && <ForcedMark uri={element.tag} forcedTags={forcedTags} />}
      </span>
      {word && <span className="iofield__state">{word}</span>}
      {canWrite && (
        <button
          type="button"
          className="iofield__write"
          data-testid="io-field-write"
          onClick={() => { setDraft(''); setWriteState({ kind: 'idle' }); setConfirming(true); }}
        >
          Set value
        </button>
      )}
      {confirming && (
        <div className="iofield__dialog" role="dialog" aria-modal="true" aria-label={`Set ${element.tag}`}>
          <label>
            Set {element.label || element.tag}
            <input
              autoFocus
              data-testid="io-field-input"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
          <div>
            <button type="button" onClick={() => setConfirming(false)}>Cancel</button>
            <button type="button" data-testid="io-field-confirm" onClick={() => void submitWrite()}>Confirm write</button>
          </div>
        </div>
      )}
      {writeState.kind === 'written' && <span className="iofield__state" data-testid="io-field-written">WRITTEN — waiting for telemetry</span>}
      {writeState.kind === 'unknown' && <span className="iofield__state" data-testid="io-field-unknown">NOT CONFIRMED — device response unknown</span>}
      {writeState.kind === 'refused' && <span className="iofield__state" data-testid="io-field-refused">REFUSED — {writeState.message}</span>}
    </div>
  );
}
