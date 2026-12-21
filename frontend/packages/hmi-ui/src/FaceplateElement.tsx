// A faceplate on a screen: one instance from the faceplate library, drawn as one view of the
// version it draws, in the editor and the operator runtime alike, with a line that counts its
// alarms when that version's alarm view presents a key. It only reads: a faceplate on a screen
// writes nothing. In the runtime and the preview it opens its diagnostic popup and its alarm list.

import { createContext, useContext } from 'react';
import { viewTag } from '@mythos/workbench-sdk/quality';
import { ForcedMark, TagValue } from '@mythos/workbench-sdk/react';
import { useAlarmReport, useController, useTelemetry } from './bridge';
import { PLACED_VIEWS } from './elementKinds';
import type { PropertiesProps } from './elementViews';
import { alarmKeys, alarmLine, alarmViewOf, lastKnownAt } from './alarmView';
import {
  useFaceplates,
  VIEW_WORDS,
  type FaceplateBinding,
  type FaceplatesState,
  type FaceplateView,
  type ResolvedInstance,
  type ViewKind,
} from './faceplates';
import { readingOf } from './IoField';
import { useProjectIo, useRuntimeScope } from './scope';
import type { FaceplateElement } from './screenModel';

/** What a faceplate opens: its diagnostic popup (`details`) or the list of its alarms. */
export type FaceplatePopupKind = 'details' | 'alarms';

/** Opens a popup of an instance, from the control that asked: where focus returns. */
export interface FaceplatePopupOpener {
  open: (instanceId: string, trigger: HTMLElement, kind?: FaceplatePopupKind) => void;
}

/** Present where a faceplate may be opened: the runtime and the preview, never the editor. */
export const FaceplatePopupContext = createContext<FaceplatePopupOpener | null>(null);

/**
 * The value of the tag bound to a key as the screen shows it: values exist only for the project the
 * controller runs, as for an I/O field.
 */
export function useReading(tag: string) {
  const io = useProjectIo();
  const sample = useTelemetry((state) => (tag ? state.tags.get(tag) : undefined));
  const stream = useTelemetry((state) => state.stream);
  const forcedTags = useController((state) => state.forcedTags);
  const shown = io ? stream : 'IDLE';
  const view = viewTag(sample, shown);
  return { io, sample, shown, view, forcedTags, ...readingOf(view) };
}

/** One key of the faceplate: the member it presents and the value of the tag bound to it. */
function FaceplateReading({ label, tag, unit }: { label: string; tag: string; unit: string }) {
  const { io, sample, shown, view, tone, word, forcedTags } = useReading(tag);

  if (tag === '') {
    return (
      <div className="faceplate__row faceplate__row--unbound" data-testid="faceplate-reading" data-state="not-bound">
        <span className="faceplate__label">{label}</span>
        <span className="faceplate__state">NOT BOUND</span>
      </div>
    );
  }

  return (
    <div className={`faceplate__row faceplate__row--${tone}`} data-testid="faceplate-reading" data-state={view.kind}>
      <span className="faceplate__label" title={tag}>
        {label}
      </span>
      <span className="faceplate__value">
        <TagValue sample={sample} stream={shown} />
        {unit && view.kind === 'live' && <span className="faceplate__unit">{unit}</span>}
        {io && <ForcedMark uri={tag} forcedTags={forcedTags} />}
      </span>
      {word && <span className="faceplate__state">{word}</span>}
    </div>
  );
}

/**
 * The faceplate's alarms in one line: the alarms of the tags bound to the keys of its alarm view,
 * counted as the alarm banner counts them, from the same report; or why there is no count.
 */
function FaceplateAlarmLine({ instance, bindings }: { instance: ResolvedInstance; bindings: FaceplateBinding[] }) {
  const report = useAlarmReport();
  const scope = useRuntimeScope();
  const line = alarmLine(alarmKeys(instance, bindings, report), report, scope);
  const title =
    line.why ??
    (report.current ? 'As the alarm feed reports them now.' : `As the alarm feed last reported them, at ${lastKnownAt(report)}.`);
  return (
    <div
      className={`faceplate__row faceplate__alarms faceplate__row--${line.tone}`}
      data-testid="faceplate-alarms"
      data-state={line.state}
      data-tone={line.tone}
      title={title}
    >
      <span className="faceplate__label">Alarms</span>
      <span className="faceplate__state">{line.words}</span>
    </div>
  );
}

/** A faceplate that draws no values, and says why. */
function Unshown({ state, name, word, why }: { state: string; name: string; word: string; why: string }) {
  return (
    <div className="faceplate faceplate--unshown" data-testid="faceplate" data-state={state}>
      <div className="faceplate__name">{name}</div>
      <div className="faceplate__state">{word}</div>
      <div className="faceplate__why" data-testid="faceplate-why">
        {why}
      </div>
    </div>
  );
}

/** What an instance draws as its view of one kind, or why it draws nothing, in the words a faceplate shows. */
export type FaceplateDrawing =
  | { drawn: true; instance: ResolvedInstance; view: FaceplateView }
  | { drawn: false; state: string; name: string; word: string; why: string };

export function drawingOf(
  instanceId: string,
  phase: FaceplatesState['phase'],
  unreadable: boolean,
  instance: ResolvedInstance | undefined,
  kind: ViewKind
): FaceplateDrawing {
  if (instanceId === '') {
    return { drawn: false, state: 'not-bound', name: 'Faceplate', word: 'NOT BOUND', why: 'No faceplate instance is chosen.' };
  }
  // A library whose last reading failed may be out of date: an instance saved since could bind
  // other tags to the same keys. Nothing is drawn from it.
  if (unreadable) {
    return { drawn: false, state: 'unreadable', name: 'Faceplate', word: 'UNKNOWN', why: 'The faceplate library could not be read.' };
  }
  if (!instance) {
    if (phase !== 'ready') {
      return { drawn: false, state: 'reading', name: 'Faceplate', word: 'UNKNOWN', why: 'The faceplate library is being read.' };
    }
    return {
      drawn: false,
      state: 'missing',
      name: 'Faceplate',
      word: 'UNKNOWN',
      why: `This project has no faceplate instance ${instanceId}.`,
    };
  }
  if (instance.views === null) {
    return {
      drawn: false,
      state: 'not-released',
      name: instance.name,
      word: 'NOT RELEASED',
      why: instance.warnings[0] ?? 'Its type has no released version, so there is nothing to draw.',
    };
  }
  const view = instance.views.find((candidate) => candidate.kind === kind);
  if (!view) {
    return {
      drawn: false,
      state: 'no-view',
      name: instance.name,
      word: 'NOT PRESENTED',
      why: `v${instance.resolvedVersion} of its type has no ${VIEW_WORDS[kind].label} view.`,
    };
  }
  return { drawn: true, instance, view };
}

export function FaceplateBody({ element }: { element: FaceplateElement }) {
  const phase = useFaceplates((state) => state.phase);
  const unreadable = useFaceplates((state) => state.error !== null);
  const found = useFaceplates((state) => state.instances.find((candidate) => candidate.id === element.instance));
  const popups = useContext(FaceplatePopupContext);
  const viewName = VIEW_WORDS[element.view].label;

  const drawing = drawingOf(element.instance, phase, unreadable, found, element.view);
  if (!drawing.drawn) {
    return <Unshown state={drawing.state} name={drawing.name} word={drawing.word} why={drawing.why} />;
  }
  const { instance, view } = drawing;
  // Its details open where a click on the canvas chooses nothing: the runtime and the preview. A
  // popup that presents nothing, as every new type's does until its author fills it, is not offered.
  const offersDetails =
    instance.views?.some((candidate) => candidate.kind === 'DIAGNOSTIC_POPUP' && candidate.bindings.length > 0) === true;
  // Its alarms are counted, and listed where its details open, once its alarm view presents a key.
  const alarmView = alarmViewOf(instance);
  return (
    <div
      className={`faceplate faceplate--${element.view === 'PID_SYMBOL' ? 'symbol' : 'card'}`}
      data-testid="faceplate"
      data-state="drawn"
      data-view={element.view}
    >
      <div className="faceplate__head">
        <div className="faceplate__name" title={`${viewName} of ${instance.name}, v${instance.resolvedVersion}`}>
          {instance.name}
        </div>
        {popups && offersDetails && (
          <button
            type="button"
            className="faceplate__details"
            aria-haspopup="dialog"
            aria-label={`Details of ${instance.name}`}
            data-testid="faceplate-details"
            onClick={(event) => popups.open(instance.id, event.currentTarget)}
          >
            Details
          </button>
        )}
        {popups && alarmView && (
          <button
            type="button"
            className="faceplate__details"
            aria-haspopup="dialog"
            aria-label={`Alarms of ${instance.name}`}
            data-testid="faceplate-alarms-open"
            onClick={(event) => popups.open(instance.id, event.currentTarget, 'alarms')}
          >
            Alarms
          </button>
        )}
      </div>
      {alarmView && <FaceplateAlarmLine instance={instance} bindings={alarmView} />}
      {view.bindings.length === 0 && <div className="faceplate__why">This view presents nothing.</div>}
      {view.bindings.map((binding) => (
        <FaceplateReading
          key={binding.faceplateKey}
          label={binding.udtProperty}
          tag={instance.bindings.find((bound) => bound.faceplateKey === binding.faceplateKey)?.tagUri ?? ''}
          unit={binding.unit ?? ''}
        />
      ))}
    </div>
  );
}

/** What the view list says of a view the version the instance draws does not present. */
function viewOption(instance: ResolvedInstance | undefined, kind: (typeof PLACED_VIEWS)[number]): string {
  const label = VIEW_WORDS[kind].label;
  if (!instance?.views || instance.views.some((view) => view.kind === kind)) return label;
  return `${label} — not presented by v${instance.resolvedVersion}`;
}

export function FaceplateProperties({ element, update }: PropertiesProps<FaceplateElement>) {
  const phase = useFaceplates((state) => state.phase);
  const unreadable = useFaceplates((state) => state.error !== null);
  const instances = useFaceplates((state) => state.instances);
  const types = useFaceplates((state) => state.types);
  // Only a library read as it is now is offered; the choice already made is shown either way.
  const readable = phase === 'ready' && !unreadable;
  const offered = readable ? instances : [];
  const chosen = offered.find((instance) => instance.id === element.instance);
  const missing = element.instance !== '' && readable && !chosen;
  const typeName = (typeId: string) => types.find((type) => type.id === typeId)?.name ?? typeId;

  return (
    <>
      <dt>Instance</dt>
      <dd>
        <select
          className="prop-input prop-input--wide"
          aria-label="Faceplate instance"
          value={element.instance}
          onChange={(event) => update({ instance: event.target.value })}
        >
          <option value="">(none)</option>
          {offered.map((instance) => (
            <option key={instance.id} value={instance.id}>
              {instance.name} — {typeName(instance.typeId)}
            </option>
          ))}
          {element.instance !== '' && !chosen && (
            <option value={element.instance}>
              {missing ? `${element.instance} — not in this project` : element.instance}
            </option>
          )}
        </select>
        {missing && (
          <span className="field__error" role="alert" data-testid="faceplate-instance-missing">
            This project has no faceplate instance with this id.
          </span>
        )}
        {unreadable && (
          <span className="field__error" role="alert" data-testid="faceplate-library-unreadable">
            The faceplate library could not be read, so no instance is offered.
          </span>
        )}
      </dd>
      <dt>View</dt>
      <dd>
        <select
          className="prop-input prop-input--wide"
          aria-label="Faceplate view"
          value={element.view}
          onChange={(event) => {
            const view = PLACED_VIEWS.find((kind) => kind === event.target.value);
            if (view) update({ view });
          }}
        >
          {PLACED_VIEWS.map((kind) => (
            <option key={kind} value={kind}>
              {viewOption(chosen, kind)}
            </option>
          ))}
        </select>
      </dd>
    </>
  );
}
