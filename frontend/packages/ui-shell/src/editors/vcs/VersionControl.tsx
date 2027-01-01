import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronRight, GitBranch, GitCommitHorizontal, History, RefreshCw, RotateCcw } from 'lucide-react';
import { addressOf, api, refusalText } from '../../api/client';
import { useWorkbench } from '../../data/workbench';
import { useSession } from '../../data/session';
import { isDirty, useIoConfig } from '../../data/ioConfig';
import { useModuleUi } from '../../modules/registry';
import { Changes, type Patch } from './Changes';
import { FileHistory } from './FileHistory';
import { GitHubPanel } from './GitHubPanel';
import { OperationDrawer } from './OperationDrawer';
import type { Auth, Commit, Receipt, Status, Task } from './types';
import './vcs.css';

type Tab = 'Changes' | 'Files' | 'History' | 'GitHub';
const short = (id: string) => id.slice(0, 10);

export function Workspace({ project, path }: { project: string; path?: string }) {
  const [tab, setTab] = useState<Tab>(path ? 'Files' : 'Changes');
  const [file, setFile] = useState(path);
  const [status, setStatus] = useState<Status>();
  const [auth, setAuth] = useState<Auth>();
  const [history, setHistory] = useState<Commit[]>([]);
  const [message, setMessage] = useState('');
  const [task, setTask] = useState<Task>();
  const [selected, setSelected] = useState('');
  const [base, setBase] = useState('');
  const [patch, setPatch] = useState<Patch>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<Receipt>();
  const [reload, setReload] = useState(0);
  const dirtyIo = useIoConfig(isDirty);
  const dirtyModule = useModuleUi((s) => Object.keys(s.unsaved).length > 0);
  const dirty = dirtyIo || dirtyModule;
  const refresh = () => { setSelected(''); setBase(''); setPatch(undefined); setReload((v) => v + 1); };
  const finish = (result?: Receipt) => {
    setTask(undefined);
    if (result) { setReceipt(result); refresh(); }
  };
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    void api.vcs<Status>({ action: 'status', project }).then(async (next) => {
      if (!live) return;
      setStatus(next);
      window.dispatchEvent(new Event('mythos-project-write'));
      if (!next.enabled) return;
      const entries = await api.vcs<{ commits: Commit[] }>({ action: 'log', project });
      if (live) setHistory(entries.commits);
    }).catch((e) => {
      if (live) { setError(refusalText(e)); setStatus(undefined); }
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [project, reload]);

  useEffect(() => {
    let live = true;
    if (tab === 'GitHub') {
      void api.vcs<Auth>({ action: 'auth', command: 'status' }).then((value) => {
        if (live) setAuth(value);
      }).catch((e) => { if (live) setError(refusalText(e)); });
    }
    return () => { live = false; };
  }, [tab]);

  async function local(action: 'init' | 'commit' | 'diff', reference?: string, from?: string) {
    setError(''); setReceipt(undefined); setBusy(true); setPatch(undefined);
    try {
      if (action === 'diff') {
        const data = await api.vcs<Patch>({ action, project, reference, base: from });
        setSelected(reference ?? 'saved'); setPatch(data);
      } else {
        const data = await api.vcs<{ commit?: string }>({ action, project,
          ...(action === 'commit' && { message: message.trim(), revision: status?.revision }) });
        setReceipt({ message: data.commit ? 'Committed ' + short(data.commit) + ' locally.' : 'Version control enabled for ' + project + '.' });
        setMessage(''); refresh();
      }
    } catch (cause) { setError(refusalText(cause)); }
    finally { setBusy(false); }
  }
  const disabled = busy || loading;
  const current = history.find((c) => c.id === selected);
  const changeTab = (next: Tab) => {
    setTab(next); setSelected(''); setBase(''); setPatch(undefined); setError(''); setReceipt(undefined);
  };
  const compareUpstream = () => {
    changeTab('History');
    void local('diff', 'upstream', status?.head ? 'HEAD' : undefined);
  };
  return <div className="editor__scroll vcs-view" data-testid="version-control">
    <div className="deploy recovery">
      <header className="vcs-heading">
        <span className="recovery-symbol"><GitBranch size={21} aria-hidden /></span>
        <div className="deploy-copy"><h2>Version Control</h2>
          <p>{project}{status?.enabled && <> · {status.branch} · {status.head ? short(status.head) : 'No commits'}</>}</p></div>
        {status?.enabled && <span className="deploy-status">{status.binding?.repository ?? 'Local only'}</span>}
        <button className="btn" disabled={disabled} aria-label="Refresh version control" title="Refresh saved versions" onClick={refresh}><RefreshCw size={15} aria-hidden /></button>
      </header>
      {error && <p role="alert" className="form__error">{error}</p>}
      {receipt && <div role="status" className="deploy-feedback recovery-notice"><CheckCircle2 size={15} aria-hidden />
        {receipt.message}{receipt.url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(receipt.url) &&
          <a href={receipt.url} target="_blank" rel="noreferrer">Open on GitHub</a>}</div>}
      {loading && <p role="status" className="muted">Reading saved versions…</p>}
      {status && !status.enabled && !loading && <section className="deploy-panel vcs-start">
        <GitCommitHorizontal size={32} aria-hidden />
        <h3>Start a local history</h3>
        <p>Track saved programs, screens, configuration and device projects together. GitHub is optional.</p>
        <button className="btn btn--primary" disabled={disabled} onClick={() => void local('init')}>Enable version control</button>
      </section>}
      {status?.enabled && <>
        <div className="deploy-tabs" role="group" aria-label="Version control view">
          {(['Changes', 'Files', 'History', 'GitHub'] as const).map((label) =>
            <button key={label} disabled={disabled} aria-pressed={tab === label} onClick={() => changeTab(label)}>{label}</button>)}
        </div>
        {tab === 'Files' && <FileHistory key={status.revision} status={status} initial={file} />}
        {tab === 'Changes' && <>
          <section className="deploy-panel">
            <div className="recovery-bar">
              <div className="recovery-title"><h3>{status.changes.length ? 'Saved changes' : 'No saved changes'}</h3>
                <p>{status.changes.length} changed · {status.files} tracked files</p></div>
              {status.changes.length > 0 && <button className="btn" disabled={disabled} onClick={() => void local('diff')}>Review diff</button>}
              {!status.changes.length && status.head && <button className="btn" onClick={() => changeTab('GitHub')}>{status.binding ? 'Open GitHub' : 'Publish to GitHub'}<ChevronRight size={14} aria-hidden /></button>}
            </div>
            {status.changes.length > 0 && <div className="vcs-files" tabIndex={0} role="region" aria-label="Saved files">{status.changes.map((item) => <div key={item.path}>
              <span className={'vcs-' + item.kind}>{item.kind}</span><button className="vcs-path" title="Open file history" onClick={() => { setFile(item.path); changeTab('Files'); }}>{item.path}</button><small>{item.bytes} B</small>
            </div>)}</div>}
            {!!status.excluded.length && <details className="vcs-excluded"><summary>{status.excluded.length} files excluded</summary>{status.excluded.map((file) => <code key={file}>{file}</code>)}</details>}
            {dirty && <footer>Save your open edits and refresh before committing.</footer>}
            {!!status.changes.length && <form className="deploy-row vcs-commit" onSubmit={(e) => {
              e.preventDefault(); if (message.trim() && !dirty && !disabled) void local('commit');
            }}>
              <label>Commit message<input aria-label="Commit message" placeholder="Describe the saved changes" maxLength={512} disabled={disabled}
                value={message} onChange={(e) => setMessage(e.target.value)} /></label>
              <button className="btn btn--primary" disabled={!message.trim() || disabled || dirty}><GitCommitHorizontal size={16} aria-hidden />Commit locally</button>
            </form>}
          </section>
        </>}
        {tab === 'History' && <section className="deploy-panel">
          <div className="recovery-bar">
            <History size={17} aria-hidden /><div className="recovery-title"><h3>Commit history</h3>
              <p>Select a commit to compare it with its parent or a chosen revision.</p></div>
            {!!history.length && <select aria-label="Comparison base" value={base} disabled={disabled}
              onChange={(e) => { setBase(e.target.value); setPatch(undefined); setSelected(''); }}>
              <option value="">Previous commit</option>
              {history.map((v) => <option key={v.id} value={v.id}>{short(v.id)} · {v.message.slice(0, 25)}</option>)}
            </select>}
          </div>
          {!history.length && <p className="deploy-empty">No local commits yet.</p>}
          <div className="vcs-history">{history.map((v) => <button key={v.id} disabled={disabled} aria-pressed={v.id === selected}
            onClick={() => void local('diff', v.id, base || undefined)}>
            <GitCommitHorizontal size={17} aria-hidden /><span><strong>{v.message}</strong>
              <small>{v.author} · {new Date(v.timestamp * 1000).toLocaleString()}</small></span>
            <code>{short(v.id)}</code>
          </button>)}</div>
        </section>}
        {tab === 'GitHub' && <GitHubPanel status={status} auth={auth} onAuth={setAuth} start={setTask} finish={finish} compare={compareUpstream} />}
        {patch && <section className="deploy-panel">
          <div className="recovery-bar">
            <div className="recovery-title"><h3>{current?.message ?? (selected === 'upstream' ? 'Upstream changes' : 'Saved changes')}</h3>
              <p>{selected === 'saved' ? 'Local revision → saved files' : selected === 'upstream' ? 'GitHub revision at last fetch' : short(selected)}</p>
            </div>
            {selected !== 'saved' && <button className="btn" disabled={disabled}
              onClick={() => setTask({ kind: 'restore', reference: selected })}><RotateCcw size={14} aria-hidden />Restore a copy</button>}
          </div>
          <Changes result={patch} />
        </section>}
        {task && <OperationDrawer task={task} status={status} login={auth?.state === 'signed_in' ? auth.login : undefined}
          finish={finish} refresh={refresh} />}
      </>}
    </div>
  </div>;
}

export default function VersionControl({ path }: { path?: string }) {
  const project = useWorkbench((s) => s.project);
  const admin = useSession((s) => s.user?.role === 'admin');
  if (!admin || !project) return <p>Open a project with an administrator account.</p>;
  return <Workspace key={addressOf(project).id + ':' + (path ?? '')} path={path} project={addressOf(project).id} />;
}
