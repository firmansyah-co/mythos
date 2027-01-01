import { useEffect, useState } from 'react';
import type { FileBlame } from '@mythos/workbench-sdk';
import { api, refusalText } from '../../api/client';
import { Changes, type Patch } from './Changes';
import type { Commit, Status } from './types';

export function FileHistory({ status, initial }: { status: Status; initial?: string }) {
  const paths = Array.from(new Set([...(status.paths ?? []), ...status.changes.map((v) => v.path)])).sort();
  const [path, setPath] = useState(initial ?? paths[0] ?? '');
  const [commits, setCommits] = useState<Commit[]>([]);
  const [reference, setReference] = useState('');
  const [mode, setMode] = useState<'Diff' | 'Blame'>(initial?.endsWith('.st') && status.paths?.includes(initial) ? 'Blame' : 'Diff');
  const [patch, setPatch] = useState<Patch>();
  const [blame, setBlame] = useState<FileBlame>();
  const [error, setError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const { project } = status;
  const deleted = status.changes.some((v) => v.path === path && v.kind === 'deleted');

  useEffect(() => {
    let live = true;
    setCommits([]); setHistoryError('');
    if (path) void api.vcs<{ commits: Commit[] }>({ action: 'log', project, path })
      .then((data) => { if (live) setCommits(data.commits); })
      .catch((cause) => { if (live) setHistoryError(refusalText(cause)); });
    return () => { live = false; };
  }, [project, path]);

  useEffect(() => {
    let live = true;
    setPatch(undefined); setBlame(undefined); setError('');
    const query = { project, path, reference: reference || undefined };
    if (path) void (mode === 'Diff'
      ? api.vcs<Patch>({ action: 'diff', ...query }).then((data) => { if (live) setPatch(data); })
      : api.vcs<FileBlame>({ action: 'blame', ...query }).then((data) => { if (live) setBlame(data); })
    ).catch((cause) => { if (live) setError(refusalText(cause)); });
    return () => { live = false; };
  }, [project, path, reference, mode]);

  if (!paths.length) return <p>No saved files yet.</p>;
  if (!paths.includes(path)) paths.unshift(path);
  const select = (ref: string) => { setReference(ref); setMode('Diff'); };
  const lines = blame?.source.split(/\r?\n/);
  const selected = commits.find((item) => item.id === reference);
  return <section className="deploy-panel vcs-timeline">
    <div className="deploy-row">
      <label>Project file<select aria-label="Project file" value={path} onChange={(e) => { setPath(e.target.value); select(''); }}>
        {paths.map((name) => <option key={name}>{name}</option>)}
      </select></label>
      <label>Revision<select aria-label="File revision" value={reference} onChange={(e) => select(e.target.value)}>
        <option value="">Saved changes</option>
        {reference && !selected && <option value={reference}>{reference.slice(0, 10)}</option>}
        {commits.map((item) => <option key={item.id} value={item.id}>{item.id.slice(0, 10)} · {item.message}</option>)}
      </select></label>
      <div className="git-view" role="group" aria-label="File view">
        {(['Diff', 'Blame'] as const).map((v) => <button key={v} aria-pressed={v === mode}
          disabled={deleted && !reference && v === 'Blame'} onClick={() => setMode(v)}>{v}</button>)}
      </div>
    </div>
    <p className="vcs-caption">{selected ? selected.author + ' · ' + new Date(selected.timestamp * 1000).toLocaleString() + ' · ' + selected.message
      : reference ? reference : 'Saved file · ' + commits.length + (' recent commit' + (commits.length === 1 ? '' : 's') + ' at this path')}
      {path.endsWith('.json') && ' · Changes cover the whole configuration file.'}</p>
    {(error || historyError) && <p className="form__error" role="alert">{error || historyError}</p>}
    {!error && !patch && !blame && <p role="status" className="vcs-caption">Reading file…</p>}
    {patch && <Changes result={patch} />}
    {blame && <div className="vcs-blame" role="region" tabIndex={0} aria-label="Line history">
      {!blame.lines.length && <p>This file is empty.</p>}
      {blame.lines.map((id, i) => {
        const entry = id ? blame.commits[id] : undefined;
        const label = entry ? entry.author + ' · ' + new Date(entry.timestamp * 1000).toLocaleString() + ' · ' + entry.message : 'Uncommitted';
        return <div key={i} className="vcs-line">
          {entry ? <button title={label} onClick={() => select(entry.id)}>
            <code>{entry.id.slice(0, 8)}</code><span>{entry.author}</span></button> : <span>Uncommitted</span>}
          <small>{i + 1}</small><code>{lines?.[i]}</code>
        </div>;
      })}
    </div>}
  </section>;
}
