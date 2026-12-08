// The words of a page that cannot attribute the controller's runtimes to the open project. The
// runtimes it lists name no project: while the controller is not known to run the open one
// (`activeProjectId` undefined), or runs another or none, no sentence, title, badge explanation or
// question may state what a listed runtime runs, its mode, its version, its programs or its forces
// as this project's. The listed runtime here is another project's: its programs (Mixer, Oven), its
// version (v-OTHER) and its forced variable (agitator) are named nowhere in the open project, so
// any of them on the page, in a title or in a question is a leak. Every assertion reads the
// rendered page, the questions asked, the store's words, or the requests sent.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckResult, RuntimesAnswer, RuntimeStatus, Variable } from '../bridge';
import { ProgramEditor } from '../ProgramEditor';
import { usePrograms, watchKey } from '../programs';
import { RUNTIME_EDITOR, sentenceOf, unattributedWhy, type RuntimeEntry } from '../runtimes';
import { RuntimeEditor } from '../RuntimeEditor';
import { useRuntimes } from '../runtimestore';
import {
  byTestId,
  click,
  doing,
  endTest,
  entryOf,
  ioStatus,
  project,
  render,
  resetStores,
  runtimeOf,
  server,
  settle,
  timeScale,
  until,
  useController,
  useShell,
  watchOf,
  type Backend,
  type Call,
} from './harness';

vi.setConfig({ testTimeout: 20_000 * timeScale });

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  endTest();
  vi.restoreAllMocks();
});

type Active = string | null | undefined;
const NOT_ATTRIBUTED: Array<[string, Active]> = [
  ['not known', undefined],
  ['another project', 'other'],
  ['no project', null],
];

/** Another project's facts: named nowhere in the open project. */
const LEAKS = ['Mixer', 'Oven', 'v-OTHER', 'agitator', 'runs now:', 'STOP now', 'now lists'];

/** Every word a viewer can read on the page: its text and every title. */
const shown = () => [
  document.body.textContent ?? '',
  ...[...document.body.querySelectorAll('[title]')].map((e) => e.getAttribute('title') ?? ''),
];
const leaksIn = (texts: string[]) => texts.flatMap((text) => LEAKS.filter((leak) => text.includes(leak)).map((leak) => `${leak} in: ${text}`));

/** Every question asked, answered `agree`. */
function asking(agree: boolean | ((question: string) => boolean) = false) {
  const asked: string[] = [];
  vi.stubGlobal('confirm', (question: string) => {
    asked.push(question);
    return typeof agree === 'function' ? agree(question) : agree;
  });
  return asked;
}

const writes = (calls: Call[]) =>
  calls
    .filter((call) => call.method !== 'GET' && !call.path.split('?')[0]?.endsWith('/watch'))
    .filter((call) => !(call.path.endsWith('/logic/library/check') && JSON.stringify(call.body) === '{}'))
    .map((call) => `${call.method} ${call.path.replace(/^.*\/api\/v1/, '')}`);

const button = (id: string) => byTestId(document.body, id) as HTMLButtonElement | null;
const listing = (...runtimes: RuntimeStatus[]): RuntimesAnswer => ({
  runtimes,
  modules: [{ provides: 'vm', profile: { name: 'pc', tasks: { kinds: ['cycle', 'cyclic', 'startup', 'event'] } } }],
  problem: null,
});
const variable = (path: string, type: string, section: string): Variable => ({ path, type, section, bindable: true });
const TANK = 'PROGRAM Tank\nVAR_INPUT level : INT; END_VAR\nVAR_OUTPUT speed : INT; END_VAR\nEND_PROGRAM\n';
const compiles = (): CheckResult => ({
  ok: true,
  diagnostics: [],
  variables: [variable('level', 'INT', 'input'), variable('speed', 'INT', 'output')],
  code_size: 120,
  memory_size: 16,
  binding_problems: [],
  program: 'Tank',
  version: 'v-TANK',
});

/** Runtime Line as the controller lists it: another project's, running Mixer and Oven, in STOP, agitator forced. */
const otherLine = () =>
  runtimeOf('Line', {
    program: 'Mixer, Oven',
    version: 'v-OTHER, v-OTHER',
    mode: 'stop',
    programs: [
      { name: 'Mixer', version: 'v-OTHER' },
      { name: 'Oven', version: 'v-OTHER' },
    ],
    forced: [{ variable: 'Mixer.agitator', value: 1 }],
  });

/** The open project `plant`: programs Tank and Pump, runtime Line configured to run both. */
const LINE: RuntimeEntry = {
  id: 'Line',
  module: 'vm',
  target: 'pc',
  run: true,
  tasks: [{ name: 'fast', kind: { type: 'cyclic', interval_ms: 10, phase_ms: 0 }, priority: 1, programs: ['Tank', 'Pump'] }],
};
const plant = (runtime: RuntimeStatus): Backend => ({
  programs: [
    { entry: entryOf('Tank'), source: TANK },
    { entry: entryOf('Pump'), source: 'PROGRAM Pump\nEND_PROGRAM\n' },
  ],
  check: () => compiles(),
  configured: [LINE],
  config: { instances: [] },
  runtimes: listing(runtime),
  watch: watchOf({ level: { type: 'INT', value: 3 }, speed: { type: 'INT', value: 4 } }),
});

async function programOpened(active: Active, runtime: RuntimeStatus) {
  const calls = server(plant(runtime));
  useShell.setState({ project: project('plant'), view: 'project' });
  useController.setState({ activeProjectId: active, io: ioStatus([]) });
  await settle();
  const container = render(<ProgramEditor name="Tank" />);
  await until(
    'the runtimes read and the program checked',
    () =>
      usePrograms.getState().runtimes.runtimes !== null &&
      usePrograms.getState().runtimes.configured !== null &&
      usePrograms.getState().programs.find((d) => d.entry.name === 'Tank')?.variablesProgram === 'Tank'
  );
  await settle();
  return { calls, container };
}

async function runtimeOpened(active: Active) {
  const calls = server(plant(otherLine()));
  useShell.setState({ project: project('plant'), view: 'project' });
  useController.setState({ activeProjectId: active });
  await settle();
  useShell.getState().openEditor(RUNTIME_EDITOR, 'Line');
  const container = render(<RuntimeEditor id="Line" onClose={() => undefined} />);
  await until('the runtime is read', () => byTestId(container, 'runtime-editor') !== null);
  await until('the runtimes are read', () => usePrograms.getState().runtimes.runtimes !== null);
  await settle();
  return { calls, container };
}

describe('1: a program in a configured runtime whose listed namesake runs other programs', () => {
  for (const [what, active] of NOT_ATTRIBUTED) {
    it(`says nothing of what the listed runtime runs when the project the controller runs is ${what}`, async () => {
      const { calls } = await programOpened(active, otherLine());
      const why = unattributedWhy(active, 'plant', 'Line');
      expect(byTestId(document.body, 'runtime-mode')?.textContent).toBe('UNKNOWN');
      expect(byTestId(document.body, 'runtime-unknown-why')?.textContent).toBe(`program Tank is in runtime Line, and ${why}`);
      for (const id of ['runtime-run', 'runtime-stop', 'runtime-unload']) {
        expect(button(id)?.disabled).toBe(true);
        expect(button(id)?.title).toBe(`program Tank is in runtime Line, and ${why}`);
      }
      // Release all names the configured runtime, not one named like the program.
      expect(button('runtime-release-all')?.title).toBe(sentenceOf(why ?? ''));
      const asked = asking(false);
      for (const b of document.body.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')) {
        if (/Run|Stop|Unload|Release|Load|Force/.test(b.textContent ?? '')) click(b);
      }
      await settle();
      // The store, asked directly, says the same and sends nothing.
      calls.length = 0;
      const store = usePrograms.getState();
      const said: string[] = [];
      for (const ask of [
        () => store.command('Tank', true),
        () => store.command('Tank', false),
        () => store.force('Tank', 'level', 1),
        () => store.release('Tank', null),
        () => store.download('Tank'),
        () => store.unload('Tank'),
      ]) {
        await doing(ask);
        said.push(usePrograms.getState().error ?? '');
      }
      expect(writes(calls)).toEqual([]);
      expect(leaksIn([...shown(), ...asked, ...said])).toEqual([]);
    });
  }

  it('still says what the runtime runs while the controller is known to run this project', async () => {
    await programOpened('plant', otherLine());
    expect(byTestId(document.body, 'runtime-unknown-why')?.textContent).toBe(
      'program Tank runs in runtime Line, which runs Mixer, Oven and no PROGRAM Tank: load runtime Line to run this text'
    );
  });
});

describe("2 and 3: the Load and Unload questions of a configured runtime's card", () => {
  for (const [what, active] of NOT_ATTRIBUTED) {
    it(`say what is saved into this project's runtimes, and nothing of what runs now, when the project the controller runs is ${what}`, async () => {
      const { calls } = await runtimeOpened(active);
      const asked = asking(false);
      const unload = button('runtime-card-unload');
      if (active === undefined) {
        expect(unload?.disabled).toBe(false);
        click(unload);
        await settle();
        expect(asked[0]).toBe(
          "Take runtime Line out of the project's runtimes? The project the controller runs is not known. What it runs now is not shown; its configuration names Tank, Pump. Whatever it runs stops, and the outputs go to their safe values. Its configuration in the logic module is kept."
        );
      } else {
        expect(unload?.disabled).toBe(true);
      }
      const before = asked.length;
      click(button('runtime-load'));
      await until('the load ends', () => useRuntimes.getState().docs.Line?.busy === null);
      await settle();
      const question = asked[before] ?? '';
      expect(question).toContain("Saved into this project's runtimes, runtime Line will run:\n- Tank: version");
      expect(question).toContain(
        `${active === undefined ? 'The project the controller runs is not known' : active === null ? 'The controller runs no project' : 'The controller runs another project (other)'}. What runs now, and in which mode, is not shown.`
      );
      // The core starts a save's runtimes only for the project it runs: the question never says
      // "it is put in RUN" as a fact about a controller that runs another project, or an unknown one.
      expect(question).toContain(
        active === undefined
          ? 'Runtime Line: If the controller runs this project: it is put in RUN, and its programs write their outputs.'
          : 'Runtime Line: This save starts nothing now. Once the controller runs this project: it is put in RUN, and its programs write their outputs.'
      );
      expect(question).not.toContain('Runtime Line: It is put in RUN');
      expect(coreSavesIn(calls)).toBe(0);
      expect(leaksIn([...shown(), ...asked])).toEqual([]);
    });
  }

  it('still say what runs now and what it stops while the controller is known to run this project', async () => {
    await runtimeOpened('plant');
    const asked = asking(false);
    click(button('runtime-card-unload'));
    await settle();
    expect(asked[0]).toContain('It stops running Mixer, Oven');
    click(button('runtime-load'));
    await until('the load ends', () => useRuntimes.getState().docs.Line?.busy === null);
    await settle();
    expect(asked[1]).toContain('runs now:');
    expect(asked[1]).toContain('It is put in RUN (it is in STOP now)');
  });
});

const coreSavesIn = (calls: Call[]) => calls.filter((call) => call.method === 'PUT' && /\/projects\/[^/]+\/runtimes(\?|$)/.test(call.path)).length;

describe('4: Release all refused by the attribution rule', () => {
  for (const [what, active] of NOT_ATTRIBUTED) {
    it(`lists nothing the runtime holds forced when the project the controller runs became ${what}`, async () => {
      const mine = runtimeOf('Line', {
        program: 'Tank, Pump',
        version: 'v-TANK, v-PUMP',
        programs: [
          { name: 'Tank', version: 'v-TANK' },
          { name: 'Pump', version: 'v-PUMP' },
        ],
        forced: [{ variable: 'Tank.speed', value: 9 }],
      });
      const { calls } = await programOpened('plant', mine);
      expect(button('runtime-release-all')?.disabled).toBe(false);
      calls.length = 0;
      // Between the question and the release, the controller is no longer known to run this project.
      asking(() => {
        useController.setState({ activeProjectId: active });
        return true;
      });
      click(button('runtime-release-all'));
      await until('the release ends', () => usePrograms.getState().error !== null);
      await settle();
      const error = usePrograms.getState().error ?? '';
      const why = unattributedWhy(active, 'plant', 'Line');
      expect(error).toContain(`Released: none; what runtime Line holds forced now is not shown: ${why}.`);
      expect(error).not.toContain('now lists');
      expect(writes(calls)).toEqual([]);
    });
  }
});

describe('5: the store reads no watch of a runtime not known to be this project\'s', () => {
  for (const [what, active] of NOT_ATTRIBUTED) {
    it(`asks nothing and keeps no value when the project the controller runs is ${what}`, async () => {
      const calls = server(plant(otherLine()));
      usePrograms.setState({ projectId: 'plant' });
      useController.setState({ activeProjectId: active });
      await settle();
      const release = usePrograms.getState().holdWatch('Line', ['Mixer.agitator']);
      await doing(() => usePrograms.getState().readWatch('Line', ['Mixer.agitator']));
      expect(calls.filter((call) => call.path.split('?')[0]?.endsWith('/watch'))).toEqual([]);
      expect(usePrograms.getState().watches[watchKey('Line', ['Mixer.agitator'])]?.answer ?? null).toBeNull();
      release();
    });

    it(`keeps no value of an answer that comes back after the project the controller runs became ${what}`, async () => {
      const backend = plant(otherLine());
      let answered = 0;
      backend.watch = (variables) => {
        // The second answer comes back after the controller is no longer known to run this project.
        answered += 1;
        if (answered === 2) useController.setState({ activeProjectId: active });
        return watchOf({ 'Mixer.agitator': { type: 'INT', value: answered } })(variables);
      };
      server(backend);
      usePrograms.setState({ projectId: 'plant' });
      useController.setState({ activeProjectId: 'plant' });
      await settle();
      const key = watchKey('Line', ['Mixer.agitator']);
      const release = usePrograms.getState().holdWatch('Line', ['Mixer.agitator']);
      await doing(() => usePrograms.getState().readWatch('Line', ['Mixer.agitator']));
      expect(usePrograms.getState().watches[key]?.answer?.values[0]?.value).toBe(1);
      await doing(() => usePrograms.getState().readWatch('Line', ['Mixer.agitator']));
      expect(answered).toBe(2);
      const kept = usePrograms.getState().watches[key];
      // Neither the new answer nor the one kept before is shown: the reason is.
      expect(kept?.answer ?? null).toBeNull();
      expect(kept?.error).toBe(unattributedWhy(active, 'plant', 'Line'));
      release();
    });
  }
});
