import { useEffect, useState } from 'react';
import { ArrowUpRight, Boxes, CalendarClock, FileCode2, RefreshCw, Search } from 'lucide-react';
import { refusalText } from '@mythos/workbench-sdk';
import { host } from './bridge';
import { DATA_CHANGED_EVENT, LIBRARY_CHANGED_EVENT, LIBRARY_EDITOR, projectOf } from './library';
import { PROGRAM_EDITOR, RUNTIME_EDITOR, RUNTIMES_CHANGED_EVENT } from './runtimes';
import { useRuntimes } from './runtimestore';

export const REFERENCES_EDITOR = 'logic-references';

export function findReferences(name: string) {
  host().openEditor(REFERENCES_EDITOR, name);
}

const kinds = { program: 'PRG', function: 'FC', 'function-block': 'FB', interface: 'ITF', gvl: 'GVL' };
const uses = { call: 'Call', instance: 'Instance type', read: 'Read', implements: 'Implements', global: 'Global variable' };

interface Pou {
  name: string;
  kind: keyof typeof kinds;
  language: string;
  source: string;
}
interface Site {
  kind: keyof typeof uses;
  line: number;
  column?: number;
  local_id?: number;
  symbol?: string;
}
interface Report extends Pou {
  files: (Pou & { sites: Site[] })[];
  tasks: { runtime: string; task: string }[];
  blocks: string[];
}

function openSource(pou: Pou) {
  host().openEditor(pou.kind === 'program' ? PROGRAM_EDITOR : LIBRARY_EDITOR, pou.name);
}

function location(site: Site) {
  const text = site.column == null ? 'XML line ' + site.line : 'Ln ' + site.line + ', Col ' + site.column;
  return site.local_id == null ? text : 'Element ' + site.local_id + ' · ' + text;
}

function Results({ report, query }: { report: Report; query: string }) {
  const matches = (value: string) => value.toLowerCase().includes(query.trim().toLowerCase());
  const files = report.files.filter((file) =>
    matches([file.source, kinds[file.kind], file.language, ...file.sites.map((site) => site.symbol)].join(' '))
  );
  const tasks = report.tasks.filter(({ runtime, task }) => matches(runtime + ' ' + task));
  const blocks = report.blocks.filter(matches);
  const canOpenBlock = host().hasModuleEditor?.('data-block');
  const count = files.reduce((sum, file) => sum + file.sites.length, tasks.length + blocks.length);
  const empty = !report.files.length && !report.tasks.length && !report.blocks.length;

  return (
    <>
      <header className="pou-refs__heading">
        <div>
          <h2>{report.name}</h2>
          <span className="muted">{kinds[report.kind]} · {report.language.toUpperCase()} · {report.source}</span>
        </div>
        <button className="btn" onClick={() => openSource(report)}>Open definition <ArrowUpRight size={14} /></button>
      </header>
      <p role="status" className="muted">
        {empty ? 'No direct references in the saved project.' : count === 0 ? 'No references match this filter.'
          : count + (count === 1 ? ' direct reference' : ' direct references')}
      </p>
      {tasks.length > 0 && (
        <section>
          <h3 className="editor__section">Task assignments</h3>
          {tasks.map(({ runtime, task }) => (
            <button key={runtime + '/' + task} className="pou-refs__row" onClick={() => {
              useRuntimes.setState({ focusTask: { id: runtime, task } });
              host().openEditor(RUNTIME_EDITOR, runtime);
            }}>
              <CalendarClock size={16} /><strong>{runtime} › {task}</strong><ArrowUpRight size={14} />
            </button>
          ))}
        </section>
      )}
      {blocks.length > 0 && (
        <section>
          <h3 className="editor__section">Data block instances</h3>
          {blocks.map((name) => (
            <button key={name} className="pou-refs__row" disabled={!canOpenBlock}
              onClick={() => host().openEditor('data-block', name)}>
              <Boxes size={16} /><strong>{name}</strong>
              {canOpenBlock ? <ArrowUpRight size={14} /> : <span>Data editor unavailable</span>}
            </button>
          ))}
        </section>
      )}
      {files.length > 0 && (
        <section>
          <h3 className="editor__section">Source files · {files.length}</h3>
          {files.map((file) => (
            <article key={file.source}>
              <button className="pou-refs__row" onClick={() => openSource(file)} title={'Open ' + file.source}>
                <FileCode2 size={16} /><span className="sr-only">Open </span><strong>{file.name}</strong>
                <span className="muted">{kinds[file.kind]} · {file.language.toUpperCase()}</span>
                <ArrowUpRight size={14} />
              </button>
              <ul>
                {file.sites.map((site, index) => (
                  <li key={index}>
                    <span>{uses[site.kind]} {site.symbol && <code>{site.symbol}</code>}</span>
                    <span className="muted">{location(site)}</span>
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </section>
      )}
    </>
  );
}

export function PouReferences({ project, name }: { project: string; name: string }) {
  const [query, setQuery] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    setReport(undefined);
    setError('');
    const path = '/api/v1/projects/' + encodeURIComponent(project) + '/logic/pous/' + encodeURIComponent(name) + '/references';
    host().api<Report>(path).then((data) => {
      if (!current) return;
      if (data?.name?.toLowerCase() !== name.toLowerCase() || !Array.isArray(data.files) ||
          !Array.isArray(data.tasks) || !Array.isArray(data.blocks)) {
        throw new Error('The controller returned an incomplete reference report.');
      }
      setReport(data);
    }).catch((cause) => {
      if (current) setError(refusalText(cause));
    });
    const events = ['LOGIC_PROGRAMS_CHANGED', 'LOGIC_POU_RENAMED', LIBRARY_CHANGED_EVENT, RUNTIMES_CHANGED_EVENT, DATA_CHANGED_EVENT];
    const stops = events.map((event) => host().events.subscribe(event, (data) => {
      if (projectOf(data) === project) setRefresh((n) => n + 1);
    }));
    return () => {
      current = false;
      stops.forEach((stop) => stop());
    };
  }, [project, name, refresh]);

  return (
    <div className="editor__column pou-refs" aria-label={'References to ' + name} role="region">
      <div className="editor__tools">
        <label>
          <Search size={15} aria-hidden />
          <input type="search" aria-label="Filter references" placeholder="Filter by name, language or symbol"
            value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <button className="btn" onClick={() => setRefresh((n) => n + 1)}>
          <RefreshCw size={14} /> Refresh
        </button>
      </div>
      <div className="editor__scroll">
        <div className="pou-refs__body">
          <p className="muted">Saved project only. Unsaved edits and running builds are excluded.</p>
          {error ? <div role="alert" className="notice notice--bad">References unavailable. {error}</div>
            : report ? <Results report={report} query={query} /> : <p role="status">Finding references…</p>}
        </div>
      </div>
    </div>
  );
}
