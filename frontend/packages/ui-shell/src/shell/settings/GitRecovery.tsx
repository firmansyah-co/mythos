import { useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowDownToLine, Check, CheckCircle2, ChevronRight, ExternalLink, FileCode2, GitBranch, GitCommitHorizontal, GitCompare, Server } from 'lucide-react';
import { SettingsEditDrawer } from './SettingsEditDrawer';
import { ModuleMount } from '../../modules/ModuleMount';
import { useModuleUi } from '../../modules/registry';
import { api } from '../../api/client';
import { describeError } from './format';

type GitResult = {
  commit: string; branch?: string; reference: string; remote?: string; github_url?: string;
  diff?: string; truncated?: boolean; worktree?: boolean; base?: string; fetched?: boolean;
  xml_sources?: Record<string, { before: string | null; after: string | null }>;
  xml?: { safe: boolean; files: string[] };
  restored?: boolean; revision?: string; destination?: string;
  projects?: { source: string; destination: string; files: number; stopped: string[] }[];
};

type Operation = 'inspect' | 'diff' | 'fetch' | 'restore';

function parsePatch(patch: string) {
  return patch.split(/(?=^diff --git )/m).filter(Boolean).map((part) => {
    const path = /^diff --git a\/(.+) b\/\1$/m.exec(part)?.[1] ?? 'Changes';
    const lines = part.replace(/\n$/, '').split('\n');
    const start = lines.findIndex((line) => line.startsWith('@@'));
    let added = 0, removed = 0, before = 0, after = 0;
    const rows = (start < 0 ? lines.slice(path === 'Changes' ? 0 : 1) : lines.slice(start)).map((text) => {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
      if (hunk) {
        before = Number(hunk[1]);
        after = Number(hunk[2]);
      }
      const tone = text.startsWith('+') ? 'add' : text.startsWith('-') ? 'remove' : text.startsWith(' ') ? 'context' : 'meta';
      if (tone === 'add') added++;
      if (tone === 'remove') removed++;
      return { text, tone, old: tone === 'remove' || tone === 'context' ? before++ : '',
        next: tone === 'add' || tone === 'context' ? after++ : '' };
    });
    return { path, rows, added, removed };
  });
}

function Changes({ result }: { result: GitResult }) {
  const files = useMemo(() => parsePatch(result.diff ?? ''), [result.diff]);
  const [index, setIndex] = useState(0);
  const file = files[index] ?? files[0];
  const [raw, setRaw] = useState(false);
  const editors = useModuleUi((state) => state.editors);
  const sources = file && result.xml_sources?.[file.path];
  const diagram = useMemo(() => {
    if (!sources) return;
    for (const { item } of editors) {
      try {
        const mount = item.compareXml?.(sources.before, sources.after);
        if (mount) return mount;
      } catch { /* A module may decline an unfamiliar document. Keep the patch. */ }
    }
  }, [editors, sources]);
  const select = (i: number) => { setRaw(false); setIndex(i); };
  return <>
    {result.truncated && <p className="form__error" role="alert">Partial diff. Inspect the remaining changes in Git.</p>}
    {!file ? !result.truncated && <div className="recovery-empty"><CheckCircle2 size={22} aria-hidden />No recorded differences.</div> :
      <div className="git-changes">
        <nav aria-label="Changed files">
          <h4>Changed files <span>{files.length}</span></h4>
          {files.map((item, i) => <button key={item.path} aria-pressed={file === item} title={item.path} onClick={() => select(i)}>
            <FileCode2 size={15} aria-hidden /><span>{item.path.split('/').pop()}</span>
            <small>{item.path.split('/').slice(0, -1).join('/')}</small>
          </button>)}
        </nav>
        <div className="git-file">
          <div className="git-file-header"><FileCode2 size={15} aria-hidden /><strong>{file.path}</strong>
            <select aria-label="Changed file" value={file.path} onChange={(e) => select(e.target.selectedIndex)}>
              {files.map((item) => <option key={item.path}>{item.path}</option>)}
            </select>
            {diagram && <div role="group" aria-label="Diff view" className="git-view">
              <button aria-pressed={!raw} onClick={() => setRaw(false)}>Diagram</button>
              <button aria-pressed={raw} onClick={() => setRaw(true)}>XML</button>
            </div>}
            <span className="git-added">+{file.added}</span><span className="git-removed">−{file.removed}</span>
          </div>
          {!diagram && file.path.toLowerCase().endsWith('.xml') &&
            <p className="git-fallback">Diagram unavailable for this file. Showing XML changes.</p>}
          {diagram && !raw ? <ModuleMount mount={diagram} context={undefined} deps={[]} /> :
          <pre key={file.path} className="git-diff" aria-label="Git diff" tabIndex={0}><code>
            {file.rows.map((row, i) => <span key={i} className={`git-diff__${row.tone}`}>
              <i aria-hidden>{row.old}</i><i aria-hidden>{row.next}</i>{row.text}{'\n'}
            </span>)}
          </code></pre>}
        </div>
      </div>}
  </>;
}

export function GitRecovery({ project, back }: { project: string; back: () => void }) {
  const [repo, setRepo] = useState('');
  const [path, setPath] = useState(project);
  const [reference, setReference] = useState('HEAD');
  const [base, setBase] = useState('');
  const [compareRef, setCompareRef] = useState(false);
  const [destination, setDestination] = useState('');
  const [result, setResult] = useState<GitResult>();
  const [preview, setPreview] = useState<GitResult>();
  const [drawer, setDrawer] = useState(false);
  const [busy, setBusy] = useState<Operation>();
  const [error, setError] = useState('');
  const selected = result?.xml?.safe && !result.restored;
  const ready = !!repo.trim() && !!path.trim() && !busy;

  function reset() {
    setResult(undefined);
    setPreview(undefined);
    setError('');
    setDestination('');
    setDrawer(false);
  }
  function close() {
    if (busy) return;
    setDrawer(false);
    setPreview(undefined);
    setError('');
  }
  async function request(action: Operation) {
    setBusy(action);
    setError('');
    try {
      const source = { repo, reference: reference || 'HEAD' };
      const value = await api.recoveryGit<GitResult>(action === 'fetch'
        ? { action, ...source, remote: 'origin' }
        : { action, ...source, project: path,
          ...(action === 'diff' && { base: compareRef ? base : undefined, include_xml: true }),
          ...(action === 'restore' && { destination: destination.trim(), confirm: !!preview, revision: preview?.revision }),
        });
      if (action === 'fetch') setReference(value.reference);
      if (action === 'restore' && !value.restored) {
        if (!value.revision || !value.projects?.length) throw new Error('No restore plan returned.');
        if (value.commit !== result?.commit) {
          reset();
          setError('The source commit changed. Inspect it again before restoring.');
          return;
        }
        setPreview(value);
        return;
      }
      setResult(value);
      setPreview(undefined);
      setDrawer(false);
    } catch (cause) {
      setPreview(undefined);
      if (!drawer) setResult(undefined);
      setError(describeError(cause));
    } finally { setBusy(undefined); }
  }
  const link = result?.github_url;
  const showGitHub = link && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/[a-f0-9]{40}$/.test(link)
    && link.endsWith('/' + result.commit);
  const step = result?.restored ? 3 : drawer ? 2 : selected ? 1 : 0;
  return <section className="recovery git-workspace" aria-label="Git recovery" data-testid="git-recovery">
    <div className="git-navigation">
      <button className="btn btn--flat" disabled={!!busy} onClick={back}><ArrowLeft size={15} aria-hidden />Back to recovery</button>
      <ol aria-label="Recovery progress">{['Source', 'Review', 'Restore'].map((label, i) =>
        <li key={label} aria-current={step === i ? 'step' : undefined}>
          {i > 0 && <ChevronRight size={14} aria-hidden />}<b>{step > i ? <Check size={13} aria-hidden /> : i + 1}</b>{label}
        </li>)}</ol>
    </div>
    {result?.restored ? <div className="deploy-panel git-success">
      <CheckCircle2 size={30} aria-hidden /><h3 role="status">Restored {result.destination} as an inactive copy.</h3>
      <p>The active project is unchanged. Check device assignments, I/O and logic before deployment.</p>
      <button className="btn btn--primary" onClick={back}>Done</button>
    </div> : !selected ? <div className="deploy-panel">
      <div className="recovery-bar">
        <span className="recovery-symbol"><GitBranch size={20} aria-hidden /></span>
        <div className="recovery-title"><h3>Git / GitHub</h3><p>Choose a saved project from a trusted checkout on the connected host.</p></div>
      </div>
      <form className="git-source" onSubmit={(e) => { e.preventDefault(); if (ready) void request('inspect'); }}>
        <label>Repository path<input aria-label="Git repository path" value={repo} disabled={!!busy} placeholder="/engineering/line" onChange={(e) => { reset(); setRepo(e.target.value); }} /></label>
        <label>Project path<input aria-label="Git project path" value={path} disabled={!!busy} placeholder="plants/line" onChange={(e) => { reset(); setPath(e.target.value); }} />
          <small>Folder relative to the repository root.</small></label>
        <label>Commit or ref<input aria-label="Git reference" value={reference} disabled={!!busy} placeholder="HEAD" onChange={(e) => { reset(); setReference(e.target.value); }} />
          <small>Use a branch, tag or commit ID.</small></label>
        <div className="git-fetch">
          <Server size={17} aria-hidden />
          <div><strong>GitHub origin</strong><p>{result?.fetched ? 'Fetched the selected commit. Inspect it to continue.'
            : 'Fetch uses Git Credential Manager or the SSH agent on this host. The checkout stays unchanged.'}</p></div>
          <button type="button" className="btn" disabled={!!busy || !repo.trim() || !reference || reference.startsWith('fetched/')}
            onClick={() => void request('fetch')}><ArrowDownToLine size={15} aria-hidden />{busy === 'fetch' ? 'Fetching…' : 'Fetch origin'}</button>
        </div>
        <div className="git-source-footer">
          <span>Inspection reads committed files only.</span>
          <button className="btn btn--primary" disabled={!ready}>{busy === 'inspect' ? 'Inspecting…' : 'Inspect'}<ArrowRight size={15} aria-hidden /></button>
        </div>
      </form>
    </div> : result && <>
      <div className="deploy-panel">
        <div className="recovery-bar">
          <span className="recovery-symbol"><GitBranch size={20} aria-hidden /></span>
          <div className="recovery-title"><h3>{path}</h3><p>{repo}</p></div>
          <div className="deploy-actions">
            <button className="btn" disabled={!!busy} onClick={reset}>Change source</button>
            {showGitHub && <a className="btn" href={link} target="_blank" rel="noreferrer">Open GitHub<ExternalLink size={14} aria-hidden /></a>}
            <button className="btn btn--primary" disabled={!!busy} onClick={() => setDrawer(true)}>Restore a copy<ArrowRight size={15} aria-hidden /></button>
          </div>
        </div>
        <div className="recovery-facts">
          <div><span>Selected commit</span><code title={result.commit}><GitCommitHorizontal size={16} aria-hidden />{result.commit?.slice(0, 12) ?? 'UNKNOWN'}</code></div>
          <div><span>Checkout branch</span> <strong>{result.branch ?? 'UNKNOWN'}</strong></div>
          <div><span>GitHub repository</span><strong>{result.remote?.replace('https://github.com/', '') ?? 'UNKNOWN'}</strong></div>
          <div data-testid="git-xml-safety"><span>XML files · {result.xml?.files.length ?? 'UNKNOWN'}</span>
            <strong>{result.xml?.files.length ? 'XML syntax checked' : 'No XML files'}</strong></div>
        </div>
      </div>
      <section className="deploy-panel git-compare" aria-label="Compare files">
        <div className="recovery-bar">
          <GitCompare size={18} aria-hidden /><h3>Compare</h3>
          <select aria-label="Compare with" disabled={!!busy} value={compareRef ? 'ref' : 'work'}
            onChange={(e) => { setCompareRef(e.target.value === 'ref'); setResult({ ...result, diff: undefined }); }}>
            <option value="work">Working files</option><option value="ref">Another commit</option>
          </select>
          {compareRef && <input aria-label="Git diff base" value={base} disabled={!!busy} placeholder="Base commit or ref"
            onChange={(e) => { setBase(e.target.value); setResult({ ...result, diff: undefined }); }} />}
          <button className="btn" disabled={!!busy || (compareRef && !base.trim())} onClick={() => void request('diff')}>{busy === 'diff' ? 'Comparing…' : 'Show diff'}</button>
        </div>
        {result.diff === undefined ? <p className="git-hint">{compareRef ? 'Compare a base revision with the selected commit.' : 'Compare the selected commit with its tracked working files. Local edits are excluded from restore.'}</p> :
          <>
            <div className="git-direction">{result.worktree ? 'Selected commit' : result.base?.slice(0, 12) ?? 'UNKNOWN'}<ArrowRight size={14} aria-hidden />
              {result.worktree ? 'Tracked working files' : 'Selected commit'}</div>
            <Changes key={result.commit + (result.base ?? '')} result={result} />
          </>}
      </section>
    </>}
    {!drawer && error && <p className="form__error" role="alert">{error}</p>}
    {drawer && result && <SettingsEditDrawer open onClose={close} eyebrow="Git recovery" title="Restore a copy"
      description="Only committed files will be restored. The active project stays unchanged."
      footer={<div className="portal__actions">
        <button className="btn btn--flat" disabled={!!busy} onClick={close}>Cancel</button>
        <button className="btn btn--primary" disabled={!destination.trim() || !!busy} onClick={() => void request('restore')}>
          {busy ? 'Working…' : preview ? 'Restore inactive copy' : 'Preview Git restore'}</button>
      </div>}>
      <div className="settings__edit-form deploy-form">
        <div className="deploy-context"><strong>{path}</strong> <code>{result.commit?.slice(0, 12) ?? 'UNKNOWN'}</code></div>
        <label className="form__row">New project ID
          <input aria-label="Git restore destination" disabled={!!busy} value={destination} placeholder="Line_recovered"
            onChange={(e) => { setDestination(e.target.value); setPreview(undefined); setError(''); }} />
        </label>
        {preview && <div className="git-review">
          <h3>Restore plan</h3>
          {preview.projects?.map((item) => <div key={item.source}><strong>{item.source} → {item.destination}</strong>
            <p>{item.files} files</p>{!!item.stopped.length && <p>RUN disabled for {item.stopped.join(', ')}</p>}</div>)}
          <p>Assignments will be cleared. No device will be started.</p>
        </div>}
        {error && <p className="form__error" role="alert">{error}</p>}
      </div>
    </SettingsEditDrawer>}
  </section>;
}
