import { useEffect, useId, useRef, useState } from 'react';
import { CheckCircle2, Download, FileBox, X } from 'lucide-react';
import { refusalText } from '@mythos/workbench-sdk';
import { api, mayEngineer, type CompiledScreen, type ScreenSource } from './bridge';
import type { ReleaseState } from './screens';

interface Props {
  project: string;
  screen: string;
  name: string;
  dirty: boolean;
  released: ReleaseState;
  busy: boolean;
}

export function ScreenCompiler(props: Props) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  if (!mayEngineer()) return null;
  return <>
    <button type="button" className="btn" disabled={props.busy} aria-haspopup="dialog"
      data-testid="compile-screen" onClick={(e) => setTrigger(e.currentTarget)}>
      <FileBox size={14} aria-hidden /> Compile
    </button>
    {trigger && <CompilerDialog {...props} trigger={trigger} close={() => setTrigger(null)} />}
  </>;
}

function readFile(result: CompiledScreen, project: string, screen: string, source: ScreenSource) {
  if (result.format !== 'MHMI' || result.version !== 1 || result.id !== screen ||
      result.project.toLowerCase() !== project.toLowerCase() || result.view !== source ||
      !Number.isInteger(result.bytes) || result.bytes < 1 || result.bytes > 256 * 1024 ||
      !Array.isArray(result.unresolved) || !result.unresolved.every((uri) => typeof uri === 'string') ||
      ![result.width, result.height, result.elements, result.fields, result.faceplates, result.unbound]
        .every((n) => Number.isInteger(n) && n >= 0) || !/^[0-9a-f]{8}$/.test(result.crc32)) {
    throw new Error('The compiler returned an invalid or mismatched screen.');
  }
  const file = Uint8Array.from(atob(result.artifact_b64), c => c.charCodeAt(0));
  if (file.length !== result.bytes) throw new Error('The screen file has the wrong size.');
  return new Blob([file], { type: 'application/cbor' });
}

function CompilerDialog({ project, screen, name, dirty, released, trigger, close }: Props & { trigger: HTMLButtonElement; close: () => void }) {
  const modal = useRef<HTMLDialogElement>(null);
  const title = useId();
  const hasRelease = released === 'current' || released === 'differs';
  const [source, setSource] = useState<ScreenSource>(hasRelease ? 'active' : 'draft');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ report: CompiledScreen; file: Blob } | null>(null);
  const [error, setError] = useState('');
  const blocked = source === 'draft' ? dirty : !hasRelease;
  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    dialog.querySelector<HTMLSelectElement>('[data-compile-source]')?.focus();
    return () => {
      dialog.close();
      if (trigger.isConnected) trigger.focus();
    };
  }, [trigger]);

  const compile = async () => {
    setRunning(true);
    setResult(null);
    setError('');
    try {
      const report = await api.compileScreen(project, screen, source);
      setResult({ report, file: readFile(report, project, screen, source) });
    } catch (cause) {
      setError(refusalText(cause));
    } finally {
      setRunning(false);
    }
  };
  const download = () => {
    if (!result) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(result.file);
    link.download = `${screen}-${source}.mhmi`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  const report = result?.report;
  return <dialog ref={modal} className="dialog hmi-compile" aria-labelledby={title} data-testid="screen-compiler"
    onCancel={e => { e.preventDefault(); close(); }}>
    <header>
      <div><span className="hmi-compile__caption">HMI compiler</span><h2 id={title}>{name}</h2></div>
      <button type="button" className="icon-btn" aria-label="Close compiler" onClick={close}><X size={17} aria-hidden /></button>
    </header>
    <div className="hmi-compile__body">
      <label className="form__row"><span>Screen source</span>
        <select data-compile-source value={source} disabled={running} aria-label="Screen source" onChange={e => {
          setResult(null);
          setError('');
          setSource(e.target.value as ScreenSource);
        }}>
          <option value="active" disabled={!hasRelease}>Released screen</option>
          <option value="draft">Saved draft</option>
        </select>
      </label>
      {dirty && <p className="hmi-compile__warning">Unsaved changes are excluded. Save or discard them before compiling the draft.</p>}
      {released === 'unknown' && <p className="hmi-compile__warning">Release state unknown. Only the saved draft is available.</p>}
      {released === 'differs' && <p>The release differs from the current draft.</p>}
      <p className="muted">Creates a read-only screen file. Compiling leaves the draft and the operator runtime unchanged.</p>
      {error && <p role="alert" className="form__error">{error}</p>}
      {report && !blocked && <section className="hmi-compile__report" data-testid="screen-compile-result">
        <strong role="status"><CheckCircle2 size={16} aria-hidden /> Compiled · MHMI v1</strong>
        <dl>
          <div><dt>Canvas</dt><dd>{report.width} × {report.height}</dd></div>
          <div><dt>Elements</dt><dd>{report.elements}</dd></div>
          <div><dt>Fields</dt><dd>{report.fields}</dd></div>
          <div><dt>Faceplates</dt><dd>{report.faceplates}</dd></div>
          <div><dt>File size</dt><dd>{report.bytes} bytes</dd></div>
          <div><dt>CRC32</dt><dd className="mono">{report.crc32}</dd></div>
        </dl>
        {report.faceplates > 0 && <p>Faceplates include the placed view at compile time. Popups and alarms require the desktop runtime.</p>}
        {report.unbound > 0 && <p className="hmi-compile__warning">NOT BOUND · {report.unbound} {report.unbound === 1 ? 'field has' : 'fields have'} no tag.</p>}
        {report.unresolved.length > 0 && <div className="hmi-compile__warning">
          <strong>Missing from this controller’s catalog</strong>
          <p>The target must resolve these tags before loading.</p>
          <ul>{report.unresolved.map(uri => <li className="mono" key={uri}>{uri}</li>)}</ul>
        </div>}
      </section>}
    </div>
    <footer className="dialog__actions">
      <button type="button" className="btn" onClick={close}>Close</button>
      <button type="button" className={report ? 'btn' : 'btn btn--primary'} disabled={running || blocked}
        onClick={() => void compile()} data-testid="run-compiler">{running ? 'Compiling…' : report ? 'Recompile' : 'Compile screen'}</button>
      {report && !blocked && <button type="button" className="btn btn--primary" onClick={download}>
        <Download size={14} aria-hidden /> Download .mhmi
      </button>}
    </footer>
  </dialog>;
}
