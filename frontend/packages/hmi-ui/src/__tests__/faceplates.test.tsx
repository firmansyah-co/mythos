import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useModuleUi } from '../../../ui-shell/src/modules/registry';
import { goOnline } from '../bridge';
import { FaceplateInstanceEditor } from '../FaceplateInstanceEditor';
import { FaceplatesTree } from '../FaceplatesTree';
import { FaceplateTypeEditor } from '../FaceplateTypeEditor';
import { useFaceplates, type FaceplateType, type InstanceBinding } from '../faceplates';
import {
  connection,
  ioStatus,
  loadedIoConfig,
  modbusConnection,
  project,
  render,
  resetStores,
  typeInto,
  unmountAll,
  useController,
  useSession,
  useShell,
} from './harness';

const TAG = 'BoilerHouse.Pump1.running';
const SPEED_TAG = 'BoilerHouse.Pump1.speed';
const BASE = '/api/v1/projects/plant/hmi';

interface Call {
  method: string;
  path: string;
  body: unknown;
}

interface StoredInstance {
  id: string;
  name: string;
  typeId: string;
  typeVersion: number | null;
  bindings: InstanceBinding[];
}

/** The HMI module's faceplate store, as `faceplate.rs` keeps it, reduced to what is tested. */
interface Library {
  drafts: FaceplateType[];
  active: FaceplateType[];
  instances: StoredInstance[];
  /** A refusal to answer instead, for the calls it returns one for. */
  refuse?: (call: Call) => Response | undefined;
  /** What a write waits for before it is answered. */
  hold?: Promise<void>;
}

const PUMP: FaceplateType = {
  id: 'fp_pump',
  name: 'Pump',
  version: 1,
  udt: { name: 'UDT_Pump', kind: 'STRUCT', members: [{ name: 'Running', dataType: 'BOOL' }], enumConstants: [] },
  views: [
    { kind: 'PID_SYMBOL', bindings: [] },
    { kind: 'SUMMARY_CARD', bindings: [{ faceplateKey: 'running', udtProperty: 'Running', access: 'READ_ONLY' }] },
  ],
};

const latest = (library: Library, id: string) =>
  library.active.filter((type) => type.id === id).sort((a, b) => b.version - a.version)[0];

function resolve(library: Library, instance: StoredInstance, stage: string) {
  const warnings: string[] = [];
  let master: FaceplateType | undefined;
  if (instance.typeVersion !== null) {
    master = library.active.find((type) => type.id === instance.typeId && type.version === instance.typeVersion);
    const newest = latest(library, instance.typeId);
    if (newest && newest.version > instance.typeVersion) {
      warnings.push(`frozen at v${instance.typeVersion}; active is v${newest.version}`);
    }
  } else if (stage === 'active') {
    master = latest(library, instance.typeId);
    if (!master) warnings.push(`type '${instance.typeId}' has never been released; no active definition`);
  } else {
    master = library.drafts.find((type) => type.id === instance.typeId);
  }
  return {
    ...instance,
    resolvedVersion: master?.version ?? null,
    frozen: instance.typeVersion !== null,
    udt: master?.udt ?? null,
    views: master?.views ?? null,
    warnings,
  };
}

function server(library: Library): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://controller');
      const path = url.pathname;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      const call = { method, path, body };
      calls.push(call);
      const refused = library.refuse?.(call);
      if (refused) return refused;
      if (method !== 'GET' && library.hold) await library.hold;

      if (path === `${BASE}/screens`) return Response.json([]);
      if (path === `${BASE}/faceplates/types` && method === 'GET') {
        return Response.json({
          types: library.drafts.map((draft) => {
            const active = latest(library, draft.id);
            return {
              id: draft.id,
              name: draft.name,
              activeVersion: active?.version ?? null,
              hasDraft: active?.version !== draft.version,
              udtName: draft.udt.name,
              instanceCount: library.instances.filter((instance) => instance.typeId === draft.id).length,
            };
          }),
        });
      }
      if (path === `${BASE}/faceplates/types` && method === 'POST') {
        const created: FaceplateType = {
          id: 'fp_new',
          name: String(body?.name),
          version: 0,
          udt: body?.udt as FaceplateType['udt'],
          views: [
            { kind: 'PID_SYMBOL', bindings: [] },
            { kind: 'SUMMARY_CARD', bindings: [] },
            { kind: 'DIAGNOSTIC_POPUP', bindings: [] },
          ],
        };
        library.drafts.push(created);
        return Response.json(created, { status: 201 });
      }
      const type = path.match(/\/faceplates\/types\/([^/]+)(\/draft|\/release)?$/);
      if (type) {
        const id = decodeURIComponent(type[1]!);
        if (method === 'GET') {
          const found =
            url.searchParams.get('view') === 'draft'
              ? library.drafts.find((draft) => draft.id === id)
              : latest(library, id);
          return found ? Response.json(found) : new Response('{"error":"not found"}', { status: 404 });
        }
        if (type[2] === '/draft') {
          const version = (latest(library, id)?.version ?? -1) + 1;
          library.drafts = library.drafts.map((draft) =>
            draft.id === id ? { ...(body as unknown as FaceplateType), id, version } : draft
          );
          return new Response(null, { status: 204 });
        }
        if (type[2] === '/release') {
          const version = (latest(library, id)?.version ?? 0) + 1;
          const draft = library.drafts.find((candidate) => candidate.id === id)!;
          library.drafts = library.drafts.map((candidate) => (candidate.id === id ? { ...candidate, version } : candidate));
          library.active.push({ ...draft, version });
          const mine = library.instances.filter((instance) => instance.typeId === id);
          return Response.json({
            id,
            version,
            instancesAffected: mine.filter((instance) => instance.typeVersion === null).length,
            strandedInstances: mine
              .filter((instance) => instance.typeVersion !== null && instance.typeVersion < version)
              .map((instance) => ({ id: instance.id, name: instance.name, typeVersion: instance.typeVersion })),
          });
        }
      }
      if (path === `${BASE}/faceplates/instances` && method === 'GET') {
        const stage = url.searchParams.get('stage') ?? 'active';
        return Response.json({ instances: library.instances.map((instance) => resolve(library, instance, stage)) });
      }
      if (path === `${BASE}/faceplates/instances` && method === 'POST') {
        const created = { id: 'inst_new', name: String(body?.name), typeId: String(body?.typeId), typeVersion: null, bindings: [] };
        library.instances.push(created);
        return Response.json(created, { status: 201 });
      }
      const instance = path.match(/\/faceplates\/instances\/([^/]+)$/);
      if (instance && method === 'PUT') {
        const stored = library.instances.find((candidate) => candidate.id === decodeURIComponent(instance[1]!))!;
        if (body && 'typeVersion' in body) stored.typeVersion = body.typeVersion as number | null;
        if (body && 'bindings' in body) stored.bindings = body.bindings as InstanceBinding[];
        return Response.json(stored);
      }
      return new Response('{"error":"no such route"}', { status: 404 });
    })
  );
  return calls;
}

/** A library with Pump released as v1, a draft-only Valve, and two instances of Pump. */
function library(): Library {
  return {
    drafts: [
      { ...PUMP },
      {
        id: 'fp_valve',
        name: 'Valve',
        version: 0,
        udt: { name: 'UDT_Valve', kind: 'STRUCT', members: [{ name: 'Open', dataType: 'BOOL' }], enumConstants: [] },
        views: [{ kind: 'SUMMARY_CARD', bindings: [{ faceplateKey: 'open', udtProperty: 'Open', access: 'READ_WRITE' }] }],
      },
    ],
    active: [{ ...PUMP }],
    instances: [
      { id: 'inst_p1', name: 'Feed pump 1', typeId: 'fp_pump', typeVersion: null, bindings: [] },
      { id: 'inst_p2', name: 'Feed pump 2', typeId: 'fp_pump', typeVersion: 1, bindings: [] },
    ],
  };
}

const writes = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');
const testId = (container: HTMLElement, id: string) => container.querySelector(`[data-testid="${id}"]`);
const texts = (container: HTMLElement, id: string) =>
  Array.from(container.querySelectorAll(`[data-testid="${id}"]`)).map((element) => element.textContent?.trim());

function choose(select: Element | null, value: string) {
  if (!(select instanceof HTMLSelectElement)) throw new Error('not a select');
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function click(element: Element | null) {
  if (!(element instanceof HTMLElement)) throw new Error('nothing to click');
  act(() => element.click());
  await settle();
}

/** The controller runs `plant`, whose connection provides TAG and SPEED_TAG, and it is open. */
async function openPlant(of: Library) {
  const calls = server(of);
  useController.setState({ activeProjectId: 'plant', io: ioStatus([connection('plc1', [TAG, SPEED_TAG])]) });
  loadedIoConfig('plant', { connections: [modbusConnection('plc1', [TAG, SPEED_TAG])] });
  act(() => useShell.setState({ project: project('plant'), view: 'project' }));
  await settle();
  return calls;
}

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('the faceplate library in the project tree', () => {
  it('creates a type from the drawer and requires a specific parent for an instance', async () => {
    const of = library();
    await openPlant(of);
    const request = { category: 'hmi', type: 'faceplate-type', name: 'Tank' };
    const command = useModuleUi.getState().projectItemCommands.find(({ item }) => item.canHandle(request))!.item;
    await act(async () => {
      expect((await command.create({ ...request, type: 'faceplate-instance' })).created).toBe(false);
      expect((await command.create(request)).created).toBe(true);
    });
    expect(of.drafts.at(-1)?.name).toBe('Tank');
    expect(useShell.getState().activeEditorId).toBe(`faceplate-type:${of.drafts.at(-1)?.id}`);
  });

  it('lists each type with its release state and the instances placed from it', async () => {
    const of = library();
    // Pump was saved again since its release.
    of.drafts[0] = { ...PUMP, version: 2 };
    await openPlant(of);
    const opened: [string, string][] = [];
    const tree = render(<FaceplatesTree openEditor={(kind, id) => opened.push([kind, id])} />);

    expect(texts(tree, 'tree-faceplate-type').map((t) => t?.replace(/v\d.*|not released/, '').trim())).toEqual([
      'Pump',
      'Valve',
    ]);
    expect(texts(tree, 'tree-faceplate-type-state')).toEqual(['v1, changed', 'not released']);
    expect(texts(tree, 'tree-faceplate-instance')).toEqual(['Feed pump 1', 'Feed pump 2frozen v1']);
    // Each node states the level it is drawn at (HIG §7.1): the module's section at 2, under it 3.
    const nodes = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(nodes.length).toBeGreaterThan(2);
    expect(
      nodes
        .filter((node) => node.getAttribute('aria-level') !== String((parseFloat(node.style.paddingLeft) - 6) / 16 + 1))
        .map((node) => `${node.textContent} @${node.getAttribute('aria-level')}`)
    ).toEqual([]);

    act(() => tree.querySelectorAll('[data-testid="tree-faceplate-type"]')[1]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    act(() => tree.querySelectorAll('[data-testid="tree-faceplate-instance"]')[1]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(opened).toEqual([
      ['faceplate-type', 'fp_valve'],
      ['faceplate-instance', 'inst_p2'],
    ]);
  });

  it('adds a type, a STRUCT named after it with no members, and opens its editor', async () => {
    const calls = await openPlant(library());
    const opened: [string, string][] = [];
    const tree = render(<FaceplatesTree openEditor={(kind, id) => opened.push([kind, id])} />);

    await click(testId(tree, 'tree-add-faceplate-type'));
    const field = tree.querySelector('input[aria-label="Faceplate type name"]');
    typeInto(field, 'Feed pump');
    act(() => field!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await settle();

    expect(writes(calls)).toEqual([
      {
        method: 'POST',
        path: `${BASE}/faceplates/types`,
        body: { name: 'Feed pump', udt: { name: 'Feed_pump', kind: 'STRUCT', members: [], enumConstants: [] } },
      },
    ]);
    expect(opened).toEqual([['faceplate-type', 'fp_new']]);
    expect(texts(tree, 'tree-faceplate-type-state')).toEqual(['v1', 'not released', 'not released']);
  });

  it('adds an instance under its type, and says why when the controller refuses one', async () => {
    const of = library();
    of.refuse = (call) =>
      call.method === 'POST' && call.path.endsWith('/instances') && (call.body as { name: string }).name === 'Twin'
        ? new Response('{"error":"an instance named Twin is placed already"}', { status: 400, statusText: 'Bad Request' })
        : undefined;
    const calls = await openPlant(of);
    const opened: [string, string][] = [];
    const tree = render(<FaceplatesTree openEditor={(kind, id) => opened.push([kind, id])} />);

    const add = (name: string) => {
      act(() => (tree.querySelectorAll('[data-testid="tree-add-faceplate-instance"]')[1] as HTMLElement).click());
      const field = tree.querySelector('input[aria-label="Name of the Valve instance"]');
      typeInto(field, name);
      act(() => field!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    };
    add('Twin');
    await settle();
    expect(testId(tree, 'tree-faceplates-refused')?.textContent).toBe(
      'Not added: an instance named Twin is placed already'
    );
    expect(opened).toEqual([]);

    typeInto(tree.querySelector('input[aria-label="Name of the Valve instance"]'), 'Inlet valve');
    act(() =>
      tree
        .querySelector('input[aria-label="Name of the Valve instance"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    );
    await settle();
    expect(writes(calls).at(-1)).toEqual({
      method: 'POST',
      path: `${BASE}/faceplates/instances`,
      body: { name: 'Inlet valve', typeId: 'fp_valve', bindings: [] },
    });
    expect(opened).toEqual([['faceplate-instance', 'inst_new']]);
    expect(testId(tree, 'tree-faceplates-refused')).toBeNull();
  });

  it('reads the library again when a type is released elsewhere', async () => {
    class FakeEventSource {
      static last: FakeEventSource | null = null;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private listeners = new Map<string, Array<(event: { data: string }) => void>>();
      constructor(readonly url: string) {
        FakeEventSource.last = this;
      }
      addEventListener(name: string, listener: (event: { data: string }) => void) {
        this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
      }
      close() {}
      emit(name: string, data: unknown) {
        for (const listener of this.listeners.get(name) ?? []) listener({ data: JSON.stringify(data) });
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const of = library();
    await openPlant(of);
    const tree = render(<FaceplatesTree openEditor={() => undefined} />);
    act(() => goOnline());

    // Valve released by someone else.
    of.active.push({ ...of.drafts[1]!, version: 1 });
    of.drafts[1] = { ...of.drafts[1]!, version: 1 };
    act(() => FakeEventSource.last!.emit('FACEPLATE_PROPAGATED', { typeId: 'fp_valve', version: 1 }));
    await settle();
    expect(texts(tree, 'tree-faceplate-type-state')).toEqual(['v1', 'v1']);
  });
});

describe('the faceplate type editor', () => {
  it('adds a member and a binding, saves the draft, and releases it to the instances that follow the type', async () => {
    const of = library();
    const calls = await openPlant(of);
    const view = render(<FaceplateTypeEditor typeId="fp_pump" openEditor={() => undefined} />);
    await settle();
    expect(testId(view, 'faceplate-type-state')?.textContent).toBe('v1 RELEASED');
    expect((testId(view, 'faceplate-type-release') as HTMLButtonElement).disabled).toBe(true);

    await click(testId(view, 'faceplate-add-member'));
    typeInto(view.querySelector('input[aria-label="Name of member 2"]'), 'Speed');
    choose(view.querySelector('select[aria-label="Data type of member 2"]'), 'REAL');
    const card = view.querySelector('section[aria-label="Summary card"]') as HTMLElement;
    await click(card.querySelector('[data-testid="faceplate-add-binding"]'));
    typeInto(view.querySelector('input[aria-label="Key of binding 2 of the Summary card"]'), 'speed');
    choose(view.querySelector('select[aria-label="UDT member of binding 2 of the Summary card"]'), 'Speed');
    typeInto(view.querySelector('input[aria-label="Unit of binding 2 of the Summary card"]'), 'rpm');

    expect(testId(view, 'faceplate-type-unsaved')).not.toBeNull();
    expect((testId(view, 'faceplate-type-release') as HTMLButtonElement).disabled).toBe(true);
    await click(testId(view, 'faceplate-type-save'));

    expect(writes(calls)).toEqual([
      {
        method: 'PUT',
        path: `${BASE}/faceplates/types/fp_pump/draft`,
        body: {
          ...PUMP,
          udt: {
            ...PUMP.udt,
            members: [
              { name: 'Running', dataType: 'BOOL' },
              { name: 'Speed', dataType: 'REAL' },
            ],
          },
          views: [
            PUMP.views[0],
            {
              kind: 'SUMMARY_CARD',
              bindings: [
                { faceplateKey: 'running', udtProperty: 'Running', access: 'READ_ONLY' },
                { faceplateKey: 'speed', udtProperty: 'Speed', access: 'READ_ONLY', unit: 'rpm' },
              ],
            },
          ],
        },
      },
    ]);
    expect(testId(view, 'faceplate-type-unsaved')).toBeNull();
    expect(testId(view, 'faceplate-type-state')?.textContent).toBe('v1 RELEASED, DRAFT SAVED SINCE');

    // Changed again, it is not released until it is saved: a release takes the saved draft.
    typeInto(view.querySelector('input[aria-label="Unit of binding 2 of the Summary card"]'), 'rev/min');
    expect((testId(view, 'faceplate-type-release') as HTMLButtonElement).disabled).toBe(true);
    await click(testId(view, 'faceplate-type-discard'));
    expect((testId(view, 'faceplate-type-release') as HTMLButtonElement).disabled).toBe(false);

    await click(testId(view, 'faceplate-type-release'));
    expect(writes(calls).at(-1)).toEqual({ method: 'POST', path: `${BASE}/faceplates/types/fp_pump/release`, body: undefined });
    expect(testId(view, 'faceplate-type-released')?.textContent).toBe(
      'Released v2. 1 instance follows it and draws v2 now. Frozen to an earlier version, and left there: Feed pump 2 (v1).'
    );
    expect(testId(view, 'faceplate-type-state')?.textContent).toBe('v2 RELEASED');
    expect((testId(view, 'faceplate-type-release') as HTMLButtonElement).disabled).toBe(true);
  });

  it('marks what the controller would refuse, and keeps a change it refused', async () => {
    const of = library();
    of.refuse = (call) =>
      call.method === 'PUT'
        ? new Response('{"error":"invalid faceplate definition: the disk is full"}', { status: 400, statusText: 'Bad Request' })
        : undefined;
    const calls = await openPlant(of);
    const view = render(<FaceplateTypeEditor typeId="fp_pump" openEditor={() => undefined} />);
    await settle();

    const card = view.querySelector('section[aria-label="Summary card"]') as HTMLElement;
    await click(card.querySelector('[data-testid="faceplate-add-binding"]'));
    expect((testId(view, 'faceplate-type-save') as HTMLButtonElement).disabled).toBe(true);
    expect(texts(view, 'faceplate-binding').length).toBe(2);
    expect(Array.from(view.querySelectorAll('[role="alert"]')).map((e) => e.textContent)).toEqual([
      'A binding needs a key',
      'Choose the UDT member it presents',
    ]);
    expect(testId(view, 'faceplate-type-problems')?.textContent).toBe('Correct the 2 marked fields to save.');

    typeInto(view.querySelector('input[aria-label="Key of binding 2 of the Summary card"]'), 'running');
    choose(view.querySelector('select[aria-label="UDT member of binding 2 of the Summary card"]'), 'Running');
    expect(Array.from(view.querySelectorAll('[role="alert"]')).map((e) => e.textContent)).toEqual([
      'This view has another binding with this key',
    ]);
    typeInto(view.querySelector('input[aria-label="Key of binding 2 of the Summary card"]'), 'run2');
    await click(testId(view, 'faceplate-type-save'));

    expect(writes(calls)).toHaveLength(1);
    expect(testId(view, 'faceplate-type-refused')?.textContent).toBe(
      'The controller refused it: invalid faceplate definition: the disk is full'
    );
    expect(testId(view, 'faceplate-type-unsaved')).not.toBeNull();
    expect((view.querySelector('input[aria-label="Key of binding 2 of the Summary card"]') as HTMLInputElement).value).toBe('run2');

    await click(testId(view, 'faceplate-type-discard'));
    expect(testId(view, 'faceplate-type-unsaved')).toBeNull();
    expect(texts(view, 'faceplate-binding').length).toBe(1);
  });

  it('sends no release of a type changed since its save, whoever asks for one', async () => {
    const calls = await openPlant(library());
    const view = render(<FaceplateTypeEditor typeId="fp_pump" openEditor={() => undefined} />);
    await settle();
    typeInto(view.querySelector('input[aria-label="Name of member 1"]'), 'IsRunning');
    expect(testId(view, 'faceplate-type-unsaved')).not.toBeNull();

    let released: unknown = 'not answered';
    await act(async () => {
      released = await useFaceplates.getState().releaseType('fp_pump');
    });
    expect(released).toBeNull();
    expect(writes(calls)).toEqual([]);
  });

  it('shows an operator the type and changes nothing', async () => {
    useSession.setState({ phase: 'signed-in', user: { username: 'otto', display_name: 'Otto', role: 'operator', via: 'session' } });
    const calls = await openPlant(library());
    const view = render(<FaceplateTypeEditor typeId="fp_pump" openEditor={() => undefined} />);
    const tree = render(<FaceplatesTree openEditor={() => undefined} />);
    await settle();

    expect(testId(view, 'faceplate-type-read-only')?.textContent).toBe('Only an engineer changes faceplate types.');
    expect(testId(view, 'faceplate-type-save')).toBeNull();
    expect(testId(view, 'faceplate-type-release')).toBeNull();
    expect(testId(view, 'faceplate-add-member')).toBeNull();
    expect(Array.from(view.querySelectorAll('input, select')).every((field) => (field as HTMLInputElement).disabled)).toBe(true);
    expect(testId(tree, 'tree-add-faceplate-type')).toBeNull();
    expect(testId(tree, 'tree-add-faceplate-instance')).toBeNull();
    expect(writes(calls)).toEqual([]);
  });
});

describe('while a save is on its way', () => {
  it('takes no edit of the type, so what is shown is what was sent', async () => {
    const of = library();
    let answer = () => undefined as void;
    of.hold = new Promise((resolve) => (answer = resolve));
    await openPlant(of);
    const view = render(<FaceplateTypeEditor typeId="fp_pump" openEditor={() => undefined} />);
    await settle();

    typeInto(view.querySelector('input[aria-label="Name of member 1"]'), 'IsRunning');
    choose(view.querySelector('select[aria-label="UDT member of binding 1 of the Summary card"]'), '');
    choose(view.querySelector('select[aria-label="UDT member of binding 1 of the Summary card"]'), 'IsRunning');
    act(() => (testId(view, 'faceplate-type-save') as HTMLButtonElement).click());
    await settle();
    // Opening one of its instances changes nothing, so those links stay.
    const fields = Array.from(view.querySelectorAll('.fp-editor input, .fp-editor select, .fp-editor button')).filter(
      (field) => !field.closest('.fp-instances'),
    );
    expect(fields.length).toBeGreaterThan(5);
    expect(fields.filter((field) => !(field as HTMLInputElement).disabled).map((field) => field.outerHTML)).toEqual([]);

    await act(async () => answer());
    await settle();
    expect((view.querySelector('input[aria-label="Name of member 1"]') as HTMLInputElement).disabled).toBe(false);
    expect(testId(view, 'faceplate-type-unsaved')).toBeNull();
  });

  it('takes no edit of the bindings of an instance', async () => {
    const of = library();
    let answer = () => undefined as void;
    of.hold = new Promise((resolve) => (answer = resolve));
    await openPlant(of);
    const view = render(<FaceplateInstanceEditor instanceId="inst_p1" openEditor={() => undefined} />);
    await settle();

    choose(view.querySelector('select[aria-label="Tag bound to running"]'), TAG);
    act(() => (testId(view, 'faceplate-instance-save') as HTMLButtonElement).click());
    await settle();
    expect((view.querySelector('select[aria-label="Tag bound to running"]') as HTMLSelectElement).disabled).toBe(true);

    await act(async () => answer());
    await settle();
    expect((view.querySelector('select[aria-label="Tag bound to running"]') as HTMLSelectElement).disabled).toBe(false);
    expect((view.querySelector('select[aria-label="Tag bound to running"]') as HTMLSelectElement).value).toBe(TAG);
  });
});

describe('the faceplate instance editor', () => {
  it('binds a tag to each key the released version presents, and saves only the bindings', async () => {
    const of = library();
    const calls = await openPlant(of);
    const view = render(<FaceplateInstanceEditor instanceId="inst_p1" openEditor={() => undefined} />);
    await settle();

    expect(testId(view, 'faceplate-instance-version')?.textContent).toBe('Follows the released version, v1.');
    // Unlike a screen, an instance has no draft: what is saved is drawn at once.
    expect(testId(view, 'faceplate-instance-live')?.textContent).toBe(
      'A saved binding or version is not held for a release: the released screens that place this instance draw it at once.'
    );
    expect(texts(view, 'faceplate-instance-binding')).toEqual(['runningRunningRead only(not bound)' + `${TAG}${SPEED_TAG}`]);
    choose(view.querySelector('select[aria-label="Tag bound to running"]'), TAG);
    expect(testId(view, 'faceplate-instance-unsaved')).not.toBeNull();
    // A version is changed on its own: not while a binding change is unsaved.
    choose(view.querySelector('select[aria-label="Version it draws"]'), '1');
    expect((testId(view, 'faceplate-instance-set-version') as HTMLButtonElement).disabled).toBe(true);
    choose(view.querySelector('select[aria-label="Version it draws"]'), 'follow');

    await click(testId(view, 'faceplate-instance-save'));
    expect(writes(calls)).toEqual([
      {
        method: 'PUT',
        path: `${BASE}/faceplates/instances/inst_p1`,
        body: { bindings: [{ faceplateKey: 'running', tagUri: TAG }] },
      },
    ]);
    expect(of.instances[0]!.bindings).toEqual([{ faceplateKey: 'running', tagUri: TAG }]);
    expect(testId(view, 'faceplate-instance-unsaved')).toBeNull();
    expect((view.querySelector('select[aria-label="Tag bound to running"]') as HTMLSelectElement).value).toBe(TAG);
  });

  it('freezes an instance to a version on its own, and follows the released version again', async () => {
    const of = library();
    of.active.push({ ...PUMP, version: 2 });
    of.drafts[0] = { ...PUMP, version: 2 };
    const calls = await openPlant(of);
    const view = render(<FaceplateInstanceEditor instanceId="inst_p1" openEditor={() => undefined} />);
    await settle();

    expect(Array.from(view.querySelectorAll('select[aria-label="Version it draws"] option')).map((o) => o.textContent)).toEqual([
      'Follow the released version',
      'Freeze to v2',
      'Freeze to v1',
    ]);
    choose(view.querySelector('select[aria-label="Version it draws"]'), '1');
    await click(testId(view, 'faceplate-instance-set-version'));
    expect(writes(calls)).toEqual([{ method: 'PUT', path: `${BASE}/faceplates/instances/inst_p1`, body: { typeVersion: 1 } }]);
    expect(testId(view, 'faceplate-instance-version')?.textContent).toBe('Frozen to v1; v2 is released.');
    expect(testId(view, 'faceplate-instance-warnings')?.textContent).toBe('frozen at v1; active is v2');

    choose(view.querySelector('select[aria-label="Version it draws"]'), 'follow');
    await click(testId(view, 'faceplate-instance-set-version'));
    expect(writes(calls).at(-1)).toEqual({ method: 'PUT', path: `${BASE}/faceplates/instances/inst_p1`, body: { typeVersion: null } });
    expect(testId(view, 'faceplate-instance-version')?.textContent).toBe('Follows the released version, v2.');
  });

  it('binds the keys of the draft of a type never released, and says the runtime draws nothing of it yet', async () => {
    const of = library();
    of.instances.push({ id: 'inst_v1', name: 'Inlet valve', typeId: 'fp_valve', typeVersion: null, bindings: [] });
    await openPlant(of);
    const view = render(<FaceplateInstanceEditor instanceId="inst_v1" openEditor={() => undefined} />);
    await settle();

    expect(testId(view, 'faceplate-instance-version')?.textContent).toBe(
      'Follows the released version. The type has not been released, so the runtime draws nothing of this instance yet; its bindings are checked against the draft.'
    );
    expect(view.querySelector('select[aria-label="Tag bound to open"]')).not.toBeNull();
    expect(Array.from(view.querySelectorAll('select[aria-label="Version it draws"] option')).map((o) => o.textContent)).toEqual([
      'Follow the released version',
    ]);
  });

  it('says which bound tag the project no longer provides, and which binding the version does not present', async () => {
    const of = library();
    of.instances[0]!.bindings = [
      { faceplateKey: 'running', tagUri: 'Gone.running' },
      { faceplateKey: 'speed', tagUri: SPEED_TAG },
    ];
    await openPlant(of);
    const view = render(<FaceplateInstanceEditor instanceId="inst_p1" openEditor={() => undefined} />);
    await settle();

    expect(testId(view, 'faceplate-tag-not-configured')?.textContent).toBe(
      'No connection or program of this project provides this tag.'
    );
    expect((view.querySelector('select[aria-label="Tag bound to running"]') as HTMLSelectElement).value).toBe(
      'Gone.running'
    );
    expect(testId(view, 'faceplate-instance-undeclared')?.textContent).toBe(
      `Bound, but not presented by the version this instance draws: speed → ${SPEED_TAG}. Saving the bindings drops them.`
    );
  });
});

describe('a faceplate the library cannot read', () => {
  it('says so instead of an empty library', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes('/faceplates/')
          ? new Response('{"error":"faceplate JSON error: expected value"}', { status: 500, statusText: 'Internal Server Error' })
          : Response.json([])
      )
    );
    act(() => useShell.setState({ project: project('plant'), view: 'project' }));
    await settle();
    const tree = render(<FaceplatesTree openEditor={() => undefined} />);
    const view = render(<FaceplateInstanceEditor instanceId="inst_p1" openEditor={() => undefined} />);

    expect(useFaceplates.getState().phase).toBe('unreadable');
    expect(testId(tree, 'tree-faceplates-unreadable')?.textContent).toBe(
      'The faceplates could not be read: faceplate JSON error: expected value'
    );
    expect(testId(view, 'faceplate-instance-read-error')).not.toBeNull();
    expect(texts(tree, 'tree-faceplate-type')).toEqual([]);
  });

  it('shows the status line only when the answer gave no words', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes('/faceplates/')
          ? new Response('<html><body>upstream is down</body></html>', { status: 502, statusText: 'Bad Gateway' })
          : Response.json([])
      )
    );
    act(() => useShell.setState({ project: project('plant'), view: 'project' }));
    await settle();
    const tree = render(<FaceplatesTree openEditor={() => undefined} />);

    expect(useFaceplates.getState().phase).toBe('unreadable');
    expect(testId(tree, 'tree-faceplates-unreadable')?.textContent).toBe('The faceplates could not be read: 502 Bad Gateway');
  });
});
