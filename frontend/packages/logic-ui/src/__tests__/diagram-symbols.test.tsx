// Contract tests for the shared IEC 61131-3 vector symbols across LD, FBD, and SFC.
// Verifies geometry invariants, palette accessibility (zero visible text nodes inside symbol spans),
// live modifier legibility, and consistent rendering of every instruction kit.

import { afterEach, describe, expect, it } from 'vitest';
import {
  BitSymbol,
  BlockFrame,
  CommentSymbol,
  ConnectorFlag,
  InstructionSymbol,
  JumpSymbol,
  LabelSymbol,
  ReturnSymbol,
  VariableTag,
} from '../DiagramSymbols';
import { FBD_KIT, allFbdInstructions } from '../FbdInstructions';
import { LD_KIT, allInstructions } from '../LdInstructions';
import { SFC_KIT, allSfcInstructions } from '../SfcInstructions';
import { endTest, render } from './harness';

afterEach(endTest);

describe('DiagramSymbols', () => {
  it('draws every LD, FBD, and SFC palette instruction with a visual glyph and zero button text nodes', () => {
    const kits = [
      { kit: LD_KIT, items: allInstructions([]) },
      { kit: FBD_KIT, items: allFbdInstructions([]) },
      { kit: SFC_KIT, items: allSfcInstructions() },
    ];
    for (const { kit, items } of kits) {
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        const container = render(<InstructionSymbol id={item.id} symbol={item.symbol} language={kit.prefix} />);
        const span = container.querySelector('.ld-instruction__symbol');
        expect(span, `${kit.prefix}:${item.id} symbol wrapper`).not.toBeNull();
        expect(span?.getAttribute('data-symbol')).toBe(item.symbol);
        expect(span?.getAttribute('aria-hidden')).toBe('true');
        // WCAG 2.5.3 + palette tests: the symbol must not add text nodes to button.textContent.
        expect(span?.textContent).toBe('');
        const visual = span?.querySelector('svg, .logic-gate, .logic-action');
        expect(visual, `${kit.prefix}:${item.id} visual glyph`).not.toBeNull();
        endTest();
      }
    }
  });

  it('draws contacts and coils with solid modifier strokes and optional <desc> markers', () => {
    const cases = [
      { bit: { kind: 'contact' as const }, paths: 2, desc: null },
      { bit: { kind: 'contact' as const, negated: true }, paths: 3, desc: null },
      { bit: { kind: 'contact' as const, edge: 'rising' }, paths: 3, desc: 'P' },
      { bit: { kind: 'contact' as const, edge: 'falling' }, paths: 3, desc: 'N' },
      { bit: { kind: 'coil' as const }, paths: 2, desc: null },
      { bit: { kind: 'coil' as const, negated: true }, paths: 3, desc: null },
      { bit: { kind: 'coil' as const, storage: 'set' }, paths: 3, desc: 'S' },
      { bit: { kind: 'coil' as const, storage: 'reset' }, paths: 3, desc: 'R' },
      { bit: { kind: 'coil' as const, edge: 'rising' }, paths: 3, desc: 'P' },
      { bit: { kind: 'coil' as const, edge: 'falling' }, paths: 3, desc: 'N' },
    ];
    for (const c of cases) {
      const container = render(
        <svg>
          <BitSymbol bit={c.bit} describe />
        </svg>
      );
      const group = container.querySelector(`[data-bit="${c.bit.kind}"]`);
      expect(group).not.toBeNull();
      expect(group?.querySelectorAll('path')).toHaveLength(c.paths);
      expect(group?.querySelector('desc')?.textContent ?? null).toBe(c.desc);
      if (c.bit.negated || c.desc) {
        const solid = group?.querySelectorAll('path[stroke-dasharray="none"]');
        expect(solid?.length).toBeGreaterThan(0);
      }
      endTest();
    }
  });

  it('draws BlockFrame with the type name as the first <text> and zero decorative circles', () => {
    const container = render(
      <svg>
        <BlockFrame x={0} y={0} w={100} h={60} name="TON" isFunctionBlock />
      </svg>
    );
    expect(container.querySelector('.logic-block--fb')).not.toBeNull();
    expect(container.querySelector('text')?.textContent).toBe('TON');
    expect(container.querySelectorAll('circle')).toHaveLength(0);
  });

  it('distinguishes inVariable, outVariable, and inOutVariable silhouettes and draws jump/return/label/comment CAD forms', () => {
    const container = render(
      <svg>
        <VariableTag kind="inVariable" x={0} y={0} w={70} h={20} label="start" />
        <VariableTag kind="outVariable" x={80} y={0} w={70} h={20} label="motor" />
        <VariableTag kind="inOutVariable" x={160} y={0} w={70} h={20} label="total" />
        <ConnectorFlag kind="connector" x={0} y={30} w={60} h={20} label="LINE" />
        <ConnectorFlag kind="continuation" x={70} y={30} w={60} h={20} label="LINE" />
        <JumpSymbol x={0} y={60} w={80} h={20} label="END" />
        <ReturnSymbol x={90} y={60} w={80} h={20} />
        <LabelSymbol x={0} y={90} w={80} h={20} label="END" />
        <CommentSymbol x={90} y={90} w={120} h={20} text="Note" />
      </svg>
    );
    const varPaths = [...container.querySelectorAll('.logic-var path')].map((p) => p.getAttribute('d'));
    expect(new Set(varPaths).size).toBe(3);
    expect(container.querySelector('.logic-jump')?.textContent).toContain('>> END');
    expect(container.querySelector('.logic-return')?.textContent).toContain('<RETURN>');
    expect(container.querySelector('.logic-label')?.textContent).toContain('END:');
    expect(container.querySelector('.logic-comment')?.textContent).toContain('Note');
    expect(container.querySelectorAll('.logic-comment path')).toHaveLength(2);
  });
});
