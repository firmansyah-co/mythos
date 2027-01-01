import { useEffect, useRef, useState } from 'react';
import { Download, Library, RefreshCw } from 'lucide-react';
import { host, mayEngineer } from './bridge';
import { logicPath, post, useFolders } from './folders';
import { projectOf, refusalOf } from './library';

type Pin = { id: string; version: string };
type Entry = Pin & { name: string; sha256: string; license: string; problem?: string };
type Manifest = Pin & {
  name: string;
  license: string;
  namespace?: string;
  languages: string[];
  depends: Pin[];
  files: string[];
  format: number;
};
type Package = { package: Manifest; sha256: string; size: number };
type Detail = {
  entry: Entry;
  manifest?: Manifest;
  problem?: string;
  dependents?: string[];
  diagnostics?: { message: string }[];
  sources?: { path: string; source: string }[];
};
type Check = Package & { ok: boolean; refusal?: { error: string }; diagnostics: { message: string }[] };
type Archive = Package & { file: string; excluded: string[] };

function Summary({ manifest, hash }: { manifest: Manifest; hash: string }) {
  return (
    <section className="logic-package-summary">
      <strong>
        {manifest.name} · {manifest.version}
      </strong>
      <span>
        {manifest.id} · {manifest.license} · {manifest.languages.join(', ').toUpperCase()}
      </span>
      <span>
        Namespace <code>{manifest.namespace || 'None'}</code>
      </span>
      <span>Dependencies {manifest.depends.map((d) => d.id + ' ' + d.version).join(', ') || 'None'}</span>
      {manifest.format === 1 && <span>Format 1 · Dependency versions are informational.</span>}
      <small>
        SHA-256 <code>{hash}</code>
      </small>
    </section>
  );
}

function download(archive: Archive) {
  const bytes = Uint8Array.from(atob(archive.file), (c) => c.charCodeAt(0));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
  link.download = archive.package.id + '-' + archive.package.version + '.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function ExportForm({ base, folder, entries }: { base: string; folder: string; entries: Entry[] }) {
  const layout = useFolders((s) => s.layout);
  const [archive, setArchive] = useState<Archive>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const prepare = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    setBusy(true);
    setError('');
    setArchive(undefined);
    try {
      const body = { ...Object.fromEntries(data), depends: data.getAll('depends') };
      setArchive(await host().api<Archive>(base + 'folders/export', post(body)));
    } catch (cause) {
      setError(refusalOf(cause).error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void prepare(e.currentTarget);
      }}
      onChange={() => setArchive(undefined)}
    >
      <h3>Export as library</h3>
      <p>Includes saved FCs, FBs, interfaces and global lists in this folder and its subfolders. Review the file list before downloading.</p>
      <fieldset disabled={busy} className="logic-package-fields">
        <label className="field">
          Folder
          <select name="path" defaultValue={folder}>
            <option value="">Project root</option>
            {folder && !layout?.folders.includes(folder) && <option value={folder}>{folder} (unavailable)</option>}
            {layout?.folders.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Library name
          <input name="name" required placeholder="Motion toolkit" />
        </label>
        <label className="field">
          Package ID
          <input name="id" required placeholder="org.example.motion" />
        </label>
        <label className="field">
          Version
          <input name="version" required defaultValue="1.0.0" />
        </label>
        <label className="field">
          License
          <input name="license" required placeholder="License identifier" />
        </label>
        <label className="field">
          Namespace (optional)
          <input name="namespace" placeholder="Plant.Motion" />
          <small>Use Plant.Motion.Start in Structured Text. Only the exported copies change.</small>
        </label>
        {entries.length > 0 && (
          <div>
            <strong>Pin dependencies</strong>
            {entries.map((p) => (
              <label key={p.id} className="logic-package-dep">
                <input type="checkbox" name="depends" value={p.id} disabled={!!p.problem} /> {p.id} · {p.version}
              </label>
            ))}
          </div>
        )}
      </fieldset>
      <button className="btn btn--primary" type="submit" disabled={busy || !layout}>
        {busy ? 'Checking…' : 'Check export'}
      </button>
      {error && <p role="alert">{error}</p>}
      {archive && (
        <>
          <Summary manifest={archive.package} hash={archive.sha256} />
          <p>
            Included ({archive.package.files.length}) · {archive.package.files.join(', ')}
          </p>
          {archive.excluded.length > 0 && (
            <p role="status">
              Excluded ({archive.excluded.length}) · {archive.excluded.join(', ')}
            </p>
          )}
          <button type="button" className="btn btn--primary" onClick={() => download(archive)}>
            <Download size={14} /> Download ZIP
          </button>
        </>
      )}
    </form>
  );
}

async function encode(file: File) {
  if (!file.size || file.size > 1048576) throw new Error('Choose a nonempty package of up to 1 MiB.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { file: btoa(binary), file_name: file.name };
}

export function LibraryManager({ project, folder }: { project: string; folder?: string }) {
  const base = logicPath(project);
  const packages = base + 'packages';
  const [page, setPage] = useState<'installed' | 'import' | 'export'>(
    folder !== undefined && mayEngineer() ? 'export' : 'installed'
  );
  const [entries, setEntries] = useState<Entry[]>([]);
  const [detail, setDetail] = useState<Detail>();
  const [checked, setChecked] = useState<{ result: Check; upload: Awaited<ReturnType<typeof encode>> }>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [listError, setListError] = useState('');
  const [refresh, reload] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const sequence = useRef(0);
  const update = () => reload((i) => i + 1);
  useEffect(
    () =>
      host().events.subscribe('LOGIC_PACKAGES_CHANGED', (data) => {
        if (projectOf(data) === project) update();
      }),
    [project]
  );
  useEffect(() => {
    let active = true;
    setListError('');
    setDetail(undefined);
    setConfirm(false);
    void host()
      .api<{ packages: Entry[] }>(packages)
      .then(
        (list) => {
          if (active) setEntries(list.packages);
        },
        (cause) => {
          if (active) {
            setEntries([]);
            setListError(refusalOf(cause).error);
          }
        }
      );
    return () => {
      active = false;
    };
  }, [packages, refresh]);
  const run = async (work: () => Promise<void>) => {
    setError('');
    setNotice('');
    setConfirm(false);
    setBusy(true);
    try {
      await work();
    } catch (cause) {
      setError(refusalOf(cause).error);
    } finally {
      setBusy(false);
    }
  };
  const url = (id: string) => packages + '/' + encodeURIComponent(id);
  const install = () =>
    checked &&
    run(async () => {
      await host().api(packages, post(checked.upload));
      setNotice('Installed ' + checked.result.package.id + ' ' + checked.result.package.version + '.');
      setChecked(undefined);
      setPage('installed');
      update();
    });
  const remove = () =>
    detail &&
    run(async () => {
      await host().api(url(detail.entry.id), { method: 'DELETE' });
      setNotice('Removed ' + detail.entry.id + '.');
      update();
    });
  return (
    <div className="logic-packages" data-testid="library-manager">
      <header>
        <Library size={17} />
        <strong>Project libraries</strong>
        <button
          className="icon-btn"
          aria-label="Refresh libraries"
          title="Refresh libraries"
          disabled={busy}
          onClick={update}
        >
          <RefreshCw size={15} />
        </button>
      </header>
      <nav aria-label="Library Manager">
        {(['installed', 'import', 'export'] as const).map((id) =>
          id === 'export' && !mayEngineer() ? null : (
            <button
              className="btn"
              key={id}
              disabled={busy}
              aria-pressed={id === page}
              onClick={() => {
                setPage(id);
                setConfirm(false);
                setChecked(undefined);
                setNotice('');
                setError('');
              }}
            >
              {id === 'installed' ? 'Installed' : id === 'import' ? 'Check & install' : 'Export folder'}
            </button>
          )
        )}
      </nav>
      {listError && <p role="alert">{listError}</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {page === 'installed' && (
        <div className="logic-package-list">
          <div>
            {!entries.length && !listError && <p>No installed packages.</p>}
            {entries.map((entry) => (
              <button
                className="btn"
                key={entry.id}
                aria-pressed={detail?.entry.id === entry.id}
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    setDetail(undefined);
                    const read = ++sequence.current;
                    const result = await host().api<Detail>(url(entry.id));
                    if (read === sequence.current) setDetail(result);
                  })
                }
              >
                <strong>{entry.name || entry.id}</strong>
                <small>
                  {entry.id} · {entry.version}
                  {entry.problem && ' · Unavailable'}
                </small>
              </button>
            ))}
          </div>
          {detail && (
            <div>
              {detail.problem && <p role="alert">{detail.problem}</p>}
              {detail.manifest && <Summary manifest={detail.manifest} hash={detail.entry.sha256} />}
              {detail.diagnostics?.map((d, i) => (
                <p role="alert" key={i}>
                  {d.message}
                </p>
              ))}
              {!!detail.dependents?.length && <p>Required by {detail.dependents.join(', ')}</p>}
              {detail.sources?.map((s) => (
                <details key={s.path}>
                  <summary>{s.path}</summary>
                  <pre>{s.source}</pre>
                </details>
              ))}
              {mayEngineer() && (
                <div className="logic-folder-buttons">
                  {confirm && (
                    <button className="btn" onClick={() => setConfirm(false)}>
                      Cancel
                    </button>
                  )}
                  <button className="btn" disabled={busy} onClick={() => (confirm ? void remove() : setConfirm(true))}>
                    {confirm ? 'Confirm removal of ' + detail.entry.id : 'Remove…'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {page === 'import' && (
        <section>
          <h3>Check a library</h3>
          <p>Choose a MythOS source ZIP up to 1 MiB. Checking leaves the project unchanged.</p>
          <input
            type="file"
            aria-label="Library package"
            accept=".zip"
            disabled={busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              setChecked(undefined);
              if (file)
                void run(async () => {
                  const upload = await encode(file);
                  const result = await host().api<Check>(packages + '/check', post(upload));
                  setChecked({ result, upload });
                });
            }}
          />
          {checked && (
            <>
              <Summary manifest={checked.result.package} hash={checked.result.sha256} />
              <p role="status">{checked.result.ok ? 'Ready to install' : checked.result.refusal?.error}</p>
              {checked.result.diagnostics.map((d, i) => (
                <p role="alert" key={i}>
                  {d.message}
                </p>
              ))}
              {mayEngineer() && (
                <button
                  className="btn btn--primary"
                  disabled={busy || !checked.result.ok}
                  onClick={() => void install()}
                >
                  Install in project
                </button>
              )}
            </>
          )}
        </section>
      )}
      {page === 'export' && mayEngineer() && <ExportForm base={base} folder={folder ?? ''} entries={entries} />}
    </div>
  );
}
