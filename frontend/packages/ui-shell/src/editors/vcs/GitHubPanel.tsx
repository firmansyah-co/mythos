import { useEffect, useState } from 'react';
import { CloudDownload, CloudUpload, Copy, ExternalLink, GitBranch, GitPullRequest, Link2, LogOut, RefreshCw, Settings2, UserRound, Unlink } from 'lucide-react';
import { api, refusalText } from '../../api/client';
import type { Auth, Receipt, Status, Task } from './types';

const deviceUrl = 'https://github.com/login/device';
const installUrl = 'https://github.com/apps/firmansyahco-mythos/installations/new';
const profileKey = 'mythos.github.profile';

function profileId(): string {
  const previous = localStorage.getItem(profileKey);
  if (previous && /^[0-9a-f]{64}$/.test(previous)) return previous;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  localStorage.setItem(profileKey, id);
  return id;
}

function loginUrl(auth: Extract<Auth, { state: 'pending' }>): string | undefined {
  if (auth.flow !== 'browser') return deviceUrl;
  try {
    const url = new URL(auth.authorization_uri);
    if (url.origin !== 'https://github.com' || url.pathname !== '/login/oauth/authorize' ||
        url.username || url.password || url.hash || url.searchParams.get('code_challenge_method') !== 'S256' ||
        !['client_id', 'state', 'code_challenge', 'redirect_uri'].every((key) => url.searchParams.get(key))) return;
    return url.href;
  } catch { return; }
}

const native = () => '__TAURI_INTERNALS__' in window;

export function GitHubPanel({ status, auth, onAuth, start, finish, compare }: {
  status: Status; auth?: Auth; onAuth: (auth: Auth) => void; start: (task: Task) => void;
  finish: (result: Receipt) => void; compare: () => void;
}) {
  const [clientId, setClientId] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [remember, setRemember] = useState(false);
  const [copied, setCopied] = useState(false);
  const [device, setDevice] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const binding = status.binding;
  const signedIn = auth?.state === 'signed_in';
  const pending = auth?.state === 'pending' ? auth : undefined;
  const url = pending && loginUrl(pending);

  useEffect(() => {
    if (auth?.state !== 'pending' || busy || error) return;
    let live = true;
    const timeout = window.setTimeout(() => {
      void api.vcs<Auth>({ action: 'auth', command: 'poll' }).then((value) => {
        if (!live) return;
        onAuth(value);
        if (value.state === 'signed_out') setError('The authorization expired. Start again.');
      }).catch((e) => { if (live) setError(refusalText(e)); });
    }, Math.max(auth.flow === 'browser' ? 2 : 5, auth.interval) * 1000);
    return () => { live = false; window.clearTimeout(timeout); };
  }, [auth, busy, error, onAuth]);

  async function perform(command: 'login' | 'logout' | 'fetch' | 'status') {
    setBusy(true);
    setError('');
    setCopied(false);
    let popup: Window | null = null;
    try {
      if (command === 'fetch') {
        await api.vcs({ action: 'fetch', project: status.project });
        finish({ message: 'Fetched the latest GitHub branch. Your saved files are unchanged.' });
        return;
      }
      const login = command === 'login';
      const custom = auth?.state === 'signed_out' && !auth.configured && advanced && clientId.trim();
      const store = (remember && login) || (command === 'logout' && auth?.state === 'signed_out');
      const profile = store ? profileId() : undefined;
      if (login && !native()) {
        // Reserve a window during the trusted click. Browsers may block a
        // popup after the asynchronous request, so also keep a manual link.
        popup = window.open('about:blank', '_blank', 'popup,width=680,height=720');
        if (popup) {
          popup.opener = null;
          popup.document.title = 'MythOS · GitHub';
          popup.document.body.textContent = 'Connecting to GitHub…';
        }
      }
      const value = await api.vcs<Auth>({
        action: 'auth', command,
        ...(login && custom && { client_id: custom }),
        ...(login && device && { flow: 'device' }),
        ...(store && { remember: true, profile }),
      });
      onAuth(value);
      setClientId('');
      if (login && value.state === 'pending') {
        const target = loginUrl(value);
        if (!target) throw new Error('The host returned an invalid GitHub sign-in URL.');
        if (native()) window.location.assign(target);
        else if (popup && !popup.closed) {
          popup.location.replace(target);
          popup = null;
        }
      }
    } catch (cause) { setError(refusalText(cause)); }
    finally { popup?.close(); setBusy(false); }
  }

  return <div className="vcs-stack">
    <section className="deploy-panel">
      <div className="recovery-bar">
        {signedIn && auth.avatar && Number.isSafeInteger(auth.avatar) ?
          <img className="vcs-account" width="36" height="36" alt="" referrerPolicy="no-referrer"
            src={'https://avatars.githubusercontent.com/u/' + auth.avatar + '?s=80'} /> :
          <UserRound size={20} aria-hidden />}
        <div className="recovery-title">
          <h3>{signedIn ? '@' + auth.login : 'GitHub account'}</h3>
          <p>{signedIn ? (auth.remembered ? 'Signed in · Saved in the host credential store' : 'Signed in for this session')
            : pending ? 'Waiting for approval on GitHub…' : 'Connect your account to publish and sync this project.'}</p>
        </div>
        {signedIn && auth.installation_uri === installUrl &&
          <a className="btn btn--flat" href={installUrl} target={native() ? '_self' : '_blank'} rel="noreferrer">
            Repository access <ExternalLink size={14} aria-hidden />
          </a>}
        {signedIn && <button className="btn" disabled={busy} onClick={() => void perform('logout')}><LogOut size={14} aria-hidden />Sign out of GitHub</button>}
        {auth?.state === 'signed_out' && <button className="btn btn--primary" disabled={busy}
          onClick={() => void perform('login')}>{busy ? 'Connecting…' : 'Sign in to GitHub'} <ExternalLink size={14} aria-hidden /></button>}
      </div>
      {auth?.state === 'signed_out' && <>
        <div className="deploy-row">
          <label className="vcs-remember"><input type="checkbox" checked={remember}
            disabled={busy} onChange={(e) => setRemember(e.target.checked)} />Remember this login on the host</label>
          <button className="btn btn--flat" aria-expanded={advanced} disabled={busy}
            onClick={() => setAdvanced(!advanced)}><Settings2 size={15} aria-hidden />Advanced</button>
        </div>
        {advanced && <div className="deploy-row">
          {!auth.configured && <label className="form__row deploy-copy">Custom GitHub App client ID
            <input aria-label="GitHub App client ID" placeholder="Use the official MythOS app" disabled={busy} autoComplete="off"
              value={clientId} onChange={(e) => setClientId(e.target.value)} />
            <small>Optional public ID for device flow. Never enter a token or client secret.</small>
          </label>}
          {auth.browser && <label className="vcs-remember"><input type="checkbox" checked={device}
            disabled={busy} onChange={(e) => setDevice(e.target.checked)} />Use a device code</label>}
          <small>Remembered logins use the host OS credential store for up to eight hours.</small>
          <button className="btn" disabled={busy} onClick={() => void perform('logout')}>Forget saved login</button>
        </div>}
      </>}
      {pending && <div className="deploy-row">
        {pending.flow === 'browser' ? <p className="deploy-copy">Approve the request in your browser, then return here.</p> :
          <div className="deploy-copy"><strong>Enter this code on GitHub</strong>
            <div className="deploy-line">
              <code className="vcs-device-code">{pending.user_code}</code>
              <button type="button" className="btn btn--flat" onClick={async () => {
                try { await navigator.clipboard.writeText(pending.user_code); setCopied(true); }
                catch { setCopied(false); }
              }}><Copy size={14} aria-hidden />{copied ? 'Copied' : 'Copy code'}</button>
            </div>
            <p>Approve only your own request.</p>
          </div>}
        <button className="btn btn--flat" disabled={busy} onClick={() => void perform('logout')}>Cancel login</button>
        {url && <a className="btn btn--primary" href={url} target={native() ? '_self' : '_blank'} rel="noreferrer">Open GitHub <ExternalLink size={14} aria-hidden /></a>}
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
