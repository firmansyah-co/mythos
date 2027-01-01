import { act, useRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { AddProjectDrawer, type ProjectAddSelection } from '../shell/AddProjectDrawer';
import { render, typeInto, unmountAll } from './harness';

afterEach(() => {
  unmountAll();
  document.body.style.overflow = '';
});

function Fixture({ onCreate }: { onCreate: (selection: ProjectAddSelection) => void }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>Add</button>
      <AddProjectDrawer open={open} onClose={() => setOpen(false)} onCreate={onCreate} />
    </>
  );
}

describe('Project Add drawer', () => {
  it('opens as a modal drawer, focuses search, and locks page scrolling', () => {
    const view = render(<Fixture onCreate={() => undefined} />);
    const trigger = view.querySelector('button') as HTMLButtonElement;
    act(() => { trigger.focus(); trigger.click(); });
    const dialog = view.querySelector('[data-testid="project-add-drawer"]') as HTMLElement;
    expect(dialog.hidden).toBe(false);
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(view.querySelector('[aria-label="Search object types"]')).toBe(document.activeElement);
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('lets the engineer choose a category, type and name before creating', async () => {
    let created: ProjectAddSelection | null = null;
    const view = render(<Fixture onCreate={(selection) => { created = selection; }} />);
    const trigger = view.querySelector('button') as HTMLButtonElement;
    act(() => { trigger.focus(); trigger.click(); });
    const category = [...view.querySelectorAll<HTMLButtonElement>('.add-drawer__category')]
      .find((button) => button.textContent?.includes('HMI'));
    act(() => category?.click());
    const type = [...view.querySelectorAll<HTMLLabelElement>('.add-drawer__type')]
      .find((label) => label.textContent?.includes('Faceplate type'));
    act(() => type?.click());
    typeInto(view.querySelector('input[aria-required="true"]'), 'PumpFaceplate');
    const submit = view.querySelector<HTMLButtonElement>('[type="submit"]');
    expect(submit?.disabled).toBe(false);
    await act(async () => { submit?.click(); await Promise.resolve(); });
    expect(created).toEqual({ category: 'hmi', type: 'faceplate-type', name: 'PumpFaceplate' });
  });

  it('keeps PRG kind separate from its language and exposes FC/FB in the Logic taxonomy', () => {
    let created: ProjectAddSelection | null = null;
    const view = render(<Fixture onCreate={(selection) => { created = selection; }} />);
    const trigger = view.querySelector('button') as HTMLButtonElement;
    act(() => { trigger.click(); });

    expect(view.textContent).toContain('Executable program (PRG)');
    expect(view.textContent).not.toContain('Runtime task');
    const fbd = [...view.querySelectorAll<HTMLLabelElement>('.add-drawer__language')]
      .find((label) => label.textContent?.includes('FBD'));
    act(() => fbd?.click());
    typeInto(view.querySelector('input[aria-required="true"]'), 'MainProgram');
    act(() => view.querySelector<HTMLButtonElement>('[type="submit"]')?.click());
    expect(created).toEqual({ category: 'logic', type: 'program', name: 'MainProgram', language: 'fbd' });

    const logic = [...view.querySelectorAll<HTMLButtonElement>('.add-drawer__category')]
      .find((button) => button.textContent?.includes('Logic'));
    act(() => logic?.click());
    const functionType = [...view.querySelectorAll<HTMLLabelElement>('.add-drawer__type')]
      .find((label) => label.textContent?.includes('Function (FC)'));
    act(() => functionType?.click());
    expect(view.textContent).toContain('Function (FC)');
    expect(view.textContent).toContain('Function block (FB)');
    expect(view.textContent).toContain('saved in this language and opened in the Logic library editor');
    expect(view.querySelectorAll('.add-drawer__language')).toHaveLength(4);
    expect(view.textContent).not.toContain('Library source');
  });

  it('previews the declaration file and passes the contents of an import without its local name', async () => {
    let created: ProjectAddSelection | null = null;
    const view = render(<Fixture onCreate={(selection) => { created = selection; }} />);
    act(() => view.querySelector('button')!.click());
    typeInto(view.querySelector('input[aria-required="true"]'), 'Main');
    expect(view.querySelector('.add-drawer__location')?.textContent).toContain('Main.st');
    act(() => view.querySelector<HTMLInputElement>('[value="fbd"]')!.click());
    expect(view.querySelector('.add-drawer__location')?.textContent).toContain('Main.xml');
    act(() => [...view.querySelectorAll<HTMLButtonElement>('.add-drawer__category')].find((b) => b.textContent?.includes('Import POU'))!.click());
    const source = 'PROGRAM Process END_PROGRAM';
    const file = view.querySelector<HTMLInputElement>('[type=file]')!;
    Object.defineProperty(file, 'files', { value: [new File([source], 'another-name.st')] });
    act(() => { file.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => { view.querySelector<HTMLButtonElement>('[type=submit]')!.click(); });
    expect(created).toEqual({ category: 'library', type: 'import-pou', source, name: '' });
  });

  it('closes on Escape and restores focus to the trigger', () => {
    const view = render(<Fixture onCreate={() => undefined} />);
    const trigger = view.querySelector('button') as HTMLButtonElement;
    act(() => { trigger.focus(); trigger.click(); });
    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect((view.querySelector('[data-testid="project-add-drawer-layer"]') as HTMLElement).hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe('');
  });

  it('keeps module-owned creation explicit instead of claiming persistence', async () => {
    const view = render(<Fixture onCreate={() => false} />);
    const trigger = view.querySelector('button') as HTMLButtonElement;
    act(() => trigger.click());
    typeInto(view.querySelector('input[aria-required="true"]'), 'MainProgram');
    await act(async () => { view.querySelector<HTMLButtonElement>('[type="submit"]')?.click(); await Promise.resolve(); });
    expect(view.querySelector('[role="status"]')?.textContent).toContain('module owns the final creation step');
    expect((view.querySelector('[data-testid="project-add-drawer"]') as HTMLElement).hidden).toBe(false);
  });
});

