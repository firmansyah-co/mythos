import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataTree } from '../DataTree';
import { BLOCK_EDITOR, TYPE_EDITOR } from '../entry';
import { useData } from '../store';
import { TypeEditor } from '../TypeEditor';
import {
  allByTestId,
  byTestId,
  click,
  emit,
  endTest,
  press,
  project,
  render,
  resetStores,
  server,
  settle,
  texts,
  timeScale,
  typeInput,
  useModuleUi,
  useSession,
  useShell,
  writes,
  type Backend,
} from './harness';

const RECIPE = 'TYPE Recipe :\nSTRUCT\n  speed : INT;\nEND_STRUCT;\nEND_TYPE\n';

vi.setConfig({ testTimeout: 20_000 * timeScale });

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  endTest();
});

/** The workbench has `plant` open and the data UI has read it; the tree drawn. */
async function opened(backend: Backend) {
  const calls = server(backend);
  useShell.setState({ project: project('plant'), view: 'project' });
  await settle();
  const tree = render(
    <DataTree
      openType={(name) => useShell.getState().openEditor(TYPE_EDITOR, name)}
      openBlock={(name) => useShell.getState().openEditor(BLOCK_EDITOR, name)}
    />
  );
  await settle();
  return { calls, tree };
}

const failing = (route: RegExp, status: number, message: string): Backend['intercept'] => (call) =>
  call.method === 'GET' && route.test(call.path) ? Response.json({ error: message }, { status, statusText: 'Internal Server Error' }) : undefined;

describe('the Data section of the project tree', () => {
  it('also opens type and block drafts from the drawer without overwriting a listed name', async () => {
    const { calls } = await opened({ types: { Recipe: RECIPE }, blocks: [] });
    const command = useModuleUi.getState().projectItemCommands.find(({ item }) => item.id === 'data-object')!.item;
    await act(async () => {
      expect((await command.create({ category: 'data', type: 'type', name: 'recipe' })).created).toBe(false);
      for (const type of ['type', 'block']) {
        const request = { category: 'data', type, name: 'Item' };
        expect(command.canHandle(request)).toBe(true);
        expect((await command.create(request)).created).toBe(true);
        expect(useShell.getState().activeEditorId).toBe(`data-${type}:Item`);
      }
    });
    expect(writes(calls)).toEqual([]);
  });

  it('lists the user types and data blocks the module answered, under Data', async () => {
    const { tree } = await opened({
      types: { Recipe: RECIPE, Alarm: 'TYPE Alarm : STRUCT on : BOOL; END_STRUCT; END_TYPE' },
      blocks: [{ name: 'Line1', type: 'Recipe', retain: true }],
    });
    expect(byTestId(tree, 'tree-data')?.textContent).toBe('Data');
    expect(byTestId(tree, 'tree-types')?.textContent).toBe('User types');
    expect(byTestId(tree, 'tree-blocks')?.textContent).toBe('Data blocks');
    // In the module's order (byte order of the file names), as answered.
    expect(texts(tree, 'tree-type')).toEqual(['Alarm', 'Recipe']);
    expect(allByTestId(tree, 'tree-block').map((row) => row.querySelector('.tree__label')?.textContent)).toEqual(['Line1']);
    expect(texts(tree, 'tree-block-type')).toEqual(['Recipe']);
    expect(byTestId(tree, 'tree-types-empty')).toBeNull();
    expect(byTestId(tree, 'tree-data-error')).toBeNull();
    // Each node states the level it is drawn at (HIG §7.1): the module's section at 2, under it 3.
    const nodes = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(nodes.length).toBeGreaterThan(2);
    expect(
      nodes
        .filter((node) => node.getAttribute('aria-level') !== String((parseFloat(node.style.paddingLeft) - 6) / 16 + 1))
        .map((node) => `${node.textContent} @${node.getAttribute('aria-level')}`)
    ).toEqual([]);
  });

  it('says "no user types yet" only after the module answered an empty list', async () => {
    const { tree } = await opened({ types: {}, blocks: [] });
    expect(byTestId(tree, 'tree-types-empty')?.textContent).toBe('No user types yet.');
    expect(byTestId(tree, 'tree-blocks-empty')?.textContent).toBe('No data blocks yet.');
    expect(allByTestId(tree, 'tree-type')).toEqual([]);
  });

  it('a list that cannot be read says so and lists nothing', async () => {
    const why = '/projects/plant/data/blocks.json: expected value at line 1 column 1';
    const { tree } = await opened({
      types: { Recipe: RECIPE },
      blocks: [],
      intercept: failing(/\/data\/types$/, 500, why),
    });
    const said = tree.querySelector('[data-testid="tree-data-error"][data-list="types"]');
    expect(said?.textContent).toBe(`The user types could not be read: ${why}`);
    // Not an empty list, and nothing can be added to a list that was not read.
    expect(byTestId(tree, 'tree-types-empty')).toBeNull();
    expect(allByTestId(tree, 'tree-type')).toEqual([]);
    expect(byTestId(tree, 'tree-add-type')).toBeNull();
    // The blocks were read: they are listed as answered.
    expect(byTestId(tree, 'tree-blocks-empty')?.textContent).toBe('No data blocks yet.');
  });

  it('a block list that cannot be read is said under Data blocks, not shown as none', async () => {
    const { tree } = await opened({
      types: { Recipe: RECIPE },
      blocks: [{ name: 'Line1', type: 'Recipe', retain: false }],
      intercept: failing(/\/data\/blocks$/, 500, 'disk unreadable'),
    });
    expect(tree.querySelector('[data-testid="tree-data-error"][data-list="blocks"]')?.textContent).toBe(
      'The data blocks could not be read: disk unreadable'
    );
    expect(byTestId(tree, 'tree-blocks-empty')).toBeNull();
    expect(allByTestId(tree, 'tree-block')).toEqual([]);
    expect(texts(tree, 'tree-type')).toEqual(['Recipe']);
  });

  it('a new type is not listed until a save answered 200, and a name the module refuses is refused in its words', async () => {
    const backend: Backend = { types: {}, blocks: [] };
    const { calls, tree } = await opened(backend);

    click(byTestId(tree, 'tree-add-type'));
    typeInput(tree.querySelector('input[aria-label="Type name"]'), 'Recipe');
    press(tree.querySelector('input[aria-label="Type name"]'), 'Enter');
    await settle();
    // An editor opened on the name, and nothing asked of the module: the type does not exist yet.
    expect(useShell.getState().editors.map((e) => `${e.kind}:${e.target}`)).toEqual([`${TYPE_EDITOR}:Recipe`]);
    expect(writes(calls)).toEqual([]);
    expect(allByTestId(tree, 'tree-type')).toEqual([]);
    expect(byTestId(tree, 'tree-types-empty')?.textContent).toBe('No user types yet.');

    const editor = render(<TypeEditor name="Recipe" onRemoved={() => undefined} />);
    await settle();
    expect(byTestId(editor, 'type-new')?.textContent).toBe('NOT SAVED YET');
    // Asked of the module only as a draft would be, never read as stored.
    expect(calls.filter((c) => c.path.endsWith('/data/types/Recipe'))).toEqual([]);
    expect(byTestId(tree, 'tree-data')?.querySelector('.tree__mark--warn')?.textContent?.trim()).toBe('*');

    click(byTestId(editor, 'type-save'));
    await settle();
    expect(writes(calls)).toEqual(['PUT /data/types/Recipe']);
    expect(texts(tree, 'tree-type')).toEqual(['Recipe']);
    expect(byTestId(editor, 'type-new')).toBeNull();

    // A name the module refuses: its own words, and nothing listed.
    click(byTestId(tree, 'tree-add-type'));
    typeInput(tree.querySelector('input[aria-label="Type name"]'), '1x');
    press(tree.querySelector('input[aria-label="Type name"]'), 'Enter');
    await settle();
    const refused = render(<TypeEditor name="1x" onRemoved={() => undefined} />);
    await settle();
    click(byTestId(refused, 'type-save'));
    await settle();
    expect(byTestId(refused, 'save-refused')?.textContent).toBe(
      "'1x' is not a type name: a letter or '_' first, then letters, digits and single underscores, not ending in '_', at most 64"
    );
    expect(byTestId(refused, 'type-new')?.textContent).toBe('NOT SAVED YET');
    expect(texts(tree, 'tree-type')).toEqual(['Recipe']);
  });

  it('says under Data blocks each block a configured runtime carries that the project no longer has', async () => {
    const { tree } = await opened({
      types: { Recipe: RECIPE },
      blocks: [{ name: 'Line1', type: 'Recipe', retain: false }],
      config: {
        instances: [
          { id: 'press', data: [{ name: 'LINE1', type: 'Recipe', layout: '0123456789abcdef', size: 4, members: [] }] },
          { id: 'oven', data: [{ name: 'Old', type: 'Recipe', layout: '0123456789abcdef', size: 4, members: [] }] },
        ],
      },
    });
    expect(texts(tree, 'tree-block-gone')).toEqual(['Runtime oven carries data block Old, which the project no longer has.']);
    expect(byTestId(tree, 'tree-runtimes-error')).toBeNull();
  });

  it('rechecks runtime membership when a block is deleted after an unload', async () => {
    const backend: Backend = {
      types: { Recipe: RECIPE },
      blocks: [{ name: 'Line1', type: 'Recipe', retain: false }],
      config: { instances: [
        { id: 'press', data: [{ name: 'Line1', type: 'Recipe', layout: '0123456789abcdef', size: 4, members: [] }] },
      ] },
    };
    const { tree } = await opened(backend);
    backend.config = { instances: [] };
    backend.blocks = [];
    emit('DATA_CHANGED', { project: 'plant', what: 'block', name: 'Line1', change: 'deleted' });
    await settle();
    expect(useData.getState().blocks).toEqual([]);
    expect(useData.getState().runtimes).toEqual([]);
    expect(allByTestId(tree, 'tree-block-gone')).toEqual([]);
  });

  it('a runtimes configuration that cannot be read is said under Data blocks, not taken for none', async () => {
    const { tree } = await opened({ types: { Recipe: RECIPE }, blocks: [], config: 'fails' });
    expect(byTestId(tree, 'tree-runtimes-error')?.textContent).toBe(
      'Whether a runtime carries a data block the project no longer has is not known: the runtimes configuration could not be read: runtimes.json cannot be read: expected value at line 1 column 1'
    );
    expect(allByTestId(tree, 'tree-block-gone')).toEqual([]);
  });

  it('a new data block opens an editor, not a listed block, and a listed name opens that block', async () => {
    const { calls, tree } = await opened({ types: { Recipe: RECIPE }, blocks: [{ name: 'Line1', type: 'Recipe', retain: false }] });
    expect(byTestId(tree, 'tree-add-block')?.getAttribute('title')).toBe('Add data block');
    click(byTestId(tree, 'tree-add-block'));
    typeInput(tree.querySelector('input[aria-label="Data block name"]'), 'Line2');
    press(tree.querySelector('input[aria-label="Data block name"]'), 'Enter');
    await settle();
    expect(useShell.getState().editors.map((e) => `${e.kind}:${e.target}`)).toEqual([`${BLOCK_EDITOR}:Line2`]);
    expect(writes(calls)).toEqual([]);
    expect(allByTestId(tree, 'tree-block').map((row) => row.querySelector('.tree__label')?.textContent)).toEqual(['Line1']);
    // Not saved yet: the Data node is marked unsaved.
    expect(byTestId(tree, 'tree-data')?.querySelector('.tree__mark--warn')?.textContent?.trim()).toBe('*');

    click(byTestId(tree, 'tree-add-block'));
    typeInput(tree.querySelector('input[aria-label="Data block name"]'), 'line1');
    press(tree.querySelector('input[aria-label="Data block name"]'), 'Enter');
    await settle();
    expect(useShell.getState().editors.map((e) => `${e.kind}:${e.target}`)).toEqual([`${BLOCK_EDITOR}:Line2`, `${BLOCK_EDITOR}:Line1`]);
  });

  it('"Add new type" with a listed name in another case opens the stored type, not a new one', async () => {
    const { calls, tree } = await opened({ types: { Recipe: RECIPE }, blocks: [] });
    click(byTestId(tree, 'tree-add-type'));
    typeInput(tree.querySelector('input[aria-label="Type name"]'), 'recipe');
    press(tree.querySelector('input[aria-label="Type name"]'), 'Enter');
    await settle();
    expect(useShell.getState().editors.map((e) => `${e.kind}:${e.target}`)).toEqual([`${TYPE_EDITOR}:Recipe`]);
    expect(Object.keys(useData.getState().docs)).toEqual([]);
    const editor = render(<TypeEditor name="Recipe" onRemoved={() => undefined} />);
    await settle();
    expect(byTestId(editor, 'type-new')).toBeNull();
    expect((byTestId(editor, 'type-source') as HTMLTextAreaElement).value).toBe(RECIPE);
    expect(writes(calls)).toEqual([]);
  });

  it('a new type or block whose editor was closed unsaved is listed as not saved yet, and opens again', async () => {
    const { tree } = await opened({ types: {}, blocks: [] });
    useData.getState().openNew('Draft1');
    useData.getState().openNewBlock('Line9');
    useShell.getState().openEditor(TYPE_EDITOR, 'Draft1');
    useShell.getState().closeEditor(`${TYPE_EDITOR}:Draft1`);
    await settle();
    expect(useShell.getState().editors).toEqual([]);
    // Unsaved work is still held, so closing the project asks: the tree shows where it is.
    expect(useModuleUi.getState().unsaved['data-types']).toBe('org.mythos.data');
    expect(texts(tree, 'tree-type-new')).toEqual(['Draft1 (not saved yet)*']);
    expect(texts(tree, 'tree-block-new')).toEqual(['Line9 (not saved yet)*']);
    expect(allByTestId(tree, 'tree-type')).toEqual([]);
    expect(byTestId(tree, 'tree-types-empty')?.textContent).toBe('No user types yet.');
    press(byTestId(tree, 'tree-type-new'), 'Enter');
    press(byTestId(tree, 'tree-block-new'), 'Enter');
    expect(useShell.getState().editors.map((e) => `${e.kind}:${e.target}`)).toEqual([
      `${TYPE_EDITOR}:Draft1`,
      `${BLOCK_EDITOR}:Line9`,
    ]);
  });

  it('offers a viewer no row to add a type', async () => {
    useSession.setState({ phase: 'signed-in', user: { username: 'vera', display_name: 'Vera', role: 'viewer', via: 'session' } });
    const { tree } = await opened({ types: { Recipe: RECIPE }, blocks: [] });
    expect(texts(tree, 'tree-type')).toEqual(['Recipe']);
    expect(byTestId(tree, 'tree-add-type')).toBeNull();
  });

  it('offers an engineer the row to add a type', async () => {
    useSession.setState({ phase: 'signed-in', user: { username: 'erin', display_name: 'Erin', role: 'engineer', via: 'session' } });
    const { tree } = await opened({ types: { Recipe: RECIPE }, blocks: [] });
    expect(byTestId(tree, 'tree-add-type')?.getAttribute('title')).toBe('Add user type');
  });
});
