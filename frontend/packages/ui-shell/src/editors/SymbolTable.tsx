import { useEffect, useState } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import { api, refusalText, type PlantDevice, type ProjectSymbol, type SymbolEdit } from '../api/client';
import { useProgramTags } from '../data/programTags';
import { SettingsEditDrawer } from '../shell/settings/SettingsEditDrawer';

type Item = ProjectSymbol & { device: PlantDevice };
type Directory = { devices: PlantDevice[]; items: Item[] };
const scopeName = { public: 'Public', runtime: 'Runtime', private: 'Private' };

function SymbolEditor({ item, plant, devices, close, refresh }: {
  item: Item; plant: string; devices: PlantDevice[]; close: () => void; refresh: () => void;
}) {
  const [name, setName] = useState(item.name);
  const [scope, setScope] = useState<'public' | 'runtime'>(item.scope === 'public' ? 'public' : 'runtime');
  const [consumers, setConsumers] = useState(item.consumers.join(', '));
  const [destination, setDestination] = useState('');
  const [alias, setAlias] = useState(item.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const imported = item.kind === 'peer input';
  const targets = devices.filter((d) => d.id !== item.device.id && d.project !== item.device.project);
  const [link, setLink] = useState(false);
  const canLink = targets.length > 0 && item.scope === 'public' && !!item.uri && !imported;
  const action = imported ? 'Remove input' : link ? 'Link input' : 'Save symbol';
  const save = async () => {
    if (!item.uri || busy) return;
    setBusy(true);
    const edit: SymbolEdit = imported ? { operation: 'unlink', route: item.uri }
      : link ? { operation: 'link', from: item.device.id, to: destination, uri: item.uri, name: alias.trim() }
      : { operation: 'configure', uri: item.uri, name: name.trim(), scope,
          consumers: consumers.split(',').map((id) => id.trim()).filter(Boolean) };
    try {
      const result = await api.editSymbol(link ? plant : item.device.project, edit);
      if (!result.saved) throw new Error('The controller did not confirm this change.');
      if (plant === result.project) void useProgramTags.getState().load(plant);
      close();
      refresh();
    } catch (cause) {
      setError(refusalText(cause));
      setBusy(false);
    }
  };
  return <SettingsEditDrawer open title={item.name} eyebrow={item.device.name} onClose={() => { if (!busy) close(); }}
    testId="symbol-editor" description={item.mapping ?? item.source}
    footer={<div className="portal__actions">
      <button type="button" className="btn btn--flat" onClick={close} disabled={busy}>Close</button>
      {item.uri && <button type="button" className="btn btn--primary"
        disabled={busy || (link ? !destination || !alias.trim() : !name.trim())}
        onClick={() => void save()}>{action}</button>}
    </div>}>
    <div className="deploy-form">
      <div className="deploy-context"><span>{item.kind} · {item.data_type ?? 'UNKNOWN'} · {scopeName[item.scope]}</span>
        <code>{item.uri ?? item.source}</code>
        {item.uri && <small>Binding key · {item.device.project}</small>}
      </div>
      {canLink && <div className="symbol-tabs" role="group" aria-label="Symbol action">
        <button type="button" aria-pressed={!link} onClick={() => setLink(false)}>Properties</button>
        <button type="button" aria-pressed={link} onClick={() => setLink(true)}>Link to device</button>
      </div>}
      {!item.uri ? <p>This declaration has no tag. Review its visibility and bindings in the owning program.</p>
        : imported ? <p>This input is read-only. Removing it leaves existing references unresolved on the next build.</p>
        : link ? <>
          <label className="form__row"><span>Receiving device</span>
            <select value={destination} onChange={(e) => setDestination(e.target.value)}>
              <option value="">Choose a device</option>
              {targets.map((d) => <option key={d.id} value={d.id}>{d.name} · {d.id}</option>)}
            </select>
          </label>
          <label className="form__row"><span>Local reference</span>
            <input value={alias} onChange={(e) => setAlias(e.target.value)} />
          </label>
          <p>Links read through the assigned device pairing. Rebuild programs that use this reference and deploy the receiving device.</p>
        </> : <>
          <label className="form__row"><span>Symbol name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} />
            <small className="muted">Renaming keeps existing binding keys. Update ST references before rebuilding.</small>
          </label>
          <label className="form__row"><span>Visibility</span>
            <select value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
              <option value="runtime">Runtime only</option><option value="public">Public</option>
            </select>
          </label>
          {scope === 'public' && <label className="form__row"><span>Allowed peer node IDs</span>
            <input value={consumers} onChange={(e) => setConsumers(e.target.value)} />
            <small className="muted">Comma-separated. Empty allows every paired viewer on the tag stream. OPC UA uses its own access rule.</small>
          </label>}
          <p>Changes on the active owner take effect on the next snapshot. Deploy engineering copies to apply them remotely.</p>
        </>}
      <section><strong>Cross-references · {item.references.length}</strong>
        {item.references.length === 0 ? <p className="muted">No saved references found.</p> :
          <ul>{item.references.map((ref) => <li key={ref}>{ref}</li>)}</ul>}
      </section>
      {error && <p className="form__error" role="alert">{error}</p>}
    </div>
  </SettingsEditDrawer>;
}

export function SymbolTable({ project, revision, refresh }: { project: string; revision: number; refresh: () => void }) {
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('');
  const [selection, setSelection] = useState<Item | null>(null);
  useEffect(() => {
    let current = true;
    setDirectory(null);
    setSelection(null);
    setError('');
    void api.getPlant(project).then(async ({ devices }) => {
      const groups = await Promise.all(devices.map(async (device) => {
        const response = await api.getSymbols(device.project);
        return response.symbols.map((symbol) => ({ ...symbol, device }));
      }));
      if (current) setDirectory({ devices, items: groups.flat() });
    }).catch((cause) => { if (current) setError(refusalText(cause)); });
    return () => { current = false; };
  }, [project, revision]);
  const needle = query.toLowerCase().trim();
  const visible = directory?.items.filter((s) => (!scope || s.scope === scope) &&
    [s.name, s.id, s.source, s.device.name, s.mapping ?? '', ...s.references].some((v) => v.toLowerCase().includes(needle))) ?? [];
  return <>
    <div className="editor__tools">
      <label className="search"><Search size={14} aria-hidden />
        <input type="search" aria-label="Find symbols" placeholder="Symbol, device or reference" value={query}
          onChange={(event) => setQuery(event.target.value)} />
      </label>
      <select aria-label="Visibility filter" value={scope} onChange={(event) => setScope(event.target.value)}>
        <option value="">All scopes</option>
        {Object.entries(scopeName).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      {directory && <span className="muted">{visible.length} of {directory.items.length} symbols</span>}
    </div>
    <div className="editor__scroll">
      {error ? <p role="alert" className="form__error">{error}</p> : !directory ? <p>Reading device configurations…</p> :
        !visible.length ? <p>{directory.items.length ? 'No matching symbols.' : 'Save I/O mappings or load a compiled program to list its symbols.'}</p> :
          <table className="grid" aria-label="Project symbols">
            <thead><tr><th>Symbol / source</th><th>Device</th><th>Type</th><th>Visibility</th><th>References</th></tr></thead>
            <tbody>{visible.map((s) => <tr key={`${s.device.id} / ${s.id} / ${s.source}`}>
              <td><button type="button" className="symbol-open mono" onClick={() => setSelection(s)}>
                {s.name}<ChevronRight size={13} aria-hidden /></button>
                <small>{s.mapping ?? s.source}</small></td>
              <td>{s.device.name}<small>{s.kind}</small></td>
              <td className="mono">{s.data_type ?? 'UNKNOWN'}</td>
              <td>{scopeName[s.scope]}</td><td>{s.references.length}</td>
            </tr>)}</tbody>
          </table>}
    </div>
    {directory && selection && <SymbolEditor item={selection} plant={project} devices={directory.devices}
      close={() => setSelection(null)} refresh={refresh} />}
  </>;
}
