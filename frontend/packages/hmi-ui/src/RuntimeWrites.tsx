import { createContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Identity, IoStatus, StreamState, TagMetadata, TagSample } from '@mythos/workbench-sdk';
import { formatTimestampNs, viewTag } from '@mythos/workbench-sdk/quality';
import { host, useController, useTelemetry, useWorkbench, writeHmiTag } from './bridge';
import { screenToShow, useRuntime, type RuntimeScreen } from './runtime';
import { runtimeScope } from './scope';
import type { IoFieldElement } from './screenModel';

const integerLimits = new Map<string, [number, number]>([
  ['BYTE', [0, 255]],
  ['INT', [-32768, 32767]],
  ['UINT', [0, 65535]],
  ['DINT', [-2147483648, 2147483647]],
  ['UDINT', [0, 4294967295]],
  ['LINT', [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]],
  ['ULINT', [0, Number.MAX_SAFE_INTEGER]],
]);

function parseInput(type: string, raw: string): number | boolean | null {
  const text = raw.trim();
  if (type === 'BOOL') return /^(true|false)$/i.test(text) ? text.toLowerCase() === 'true' : null;
  const value = Number(text);
  if (type === 'REAL' || type === 'LREAL') {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
    if (!Number.isFinite(value) || (type === 'REAL' && !Number.isFinite(Math.fround(value)))) return null;
    return value;
  }
  const limits = integerLimits.get(type);
  if (!limits || !/^[+-]?\d+$/.test(text) || !Number.isSafeInteger(value)) return null;
  return value >= limits[0] && value <= limits[1] ? value : null;
}

// The I/O status endpoint lists field devices, omitting runtime:* connections. A published
// runtime tag may therefore have no field source. An explicitly unhealthy source always wins.
function sourceCheck(io: IoStatus | null, metadata: ReadonlyMap<string, TagMetadata>) {
  const sources = new Map<string, boolean>();
  for (const connection of io?.connections ?? []) {
    const running = connection.state === 'RUNNING' && connection.mode !== 'manual_simulation';
    for (const uri of connection.tags) sources.set(uri, running && sources.get(uri) !== false);
  }
  return (uri: string) => sources.get(uri) ?? (io !== null && metadata.get(uri)?.runtime_source === true);
}

export function canWrite(
  element: IoFieldElement,
  sample: TagSample | undefined,
  stream: StreamState,
  forced: string[] | null,
  metadata: TagMetadata | undefined,
  user: Identity | null
): sample is TagSample {
  return (
    (user?.role === 'operator' || user?.role === 'engineer' || user?.role === 'admin') &&
    element.id.trim() !== '' && /^(?!(?:kernel|external|internal)\.)[a-z0-9_-]+(?:\.[a-z0-9_]+)+$/i.test(element.tag) && !element.tag.includes(':') &&
    metadata?.uri === element.tag && metadata.access_mode === 'READ_WRITE' &&
    forced !== null && !forced.includes(element.tag) &&
    sample?.uri === element.tag && sample.type !== 'TEXT' && sample.timestampNs > 0 &&
    viewTag(sample, stream).kind === 'live'
  );
}

// Only RuntimeView supplies this context. A draft uses the same element renderer without controls.
export const RuntimeWriteContext = createContext<{
  pending: boolean;
  hasSource: (uri: string) => boolean;
  open: (element: IoFieldElement, type: string, trigger: HTMLButtonElement) => void;
} | null>(null);

interface Target {
  projectId: string;
  screen: RuntimeScreen;
  element: IoFieldElement;
  type: string;
  trigger: HTMLButtonElement;
  user: Identity;
}

type Feedback = { kind: 'pending' | 'written' | 'unknown' | 'refused'; tag: string; message: string };

// Check the live stores again at dispatch, including state changes batched before React rerenders.
function currentSample(target: Target): TagSample | null {
  const { element, projectId, screen, user } = target;
  const runtime = useRuntime.getState();
  const workbench = useWorkbench.getState();
  const controller = useController.getState();
  const { activeProjectId, io, error, forcedTags, tagMeta } = controller;
  const { tags, stream } = useTelemetry.getState();
  const sample = tags.get(element.tag);
  const operator = host().user();
  if (
    operator?.username !== user.username || operator.role !== user.role ||
    workbench.project?.id !== projectId || runtime.projectId !== projectId || runtime.phase !== 'ready' ||
    screenToShow(runtime.screens, workbench.runtimeScreenId) !== screen ||
    runtimeScope(projectId, activeProjectId, io, error).kind !== 'active' ||
    controller.forceReportComplete !== true ||
    !sourceCheck(io, tagMeta)(element.tag) || sample?.type !== target.type ||
    !canWrite(element, sample, stream, forcedTags, tagMeta.get(element.tag), operator)
  ) return null;
  return sample;
}

async function sendWrite(target: Target, value: number | boolean, reason: string): Promise<Feedback> {
  const { element: { tag, id }, projectId, screen } = target;
  const unknown: Feedback = { kind: 'unknown', tag, message: 'NOT CONFIRMED — check the device before retrying.' };
  try {
    const response = await writeHmiTag(tag, value, id, reason, projectId, screen.id);
    return response && typeof response === 'object' && 'written' in response && response.written === true
      ? { kind: 'written', tag, message: 'WRITTEN — verify the next telemetry reading.' }
      : unknown;
  } catch (error) {
    const body = error && typeof error === 'object' && 'body' in error ? error.body : null;
    // A lost or unreadable reply is not evidence that the device refused the command.
    if (!body || typeof body !== 'object' || !('written' in body) || body.written !== false) return unknown;
    const why = 'error' in body && typeof body.error === 'string' ? body.error : 'The controller refused the write.';
    return { kind: 'refused', tag, message: `REFUSED — ${why}` };
  }
}

/** One dialog and one outstanding command across the runtime, outside the scaled canvas. */
export function RuntimeWrites({ projectId, screen, children }: {
  projectId: string;
  screen: RuntimeScreen | undefined;
  children: ReactNode;
}) {
  const [target, setTarget] = useState<Target | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const pending = useRef(false);
  const io = useController((state) => state.io);
  const complete = useController((state) => state.forceReportComplete === true);
  const metadata = useController((state) => state.tagMeta);
  const hasSource = useMemo(() => sourceCheck(io, metadata), [io, metadata]);

  const open = (element: IoFieldElement, type: string, trigger: HTMLButtonElement) => {
    const user = host().user();
    if (!user || !screen || pending.current || target || !screen.canvas.elements.includes(element)) return;
    setFeedback(null);
    setTarget({ projectId, screen, element, type, trigger, user });
  };

  const invalidate = () => {
    if (!target) return;
    setTarget(null);
    setFeedback({ kind: 'refused', tag: target.element.tag, message: 'CANCELLED — the target or its write access changed. Check the live reading and permissions.' });
  };

  const submit = async (value: number | boolean, reason: string) => {
    if (!target || pending.current) return;
    if (!currentSample(target)) return invalidate();
    pending.current = true;
    setTarget(null);
    setFeedback({ kind: 'pending', tag: target.element.tag, message: 'Waiting for device confirmation…' });
    const result = await sendWrite(target, value, reason);
    pending.current = false;
    setFeedback(result);
  };

  return (
    <RuntimeWriteContext.Provider value={complete && screen && projectId.trim() && screen.id.trim() ? { open, hasSource, pending: feedback?.kind === 'pending' } : null}>
      {feedback && (
        <div className={`rt__feedback rt__feedback--${feedback.kind}`} data-testid={`io-field-${feedback.kind}`}
          role={feedback.kind === 'refused' || feedback.kind === 'unknown' ? 'alert' : 'status'}>
          <span><strong className="mono">{feedback.tag}</strong> — {feedback.message}</span>
          {feedback.kind !== 'pending' && <button type="button" className="btn" onClick={() => setFeedback(null)}>Dismiss</button>}
        </div>
      )}
      {children}
      {target && <WriteDialog target={target} cancel={() => setTarget(null)} invalidate={invalidate} submit={submit} />}
    </RuntimeWriteContext.Provider>
  );
}

function WriteDialog({ target, cancel, invalidate, submit }: {
  target: Target;
  cancel: () => void;
  invalidate: () => void;
  submit: (value: number | boolean, reason: string) => void;
}) {
  const { element, trigger, type, user } = target;
  const title = useId();
  const description = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const reason = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const sample = useTelemetry((state) => state.tags.get(element.tag));
  const stream = useTelemetry((state) => state.stream);
  const controller = useController();
  const view = viewTag(sample, stream);

  useEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    const fallback = trigger.closest('.rt')?.querySelector<HTMLButtonElement>('.rt__exit');
    modal.showModal();
    input.current?.focus();
    return () => {
      modal.close();
      (trigger.isConnected ? trigger : fallback)?.focus();
    };
  }, [trigger]);

  useEffect(() => {
    if (!currentSample(target)) invalidate();
  }, [target, sample, stream, controller, invalidate]);

  const confirm = () => {
    if (!input.current || !reason.current) return;
    const value = parseInput(type, input.current.value);
    if (value === null) {
      const limits = integerLimits.get(type);
      setError(limits ? `Enter a valid ${type} integer from ${limits[0]} to ${limits[1]}.` : `Enter a valid ${type} value.`);
      input.current.focus();
      return;
    }
    const why = reason.current.value.trim();
    if (!why || why.length > 512) {
      setError('Enter a reason of 1–512 characters.');
      reason.current.focus();
      return;
    }
    submit(value, why);
  };

  return (
    <dialog ref={dialog} className="dialog rt__write-dialog" aria-labelledby={title} aria-describedby={description}
      onCancel={(event) => { event.preventDefault(); cancel(); }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); }
      }}>
      <h2 id={title}>Set {element.label || element.tag}</h2>
      <div className="rt__write-fields">
        <p id={description}>This writes directly to <strong className="mono">{element.tag}</strong> as {user.username} ({user.role}).</p>
        {sample && view.kind === 'live' && (
          <p>Current value <strong>{view.text} {element.unit}</strong> · GOOD · {formatTimestampNs(sample.timestampNs) ?? 'Time unknown'}</p>
        )}
        <label>
          New value ({type === 'BOOL' ? 'TRUE or FALSE' : type})
          <input ref={input} data-testid="io-field-input" required autoComplete="off" />
        </label>
        <label>
          Reason
          <input ref={reason} data-testid="io-field-reason" required maxLength={512} autoComplete="off" />
        </label>
        {error && <span className="field__error" role="alert" data-testid="io-field-refused">{error}</span>}
      </div>
      <div className="dialog__actions">
        <button type="button" className="btn" onClick={cancel}>Cancel</button>
        <button type="button" className="btn btn--primary" data-testid="io-field-confirm" onClick={confirm}>Confirm write</button>
      </div>
    </dialog>
  );
}
