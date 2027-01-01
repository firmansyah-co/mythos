import { useEffect, useState } from 'react';
import { CloudDownload, CloudUpload, ExternalLink, GitBranch, GitPullRequest, Link2, LogOut, RefreshCw, Unlink } from 'lucide-react';
import { api, refusalText } from '../../api/client';
import type { Auth, Receipt, Status, Task } from './types';

export function GitHubPanel({ status, auth, onAuth, start, finish, compare }: {
  status: Status; auth?: Auth; onAuth: (auth: Auth) => void; start: (task: Task) => void;
  finish: (result: Receipt) => void; compare: () => void;
}) {
  const [clientId, setClientId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const binding = status.binding;
  const signedIn = auth?.state === 'signed_in';

  useEffect(() => {
    if (auth?.state !== 'pending' || busy || error) return;
    let live = true;
    const timeout = window.setTimeout(() => {
      void api.vcs<Auth>({ action: 'auth', command: 'poll' }).then((value) => {
        if (!live) return;
        onAuth(value);
        if (value.state === 'signed_out') setError('The authorization expired. Start again.');
      }).catch((e) => { if (live) setError(refusalText(e)); });
    }, Math.max(5, auth.interval) * 1000);
    return () => { live = false; window.clearTimeout(timeout); };
  }, [auth, busy, error, onAuth]);

  async function perform(command: 'login' | 'logout' | 'fetch' | 'status') {
    setBusy(true);
    setError('');
    try {
      if (command === 'fetch') {
        await api.vcs({ action: 'fetch', project: status.project });
        finish({ message: 'Fetched the latest GitHub branch. Your saved files are unchanged.' });
      } else {
        const value = await api.vcs<Auth>({ action: 'auth', command, ...(command === 'login' && clientId && { client_id: clientId.trim() }) });
        onAuth(value);
        setClientId('');
      }
    } catch (cause) { setError(refusalText(cause)); }
    finally { setBusy(false); }
  }
  return <div className="vcs-stack">
    <section className="deploy-panel">
      <div className="recovery-bar">
        <div className="recovery-title"><h3>GitHub account</h3>
          <p>{signedIn ? 'Signed in as ' + auth.login : 'Authorize this session on the connected engineering host.'}</p></div>
        {signedIn && <button className="btn" disabled={busy} onClick={() => void perform('logout')}><LogOut size={14} aria-hidden />Sign out of GitHub</button>}
      </div>
      {auth?.state === 'signed_out' && <div className="deploy-row">
        {!auth.configured && <label className="form__row deploy-copy">GitHub App client ID
          <input aria-label="GitHub App client ID" disabled={busy} autoComplete="off" value={clientId} onChange={(e) => setClientId(e.target.value)} />
          <small>Use a public client ID with device flow enabled. Never enter a token or client secret.</small>
        </label>}
        <button className="btn btn--primary" disabled={busy || (!auth.configured && !clientId.trim())}
          onClick={() => void perform('login')}>Sign in to GitHub <ExternalLink size={14} aria-hidden /></button>
      </div>}
      {auth?.state === 'pending' && <div className="deploy-row">
        <div className="deploy-copy"><strong>Enter this code on GitHub</strong>
          <code className="vcs-device-code">{auth.user_code}</code>
          <p>Approve only your own request. Waiting for authorization…</p>
        </div>
        <button className="btn btn--flat" disabled={busy} onClick={() => void perform('logout')}>Cancel login</button>
        <a className="btn btn--primary" href="https://github.com/login/device" target="_blank" rel="noreferrer">Open GitHub <ExternalLink size={14} aria-hidden /></a>
      </div>}
      {(!auth || error) && <div className="deploy-row">
        {error && <p role="alert" className="form__error">{error}</p>}
        <button className="btn" disabled={busy} onClick={() => void perform('status')}>Check login</button>
      </div>}
    </section>
    {binding ? <section className="deploy-panel">
      <div className="recovery-bar">
        <div className="recovery-title"><h3>{binding.repository}</h3><p>{binding.visibility} · {binding.branch}</p></div>
        <button className="btn btn--flat" disabled={busy} onClick={() => start({ kind: 'unlink' })}><Unlink size={14} aria-hidden />Unlink</button>
      </div>
      <div className="deploy-row">
        <div className="deploy-copy"><strong>Remote at last fetch</strong><p>{binding.remote_head?.slice(0, 12) ?? 'No remote commit recorded'}</p></div>
        <div className="deploy-copy"><strong>Last verified sync</strong><p>{binding.last_sync?.slice(0, 12) ?? 'No sync recorded'}</p></div>
        {binding.remote_head && <button className="btn" disabled={busy} onClick={compare}>Compare upstream</button>}
      </div>
      <div className="deploy-row">
        <button className="btn" disabled={busy || !signedIn} onClick={() => void perform('fetch')}><RefreshCw size={14} aria-hidden />Fetch</button>
        <button className="btn" disabled={busy || !signedIn} onClick={() => start({ kind: 'pull' })}><CloudDownload size={14} aria-hidden />Pull as copy</button>
        <button className="btn" disabled={busy || !signedIn || !status.head} onClick={() => start({ kind: 'request' })}><GitPullRequest size={14} aria-hidden />Pull request</button>
        <button className="btn btn--primary" disabled={busy || !signedIn || !status.head} onClick={() => start({ kind: 'push' })}><CloudUpload size={14} aria-hidden />Push</button>
      </div>
    </section> : <section className="deploy-panel">
      <div className="recovery-bar"><GitBranch size={19} aria-hidden />
        <div className="recovery-title"><h3>Connect a repository</h3>
          <p>{!signedIn ? 'Sign in to publish or link an existing repository.' : !status.head ? 'Commit locally before publishing a new repository.' : 'Publish a private or public repository, or select an existing one.'}</p></div>
      </div>
      <div className="deploy-row">
        <button className="btn" disabled={busy || !signedIn} onClick={() => start({ kind: 'link' })}><Link2 size={15} aria-hidden />Link existing</button>
        <button className="btn btn--primary" disabled={busy || !signedIn || !status.head} onClick={() => start({ kind: 'publish' })}>
          <CloudUpload size={15} aria-hidden />Publish to GitHub</button>
      </div>
    </section>}
  </div>;
}
