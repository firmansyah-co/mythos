import { useState } from 'react';
import { GitBranch } from 'lucide-react';
import { api } from '../../api/client';
import { describeError } from './format';

type GitResult = {
  commit: string; branch?: string; reference: string; remote?: string; github_url?: string;
  diff?: string; truncated?: boolean; worktree?: boolean; base?: string; fetched?: boolean;
  xml?: { safe: boolean; files: string[] };
  restored?: boolean; revision?: string; destination?: string;
  projects?: { source: string; destination: string; files: number; stopped: string[] }[];
};

function highlightedDiff(diff: string) {
  let oldLine = 0;
  let newLine = 0;
  return diff.split('\n').map((line, index) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
    }
    if (line.startsWith('diff --git ')) oldLine = newLine = 0;
    const body = (oldLine || newLine) && /^[ +-]/.test(line);
    const tone = !body ? 'meta' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : 'context';
    const before = body && tone !== 'add' ? oldLine++ : '';
    const after = body && tone !== 'remove' ? newLine++ : '';
    // Only React text children. Neither XML nor Git paths are markup.
    return <span key={index} className={`git-diff__${tone}`}>
      <i aria-hidden>{before}</i><i aria-hidden>{after}</i>{line}{'\n'}
    </span>;
  });
}

type Operation = 'inspect' | 'diff' | 'fetch' | 'restore';

export function GitRecovery({ project, refresh }: { project: string; refresh: () => void }) {
  const [repo, setRepo] = useState('');
  const [path, setPath] = useState(project);
  const [reference, setReference] = useState('HEAD');
  const [base, setBase] = useState('');
  const [destination, setDestination] = useState('');
  const [result, setResult] = useState<GitResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reviewed = result?.restored === false && !!result.revision;
  const ready = !!repo.trim() && !!path.trim() && !busy;

  function edit(set: (value: string) => void, value: string) {
    set(value);
    setResult(undefined);
    setError('');
  }

  async function request(action: Operation) {
    setBusy(true);
    setError('');
    try {
      const source = { repo, reference: reference || 'HEAD' };
      const value = await api.recoveryGit<GitResult>(action === 'fetch'
        ? { action, ...source, remote: 'origin' }
        : { action, ...source, project: path,
          ...(action === 'diff' && { base: base || undefined }),
          ...(action === 'restore' && { destination: destination.trim(), confirm: reviewed, revision: reviewed ? result.revision : undefined }),
        });
      if (action === 'fetch') setReference(value.reference);
      if (value.restored) refresh();
      setResult(value);
    } catch (cause) {
      setResult(undefined);
      setError(describeError(cause));
    } finally { setBusy(false); }
  }

  const link = result?.github_url;
  const showGitHub = link && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/[a-f0-9]{40}$/.test(link)
    && link.endsWith('/' + result.commit);
  return <section className="deploy-panel" aria-label="Git recovery" data-testid="git-recovery">
    <header><h3><GitBranch size={16} aria-hidden /> Git / GitHub recovery</h3>
      <span className="muted">Restore from a trusted checkout on this host</span></header>
    <div className="deploy-row git-source">
      <label>Repository path<input aria-label="Git repository path" value={repo} disabled={busy} placeholder="/engineering/line" onChange={(e) => edit(setRepo, e.target.value)} /></label>
      <label>Project path<input aria-label="Git project path" value={path} disabled={busy} onChange={(e) => edit(setPath, e.target.value)} /></label>
      <label>Commit or ref<input aria-label="Git reference" value={reference} disabled={busy} onChange={(e) => edit(setReference, e.target.value)} /></label>
      <label>Diff base · optional<input aria-label="Git diff base" value={base} disabled={busy} placeholder="Compare against working files" onChange={(e) => edit(setBase, e.target.value)} /></label>
    </div>
    <div className="deploy-row">
      <div className="deploy-copy"><p>Fetch copies one GitHub ref to this host. Restore uses committed files only.</p></div>
      <div className="deploy-actions">
        <button className="btn" disabled={!ready} onClick={() => void request('inspect')}>Inspect</button>
        <button className="btn" disabled={!ready} onClick={() => void request('diff')}>Show diff</button>
        <button className="btn" disabled={busy || !repo || !reference || reference.startsWith('fetched/')} onClick={() => void request('fetch')}>Fetch origin</button>
      </div>
    </div>
    {busy && <p className="deploy-extra" role="status">Reading Git data…</p>}
    {!busy && result && <div className="deploy-extra">
      <div className="deploy-meta"><strong title={result.commit}>Commit {result.commit?.slice(0, 12) ?? 'UNKNOWN'}</strong>
        <span>Checkout branch {result.branch ?? 'UNKNOWN'}</span><span>GitHub {result.remote ?? 'UNKNOWN'}</span>
        {showGitHub && <a href={link} target="_blank" rel="noreferrer">Open GitHub</a>}
      </div>
      {result.fetched && <p role="status">Fetched {result.reference}. Inspect this commit to preview recovery.</p>}
      {result.xml && <div className="deploy-meta" data-testid="git-xml-safety">
        <span>XML files {result.xml.files.length}</span>
        <strong>{result.xml.safe ? result.xml.files.length ? 'XML syntax checked' : 'No XML files' : 'XML rejected'}</strong>
      </div>}
      {result.diff !== undefined && <>
        <div className="deploy-meta">{result.worktree ? 'Selected commit → tracked working files' : `Base ${result.base?.slice(0, 12) ?? 'UNKNOWN'} → selected commit`}</div>
        <pre className="git-diff" aria-label="Git diff" tabIndex={0}><code>{result.diff ? highlightedDiff(result.diff) : 'No recorded differences.'}</code></pre>
        {result.truncated && <p role="alert">Partial diff. Inspect the remaining changes in Git.</p>}
      </>}
      {reviewed && <div className="git-review" aria-label="Git restore preview">
        {result.projects?.map((item) => <p key={item.source}><strong>{item.source} → {item.destination}</strong> · {item.files} files
          {!!item.stopped.length && <> · RUN disabled for {item.stopped.join(', ')}</>}</p>)}
        <p>Assignments will be cleared. Confirm the source and commit before restoring.</p>
      </div>}
      {result.restored ? <p role="status">Restored {result.destination} as an inactive copy. The active project is unchanged.</p>
        : result.xml?.safe && <div className="deploy-line git-destination">
          <input aria-label="Git restore destination" value={destination} placeholder="New project ID" onChange={(e) => {
            setDestination(e.target.value);
            if (reviewed) setResult({ ...result, revision: undefined, projects: undefined });
          }} />
          <button className="btn btn--primary" disabled={!destination.trim() || !ready} onClick={() => void request('restore')}>
            {reviewed ? 'Restore inactive copy' : 'Preview Git restore'}
          </button>
        </div>}
    </div>}
    {error && <p className="form__error" role="alert">{error}</p>}
  </section>;
}
