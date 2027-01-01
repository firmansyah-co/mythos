import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { currencyOf, monotonicNow, taskCurrencyOf, WATCH_POLL_MS } from '@mythos/workbench-sdk';
import { api, host, naming, type RuntimeStatus, type WatchAnswer, type WatchedValue } from './bridge';
import { post } from './folders';
import { refusalOf } from './library';

export const EXPLORER = 'logic-variable-explorer';
const PAGE = 32;
type Page = { system: RuntimeStatus; total: number; values: WatchedValue[] } & Partial<WatchAnswer>;
type Sample = { page: Page; sent: number; key: string };

function display(value: unknown) {
  if (value === null || value === undefined) return 'UNKNOWN';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function SystemRows({ runtime, stale }: { runtime: RuntimeStatus; stale: boolean }) {
  const fields = Object.entries(runtime).filter(
    ([key, v]) => (key !== 'reason' || v != null) && (v === null || typeof v !== 'object')
  );
  const tasks =
    runtime.tasks?.flatMap((task) =>
      Object.entries(task).flatMap(([key, v]) => {
        const prefix = 'Tasks.' + task.name + '.' + key;
        if (Array.isArray(v)) return [[prefix, v.join(', ')] as const];
        if (v && typeof v === 'object')
          return Object.entries(v).map(([field, value]) => [prefix + '.' + field, value] as const);
        return [[prefix, v] as const];
      })
    ) ?? [];
  return (
    <>
      {[...fields, ...tasks].map(([name, value]) => (
        <tr key={name}>
          <td>
            <code>System.{name}</code>
          </td>
          <td>{display(value)}</td>
          <td>{value == null ? 'UNKNOWN' : stale ? 'STALE' : 'System'}</td>
        </tr>
      ))}
    </>
  );
}

export function reading(sample: Sample, row: WatchedValue, now: number) {
  const { page, sent } = sample;
  if (row.error || row.value == null || !page.state || page.age_ms === undefined) return row.error || 'UNKNOWN';
  const answer = { ...page, state: page.state, age_ms: page.age_ms, id: page.system.id };
  const program =
    page.state.programs && page.state.programs.length > 1 ? row.variable.split('.')[0]! : page.state.program;
  const age = page.state.tasks?.length
    ? taskCurrencyOf(answer, program, sent, now)
    : currencyOf(answer, sent, page.system, now);
  if (!age.current || page.system.mode === 'unreachable') return 'STALE';
  if (page.state.mode !== 'run') return page.state.mode.toUpperCase();
  return row.forced ? 'FORCED' : 'Current';
}

export function VariableExplorer({ project }: { project: string }) {
  const [ids, setIds] = useState<string[]>([]);
  const [runtime, select] = useState('');
  const [revision, refresh] = useState(0);
  const [filter, search] = useState('');
  const [offset, jump] = useState(0);
  const [system, showSystem] = useState(false);
  const [sample, update] = useState<Sample>();
  const [error, report] = useState<string>();
  const [listed, ready] = useState(false);
  const [, tick] = useState(0);
  const key = JSON.stringify([project, runtime, offset, filter, revision]);
  useEffect(() => {
    let disposed = false;
    ready(false);
    report(undefined);
    api
      .runtimes()
      .then((data) => {
        if (disposed) return;
        const choices = data.runtimes
          .filter((r) => r.project?.toLowerCase() === project.toLowerCase())
          .map((r) => r.id);
        setIds(choices);
        select((old) => (choices.includes(old) ? old : (choices[0] ?? '')));
        ready(true);
        if (!choices.length && data.problem) report(data.problem);
      })
      .catch((e) => {
        if (!disposed) report(refusalOf(e).error);
      });
    return () => {
      disposed = true;
    };
  }, [project, revision]);

  useEffect(() => {
    if (!runtime || !listed) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const sent = monotonicNow();
      try {
        const path = '/api/v1/runtimes/' + encodeURIComponent(runtime) + '/watch' + naming(project);
        const page = await host().api<Page>(path, post({ monitor: { filter, limit: PAGE, offset } }));
        if (disposed) return;
        update({ page, sent, key });
        report(undefined);
      } catch (e) {
        if (disposed) return;
        update(undefined);
        report(refusalOf(e).error);
      }
      timer = setTimeout(check, WATCH_POLL_MS);
    };
    timer = setTimeout(check, filter ? 180 : 0);
    // Continue aging the sample even if a later read stalls.
    const clock = setInterval(() => tick((n) => n + 1), 250);
    return () => {
      disposed = true;
      clearTimeout(timer);
      clearInterval(clock);
    };
  }, [project, runtime, key, listed, filter, offset]);

  const current = listed && sample?.key === key ? sample : undefined;
  const page = current?.page;
  const now = monotonicNow();
  const stale = !current || now - current.sent > 1500 || page?.system.mode === 'unreachable';
  return (
    <section className="logic-explorer" data-testid="variable-explorer" aria-label="Variable Explorer">
      <header>
        <strong>Variable Explorer</strong>
        <select
          aria-label="Runtime to monitor"
          value={runtime}
          disabled={!ids.length}
          onChange={(e) => {
            select(e.target.value);
            jump(0);
          }}
        >
          {ids.map((id) => (
            <option key={id}>{id}</option>
          ))}
        </select>
        <button
          className="icon-btn"
          aria-label="Refresh runtimes"
          onClick={() => {
            refresh((v) => v + 1);
            jump(0);
          }}
        >
          <RefreshCw size={14} />
        </button>
        {page && (
          <span className="mono">
            {stale ? 'STALE' : page.system.mode.toUpperCase()} · {display(page.system.scans)} scans
          </span>
        )}
      </header>
      <nav aria-label="Variable scope">
        <button className="btn" aria-pressed={!system} onClick={() => showSystem(false)}>
          POU variables
        </button>
        <button className="btn" aria-pressed={system} onClick={() => showSystem(true)}>
          System &amp; tasks
        </button>
        {!system && (
          <input
            type="search"
            aria-label="Filter variable paths"
            placeholder="Filter variable paths"
            value={filter}
            onChange={(e) => {
              search(e.target.value);
              jump(0);
            }}
          />
        )}
      </nav>
      {error ? (
        <p role="alert">UNKNOWN · {error}</p>
      ) : !page || !current ? (
        <p role="status">
          {listed && !runtime ? 'No loaded runtime for this project. Load a program and refresh.' : 'Reading runtime…'}
        </p>
      ) : (
        <>
          <div className="logic-explorer__scroll" tabIndex={0} role="region" aria-label="Runtime readings">
            <table>
              <thead>
                <tr>
                  <th>Path</th>
                  <th>Value</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {system ? (
                  <SystemRows runtime={page.system} stale={stale} />
                ) : (
                  page.values.map((row) => {
                    const status = reading(current, row, now);
                    return (
                      <tr key={row.variable}>
                        <td>
                          <code>{row.variable}</code> <small>{row.type}</small>
                        </td>
                        <td className="mono">{display(row.value)}</td>
                        <td data-state={status}>{status}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
            {!system && !page.values.length && <p>No matching variables in this build.</p>}
          </div>
          {!system && (
            <footer>
              <button className="btn" disabled={!offset} onClick={() => jump(Math.max(0, offset - PAGE))}>
                Previous
              </button>
              <span>
                {page.values.length ? offset + 1 : 0}–{offset + page.values.length} of {page.total}
              </span>
              <button className="btn" disabled={offset + PAGE >= page.total} onClick={() => jump(offset + PAGE)}>
                Next
              </button>
              {page.values.some((row) => row.variable.includes('__FC.')) && (
                <small>__FC shows the last call in the completed scan.</small>
              )}
            </footer>
          )}
        </>
      )}
    </section>
  );
}
