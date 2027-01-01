import { useEffect, useState, useSyncExternalStore } from 'react';
import type { FileBlame } from '@mythos/workbench-sdk';
import { versions } from './bridge';
import { lineEnds } from './library';

export interface SourceFile {
  path: string;
  fullSource: string;
  firstLine: number;
  saved: boolean;
}

const noop = () => () => undefined;
const offline = () => undefined;

/** The executable body can start well after the physical POU header.
 * Suppress stale attribution even when edits only moved declarations. */
export function useLineHistory(file?: SourceFile) {
  const service = versions();
  const revision = useSyncExternalStore(service?.subscribe ?? noop, service?.revision ?? offline);
  const [result, setResult] = useState<{ path: string; revision: string; data: FileBlame }>();
  const path = file?.path;
  const saved = file?.saved;
  useEffect(() => {
    let live = true;
    if (service && revision && path && saved) {
      void service.blame(path).then((data) => {
        if (live) setResult({ path, revision, data });
      }).catch(() => { if (live) setResult(undefined); });
    }
    return () => { live = false; };
  }, [path, revision, service, saved]);
  if (!file || !service || !revision) return;
  const exact = file.saved && result?.revision === revision && result.path === path
    && lineEnds(result.data.source) === lineEnds(file.fullSource);
  return {
    inspect: () => service.inspect(file.path),
    line: (i: number) => {
      if (!file.saved) return { label: 'Unsaved edits', pending: false };
      if (!exact) return;
      const id = result.data.lines[file.firstLine - 1 + i];
      if (id === null) return { label: 'Uncommitted', pending: true };
      const item = id && result.data.commits[id];
      if (!item) return;
      return {
        label: item.author + ' · ' + item.id.slice(0, 8) + ' · ' + item.message,
        date: new Date(item.timestamp * 1000).toLocaleString(),
        pending: false,
      };
    },
  };
}
