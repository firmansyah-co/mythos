import { useEffect, useMemo, useState } from 'react';
import { Cable, Filter, Pencil, RefreshCw, Search, Tags } from 'lucide-react';
import { api, hasRole, refusalText, type ExportRule, type GlobalTags, type PlantDevice, type PublicationMode } from '../api/client';
import { useIoConfig } from '../data/ioConfig';
import { connectionTags, toForm, type DriverSchemas } from '../data/ioForm';
import { viewTag } from '../data/quality';
import { useRuntimeScope } from '../data/scope';
import { useSession } from '../data/session';
import { useTelemetry } from '../data/telemetry';
import { useWorkbench } from '../data/workbench';
import { ForcedMark, QualityBadge, TagValue } from '../shell/QualityBadge';
import { useController } from '../data/controller';
import { SettingsEditDrawer } from '../shell/settings/SettingsEditDrawer';
import { SymbolTable } from './SymbolTable';
import '../styles/global-tags.css';

interface Row {
  uri: string;
  address: string;
  name?: string;
  device: string;
  source: string;
  owner?: string;
  rate?: number;
  rule?: ExportRule;
  access?: string;
  live?: boolean;
  type?: string;
}

type Catalog = { rows: Row[]; problems: string[] };

async function configured(device: PlantDevice, schemas: DriverSchemas): Promise<Catalog> {
  const problems: string[] = [];
  const tags = new Map<string, Row>();
  const [io, programs, rules] = await Promise.allSettled([
    api.getIoConfig(device.project), api.getRuntimesConfig(device.project), api.getTagExports(device.project),
  ]);
  for (const response of [io, programs, rules]) {
    if (response.status === 'rejected') problems.push(`${device.name} · ${refusalText(response.reason)}`);
  }
  const add = (uri: string, source: string, rate?: number) => {
    if (!uri || uri.includes(':') || !/^(?!(?:kernel|external|internal)\.)[a-z0-9_-]+(?:\.[a-z0-9_]+)+$/i.test(uri)) return;
    tags.set(uri, {
      uri, source, rate, device: device.name || device.id,
      address: device.node?.this ? uri : `${device.id}:${uri}`,
      owner: rules.status === 'fulfilled' ? device.project : undefined,
      rule: rules.status === 'fulfilled' ? rules.value[uri] : undefined,
    });
  };
  if (io.status === 'fulfilled') {
    for (const connection of toForm(io.value, schemas)) {
      const names = connectionTags(connection, schemas);
      if (!names) problems.push(`${device.name} · ${connection.id} has no usable tag schema.`);
      for (const uri of names ?? []) add(uri, connection.id, Number(connection.pollIntervalMs));
    }
  }
  if (programs.status === 'fulfilled') {
    for (const instance of programs.value?.instances ?? []) {
      const list = instance.program ? [instance.program] : instance.programs ?? [];
      for (const program of list) {
        for (const pub of program.published ?? []) add(pub.tag, `${instance.id} · ${pub.variable}`);
      }
    }
  }
  if (rules.status === 'fulfilled') {
    for (const uri of Object.keys(rules.value)) if (!tags.has(uri)) add(uri, 'Export rule only');
  }
  return { rows: [...tags.values()], problems };
}

function ExportEditor({ row, onClose, onSaved }: { row: Row; onClose: () => void; onSaved: () => void }) {
  const [access, setAccess] = useState<ExportRule['access'] | 'off'>(row.rule?.access ?? 'off');
  const [mode, setMode] = useState<PublicationMode>(row.rule?.mode ?? 'cyclic');
  const [interval, setIntervalMs] = useState(String(row.rule?.interval_ms ?? 1000));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ms = Number(interval);
  const valid = access === 'off' || (Number.isInteger(ms) && ms >= 100 && ms <= 60000);
  const readOnly = !row.address.includes(':') && row.access === 'READ_ONLY';
  const save = async () => {
    if (!row.owner || !valid || busy) return;
    setBusy(true);
    try {
      await api.setTagExport(row.owner, row.uri, access === 'off' ? null : { access, interval_ms: ms, ...(mode === 'cyclic' ? {} : { mode }) });
      onSaved();
    } catch (cause) {
      setError(refusalText(cause));
      setBusy(false);
    }
  };
  return (
    <SettingsEditDrawer open onClose={() => { if (!busy) onClose(); }} title="OPC UA export" eyebrow={row.device}
      testId="tag-export-drawer" description="Configure this project’s gateway permissions and publication interval."
      footer={<div className="portal__actions">
        <button className="btn btn--flat" type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="btn btn--primary" type="button" disabled={busy || !valid} onClick={() => void save()}>Save rule</button>
      </div>}>
      <div className="deploy-form">
        <div className="deploy-context"><span>Owner project · {row.owner}</span><strong className="mono">{row.uri}</strong></div>
        <label className="form__row"><span>Gateway access</span>
          <select aria-label="Gateway access" value={access} onChange={(e) => setAccess(e.target.value as typeof access)}>
            <option value="off">Off · No OPC UA access</option>
            <option value="R">R · Read only</option>
            <option value="W" disabled={readOnly}>W · Write only</option>
            <option value="RW" disabled={readOnly}>RW · Read and write</option>
          </select>
        </label>
        {access !== 'off' && access !== 'W' && <label className="form__row"><span>Publication mode</span>
          <select value={mode} onChange={(e) => setMode(e.target.value as PublicationMode)}>
            <option value="cyclic">Cyclic</option><option value="on_change">On change</option>
            <option value="on_demand">On demand · reads only</option>
          </select>
        </label>}
        {access !== 'off' && <label className="form__row"><span>Update interval (ms)</span>
          <input aria-label="Update interval (ms)" type="number" min={100} max={60000} step={1} value={interval} onChange={(e) => setIntervalMs(e.target.value)} />
          <small className={valid ? 'muted' : 'form__error'}>Use 100–60,000 ms. The source scan rate stays unchanged.</small>
        </label>}
        <p>A separate gateway must be running on the owner. It can only expose permissions the source allows. Deploy saved changes to remote devices.</p>
        {(access === 'RW' || access === 'W') && <p className="deploy-feedback" data-tone="warn">Writes can change equipment. They require a writable source, an authorized gateway and a fresh GOOD sample.</p>}
        {error && <p className="form__error" role="alert">{error}</p>}
      </div>
    </SettingsEditDrawer>
  );
}

export default function GlobalTagBrowser() {
  const project = useWorkbench((s) => s.project);
  return project ? <Browser key={project.id} project={project.id} /> : null;
}

function Browser({ project }: { project: string }) {
  const user = useSession((s) => s.user);
  const editable = !user || hasRole(user.role, 'engineer');
  const schemas = useIoConfig((s) => s.schemas);
  const active = useRuntimeScope().kind === 'active';
  const tags = useTelemetry((s) => s.tags);
  const stream = useTelemetry((s) => s.stream);
  const online = active && stream === 'OPEN';
  const forced = useController((s) => s.forcedTags);
  const [symbols, setSymbols] = useState(false);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [directory, setDirectory] = useState<GlobalTags | null>(null);
  const [problem, setProblem] = useState('');
  const [query, setQuery] = useState('');
  const [device, setDevice] = useState('');
  const [editing, setEditing] = useState<Row | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((r) => r + 1);

  useEffect(() => {
    let current = true;
    setCatalog(null);
    void api.getPlant(project).then(async ({ devices }) => {
      const results = await Promise.all(devices.map((d) => configured(d, schemas)));
      if (current) setCatalog({ rows: results.flatMap((r) => r.rows), problems: results.flatMap((r) => r.problems) });
    }).catch((cause) => { if (current) setCatalog({ rows: [], problems: [refusalText(cause)] }); });
    return () => { current = false; };
  }, [project, revision, schemas]);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    setDirectory(null);
    setProblem('');
    async function read() {
      try {
        const snapshot = await api.getGlobalTags();
        if (!current) return;
        if (snapshot.project_id !== project) throw new Error('Active project changed. Refresh the controller.');
        setDirectory(snapshot);
        setProblem('');
      } catch (cause) {
        if (current) { setProblem(refusalText(cause)); setDirectory(null); }
      }
      if (current) timer = setTimeout(() => void read(), 3000);
    }
    if (online) void read();
    return () => { current = false; clearTimeout(timer); };
  }, [online, project, revision]);

  const rows = useMemo(() => {
    const byAddress = new Map(catalog?.rows.map((r) => [r.address, r]));
    if (online && directory) for (const t of directory.tags) {
      const saved = byAddress.get(t.uri);
      const remote = t.uri.includes(':');
      const peer = directory.links?.find((l) => l.device === t.uri.split(':')[0]);
      byAddress.set(t.uri, {
        name: t.name !== t.uri ? t.name : undefined, uri: saved?.uri ?? t.uri, address: t.uri, device: saved?.device ?? peer?.name ?? (remote ? t.uri.split(':')[0]! : 'This node'),
        source: saved?.source ?? t.source ?? 'UNKNOWN', access: t.access_mode, type: t.sample?.type,
        rate: t.source_ms ?? saved?.rate, rule: saved?.rule ?? t.export ?? undefined,
        owner: saved?.owner ?? (remote ? undefined : project), live: true,
      });
    }
    return [...byAddress.values()].sort((a, b) => a.address.localeCompare(b.address));
  }, [catalog, directory, online, project]);
  const needle = query.trim().toLowerCase();
  const visible = rows.filter((r) => (!device || r.device === device) &&
    [r.address, r.device, r.source, r.name ?? ''].some((s) => s.toLowerCase().includes(needle)));
  return (
    <div className="editor__column global-tags" data-testid="global-tags">
      <div className="global-tags__head">
        <Tags size={20} aria-hidden />
        <div><strong>Global Tag Browser</strong><small>Saved mappings and published program tags · {online ? 'Online' : 'Offline'}</small></div>
        {editable && <div className="symbol-tabs" role="group" aria-label="Catalog view">
          <button type="button" aria-pressed={!symbols} onClick={() => setSymbols(false)}>Tags</button>
          <button type="button" aria-pressed={symbols} onClick={() => setSymbols(true)}>Symbols</button>
        </div>}
        <button type="button" className="btn" onClick={refresh}><RefreshCw size={14} aria-hidden />Refresh</button>
      </div>
      {symbols && editable ? <SymbolTable project={project} revision={revision} refresh={refresh} /> : <>
      {online && directory?.links?.map((l) => <div key={l.device} className="global-tags__link">
        <Cable size={14} aria-hidden /><strong>{l.name}</strong><span>{l.state}</span>
        <span>{l.tags} tags</span>{l.reason && <span>{l.reason}</span>}
      </div>)}
      <div className="editor__tools">
        <label className="search"><Search size={14} aria-hidden /><input type="search" aria-label="Search global tags"
          placeholder="Search tag or source" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <label><Filter size={13} aria-hidden /> <select aria-label="Device" value={device} onChange={(e) => setDevice(e.target.value)}>
          <option value="">All devices</option>
          {[...new Set(rows.map((r) => r.device).concat(device).filter(Boolean))].map((d) => <option key={d}>{d}</option>)}
        </select></label>
        <span className="muted">{visible.length} of {rows.length} tags</span>
      </div>
      <div className="editor__scroll">
        {problem && <p className="form__error" role="alert">{problem}</p>}
        {catalog?.problems.map((p, i) => <p key={i} className="form__error">{p}</p>)}
        {!catalog ? <p className="muted">Reading project tags…</p> : visible.length === 0 ?
          <p className="muted">{rows.length ? 'No matching tags.' : 'No published tags or saved I/O mappings in this project.'}</p> :
          <table className="grid" aria-label="Global tags">
            <thead><tr><th>Tag / source</th><th>Device</th><th>Value</th><th>Quality</th><th>Access here</th><th>OPC UA rule</th></tr></thead>
            <tbody>{visible.map((row) => {
              const sample = online && row.live ? tags.get(row.address) : undefined;
              const label = row.rule ? `${row.rule.access} · ${row.rule.interval_ms} ms` : 'Off';
              return <tr key={row.address}>
                <td><strong className="mono">{row.name ?? row.address}</strong>{row.name && <small>{row.address}</small>}
                  <small>{row.source}{row.rate ? ` · ${row.rate} ms` : ''}{row.type && ` · ${row.type}`}</small></td>
                <td>{row.device}</td>
                <td><TagValue sample={sample} stream={online ? stream : 'IDLE'} />
                  {!row.address.includes(':') && <ForcedMark uri={row.address} forcedTags={forced} />}</td>
                <td><QualityBadge view={viewTag(sample, online ? stream : 'IDLE')} /></td>
                <td>{{ READ_ONLY: 'R', READ_WRITE: 'RW', WRITE_ONLY: 'W' }[row.access ?? ''] ?? 'UNKNOWN'}</td>
                <td>{row.owner ? <button type="button" className="btn btn--flat" disabled={!editable}
                  aria-label={`Configure OPC UA ${row.address} · ${label}`} onClick={() => setEditing(row)}>
                  {label}{editable && <Pencil size={12} aria-hidden />}
                </button> : 'At owner'}</td>
              </tr>;
            })}</tbody>
          </table>}
      </div>
      </>}
      {editing && editable && <ExportEditor row={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); refresh(); }} />}
    </div>
  );
}
