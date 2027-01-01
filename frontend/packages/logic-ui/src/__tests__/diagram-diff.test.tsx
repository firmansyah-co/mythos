import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { compareXml } from '../DiagramDiff';
import { fbdOf, ladderOf } from './harness';

async function inspect(before: string | null, after: string | null, check: (root: HTMLElement) => void) {
  const host = document.createElement('div');
  const mount = compareXml(before, after);
  expect(mount).toBeDefined();
  let dispose: void | (() => void);
  await act(async () => { dispose = mount!(host, undefined); });
  try { check(host); }
  finally { await act(async () => { dispose?.(); }); }
}

describe('Offline source comparison', () => {
  const contact = '<contact localId="3"><position x="50" y="30"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><variable>Go</variable></contact>';
  const ld = ladderOf('Main', contact);

  it('matches by ID and highlights negation without reporting indentation or live power', async () => {
    await inspect(ld, ld.replace('<contact ', '<contact negated="true" ').replace(/\n/g, '\n  '), (host) => {
      expect(host.querySelectorAll('svg rect[data-change="modified"]')).toHaveLength(2);
      expect(host.querySelector('rect[data-change]')?.getAttribute('data-local-id')).toBe('3');
      expect(host.querySelector('[data-state="on"]')).toBeNull();
    });
    await inspect(ld, ld.replace(/\n/g, '\n   '), (host) => {
      expect(host.querySelector('rect[data-change]')).toBeNull();
    });
  });

  it('distinguishes an absent file from an empty network, and shows a removed contact', async () => {
    await inspect(null, ld, (host) => {
      expect(host.textContent).toContain('File absent');
      expect(host.querySelector('rect[data-change="added"][data-local-id="3"]')).not.toBeNull();
    });
    await inspect(ld, ladderOf('Main', ''), (host) => {
      expect(host.querySelector('rect[data-change="removed"][data-local-id="3"]')).not.toBeNull();
    });
  });

  it('renders changed FBD inputs with the same comparison controls', async () => {
    const fbd = fbdOf('Valve', '<inVariable localId="1"><position x="20" y="20"/><expression>Start</expression></inVariable>');
    await inspect(fbd, fbd.replace('Start', 'Ready'), (host) => {
      expect(host.querySelectorAll('[data-testid="fbd-diagram"] rect[data-change]')).toHaveLength(2);
    });
  });

  it('declines unsafe, unsupported, oversized and ambiguous documents', () => {
    for (const xml of ['<project/>', 'bad', '<!DOCTYPE x>' + ld, ld + ' '.repeat(512 * 1024),
      ladderOf('Main', contact + contact), ladderOf('Main', '<unknown/>'), ld.replace('x="50"', 'x="999999"')]) {
      expect(compareXml(ld, xml)).toBeUndefined();
    }
  });
});
