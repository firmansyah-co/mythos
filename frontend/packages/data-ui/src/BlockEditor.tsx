// The editor of one data block: its type and whether it is retained, saved and deleted through
// the data module; its layout, size and members exactly as the module answered them; how each
// runtime of the project's runtimes configuration that carries it compares with it; and its live
// values in each loaded runtime that holds it, read only. What is shown as saved is the module's
// last list, never what was chosen here.

import { useEffect, useId, useMemo, useReducer } from 'react';
import { RefreshCw, Save, Trash2 } from 'lucide-react';
import {
  currencyOf,
  formatVariable,
  hasOneValue,
  monotonicNow,
  taskCurrencyOf,
  WATCH_POLL_MS,
  type Currency,
  type WatchedValue,
} from '@mythos/workbench-sdk';
import {
  mayEngineer,
  useActive,
  WITHHELD,
  type BlockAnswer,
  type ForcedValue,
  type LiveAnswer,
  type LoadedRuntime,
  type RuntimeBlock,
} from './bridge';
import { answeredOfBuilt, blockWatch, heldBlock, WATCH_BOUND, whoseRuntime, type LiveRow } from './live';
import {
  carried,
  compareBlock,
  comparisonText,
  INSTANCE_NOT_LAID_OUT,
  layoutText,
  NOT_CHECKING,
  NOT_KNOWN,
  retainOf,
  sameName,
  UNREAD_TEXT,
  whereOf,
} from './model';
import { StateReasons } from './reasons';
import {
  chosen,
  isBlockDirty,
  liveKey,
  LOADED_STALE_AFTER_MS,
  savedBlock,
  useData,
  type BlockDoc,
  type LiveWatch,
} from './store';

/** Said before a block is deleted: the data module's own words for what follows (it never sees programs). */
export const deleteBlockQuestion = (name: string) =>
  `Delete data block ${name}? A program that declares it no longer compiles; nothing is rebuilt.`;

/** The heading of the comparison: configured, which is not running. */
export const RUNTIMES_HEADING = "Configured in the project's runtimes";

/** Why the saved block's layout is not known, when it is not. */
function whyNotKnown(saved: BlockAnswer | null, blocksOk: boolean | null): string {
  if (saved === null) return 'the block is not saved';
  if (saved.instance !== undefined) return INSTANCE_NOT_LAID_OUT;
  return blocksOk === false ? NOT_CHECKING : 'the module answered none';
}

/** What a block of a function block is, said where one is chosen or saved (ADR-014 §2.6). */
export const INSTANCE_HINT =
  'A block of a function block is that instance: the one program that calls it writes all of it, and another program reads it declared VAR_EXTERNAL CONSTANT.';

/**
 * A block the save answered as changed, as the notice names it. An instance of a function block
 * is said to be one: the module does not lay it out, so "laid out anew" is not known of it.
 */
function changedName(name: string, blocks: BlockAnswer[] | null): string {
  const block = blocks?.find((b) => sameName(b.name, name));
  return block?.instance === undefined ? name : `${name} (an instance of a function block: its layout is ${NOT_KNOWN} here)`;
}

/** The type and retain fields. Nothing is chosen for a new block: the module asks both. */
function Choice({ doc, saved, may }: { doc: BlockDoc; saved: BlockAnswer | null; may: boolean }) {
  const types = useData((state) => state.types);
  const typesError = useData((state) => state.typesError);
  const functionBlocks = useData((state) => state.functionBlocks);
  const libraryProblem = useData((state) => state.libraryProblem);
  const editBlock = useData((state) => state.editBlock);
  const { type, retain } = chosen(doc, saved);
  const disabled = !may || doc.busy !== null;
  const retainLabel = useId();
  // The function blocks of the library the module listed. A type of the project comes first, as
  // the module has it: a function block of a type's name is not offered beside the type.
  const blocks = (functionBlocks ?? []).filter((f) => !(types ?? []).some((t) => sameName(t, f.name)));
  // The types the module listed, and the chosen or saved one when neither list has it.
  const options = [...(types ?? [])];
  for (const extra of [type, saved?.type ?? null]) {
    if (extra !== null && !options.some((t) => sameName(t, extra)) && !blocks.some((f) => sameName(f.name, extra))) {
      options.push(extra);
    }
  }
  const ofFunctionBlock = type !== null && blocks.some((f) => sameName(f.name, type));
  return (
    <div className="data-block-form">
      <label className="field">
        <span className="field__label">Type</span>
        <select
          aria-label="Type"
          data-testid="block-type"
          value={type ?? ''}
          disabled={disabled}
          onChange={(event) => editBlock(doc.name, { type: event.target.value })}
        >
          {type === null && (
            <option value="" disabled>
              Choose a type
            </option>
          )}
          {options.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
          {blocks.length > 0 && (
            <optgroup label="Function blocks of the library">
              {blocks.map((f) => (
                <option key={`function-block-${f.name}`} value={f.name}>
                  {f.name} (function block, library source {f.source})
                </option>
              ))}
            </optgroup>
          )}
        </select>
        {typesError !== null && (
          <span className="field__error" data-testid="block-types-error">
            The user types could not be read: {typesError}
          </span>
        )}
        {libraryProblem !== null && (
          <span className="field__error" data-testid="block-library-problem">
            {functionBlocks === null
              ? `Which function blocks the library declares is ${NOT_KNOWN}: ${libraryProblem}`
              : `The function blocks of a library source that could not be read are ${NOT_KNOWN}: ${libraryProblem}`}
          </span>
        )}
        {ofFunctionBlock && (
          <span className="field__hint" data-testid="block-instance-hint">
            {INSTANCE_HINT}
          </span>
        )}
      </label>
      <fieldset
        className="field data-block-form__retain"
        disabled={disabled}
        data-testid="block-retain"
        aria-labelledby={retainLabel}
      >
        <span className="field__label" id={retainLabel}>
          Retain
        </span>
        <label className="settings__check">
          <input
            type="radio"
            name={`retain-${doc.name}`}
            data-testid="block-retain-yes"
            checked={retain === true}
            onChange={() => editBlock(doc.name, { retain: true })}
          />
          Retained: its values are kept across a warm restart
        </label>
        <label className="settings__check">
          <input
            type="radio"
            name={`retain-${doc.name}`}
            data-testid="block-retain-no"
            checked={retain === false}
            onChange={() => editBlock(doc.name, { retain: false })}
          />
          Not retained
        </label>
        {retain === null && (
          <span className="field__hint" data-testid="block-retain-none">
            Not chosen: the data module asks for it.
          </span>
        )}
      </fieldset>
    </div>
  );
}

/** The saved block's layout, size and members, as the module answered them; NOT KNOWN with why otherwise. */
function Layout({ saved, dirty }: { saved: BlockAnswer | null; dirty: boolean }) {
  const blocksOk = useData((state) => state.blocksOk);
  const known = saved !== null && saved.layout !== undefined;
  const why = whyNotKnown(saved, blocksOk);
  return (
    <>
      {dirty && saved !== null && (
        <p className="muted editor__footnote" data-testid="block-layout-of-saved">
          The layout below is of the saved block, not of what is chosen above.
        </p>
      )}
      <dl className="props">
        <dt>Layout</dt>
        <dd className="mono" data-testid="block-layout">
          {saved === null ? NOT_KNOWN : layoutText(saved)}
        </dd>
        <dt>Size</dt>
        <dd className="mono" data-testid="block-size">
          {saved?.size === undefined ? NOT_KNOWN : `${saved.size} bytes`}
        </dd>
      </dl>
      {saved?.instance !== undefined && (
        <p className="muted editor__footnote" data-testid="block-instance">
          An instance of function block {saved.type}, declared in library source {saved.instance.source}. The layout a
          runtime was built with is in the runtimes below.
        </p>
      )}
      {!known && (
        <p className="muted editor__footnote" data-testid="block-not-known">
          Layout, size and members are {NOT_KNOWN}: {why}.
        </p>
      )}
      {!known && saved !== null && <StateReasons />}
      {saved?.members === undefined ? (
        <p className="muted editor__footnote" data-testid="block-members-unknown">
          Members: {NOT_KNOWN}: {why}.
        </p>
      ) : (
        <table className="grid" aria-label="Members">
          <thead>
            <tr>
              <th>Member</th>
              <th>Type</th>
              <th>Offset</th>
              <th>Size</th>
            </tr>
          </thead>
          <tbody>
            {saved.members.map((member) => (
              <tr key={member.name} data-testid="block-member">
                <td>{member.name}</td>
                <td className="mono">{member.type}</td>
                <td className="mono">{member.offset}</td>
                <td className="mono">{member.size}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted editor__footnote">
        Members are the block&apos;s top-level members only; the members of a member are not listed.
      </p>
    </>
  );
}

/** Each configured runtime carrying the block, and what agrees or differs. Read only. */
function Runtimes({ name, saved }: { name: string; saved: BlockAnswer | null }) {
  const runtimes = useData((state) => state.runtimes);
  const runtimesError = useData((state) => state.runtimesError);
  const blocksOk = useData((state) => state.blocksOk);
  const blocks = useData((state) => state.blocks);
  const readRuntimes = useData((state) => state.readRuntimes);
  // While the project's blocks are not read, whether it has this one is not known: nothing is compared.
  const verdict = (configured: RuntimeBlock) =>
    blocks === null ? UNREAD_TEXT : comparisonText(compareBlock(saved, blocksOk === true, configured));

  let body;
  if (runtimesError !== null) {
    body = (
      <p className="notice notice--bad" data-testid="runtimes-error">
        The project&apos;s runtimes configuration could not be read: {runtimesError}. Which runtimes carry this block is{' '}
        {NOT_KNOWN}.
      </p>
    );
  } else if (runtimes === null) {
    body = <p className="muted editor__footnote">Reading the project&apos;s runtimes configuration…</p>;
  } else {
    const rows = runtimes.flatMap((instance) => {
      const configured = carried(instance, name);
      return configured === null ? [] : [{ id: instance.id, configured }];
    });
    body =
      rows.length === 0 ? (
        <p className="muted editor__footnote" data-testid="runtimes-none">
          No runtime of this project carries this block.
        </p>
      ) : (
        <>
          <table className="grid" aria-label="Runtimes that carry this block">
            <thead>
              <tr>
                <th>Runtime</th>
                <th>Type there</th>
                <th>Layout there</th>
                <th>Retain there</th>
                <th>Against the saved block</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ id, configured }) => (
                <tr key={id} data-testid={`runtime-row-${id}`}>
                  <td>{id}</td>
                  <td className="mono">{configured.type}</td>
                  <td className="mono">{configured.layout}</td>
                  <td>{retainOf(configured) ? 'retained' : 'not retained'}</td>
                  <td data-testid="runtime-verdict">{verdict(configured)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted editor__footnote" data-testid="runtimes-footnote">
            An initial value changed in the type is not seen here: build the programs again to be sure.
          </p>
        </>
      );
  }

  return (
    <>
      <h3 className="editor__section" data-testid="runtimes-heading">
        {RUNTIMES_HEADING}
      </h3>
      <p className="muted editor__footnote">
        <span data-testid="runtimes-note">
          The configuration as the project saved it. Whether the controller runs this project and that configuration is
          not shown here.
        </span>{' '}
        <button type="button" className="btn btn--flat" data-testid="runtimes-read" onClick={() => void readRuntimes()}>
          <RefreshCw size={13} aria-hidden /> Read again
        </button>
      </p>
      {body}
    </>
  );
}

/** The heading of the live values: of loaded runtimes, which is running, not configured. */
export const LIVE_HEADING = 'Live values, per runtime';

/** Whose value a cell shows, under every table of live values. */
export const LIVE_NOTE =
  "Each value is the member as its writer's task last completed a run, or as a setpoint written since set it, the value every other program of the runtime takes: read from the writer's own copy. The runtime has no read of its master copy.";

/** Said instead of any value while the project the controller runs is not known. */
export const ACTIVE_NOT_KNOWN = 'The project the controller runs is not known: no value of this block is shown.';

/** Said of the loaded runtimes `ids` the core lists with no project (`project: null`): whose they are is not said. */
export const projectUnsaid = (ids: readonly string[]) =>
  `The controller does not say which project ${ids.length === 1 ? `runtime ${ids[0]} is` : `runtimes ${ids.join(', ')} are`} of, so ${
    ids.length === 1 ? 'it is' : 'they are'
  } not read as this project's.`;

/** Said instead of a value when the watch answered of other programs than its names were built for. */
export const PROGRAMS_CHANGED =
  "The runtime's programs changed since its names were read: no value is shown until its runtimes are read again.";

/** Draw again at `atMs` (`monotonicNow`), when something judged now stops holding then; never when `null`. */
function useJudgeAt(atMs: number | null): void {
  const [turn, judgeAgain] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (atMs === null) return undefined;
    // Past the instant, never at it: still holding then, it is judged again at the next turn.
    const timer = setTimeout(judgeAgain, Math.max(0, atMs - monotonicNow()) + 1);
    return () => clearTimeout(timer);
  }, [atMs, turn]);
}

/** Whether the values of `answer` are current for the program `row` is read from (ADR-013 §2.8). */
function currencyFor(runtime: LoadedRuntime, watch: LiveWatch | undefined, row: LiveRow, nowMs: number): Currency | null {
  if (!watch || watch.answer === null || watch.sentAtMs === null || row.readFrom === null) return null;
  // A runtime with its tasks written out is judged by the task that runs the program read from.
  return Array.isArray(runtime.tasks)
    ? taskCurrencyOf(watch.answer, row.readFrom, watch.sentAtMs, nowMs)
    : currencyOf(watch.answer, watch.sentAtMs, runtime, nowMs);
}

/** A value cell: its words, its state and why. */
function cell(dataState: 'live' | 'stopped' | 'unknown' | 'none' | 'absent', text: string, title?: string, flag?: string) {
  const tone = dataState === 'live' ? 'live' : dataState === 'stopped' ? 'stale' : 'none';
  return (
    <span className={`mono tagvalue--${tone}`} data-testid="live-value" data-state={dataState} title={title}>
      {text}
      {flag && <span className="tagvalue__flag">{flag}</span>}
    </span>
  );
}

/** One member's value in one runtime. Only a value of a current answer in RUN is shown as live. */
function LiveValue({
  row,
  answer,
  watch,
  currency,
  stale,
  changed,
}: {
  row: LiveRow;
  answer: LiveAnswer | null;
  watch: LiveWatch | undefined;
  currency: Currency | null;
  stale: boolean;
  /** The watch answered of other programs than its names were built for. */
  changed: boolean;
}) {
  if (row.asked === null) {
    return hasOneValue(row.type) ? cell('none', 'NOT READ', row.why ?? undefined) : cell('none', '—', row.why ?? undefined);
  }
  // What the runtimes last said is no longer known to be so: neither are its values.
  if (stale) return cell('unknown', 'UNKNOWN', 'The runtimes can no longer be read.');
  if (changed) return cell('unknown', 'UNKNOWN', PROGRAMS_CHANGED);
  if (!watch) return cell('none', '—', 'Not read yet.');
  if (answer === null) return cell('unknown', 'UNKNOWN', watch.error?.words);
  if (currency === null || !currency.current) {
    return cell('unknown', 'UNKNOWN', `The values are not current. ${currency?.why ?? 'When they were read is not known.'}`);
  }
  const asked = row.asked.toLowerCase();
  const found: WatchedValue | undefined = answer.values.find((value) => value.variable.toLowerCase() === asked);
  if (!found) return cell('none', '—', 'The runtime did not answer this member.');
  if (found.error !== null || found.type === null) {
    return found.error?.startsWith('the program has no variable')
      ? cell('absent', 'not in the running program', found.error)
      : cell('none', found.error ?? '—', found.error ?? undefined);
  }
  const text = formatVariable(found.type, found.value);
  if (text === null) return cell('none', '—', 'The runtime sent something that is not a value of its type.');
  const mode = answer.state.mode;
  if (found.forced === true && mode === 'run') {
    const title =
      row.writer !== null
        ? `An engineer holds this member at this value in program ${row.readFrom}: every program of the runtime takes it.`
        : `An engineer holds this member at this value in program ${row.readFrom}: no program writes it, so only ${row.readFrom} runs on it.`;
    return (
      <span className="mono tagvalue--live" data-testid="live-value" data-state="live" data-forced="true" title={title}>
        {text}
        <span className="tagvalue__flag" data-testid="live-forced">
          FORCED
        </span>
      </span>
    );
  }
  return mode === 'run'
    ? cell('live', text, currency.note)
    : cell('stopped', text, 'The runtime is not running: this is the value it stopped with.', mode.toUpperCase());
}

/** The forces the runtime lists on member `member` of `block` in a program other than `readFrom`'s copy. */
function forcedElsewhere(forced: ForcedValue[] | undefined, block: string, row: LiveRow): Array<{ program: string; value: string }> {
  if (!Array.isArray(forced) || row.readFrom === null) return [];
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  return forced.flatMap((f) => {
    if (typeof f?.variable !== 'string') return [];
    const parts = f.variable.split('.');
    if (parts.length !== 3) return [];
    const [program, inBlock, member] = parts as [string, string, string];
    if (!same(inBlock, block) || !same(member, row.member) || same(program, row.readFrom!)) return [];
    const value = formatVariable(row.type, f.value) ?? JSON.stringify(f.value);
    return [{ program: program.trim(), value }];
  });
}

/** The live values of block `name` in one loaded runtime that holds it, as its watch answers them. */
function RuntimeLive({
  runtime,
  name,
  saved,
  stale,
}: {
  runtime: LoadedRuntime;
  name: string;
  saved: BlockAnswer | null;
  stale: boolean;
}) {
  const projectId = useData((state) => state.projectId);
  const readLive = useData((state) => state.readLive);
  const holdLive = useData((state) => state.holdLive);
  const { names, rows, unread, programs } = useMemo(() => blockWatch(runtime, name), [runtime, name]);
  const held = useMemo(() => heldBlock(runtime, name), [runtime, name]);
  const id = runtime.id;
  // The list as the core keys it: the same names asked again are the same watch.
  const key = liveKey(id, names);
  const watch = useData((state) => state.live[key]);

  useEffect(() => {
    const list = JSON.parse(key)[1] as string[];
    if (projectId === null || list.length === 0) return undefined;
    const release = holdLive(id, list);
    void readLive(id, list);
    const timer = setInterval(() => void readLive(id, list), WATCH_POLL_MS);
    return () => {
      clearInterval(timer);
      release();
    };
  }, [projectId, id, key, readLive, holdLive]);

  const nowMs = monotonicNow();
  // An answer of other programs than the names were built for is not read by them: the list of
  // runtimes is older than the answer, and the next read of it builds the names again.
  const changed = watch?.answer != null && !answeredOfBuilt(programs, watch.answer);
  const answer = changed ? null : (watch?.answer ?? null);
  const used = changed ? undefined : watch;
  const currencies = rows.map((row) => currencyFor(runtime, used, row, nowMs));
  const untils = currencies.flatMap((c) => (c?.current ? [c.untilMs] : []));
  useJudgeAt(untils.length === 0 ? null : Math.min(...untils));

  const caption = `Runtime ${id}, ${String(runtime.mode).toUpperCase()}${stale ? ', LAST KNOWN' : ''}`;
  const differs =
    held !== null && saved?.layout !== undefined && held.layout.toLowerCase() !== saved.layout.toLowerCase();
  return (
    <>
      {differs && (
        <p className="notice notice--warn" data-testid="live-layout-differs">
          Runtime {id} runs this block laid out as {held.layout}; the saved block is laid out as {saved?.layout}. Build and
          load its programs again to run the saved one.
        </p>
      )}
      {changed && (
        <p className="notice notice--warn" data-testid="live-programs-changed">
          Runtime {id} now runs {watch?.answer?.state.program ?? 'programs it does not name'}; its names were read for{' '}
          {programs.length === 0 ? 'no program' : programs.join(', ')}. {PROGRAMS_CHANGED}
        </p>
      )}
      {watch?.answer === null && watch.error !== null && (
        <p className="notice notice--bad" data-testid="live-refused">
          {watch.error.status === null
            ? `The watch got no answer: ${watch.error.words}. Values are UNKNOWN.`
            : `The controller refused the watch: ${watch.error.words}. Values are UNKNOWN.`}
        </p>
      )}
      <table className="grid" data-testid={`live-runtime-${id}`} aria-label={`Live values in runtime ${id}`}>
        <caption data-testid="live-caption">{caption}</caption>
        <thead>
          <tr>
            <th>Member</th>
            <th>Type</th>
            <th>Writer</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          {rows.flatMap((row, index) => {
            const currency = currencies[index] ?? null;
            const elsewhere =
              !stale && answer !== null && currency?.current === true
                ? forcedElsewhere(answer.state.forced, held?.name ?? name, row)
                : [];
            return [
              <tr key={row.member} data-testid="live-row" data-member={row.member}>
                <td>{row.member}</td>
                <td className="mono">{row.type}</td>
                <td data-testid="live-writer">{row.writer ?? 'none: initial or kept value'}</td>
                <td>
                  <LiveValue row={row} answer={answer} watch={used} currency={currency} stale={stale} changed={changed} />
                </td>
              </tr>,
              ...elsewhere.map((f) => (
                <tr key={`${row.member}@${f.program}`} data-testid="live-forced-elsewhere" data-member={row.member}>
                  <td colSpan={4} className="muted">
                    Forced in program {f.program}&apos;s copy at {f.value}: {f.program} runs on it; the value above does not
                    hold it.
                  </td>
                </tr>
              )),
            ];
          })}
        </tbody>
      </table>
      {unread > 0 && (
        <p className="muted editor__footnote" data-testid="live-bound">
          {names.length + unread} members of this block have a value; a watch reads at most {WATCH_BOUND}, so {unread} are
          not read.
        </p>
      )}
    </>
  );
}

/**
 * Whether any loaded runtime is project `projectId`'s (`mine`); else whether one may be, which is
 * not known (`unknown`); else none is (`elsewhere`). With no runtime loaded, the project the
 * controller runs says it, as before the core listed each runtime's project.
 */
function liveGate(loaded: readonly LoadedRuntime[], active: string | null | undefined, projectId: string | null): 'mine' | 'unknown' | 'elsewhere' {
  if (projectId === null) return 'unknown';
  if (loaded.length === 0) return active === undefined ? 'unknown' : active === projectId ? 'mine' : 'elsewhere';
  const whose = loaded.map((runtime) => whoseRuntime(runtime, active, projectId));
  if (whose.includes('mine')) return 'mine';
  return whose.includes('unknown') ? 'unknown' : 'elsewhere';
}

/**
 * Why no loaded runtime shows block `name` while one of this project's is loaded: none of this
 * project's holds it, and the others are not read, each kind said for what it is.
 */
function notMine(loaded: readonly LoadedRuntime[], active: string | null | undefined, projectId: string | null): string {
  const others = loaded.filter((runtime) => projectId === null || whoseRuntime(runtime, active, projectId) !== 'mine');
  if (others.length === 0) return 'No loaded runtime holds this block, so it has no value: a data block has values only in a runtime whose programs declare it.';
  const unsaid = others.filter((runtime) => runtime.project === null).map((runtime) => runtime.id);
  const elsewhere = others.length > unsaid.length;
  return [
    'No loaded runtime of this project holds this block, so it has no value here: a data block has values only in a runtime whose programs declare it.',
    ...(elsewhere ? ["Runtimes the controller lists as another project's are not read."] : []),
    ...(unsaid.length > 0 ? [projectUnsaid(unsaid)] : []),
  ].join(' ');
}

/**
 * The live values of block `name` in each runtime the controller has loaded that holds it: read
 * only, for every role. Nothing is shown of a runtime of another project, nor of any runtime while
 * the project the controller runs is not known, and nothing is written.
 */
function LiveValues({ name, saved }: { name: string; saved: BlockAnswer | null }) {
  const projectId = useData((state) => state.projectId);
  const loaded = useData((state) => state.loaded);
  const loadedError = useData((state) => state.loadedError);
  const loadedAtMs = useData((state) => state.loadedAtMs);
  const holdLoaded = useData((state) => state.holdLoaded);
  const active = useActive((state) => state.activeProjectId);

  // One poll of the loaded runtimes for every open editor: each holds it while shown.
  useEffect(() => (projectId === null ? undefined : holdLoaded()), [projectId, holdLoaded]);

  const staleAtMs = loadedAtMs === null ? null : loadedAtMs + LOADED_STALE_AFTER_MS;
  const stale = loaded !== null && (staleAtMs === null || monotonicNow() > staleAtMs);
  useJudgeAt(stale ? null : staleAtMs);

  const gate = loaded === null ? null : liveGate(loaded, active, projectId);
  let body;
  if (loaded === null) {
    body =
      loadedError !== null ? (
        <p className="notice notice--bad" data-testid="live-none">
          The controller&apos;s runtimes could not be read: {loadedError}. Values are UNKNOWN.
        </p>
      ) : (
        <p className="muted editor__footnote" data-testid="live-reading">
          Reading the controller&apos;s runtimes…
        </p>
      );
  } else if (gate === 'unknown') {
    // Whose a runtime is, is said by the project the core lists it as started for or, for a list
    // that does not give it (a core older than the field), by the project the controller runs.
    // Listed with no project, or without the field while the project it runs is not known,
    // nothing is watched and nothing is shown.
    const unsaid = loaded.filter((runtime) => runtime.project === null).map((runtime) => runtime.id);
    body = (
      <p className="muted editor__footnote" data-testid="live-none">
        {unsaid.length > 0 ? `${projectUnsaid(unsaid)} No value of this block is shown.` : ACTIVE_NOT_KNOWN}
      </p>
    );
  } else if (gate === 'elsewhere') {
    body = (
      <p className="muted editor__footnote" data-testid="live-none">
        {active !== undefined && active !== projectId
          ? active === null
            ? 'The controller runs no project: this block has no value.'
            : `The controller runs another project (${active}): no value of this block is shown.`
          : "The runtimes the controller lists are another project's: no value of this block is shown."}
      </p>
    );
  } else {
    // Only this project's runtimes: nothing of another project's is shown.
    const holders = loaded.filter((runtime) => projectId !== null && whoseRuntime(runtime, active, projectId) === 'mine' && heldBlock(runtime, name) !== null);
    body =
      holders.length === 0 ? (
        <p className="muted editor__footnote" data-testid="live-none">
          {notMine(loaded, active, projectId)}
        </p>
      ) : (
        <>
          {holders.map((runtime) => (
            <RuntimeLive key={runtime.id} runtime={runtime} name={name} saved={saved} stale={stale} />
          ))}
          <p className="muted editor__footnote" data-testid="live-note">
            {LIVE_NOTE}
          </p>
        </>
      );
  }

  return (
    <>
      <h3 className="editor__section" data-testid="live-heading">
        {LIVE_HEADING}
      </h3>
      {loaded !== null && stale && (
        <p className="muted editor__footnote" data-testid="live-stale">
          The runtimes can no longer be read{loadedError === null ? '' : `: ${loadedError}`}. What follows is the last
          known.
        </p>
      )}
      {body}
    </>
  );
}

export function BlockEditor({ name, onRemoved }: { name: string; onRemoved: (name: string) => void }) {
  const doc = useData((state) => state.blockDocs[name]);
  const projectId = useData((state) => state.projectId);
  const blocks = useData((state) => state.blocks);
  const blocksError = useData((state) => state.blocksError);
  const saved = useData((state) => savedBlock(state, name));
  const openBlock = useData((state) => state.openBlock);
  const saveBlock = useData((state) => state.saveBlock);
  const removeBlock = useData((state) => state.removeBlock);
  const readRuntimes = useData((state) => state.readRuntimes);
  const missing = doc === undefined;

  useEffect(() => {
    if (missing && projectId !== null) openBlock(name);
  }, [missing, projectId, name, openBlock]);
  // The configuration is read again each time the editor opens: nothing announces a change of it.
  useEffect(() => {
    if (projectId !== null) void readRuntimes();
  }, [projectId, readRuntimes]);

  if (!doc) return <p className="editor__loading muted">Opening {name}…</p>;
  if (!doc.isNew && blocks === null) {
    return blocksError === null ? (
      <p className="editor__loading muted">Reading the data blocks…</p>
    ) : (
      <div className="notice notice--bad" role="alert" data-testid="block-read-error">
        <p>The data blocks could not be read: {blocksError}</p>
      </div>
    );
  }

  const may = mayEngineer();
  const dirty = isBlockDirty(doc, saved);
  const working = doc.busy !== null;
  const { type, retain } = chosen(doc, saved);
  const refusal = doc.refusal;

  if (!doc.isNew && saved === null && !dirty && doc.elsewhere === null) {
    return (
      <div className="notice notice--bad" role="alert" data-testid="block-missing">
        <p>The project has no data block {name}.</p>
      </div>
    );
  }

  return (
    <div className="editor__column" data-testid="block-editor">
      <div className="editor__tools">
        {may && (
          <button
            type="button"
            className="btn btn--primary"
            disabled={!dirty || working || type === null || retain === null}
            onClick={() => void saveBlock(name)}
            data-testid="block-save"
          >
            <Save size={13} aria-hidden /> Save
          </button>
        )}
        {may && !doc.isNew && (
          <button
            type="button"
            className="btn"
            disabled={working}
            data-testid="block-delete"
            onClick={() => {
              if (!window.confirm(deleteBlockQuestion(name))) return;
              void removeBlock(name).then((gone) => {
                if (gone) onRemoved(name);
              });
            }}
          >
            <Trash2 size={13} aria-hidden /> Delete
          </button>
        )}
        {may && <span className="toolbar__sep" aria-hidden />}
        {doc.isNew && (
          <span className="badge badge--warn" data-testid="block-new">
            NOT SAVED YET
          </span>
        )}
        {dirty && !doc.isNew && (
          <span className="badge badge--warn" data-testid="block-unsaved">
            UNSAVED
          </span>
        )}
        {!may && (
          <span className="muted" data-testid="block-read-only">
            Only an engineer changes data blocks.
          </span>
        )}
      </div>
      {doc.elsewhere !== null && (
        <div className="notice notice--warn" role="alert" data-testid="block-elsewhere">
          <p>
            {doc.elsewhere === 'deleted'
              ? `${name} was deleted elsewhere since it was opened; to make it again, choose its type and retain and save.`
              : `${name} was changed elsewhere since it was opened; saving replaces that change.`}
          </p>
        </div>
      )}
      {refusal && (
        <div className="notice notice--bad" role="alert" data-testid={refusal.of === 'save' ? 'save-refused' : 'delete-refused'}>
          <div>
            <p data-testid="block-refusal-error">{refusal.refusal.error}</p>
            {refusal.refusal.withheld && <p data-testid="refusal-withheld">{WITHHELD}</p>}
            {refusal.refusal.diagnostics && (
              <ul className="data-diagnostics" aria-label="Why it was refused">
                {refusal.refusal.diagnostics.map((d, index) => (
                  <li key={index} data-testid="block-refusal-diagnostic">
                    <span className="mono">{whereOf(d)}</span> {d.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      {doc.saveAnswer && (
        <div className="notice" data-testid="block-save-answer">
          <p>
            {doc.saveAnswer.created ? 'Saved; the module made the block.' : 'Saved.'}{' '}
            <span data-testid="block-save-changed">
              {doc.saveAnswer.changed === null
                ? 'Which blocks changed is not known (the project did not check before this save).'
                : doc.saveAnswer.changed.length === 0
                  ? "No data block's layout changed."
                  : `Data blocks laid out anew or new: ${doc.saveAnswer.changed.map((changed) => changedName(changed, blocks)).join(', ')}.`}
            </span>
          </p>
        </div>
      )}
      <div className="editor__scroll">
        <h3 className="editor__section">Data block</h3>
        <Choice doc={doc} saved={saved} may={may} />
        <h3 className="editor__section">Layout, as the module answered it</h3>
        <Layout saved={saved} dirty={dirty} />
        <Runtimes name={name} saved={saved} />
        <LiveValues name={name} saved={saved} />
        <p className="muted editor__footnote">
          The data module does not see programs: a program that declares this block no longer compiles when its type
          changes or it is deleted, and nothing is rebuilt.
        </p>
      </div>
    </div>
  );
}
