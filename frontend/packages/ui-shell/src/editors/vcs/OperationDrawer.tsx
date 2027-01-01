import { useEffect, useState } from 'react';
import { ArrowRight, GitBranch, LockKeyhole, Globe2, AlertTriangle } from 'lucide-react';
import { api, refusalText } from '../../api/client';
import { SettingsEditDrawer } from '../../shell/settings/SettingsEditDrawer';
import type { Receipt, Repository, Review, Status, Task, Visibility } from './types';

const actions = {
  publish: ['Publish to GitHub', 'Create repository and push'],
  link: ['Link existing repository', 'Link repository'],
  unlink: ['Unlink GitHub repository', 'Unlink repository'],
  push: ['Push commits', 'Push to GitHub'],
  request: ['Open a pull request', 'Push branch and open PR'],
  pull: ['Pull as an inactive copy', 'Pull and restore copy'],
  restore: ['Restore a version', 'Restore inactive copy'],
} as const;

export function OperationDrawer({ task, status, login, finish, refresh }: {
  task: Task; status: Status; login?: string; finish: (result?: Receipt) => void; refresh: () => void;
}) {
  const [owner, setOwner] = useState(login ?? '');
  const [name, setName] = useState(task.kind === 'publish' ? status.project : '');
  const [branch, setBranch] = useState(task.kind === 'request' ? 'review/' + status.head?.slice(0, 8) : 'main');
  const [title, setTitle] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('private');
  const [destination, setDestination] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [repos, setRepos] = useState<Repository[]>([]);
  const [more, setMore] = useState(false);
  const [page, setPage] = useState(1);
  const [listError, setListError] = useState('');
  const { kind, reference } = task;
  const created = kind === 'publish' && !!status.binding;
  const [heading, submitLabel] = actions[kind];
  const isSource = kind === 'link' || kind === 'publish';
  const restores = kind === 'restore' || kind === 'pull';
  const sending = kind === 'push' || kind === 'publish' || kind === 'request';
  const target = review?.binding ?? status.binding;
  const isPublic = sending && target?.visibility === 'public';
  const valid = (!isSource || (!!owner.trim() && !!name.trim() && !!branch.trim()))
    && (kind !== 'request' || (!!title.trim() && !!branch.trim()))
    && (!restores || !!destination.trim()) && (!review || !isPublic || confirmation === target?.repository);

  useEffect(() => {
    if (kind !== 'link') return;
    let live = true;
    void api.vcs<{ repositories: Repository[]; more: boolean }>({ action: 'repositories', page })
      .then((value) => {
        if (!live) return;
        setRepos((items) => page === 1 ? value.repositories : items.concat(value.repositories));
        setMore(value.more);
      }).catch(() => { if (live) setListError('The repository list is unavailable. Enter its owner and name below.'); });
    return () => { live = false; };
  }, [kind, page]);

  function reset() {
    setReview(undefined);
    setConfirmation('');
    setError('');
  }

  async function submit() {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      const data = await api.vcs<Review & { url?: string }>({
        action: kind, project: status.project, confirm: review?.revision,
        ...(isSource && { repository: owner.trim() + '/' + name.trim(), branch: branch.trim() }),
        ...(kind === 'publish' && { visibility }),
        ...(kind === 'request' && { title: title.trim(), branch: branch.trim() }),
        ...(restores && { destination: destination.trim() }),
        ...(kind === 'restore' && { reference }),
        ...(isPublic && review && { confirm_public: confirmation }),
      });
      if (!review) {
        if (!data.revision || (sending && !data.binding)) throw new Error('The server did not return a complete review.');
        setReview(data);
        return;
      }
      const message = {
        publish: 'Published the reviewed commits to GitHub.',
        link: 'Repository linked. Your saved files are unchanged.',
        unlink: 'Repository unlinked. Both histories are preserved.',
        push: 'GitHub confirmed the selected commit.',
        request: 'Pull request opened.',
        pull: 'Pulled ' + destination + ' as an inactive copy. The original files are unchanged.',
        restore: 'Restored ' + destination + ' as an inactive copy.',
      }[kind];
      finish({ message, url: data.url });
    } catch (cause) {
      reset();
      setError(refusalText(cause));
      // A GitHub create may have succeeded even when its first push failed.
      if (kind === 'publish' && review) refresh();
    } finally { setBusy(false); }
  }

  const close = () => { if (!busy) finish(); };
  return <SettingsEditDrawer open onClose={close} eyebrow="Version Control" title={heading}
    testId="vcs-operation" description={restores ? 'No device will start. The active project stays unchanged.' : status.project}
    footer={<div className="portal__actions">
      <button className="btn btn--flat" disabled={busy} onClick={close}>{created ? 'Close' : 'Cancel'}</button>
      {review && <button className="btn" disabled={busy} onClick={reset}>Edit</button>}
      {!created && <button className={kind === 'unlink' ? 'btn deploy-danger' : 'btn btn--primary'} disabled={!valid || busy}
        onClick={() => void submit()}>{busy ? 'Working…' : review ? submitLabel : 'Review'}</button>}
    </div>}>
    <div className="settings__edit-form deploy-form vcs-form">
      {created && <p>The repository is linked. Close this drawer and use Push to retry the reviewed commits.</p>}
      {!created && !review && <>
        {kind === 'link' && <>
          {!!repos.length && <label className="form__row">Your repositories
            <select aria-label="Your repositories" disabled={busy} defaultValue="" onChange={(e) => {
              const repo = repos.find((v) => v.repository === e.target.value);
              if (!repo) return;
              const parts = repo.repository.split('/');
              setOwner(parts[0] ?? ''); setName(parts[1] ?? ''); setBranch(repo.branch);
            }}>
              <option value="">Choose or enter manually</option>
              {repos.map((v) => <option key={v.repository} value={v.repository}>{v.repository} · {v.visibility}</option>)}
            </select>
          </label>}
          {more && <button className="btn" disabled={busy} onClick={() => setPage((p) => p + 1)}>Load more repositories</button>}
          {listError && <p className="muted">{listError}</p>}
        </>}
        {isSource && <>
          <label className="form__row">Account or organization
            <input aria-label="Repository owner" disabled={busy} value={owner} onChange={(e) => setOwner(e.target.value)} />
          </label>
          <label className="form__row">Repository name
            <input aria-label="Repository name" disabled={busy} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
        </>}
        {(isSource || kind === 'request') && <label className="form__row">{kind === 'request' ? 'New work branch' : 'Branch'}
          <input aria-label="GitHub branch" disabled={busy} value={branch} onChange={(e) => setBranch(e.target.value)} />
        </label>}
        {kind === 'request' && <label className="form__row">Pull request title
          <input aria-label="Pull request title" value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
        </label>}
        {kind === 'publish' && <fieldset className="vcs-options" disabled={busy}>
          <legend>Visibility</legend>
          {(['private', 'public'] as const).map((v) => <label key={v}>
            <input type="radio" name="visibility" checked={visibility === v} onChange={() => setVisibility(v)} />
            {v === 'private' ? <LockKeyhole size={16} aria-hidden /> : <Globe2 size={16} aria-hidden />}
            <span><strong>{v === 'private' ? 'Private' : 'Public'}</strong>
              <small>{v === 'private' ? 'Only people with access can view this repository.' : 'Anyone can read and copy published files and history.'}</small></span>
          </label>)}
        </fieldset>}
        {kind === 'unlink' && <p>Disconnect this project from GitHub. Your local history and the remote repository will be kept.</p>}
        {restores && <label className="form__row">New project ID
          <input aria-label="Restore destination" value={destination} disabled={busy} onChange={(e) => setDestination(e.target.value)} />
        </label>}
      </>}
      {target && <div className="deploy-context"><strong>{target.repository}</strong>
        <div className="deploy-line"><GitBranch size={14} aria-hidden />{target.branch} · {target.visibility}</div></div>}
      {kind === 'pull' && <p className="muted">Pull advances local Git history. The current project's files stay in place and may then differ from the new revision.</p>}
      {reference && !review && <div className="deploy-context">Revision <code>{reference}</code></div>}
      {review && <div className="vcs-plan">
        {review.login && <p>Signed in as <strong>{review.login}</strong></p>}
        {(review.commit || review.head) && <p>Commit <code>{review.commit ?? review.head}</code></p>}
        {kind === 'request' && <p>{title} · {branch} → {target?.branch}</p>}
        {review.projects?.map((v) => <div className="deploy-context" key={v.source}>
          <strong>{v.source} <ArrowRight size={13} aria-hidden /> {v.destination}</strong>
          <p>{v.files} files</p>{!!v.stopped.length && <p>RUN disabled for {v.stopped.join(', ')}</p>}
        </div>)}
        {review.outgoing && <details open><summary>{review.outgoing.length} outgoing commits</summary>
          {review.outgoing.map((id) => <code key={id}>{id}</code>)}</details>}
        {review.paths && <details open><summary>{review.paths.length} files at this revision</summary>
          {review.paths.map((path) => <code key={path}>{path}</code>)}</details>}
        {!!review.historical_paths?.length && <details open><summary>Also included in earlier commits</summary>
          {review.historical_paths.map((path) => <code key={path}>{path}</code>)}</details>}
        {isPublic && <><p className="vcs-warning"><AlertTriangle size={16} aria-hidden /> Anyone can download this history, including files deleted in later commits. Check every outgoing version for secrets.</p>
          <label className="form__row">Type {target?.repository} to confirm public sharing
            <input aria-label="Confirm public repository" disabled={busy} autoComplete="off" value={confirmation} onChange={(e) => setConfirmation(e.target.value)} />
          </label>
        </>}
      </div>}
      {error && <p className="form__error" role="alert">{error}</p>}
    </div>
  </SettingsEditDrawer>;
}
