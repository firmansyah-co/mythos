import { useEffect, useState } from 'react';
import { ArrowRight, Factory, RefreshCw, Send, Server } from 'lucide-react';
import { api, hasRole, type DeviceComparison, type DeviceDownload, type PlantDevice, type ProjectConfig } from '../../api/client';
import { isDirty, useIoConfig } from '../../data/ioConfig';
import { log } from '../../data/log';
import { useSession } from '../../data/session';
import { useWorkbench } from '../../data/workbench';
import { downloadWords } from '../../editors/plantDownload';
import { useModuleUi } from '../../modules/registry';
import { SettingsEditDrawer } from './SettingsEditDrawer';
import { describeError } from './format';

type Plant = Awaited<ReturnType<typeof api.getPlant>>;
type Report = Awaited<ReturnType<typeof api.downloadPlant>>;
const comparisonLabels: Record<DeviceComparison['state'], string> = {
  same: 'Matches project', differs: 'Changed', never_downloaded: 'New configuration',
  not_running: 'Inactive', not_assigned: 'Unassigned', unreadable: 'Unreadable', unreachable: 'Unreachable',
};

function comparisonLabel(state?: DeviceComparison['state']) {
  return state ? comparisonLabels[state] ?? 'UNKNOWN' : 'Comparing…';
}

function targetOf(device: PlantDevice) {
  if (!device.node) return 'Unassigned';
  return device.node.name || device.node.id || (device.node.this ? 'This controller' : 'UNKNOWN');
}

function assignments(plant: Plant) {
  return JSON.stringify(plant.devices.map((d) => [d.id, d.name, d.project, d.node?.id, d.node?.this, d.node?.paired]));
}

function blockers(plant: Plant) {
  const issues = [...(plant.problems ?? [])];
  const targets = new Set<string>();
  for (const device of plant.devices) {
    if (!device.node) continue;
    const { id, name, paired } = device.node;
    if (!id || (!device.node.this && paired !== true)) {
      issues.push(`Verify the assigned node for ${device.name} in Plant.`);
    } else if (targets.has(id)) {
      issues.push(`${name || id} has multiple configurations. Assign each device to a distinct node.`);
    } else {
      targets.add(id);
    }
  }
  return issues;
}

function Result({ device, report }: { device: PlantDevice; report: DeviceDownload | undefined }) {
  if (!report) return <span className="deploy-status" data-tone="warn">No report</span>;
  const { tone, text } = downloadWords(report, device.node?.this === true);
  return <span className="deploy-result" data-tone={tone}>{text}</span>;
}

/** The project's own assignments determine every destination. A package target
 * selected on another page must never override a plant device. */
export function ProjectDeployment({ project }: { project: ProjectConfig }) {
  const user = useSession((s) => s.user);
  const mayDeploy = !user || hasRole(user.role, 'engineer');
  const admin = !user || hasRole(user.role, 'admin');
  const [pair, setPair] = useState(false);
  const [endpoints, setEndpoints] = useState<{ logic: string; hmi: string } | null>(null);
  const [pairResult, setPairResult] = useState('');
  const ioDirty = useIoConfig(isDirty);
  const modulesDirty = useModuleUi((s) => Object.keys(s.unsaved).length > 0);
  const dirty = ioDirty || modulesDirty;
  const [plant, setPlant] = useState<Plant | null>(null);
  const [states, setStates] = useState<Map<string, DeviceComparison>>(new Map());
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<Report | null>(null);
  const problems = plant ? blockers(plant) : [];
  const assigned = plant?.devices.filter((d) => d.node) ?? [];
  const skipped = plant?.devices.filter((d) => !d.node) ?? [];

  useEffect(() => {
    let active = true;
    setError('');
    setPlant(null);
    setStates(new Map());
    setReport(null);
    setPairResult('');
    void api.getPlant(project.id).then(async (data) => {
      if (!active) return;
      setPlant(data);
      for (const device of data.devices) {
        if (!active) break;
        if (!device.node) continue;
        const comparison = await api.compareDevice(project.id, device.id).catch((cause): DeviceComparison => ({
          device: device.id, state: 'unreachable', error: describeError(cause),
        }));
        if (active) setStates((before) => new Map(before).set(device.id, comparison));
      }
    }).catch((cause) => { if (active) setError(describeError(cause)); });
    return () => { active = false; };
  }, [project.id, revision]);

  useEffect(() => {
    setPair(false);
    setEndpoints(null);
    if (!admin || !review || !plant || plant.devices.filter((d) => d.node?.paired).length < 2) return;
    let current = true;
    void api.getDeploymentDiscovery().then(({ managed }) => {
      const assignedNode = (profile: string) => {
        const node = managed?.find((r) => r.profile === profile && r.state === 'running')?.endpoint?.id;
        return node && plant.devices.some((d) => d.node?.id === node) ? node : null;
      };
      const logic = assignedNode('logic-runtime');
      const hmi = assignedNode('hmi-runtime');
      if (current && logic && hmi) setEndpoints({ logic, hmi });
    }).catch(() => { /* Without verified endpoints the pairing option stays unavailable. */ });
    return () => { current = false; };
  }, [admin, plant, review]);

  function openPlant() {
    const workbench = useWorkbench.getState();
    workbench.showProject();
    workbench.select(null);
    workbench.openEditor('plant');
  }

  const allowed = mayDeploy && !busy && !dirty && assigned.length > 0 && !problems.length &&
    assigned.every((d) => states.has(d.id));
  const deploy = async () => {
    if (!review || !allowed || !plant) return;
    setBusy(true);
    setError('');
    setReport(null);
    setPairResult('');
    try {
      const latest = await api.getPlant(project.id);
      if (blockers(latest).length || assignments(latest) !== assignments(plant)) {
        setError('The target assignments changed. Compare again before deploying.');
        setPlant(null);
        return;
      }
      const result = await api.downloadPlant(project.id, plant.devices);
      setReport(result);
      if (pair && admin && endpoints) {
        const active = [endpoints.logic, endpoints.hmi].every((node) =>
          result.devices.some((r) => r.device === assigned.find((d) => d.node?.id === node)?.id &&
            r.state === 'done' && r.in_force === true && !r.id_problem));
        if (!active) setError('Pairing skipped. Both runtimes must confirm activation.');
        else {
          try {
            const linked = await api.connectRuntimes(project.id, endpoints.logic, endpoints.hmi);
            setPairResult(linked.existing ? 'Runtime pairing already exists.' : 'Logic and HMI paired as viewers. Check link health in Global Tag Browser.');
          } catch (cause) {
            setError(`Runtime pairing failed. ${describeError(cause)}`);
          }
        }
      }
      for (const r of result.devices) log.info(`Deploy ${project.name} · ${r.device} · ${downloadWords(r).text}`);
    } catch (cause) {
      setError(`${describeError(cause)}. Check the targets before retrying.`);
    } finally {
      setBusy(false);
      setReview(false);
    }
  };

  const confirmed = report?.complete === true && report.devices.length === plant?.devices.length &&
    plant.devices.every((d) => report.devices.some((row) => row.device === d.id && row.state === 'done' &&
      row.in_force === true && !row.id_problem));

  return (
    <section className="deploy-panel" aria-label="Project deployment">
      <header>
        <div className="deploy-copy"><h3>{project.name}</h3>
          {plant && <p>{plant.devices.length === 1
            ? (assigned.length === 1 ? '1 device assigned' : '1 unassigned device')
            : `${assigned.length} of ${plant.devices.length} devices assigned`} · Saved configurations</p>}
        </div>
        <div className="deploy-actions">
          <button className="btn btn--flat" type="button" onClick={openPlant}><Factory size={14} aria-hidden />Manage devices</button>
          <button className="btn" type="button" disabled={busy} onClick={() => setRevision((v) => v + 1)}><RefreshCw size={13} aria-hidden />Compare</button>
          {mayDeploy && <button type="button" className="btn btn--primary" disabled={!allowed} onClick={() => setReview(true)}>
            <Send size={14} aria-hidden />Deploy all</button>}
        </div>
      </header>
      {dirty && <p className="deploy-feedback" data-tone="warn">Save your project changes before deployment.</p>}
      {pairResult && <p className="deploy-feedback" role="status">{pairResult}</p>}
      {problems.map((problem, i) => <p key={i} role="alert" className="form__error">{problem}</p>)}
      {error && <p role="alert" className="form__error">{error}</p>}
      {!plant && !error && <p className="deploy-empty">Reading project devices…</p>}
      {report && <p role="status" className="deploy-feedback" data-tone={confirmed ? 'good' : 'warn'}>
        {confirmed ? 'Every device confirmed its configuration is active.' : 'Not all devices confirmed activation. Check each result below.'}
      </p>}
      {plant?.devices.map((d) => {
        const comparison = states.get(d.id);
        const state = d.node ? comparison?.state : 'not_assigned';
        return <div className="deploy-row deploy-project" key={d.id}>
          <span className="deploy-icon"><Server size={18} aria-hidden /></span>
          <div className="deploy-copy"><strong>{d.name}</strong><p className="mono">{d.id}</p></div>
          <ArrowRight size={16} className="muted" aria-hidden />
          <div className="deploy-copy"><strong>{targetOf(d)}</strong>
            <p>{d.node?.this ? 'Local controller' : d.node?.paired ? 'Paired node' : d.node ? 'Pairing required' : 'Will be skipped'}</p>
          </div>
          {report ? <Result device={d} report={report.devices.find((r) => r.device === d.id)} /> :
            <div className="deploy-comparison">
              <span className="deploy-status" data-tone={state === 'same' ? 'good' : state === 'unreachable' || state === 'unreadable' ? 'bad' : 'neutral'}>
                {comparisonLabel(state)}
              </span>
              {comparison?.error && <p className="muted">{comparison.error}</p>}
            </div>}
        </div>;
      })}
      <footer>Plant assigns each device to a local or paired node. Deployment sends its saved configuration to that node.</footer>
      <SettingsEditDrawer open={review} onClose={() => { if (!busy) setReview(false); }} title="Deploy all assigned devices"
        eyebrow={project.name} description="Check every destination before changing the running configurations."
        testId="project-deploy-drawer"
        footer={<div className="portal__actions">
          <button type="button" className="btn btn--flat" disabled={busy} onClick={() => setReview(false)}>Cancel</button>
          <button type="button" className="btn btn--primary" disabled={!allowed} onClick={() => void deploy()}>
            {busy ? 'Deploying…' : `Deploy to ${assigned.length} ${assigned.length === 1 ? 'device' : 'devices'}`}
          </button>
        </div>}>
        {review && <div className="deploy-form">
          <p>Each target applies its own configuration. If a device fails, changes on other devices remain in effect.</p>
          {assigned.map((d) => <div className="deploy-context" key={d.id}>
            <span>{d.name} · {d.id}</span><strong>{targetOf(d)}</strong><code>{d.node?.id}</code>
            <span>{comparisonLabel(states.get(d.id)?.state)}</span>
          </div>)}
          {admin && endpoints && <div className="deploy-context">
            <label className="settings__check"><input type="checkbox" disabled={busy} checked={pair}
              onChange={(event) => setPair(event.target.checked)} />Connect Logic and HMI after deployment</label>
            <span>Grant both managed nodes viewer access to each other, including published tags. This requires administrator access on both and replaces any pending Logic pairing code. Existing pairings are kept.</span>
          </div>}
          {skipped.length > 0 && <p className="deploy-feedback" data-tone="warn">
            Unassigned devices will be skipped. {skipped.map((d) => d.name || d.id).join(', ')}
          </p>}
        </div>}
      </SettingsEditDrawer>
    </section>
  );
}
