import type { Mount } from '@mythos/workbench-sdk';
import { draw } from './draw';
import { readFbd, type FbdPou } from './fbd';
import { FbdPouView } from './FbdView';
import { child, readLadder, tc6Pous, type LdPou } from './ladder';
import { PouView } from './LadderView';
import { readSfc, type SfcPou } from './sfc';
import { SfcPouView } from './SfcView';
import type { DiffMarks } from './DiffMark';

type Diagram = LdPou | SfcPou | FbdPou;
type Symbol = Diagram['elements'][number];

function parse(xml: string): Diagram | undefined {
  // Recovery has already validated XML. Also bound standalone editor callers and
  // refuse ambiguous identities rather than presenting a misleading comparison.
  if (xml.length > 512 * 1024 || /<!DOCTYPE/i.test(xml)) return;
  const nodes = tc6Pous(xml);
  if (!nodes.ok || nodes.pous.length !== 1) return;
  const body = child(nodes.pous[0]!, 'body');
  if (!body) return;
  const parsed = child(body, 'LD') ? readLadder(xml) : child(body, 'SFC') ? readSfc(xml)
    : child(body, 'FBD') ? readFbd(xml) : undefined;
  const pou = parsed?.ok ? parsed.pous[0] : undefined;
  if (!pou || pou.notDrawn.length || pou.elements.length > 512) return;
  const ids = new Set<number>();
  for (const e of pou.elements) {
    if (ids.has(e.localId) || !Number.isSafeInteger(e.localId) ||
      [e.x, e.y, e.width ?? 0, e.height ?? 0].some((v) => !Number.isFinite(v) || Math.abs(v) > 32000) ||
      (e.width ?? 0) < 0 || (e.height ?? 0) < 0) return;
    ids.add(e.localId);
  }
  return pou;
}

const language = (p: Diagram) => 'ld' in p ? 'LD' : 'sfc' in p ? 'SFC' : 'FBD';

// Incoming connections are part of a symbol, so rewiring marks its destination.
// Compare the parsed model, not indentation or attribute order in the XML.
function differences(pou: Diagram | null, other: Diagram | null, side: 'removed' | 'added'): DiffMarks {
  const marks = new Map<number, 'removed' | 'added' | 'modified'>();
  const peers = new Map<number, Symbol>();
  if (other && pou && language(pou) === language(other)) {
    for (const e of other.elements) peers.set(e.localId, e);
  }
  for (const e of pou?.elements ?? []) {
    const peer = peers.get(e.localId);
    if (!peer || peer.kind !== e.kind) marks.set(e.localId, side);
    else if (JSON.stringify(peer) !== JSON.stringify(e)) marks.set(e.localId, 'modified');
  }
  return marks;
}

function Revision({ pou, side, marks }: { pou: Diagram | null; side: 'Before' | 'After'; marks: DiffMarks }) {
  return <section aria-label={side}>
    <header><strong>{side}</strong>{pou && <span>{pou.name} · {language(pou)}</span>}</header>
    <div className="logic-diff__pane" tabIndex={0} role="region" aria-label={side + ' diagram'}>
      {!pou ? 'File absent' : !pou.elements.length ? 'Empty diagram' :
        'ld' in pou ? <PouView pou={pou} live={null} diagnostics={[]} marks={marks} /> :
          'sfc' in pou ? <SfcPouView pou={pou} live={null} diagnostics={[]} changes={marks} /> :
            <FbdPouView pou={pou} live={null} diagnostics={[]} marks={marks} />}
    </div>
  </section>;
}

export function DiagramDiff({ before, after }: { before: Diagram | null; after: Diagram | null }) {
  const left = differences(before, after, 'removed');
  const right = differences(after, before, 'added');
  const count = (marks: DiffMarks, kind: string) => Array.from(marks.values()).filter((v) => v === kind).length;
  return <div className="logic-diff" data-testid="diagram-comparison">
    <div className="logic-diff__legend">
      <span data-change="added">+ {count(right, 'added')} added</span>
      <span data-change="removed">− {count(left, 'removed')} removed</span>
      <span data-change="modified">Δ {count(right, 'modified')} modified</span>
    </div>
    <div className="logic-diff__sides">
      <Revision pou={before} side="Before" marks={left} />
      <Revision pou={after} side="After" marks={right} />
    </div>
    <p>{!left.size && !right.size && 'No visible symbol changes. '}Matched by local ID. Check XML for declarations, named bodies and other changes.</p>
  </div>;
}

export function compareXml(before: string | null, after: string | null): Mount<void> | undefined {
  const left = before === null ? null : parse(before);
  const right = after === null ? null : parse(after);
  if (left === undefined || right === undefined || (!left && !right)) return;
  return (container) => draw(container, <DiagramDiff before={left} after={right} />);
}
