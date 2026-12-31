import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Download, Plus, RefreshCw } from 'lucide-react';
import {
  api,
  hasRole,
  refusalText,
  type DeviceComparison,
  type PairedNode,
  type PlantDevice,
  type RemoteLink,
} from '../api/client';
import { log } from '../data/log';
import { useSession } from '../data/session';
import { useWorkbench } from '../data/workbench';
import { downloadAllWords, downloadWords, type DownloadTone } from './plantDownload';
import { useConfirmDialog } from '../shell/ConfirmDialog';

/** What a comparison says, in words and tone; unreachable is never "the same". */
const STATES: Record<DeviceComparison['state'], { label: string; tone: string }> = {
  same: { label: 'SAME AS PROJECT', tone: 'good' },
  differs: { label: 'DIFFERS', tone: 'warn' },
  not_running: { label: 'HELD, NOT RUNNING', tone: 'warn' },
  never_downloaded: { label: 'NEVER DOWNLOADED', tone: 'neutral' },
  unreachable: { label: 'UNREACHABLE', tone: 'bad' },
  not_assigned: { label: 'NOT ASSIGNED', tone: 'neutral' },
  unreadable: { label: 'UNREADABLE', tone: 'bad' },
};

/** A link to another device: its tags are current only while it is connected. */
const LINKS: Record<RemoteLink['state'], { label: string; tone: string }> = {
  connected: { label: 'LIVE', tone: 'good' },
  connecting: { label: 'CONNECTING', tone: 'neutral' },
  lost: { label: 'CONNECTION LOST — NOT CURRENT', tone: 'bad' },
};

/** The select value of a node whose id is not known (this node, before it knows its own): it cannot be assigned by id. */
const NODE_WITHOUT_ID = '\u0000no-id';

/** How often the links are read again. */
const LINKS_EVERY_MS = 2000;

/**
 * The plant (ADR-012 §2.4): every MythOS device of this project, the node each is assigned to,
 * whether that node runs what the project says, and downloading one or all.
 */
/**
 * Whether this node reads the device's tags, named `device:tag`. Only a device of the plant this
 * node runs, on another node, is read here; for any other there is nothing to say, and nothing is
 * shown as if it were.
 */
function LinkCell({ link, known }: { link: RemoteLink | undefined; known: boolean }) {
  if (!known) return <span className="muted">unknown</span>;
  if (!link) {
    return (
      <span className="muted" title="Read here only when this node runs this plant and the device is on another node.">
        not read here
      </span>
    );
  }
  const words = LINKS[link.state];
  return (
    <span className={`badge badge--${words.tone}`} data-testid="plant-device-link" title={link.reason ?? undefined}>
      {words.label}
      {link.state === 'connected' && ` · ${link.tags} tag${link.tags === 1 ? '' : 's'}`}
    </span>
  );
}

export function PlantEditor() {
  const project = useWorkbench((state) => state.project);
  const openProject = useWorkbench((state) => state.openProject);
  const user = useSession((state) => state.user);
  const mayChange = !user || hasRole(user.role, 'engineer');
  const [devices, setDevices] = useState<PlantDevice[] | null>(null);
  const [implicit, setImplicit] = useState(false);
  const [peers, setPeers] = useState<PairedNode[]>([]);
  const [thisNode, setThisNode] = useState<{ id: string; name: string } | null>(null);
  const [states, setStates] = useState<Record<string, DeviceComparison>>({});
  const [links, setLinks] = useState<Record<string, RemoteLink> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: DownloadTone } | null>(null);
  const [adding, setAdding] = useState({ id: '', name: '' });
  const loadGeneration = useRef(0);
  const { ask, dialog } = useConfirmDialog();
  const projectId = project?.id ?? null;

  const compareAll = useCallback(async (list: PlantDevice[], id: string, generation: number) => {
    for (const device of list) {
      try {
        const result = await api.compareDevice(id, device.id);
        if (loadGeneration.current !== generation) return;
        setStates((s) => ({ ...s, [device.id]: result }));
      } catch (cause) {
        if (loadGeneration.current !== generation) return;
        setStates((s) => ({ ...s, [device.id]: { device: device.id, state: 'unreachable', error: refusalText(cause) } }));
      }
    }
  }, []);

  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    if (!projectId) return;
    try {
      const plant = await api.getPlant(projectId);
      if (loadGeneration.current !== generation) return;
      setDevices(plant.devices);
      setImplicit(plant.implicit);
      setError(null);
      setStates({});
      void compareAll(plant.devices, projectId, generation);
    } catch (cause) {
      if (loadGeneration.current !== generation) return;
      setError(refusalText(cause));
    }
    try {
      const pairings = await api.listPairings();
      if (loadGeneration.current !== generation) return;
      setPeers(pairings.peers);
      const node = await api.getNode();
      if (loadGeneration.current !== generation) return;
      setThisNode({ id: node.id, name: node.name });
    } catch {
      // Without them the node column offers what is assigned already.
    }
  }, [projectId, compareAll]);

  useEffect(() => {
    void load();
  }, [load]);

  // The tags of other devices read on this node, and whether each link is up.
  useEffect(() => {
    let alive = true;
    const read = async () => {
      try {
        const answer = await api.getRemoteLinks();
        if (alive) setLinks(Object.fromEntries(answer.devices.map((l) => [l.device, l])));
      } catch {
        if (alive) setLinks(null);
      }
    };
    void read();
    const timer = window.setInterval(() => void read(), LINKS_EVERY_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  if (!project) return null;

  const assign = async (device: PlantDevice, node: string) => {
    const generation = loadGeneration.current;
    try {
      await api.setPlantDevice(project.id, device.id, device.name, node === '' ? null : node);
      if (loadGeneration.current !== generation) return;
      await load();
    } catch (cause) {
      if (loadGeneration.current === generation) setError(refusalText(cause));
    }
  };

  const download = async (device: PlantDevice) => {
    const generation = loadGeneration.current;
    const where = device.node?.name ?? device.node?.id ?? 'its node';
    if (!(await ask({
      title: 'Download device configuration',
      message: `Download ${device.name} to ${where}? It changes what that controller reads and shows.`,
      confirmLabel: 'Download',
    }))) return;
    setNotice(null);
    try {
      const result = await api.downloadDevice(project.id, device.id);
      if (loadGeneration.current !== generation) return;
      const words = downloadWords(result, device.node?.this === true);
      setNotice({ text: `${device.name}: ${words.text}.`, tone: words.tone });
      log.info(`Device “${device.name}”, download to ${where}: ${words.text} (${result.state}).`);
    } catch (cause) {
      if (loadGeneration.current === generation) setError(`${device.name}: ${refusalText(cause)}`);
    }
    if (devices && loadGeneration.current === generation) void compareAll(devices, project.id, generation);
  };

  const downloadAll = async () => {
    if (!devices) return;
    const generation = loadGeneration.current;
    if (!(await ask({
      title: 'Download all device configurations',
      message: 'Download every assigned device? It changes what each of those controllers reads and shows.',
      confirmLabel: 'Download all',
    }))) return;
    setNotice(null);
    try {
      const result = await api.downloadPlant(project.id, devices);
      if (loadGeneration.current !== generation) return;
      const here = new Set((devices ?? []).filter((d) => d.node?.this === true).map((d) => d.id));
      // Only `complete: true` is taken as complete: a missing verdict is not one.
      const words = downloadAllWords(result.devices, here, result.complete === true);
      setNotice(words);
      log.info(`Download all: ${words.text}`);
    } catch (cause) {
      if (loadGeneration.current === generation) setError(refusalText(cause));
    }
    if (devices && loadGeneration.current === generation) void compareAll(devices, project.id, generation);
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const generation = loadGeneration.current;
    try {
      await api.setPlantDevice(project.id, adding.id.trim(), adding.name.trim(), null);
      if (loadGeneration.current !== generation) return;
      setAdding({ id: '', name: '' });
      await load();
    } catch (cause) {
      if (loadGeneration.current === generation) setError(refusalText(cause));
    }
  };

  const openDevice = async (device: PlantDevice) => {
    if (device.project === project.id) return;
    const generation = loadGeneration.current;
    try {
      openProject(await api.getProject(device.project));
    } catch (cause) {
      if (loadGeneration.current === generation) setError(refusalText(cause));
    }
  };

  return (
    <div className="editor" data-testid="plant-editor">
      <div className="editor__toolbar">
        <button type="button" className="btn btn--flat" onClick={() => void load()}>
          <RefreshCw size={13} aria-hidden /> Compare again
        </button>
        <button className="btn" type="button" onClick={() => useWorkbench.getState().openEditor('global-tags')}>Global Tag Browser</button>
        {mayChange && (
          <button type="button" className="btn btn--flat" onClick={() => void downloadAll()}>
            <Download size={13} aria-hidden /> Download all
          </button>
        )}
      </div>
      <div className="editor__body">
        <p className="muted">
          Every MythOS device of this plant, the node each runs on, and whether it runs what this project says. A device
          runs on this node or on one paired with it (Settings → Pairing).
          {implicit && ' This project is one device until another is added.'}
        </p>
        {error && (
          <p className="form__error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p
            className={notice.tone === 'good' ? 'notice' : `notice notice--${notice.tone}`}
            role={notice.tone === 'bad' ? 'alert' : 'status'}
            data-testid="plant-notice"
            data-tone={notice.tone}
          >
            {notice.text}
          </p>
        )}
        {devices === null ? (
          !error && <p className="muted">Reading the plant…</p>
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th>Device</th>
                <th>Node</th>
                <th>Compared with its node</th>
                <th>Its tags here</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {devices.map((device) => {
                const state = states[device.id];
                const words = state ? STATES[state.state] : null;
                return (
                  <tr key={device.id} data-testid="plant-device">
                    <td>
                      <strong>{device.name}</strong>
                      <div className="mono muted">{device.project}</div>
                    </td>
                    <td>
                      <select
                        aria-label={`Node of ${device.name}`}
                        value={device.node ? (device.node.id ?? NODE_WITHOUT_ID) : ''}
                        disabled={!mayChange}
                        onChange={(e) => void assign(device, e.target.value)}
                      >
                        <option value="">not assigned</option>
                        {thisNode && thisNode.id !== '' && <option value={thisNode.id}>this node ({thisNode.name})</option>}
                        {device.node && device.node.id === null && (
                          <option value={NODE_WITHOUT_ID} disabled>
                            {device.node.this === true ? 'this node' : 'a node'}
                            {device.node.name ? ` (${device.node.name})` : ''}, its id NOT KNOWN
                          </option>
                        )}
                        {peers.map((peer) => (
                          <option key={peer.id} value={peer.id}>
                            {peer.name} ({peer.role})
                          </option>
                        ))}
                        {device.node && device.node.id !== null && device.node.id !== thisNode?.id && !peers.some((p) => p.id === device.node?.id) && (
                          <option value={device.node.id}>{device.node.name ?? device.node.id} (no longer paired)</option>
                        )}
                      </select>
                    </td>
                    <td>
                      {words ? (
                        <span className={`badge badge--${words.tone}`} data-testid="plant-device-state" title={state?.error}>
                          {words.label}
                        </span>
                      ) : (
                        <span className="muted">comparing…</span>
                      )}
                    </td>
                    <td>
                      <LinkCell link={links?.[device.id]} known={links !== null} />
                    </td>
                    <td className="settings__row-actions">
                      {device.project !== project.id && (
                        <button type="button" className="btn btn--flat" onClick={() => void openDevice(device)}>
                          Open
                        </button>
                      )}
                      {mayChange && device.node && (
                        <button type="button" className="btn btn--flat" onClick={() => void download(device)}>
                          Download
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {mayChange && (
          <form className="settings__inline" onSubmit={add} aria-label="Add a device">
            <input aria-label="Device id" placeholder="edge1" value={adding.id} onChange={(e) => setAdding({ ...adding, id: e.target.value })} />
            <input aria-label="Device name" placeholder="Boiler edge 1" value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} />
            <button type="submit" className="btn" disabled={!adding.id.trim() || !adding.name.trim()}>
              <Plus size={13} aria-hidden /> Add device
            </button>
          </form>
        )}
      </div>
      {dialog}
    </div>
  );
}
