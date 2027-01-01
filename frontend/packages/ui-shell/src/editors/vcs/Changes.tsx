import { useMemo, useState } from 'react';
import { CheckCircle2, FileCode2 } from 'lucide-react';
import { ModuleMount } from '../../modules/ModuleMount';
import { useModuleUi } from '../../modules/registry';

export interface Patch {
  diff?: string;
  truncated?: boolean;
  xml_sources?: Record<string, { before: string | null; after: string | null }>;
}

function parsePatch(patch: string) {
  return patch.split(/(?=^diff --git )/m).filter(Boolean).map((part) => {
    const path = /^diff --git a\/(.+) b\/\1$/m.exec(part)?.[1] ?? 'Changes';
    const lines = part.replace(/\n$/, '').split('\n');
    const start = lines.findIndex((line) => line.startsWith('@@'));
    let added = 0, removed = 0, before = 0, after = 0;
    const rows = (start < 0 ? lines.slice(path === 'Changes' ? 0 : 1) : lines.slice(start)).map((text) => {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
      if (hunk) {
        before = Number(hunk[1]);
        after = Number(hunk[2]);
      }
      const tone = text.startsWith('+') ? 'add' : text.startsWith('-') ? 'remove' : text.startsWith(' ') ? 'context' : 'meta';
      if (tone === 'add') added++;
      if (tone === 'remove') removed++;
      return { text, tone, old: tone === 'remove' || tone === 'context' ? before++ : '',
        next: tone === 'add' || tone === 'context' ? after++ : '' };
    });
    return { path, rows, added, removed };
  });
}

export function Changes({ result }: { result: Patch }) {
  const files = useMemo(() => parsePatch(result.diff ?? ''), [result.diff]);
  const [index, setIndex] = useState(0);
  const file = files[index] ?? files[0];
  const [raw, setRaw] = useState(false);
  const editors = useModuleUi((state) => state.editors);
  const sources = file && result.xml_sources?.[file.path];
  const diagram = useMemo(() => {
    if (!sources) return;
    for (const { item } of editors) {
      try {
        const mount = item.compareXml?.(sources.before, sources.after);
        if (mount) return mount;
      } catch { /* A module may decline an unfamiliar document. Keep the patch. */ }
    }
  }, [editors, sources]);
  const select = (i: number) => { setRaw(false); setIndex(i); };
  return <>
    {result.truncated && <p className="form__error" role="alert">Partial diff. Inspect the remaining changes in Git.</p>}
    {!file ? !result.truncated && <div className="recovery-empty"><CheckCircle2 size={22} aria-hidden />No recorded differences.</div> :
      <div className="git-changes">
        <nav aria-label="Changed files">
          <h4>Changed files <span>{files.length}</span></h4>
          {files.map((item, i) => <button key={item.path} aria-pressed={file === item} title={item.path} onClick={() => select(i)}>
            <FileCode2 size={15} aria-hidden /><span>{item.path.split('/').pop()}</span>
            <small>{item.path.split('/').slice(0, -1).join('/')}</small>
          </button>)}
        </nav>
        <div className="git-file">
          <div className="git-file-header"><FileCode2 size={15} aria-hidden /><strong>{file.path}</strong>
            <select aria-label="Changed file" value={file.path} onChange={(e) => select(e.target.selectedIndex)}>
              {files.map((item) => <option key={item.path}>{item.path}</option>)}
            </select>
            {diagram && <div role="group" aria-label="Diff view" className="git-view">
              <button aria-pressed={!raw} onClick={() => setRaw(false)}>Diagram</button>
              <button aria-pressed={raw} onClick={() => setRaw(true)}>XML</button>
            </div>}
            <span className="git-added">+{file.added}</span><span className="git-removed">−{file.removed}</span>
          </div>
          {!diagram && file.path.toLowerCase().endsWith('.xml') &&
            <p className="git-fallback">Diagram unavailable for this file. Showing XML changes.</p>}
          {diagram && !raw ? <ModuleMount mount={diagram} context={undefined} deps={[]} /> :
          <pre key={file.path} className="git-diff" aria-label="Git diff" tabIndex={0}><code>
            {file.rows.map((row, i) => <span key={i} className={`git-diff__${row.tone}`}>
              <i aria-hidden>{row.old}</i><i aria-hidden>{row.next}</i>{row.text}{'\n'}
            </span>)}
          </code></pre>}
        </div>
      </div>}
  </>;
}
