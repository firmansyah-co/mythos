// A faceplate on a screen: one instance from the faceplate library, drawn as one view of the
// version it draws, in the editor and the operator runtime alike. It only reads: a faceplate on a
// screen writes nothing.

import { viewTag } from '@mythos/workbench-sdk/quality';
import { ForcedMark, TagValue } from '@mythos/workbench-sdk/react';
import { useController, useTelemetry } from './bridge';
import { PLACED_VIEWS } from './elementKinds';
import type { PropertiesProps } from './elementViews';
import { useFaceplates, VIEW_WORDS, type ResolvedInstance } from './faceplates';
import { readingOf } from './IoField';
import { useProjectIo } from './scope';
import type { FaceplateElement } from './screenModel';

/** One key of the faceplate: the member it presents and the value of the tag bound to it. */
function FaceplateReading({ label, tag, unit }: { label: string; tag: string; unit: string }) {
  const io = useProjectIo();
  const sample = useTelemetry((state) => (tag ? state.tags.get(tag) : undefined));
  const stream = useTelemetry((state) => state.stream);
  const forcedTags = useController((state) => state.forcedTags);

  if (tag === '') {
    return (
      <div className="faceplate__row faceplate__row--unbound" data-testid="faceplate-reading" data-state="not-bound">
        <span className="faceplate__label">{label}</span>
        <span className="faceplate__state">NOT BOUND</span>
      </div>
    );
  }

  // As for an I/O field: values exist only for the project the controller runs.
  const shown = io ? stream : 'IDLE';
  const view = viewTag(sample, shown);
  const { tone, word } = readingOf(view);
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

export function FaceplateBody({ element }: { element: FaceplateElement }) {
  const phase = useFaceplates((state) => state.phase);
  const unreadable = useFaceplates((state) => state.error !== null);
  const instance = useFaceplates((state) => state.instances.find((candidate) => candidate.id === element.instance));
  const viewName = VIEW_WORDS[element.view].label;

  if (element.instance === '') {
    return <Unshown state="not-bound" name="Faceplate" word="NOT BOUND" why="No faceplate instance is chosen." />;
  }
  // A library whose last reading failed may be out of date: an instance saved since could bind
  // other tags to the same keys. Nothing is drawn from it.
  if (unreadable) {
    return <Unshown state="unreadable" name="Faceplate" word="UNKNOWN" why="The faceplate library could not be read." />;
  }
  if (!instance) {
    if (phase !== 'ready') {
      return <Unshown state="reading" name="Faceplate" word="UNKNOWN" why="The faceplate library is being read." />;
    }
    return (
      <Unshown
        state="missing"
        name="Faceplate"
        word="UNKNOWN"
        why={`This project has no faceplate instance ${element.instance}.`}
      />
    );
  }
  if (instance.views === null) {
    return (
      <Unshown
        state="not-released"
        name={instance.name}
        word="NOT RELEASED"
        why={instance.warnings[0] ?? 'Its type has no released version, so there is nothing to draw.'}
      />
    );
  }
  const view = instance.views.find((candidate) => candidate.kind === element.view);
  if (!view) {
    return (
      <Unshown
        state="no-view"
        name={instance.name}
        word="NOT PRESENTED"
        why={`v${instance.resolvedVersion} of its type has no ${viewName} view.`}
      />
    );
  }
  return (
    <div
      className={`faceplate faceplate--${element.view === 'PID_SYMBOL' ? 'symbol' : 'card'}`}
      data-testid="faceplate"
      data-state="drawn"
      data-view={element.view}
    >
      <div className="faceplate__name" title={`${viewName} of ${instance.name}, v${instance.resolvedVersion}`}>
        {instance.name}
      </div>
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
