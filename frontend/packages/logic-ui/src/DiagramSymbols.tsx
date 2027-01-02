// Shared IEC 61131-3 vector symbols for LD, FBD, and SFC canvases, toolbars, palettes, and drag previews.
// Every symbol uses theme tokens only, keeping static ink distinct from live power, force, and fault states.

import type { ReactNode } from 'react';
import './symbols.css';

export interface BitSpec {
  kind: 'coil' | 'contact';
  negated?: boolean;
  edge?: string | null;
  storage?: string | null;
}

// Precision geometric technical lettering on the 36 × 22 bit-symbol grid (centered at x=18, y=11).
const BIT_MARKS: Record<'P' | 'N' | 'S' | 'R', string> = {
  P: 'M15.4 15.5V6.5H18.7A2.5 2.5 0 0 1 18.7 11.5H15.4',
  N: 'M15.2 15.5V6.5L20.8 15.5V6.5',
  S: 'M20.6 8.1C20.5 6.9 19.5 6.3 18 6.3C16.3 6.3 15.3 7.1 15.3 8.4C15.3 9.8 16.5 10.4 18.1 10.8C19.8 11.2 20.8 11.9 20.8 13.4C20.8 14.8 19.6 15.7 17.9 15.7C16.3 15.7 15.2 14.9 15.1 13.7',
  R: 'M15.3 15.5V6.5H18.6A2.45 2.45 0 0 1 18.6 11.4H15.3M18.3 11.4L20.9 15.5',
};

const TEXT = { fill: 'var(--c-text)', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-xs)' } as const;

/**
 * Contact or coil rendered on the 36 × 22 terminal grid (leads meet at y = 11).
 * Works identically on the LD canvas, in the favourites bar, in the Instructions palette, and on drag previews.
 */
export function BitSymbol({
  bit,
  x = 0,
  y = 0,
  w = 36,
  h = 22,
  stroke = 'currentColor',
  fill,
  describe,
}: {
  bit: BitSpec;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  stroke?: string;
  /** Optional subtle interior tint (e.g. powered live state on canvas). */
  fill?: string;
  /** Include a `<desc>` with the modifier letter for DOM/accessible symbol inspection on canvas. */
  describe?: boolean;
}) {
  const coil = bit.kind === 'coil';
  const mark =
    bit.storage === 'set'
      ? 'S'
      : bit.storage === 'reset'
        ? 'R'
        : bit.edge === 'rising'
          ? 'P'
          : bit.edge === 'falling'
            ? 'N'
            : null;
  return (
    <g
      data-bit={bit.kind}
      transform={`translate(${x} ${y}) scale(${w / 36} ${h / 22})`}
      fill="none"
      stroke={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {describe && mark && <desc>{mark}</desc>}
      {fill &&
        (coil ? (
          <path d="M13.4 2.2A10.2 10.2 0 0 0 13.4 19.8H22.6A10.2 10.2 0 0 0 22.6 2.2Z" fill={fill} stroke="none" />
        ) : (
          <rect x={10.5} y={2.2} width={15} height={17.6} rx={1.5} fill={fill} stroke="none" />
        ))}
      {/* Lead wires matching rung stroke weight and meeting the exact outer equator of the plates/arcs. */}
      <path strokeWidth={1.75} d={coil ? 'M0 11H8.7M27.3 11H36' : 'M0 11H10.5M25.5 11H36'} />
      {/* Primary contact plates or symmetrical circular-arc coil shells. */}
      <path
        strokeWidth={2.4}
        d={
          coil
            ? 'M13.4 2.2A10.2 10.2 0 0 0 13.4 19.8M22.6 2.2A10.2 10.2 0 0 1 22.6 19.8'
            : 'M10.5 2.2V19.8M25.5 2.2V19.8'
        }
      />
      {/* Modifiers stay solid even when an unpowered live wire is dashed. */}
      {bit.negated && (
        <path
          strokeDasharray="none"
          strokeWidth={2.05}
          d={mark ? 'M11.6 18.6L14.6 3.4' : coil ? 'M13.8 18L22.2 4' : 'M13.2 18.2L22.8 3.8'}
        />
      )}
      {mark && <path strokeDasharray="none" strokeWidth={1.85} d={BIT_MARKS[mark]} />}
    </g>
  );
}

/**
 * Shared IEC function / function-block frame for both LD and FBD canvases.
 * Note: The type name `<text>` MUST remain the first `<text>` element inside a block for DOM/E2E consumers.
 */
export function BlockFrame({
  x,
  y,
  w,
  h,
  name,
  isFunctionBlock = false,
  isOperator = false,
}: {
  x: number;
  y: number;
  w: number;
  h: number;
  name: string | null;
  isFunctionBlock?: boolean;
  isOperator?: boolean;
}) {
  const cap = Math.min(20, h);
  const r = Math.min(4, w / 2, cap / 2);
  const headerPath = `M${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + cap}H${x}V${y + r}Q${x} ${y} ${x + r} ${y}Z`;
  const stripeH = Math.min(2.6, cap);
  const stripePath = `M${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + stripeH}H${x}Q${x} ${y} ${x + r} ${y}Z`;
  return (
    <g className={`logic-block${isFunctionBlock ? ' logic-block--fb' : isOperator ? ' logic-block--op' : ''}`}>
      <rect x={x} y={y} width={w} height={h} rx={r} fill="var(--c-surface)" stroke="var(--c-text)" strokeWidth={1.45} />
      <path d={headerPath} fill="var(--logic-header)" />
      <path d={stripePath} fill={isFunctionBlock ? 'var(--logic-header-fb)' : 'var(--logic-header-bar)'} />
      <path d={`M${x} ${y + cap}H${x + w}`} stroke="var(--c-rule)" strokeWidth={1} />
      <rect x={x} y={y} width={w} height={h} rx={r} fill="none" stroke="var(--c-text)" strokeWidth={1.45} />
      <text x={x + w / 2} y={y + 14.5} textAnchor="middle">
        {name}
      </text>
    </g>
  );
}

/**
 * Directional signal tag for inVariable, outVariable, and inOutVariable in LD and FBD.
 * The silhouette distinguishes signal sources (pointed right), destinations (beveled left), and in-out tags.
 */
export function VariableTag({
  kind,
  x,
  y,
  w,
  h,
  label,
}: {
  kind: 'inVariable' | 'outVariable' | 'inOutVariable';
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
}) {
  // Draw a sleek 18 px compact TIA pill inside the 20 px TC6 box so adjacent 30 px rows keep a
  // generous 12 px visual gap for live values while staying on the 10-unit TC6 grid.
  const inset = h >= 20 ? 1 : 0;
  const top = y + inset;
  const vh = h - inset * 2;
  const m = y + h / 2;
  const r = 4;
  const tip = Math.min(7, w / 4);
  const shape =
    kind === 'inVariable'
      ? `M${x + r} ${top}H${x + w - tip}L${x + w} ${m}L${x + w - tip} ${top + vh}H${x + r}Q${x} ${top + vh} ${x} ${top + vh - r}V${top + r}Q${x} ${top} ${x + r} ${top}Z`
      : kind === 'outVariable'
        ? `M${x + tip} ${top}H${x + w - r}Q${x + w} ${top} ${x + w} ${top + r}V${top + vh - r}Q${x + w} ${top + vh} ${x + w - r} ${top + vh}H${x + tip}L${x} ${m}Z`
        : `M${x + tip} ${top}H${x + w - tip}L${x + w} ${m}L${x + w - tip} ${top + vh}H${x + tip}L${x} ${m}Z`;
  const textX = kind === 'inVariable' ? x + (w - tip / 2) / 2 : kind === 'outVariable' ? x + (w + tip / 2) / 2 : x + w / 2;
  return (
    <g className="logic-var">
      <path d={shape} fill="var(--logic-var-bg)" stroke="var(--c-text)" strokeWidth={1.35} strokeLinejoin="round" />
      <text x={textX} y={m + 3.5} textAnchor="middle" style={TEXT}>
        {label}
      </text>
    </g>
  );
}

/**
 * Off-page connector or continuation flag for FBD.
 */
export function ConnectorFlag({
  kind,
  x,
  y,
  w,
  h,
  label,
}: {
  kind: 'connector' | 'continuation';
  x: number;
  y: number;
  w: number;
  h: number;
  label: string | null;
}) {
  const m = y + h / 2;
  const notch = Math.min(9, w / 4);
  const d =
    kind === 'continuation'
      ? `M${x} ${y}H${x + w - notch}L${x + w} ${m}L${x + w - notch} ${y + h}H${x}L${x + notch} ${m}Z`
      : `M${x} ${y}H${x + w - notch}L${x + w} ${m}L${x + w - notch} ${y + h}H${x}Z`;
  return (
    <g className="logic-connector">
      <path d={d} fill="var(--logic-header)" stroke="var(--c-text)" strokeWidth={1.4} strokeLinejoin="round" />
      <text x={x + w / 2 + (kind === 'continuation' ? 1 : -2)} y={m + 4} textAnchor="middle" style={{ ...TEXT, fontWeight: 600 }}>
        {label}
      </text>
    </g>
  );
}

/**
 * Jump symbol for LD and FBD canvases: lead-in double chevron pointing into a jump badge.
 * Includes `<desc>` with `>> <label>` so DOM text queries remain compatible.
 */
export function JumpSymbol({ x, y, w, h, label, stroke = 'var(--c-text)' }: { x: number; y: number; w: number; h: number; label: string | null; stroke?: string }) {
  const m = y + h / 2;
  const text = label ?? '';
  const badgeX = x + 22;
  const badgeW = Math.max(w - 22, text.length * 7 + 16, 36);
  return (
    <g className="logic-jump">
      <desc>{`>> ${text}`}</desc>
      <path d={`M${x} ${m}H${x + 12}`} fill="none" stroke={stroke} strokeWidth={1.75} strokeLinecap="round" />
      <path
        d={`M${x + 7} ${m - 5}L${x + 13} ${m}L${x + 7} ${m + 5}M${x + 13} ${m - 5}L${x + 19} ${m}L${x + 13} ${m + 5}`}
        fill="none"
        stroke={stroke}
        strokeWidth={1.9}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x={badgeX} y={y + 1} width={badgeW} height={h - 2} rx={4} fill="var(--logic-jump-bg)" stroke={stroke} strokeWidth={1.35} />
      <text x={badgeX + badgeW / 2} y={m + 4} textAnchor="middle" style={{ ...TEXT, fontWeight: 650 }}>
        {text}
      </text>
    </g>
  );
}

/**
 * Return symbol for LD and FBD canvases: incoming lead into a return badge with a vector U-turn arrow.
 */
export function ReturnSymbol({ x, y, w, h, stroke = 'var(--c-text)' }: { x: number; y: number; w: number; h: number; stroke?: string }) {
  const m = y + h / 2;
  const pillX = x + 8;
  const pillW = Math.max(w - 8, 56);
  return (
    <g className="logic-return">
      <desc>{'<RETURN>'}</desc>
      <path d={`M${x} ${m}H${pillX}`} fill="none" stroke={stroke} strokeWidth={1.75} strokeLinecap="round" />
      <rect x={pillX} y={y + 1} width={pillW} height={h - 2} rx={4} fill="var(--logic-jump-bg)" stroke={stroke} strokeWidth={1.35} />
      <path
        d={`M${pillX + 16} ${m - 4}V${m + 1.5}H${pillX + 7.5}M${pillX + 10.5} ${m - 1.5}L${pillX + 7.5} ${m + 1.5}L${pillX + 10.5} ${m + 4.5}`}
        fill="none"
        stroke={stroke}
        strokeWidth={1.65}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text x={pillX + 24} y={m + 4} style={{ ...TEXT, fontWeight: 650 }}>
        RET
      </text>
    </g>
  );
}

/**
 * Network/jump label flag for LD and FBD canvases.
 */
export function LabelSymbol({ x, y, w, h, label }: { x: number; y: number; w: number; h: number; label: string | null }) {
  const m = y + h / 2;
  const text = `${label ?? ''}:`;
  const flagW = Math.max(w, text.length * 7 + 20, 44);
  const tip = 7;
  const d = `M${x + 3} ${y}H${x + flagW - tip}L${x + flagW} ${m}L${x + flagW - tip} ${y + h}H${x + 3}Q${x} ${y + h} ${x} ${y + h - 3}V${y + 3}Q${x} ${y} ${x + 3} ${y}Z`;
  return (
    <g className="logic-label">
      <path d={d} fill="var(--logic-label-bg)" stroke="var(--c-text)" strokeWidth={1.35} strokeLinejoin="round" />
      <path d={`M${x + 2.5} ${y + 0.5}H${x + 5}V${y + h - 0.5}H${x + 2.5}Q${x + 0.5} ${y + h - 0.5} ${x + 0.5} ${y + h - 2.5}V${y + 2.5}Q${x + 0.5} ${y + 0.5} ${x + 2.5} ${y + 0.5}Z`} fill="var(--logic-header-fb)" />
      <text x={x + 10} y={m + 4} style={{ ...TEXT, fontWeight: 650 }}>
        {text}
      </text>
    </g>
  );
}

/**
 * Folded-corner CAD annotation note shared across LD, FBD, and SFC canvases.
 */
export function CommentSymbol({ x, y, w, h, text }: { x: number; y: number; w: number; h: number; text: string | null }) {
  const fold = Math.min(7, w / 4, h / 2);
  const r = 3;
  const body = `M${x + r} ${y}H${x + w - fold}L${x + w} ${y + fold}V${y + h - r}Q${x + w} ${y + h} ${x + w - r} ${y + h}H${x + r}Q${x} ${y + h} ${x} ${y + h - r}V${y + r}Q${x} ${y} ${x + r} ${y}Z`;
  const corner = `M${x + w - fold} ${y}V${y + fold}H${x + w}Z`;
  return (
    <g className="logic-comment">
      <path d={body} fill="var(--logic-comment-bg)" stroke="var(--c-chrome-border)" strokeWidth={1.15} strokeDasharray="3 2" strokeLinejoin="round" />
      <path d={corner} fill="var(--logic-comment-fold)" stroke="var(--c-chrome-border)" strokeWidth={1} strokeLinejoin="round" />
      <text x={x + 6} y={y + 14} style={{ ...TEXT, fill: 'var(--c-text-muted)' }}>
        {text}
      </text>
    </g>
  );
}

const BIT_ITEMS: Record<string, BitSpec> = {
  'contact-no': { kind: 'contact' },
  'contact-nc': { kind: 'contact', negated: true },
  'contact-p': { kind: 'contact', edge: 'rising' },
  'contact-n': { kind: 'contact', edge: 'falling' },
  coil: { kind: 'coil' },
  'coil-negated': { kind: 'coil', negated: true },
  'coil-set': { kind: 'coil', storage: 'set' },
  'coil-reset': { kind: 'coil', storage: 'reset' },
  'coil-p': { kind: 'coil', edge: 'rising' },
  'coil-n': { kind: 'coil', edge: 'falling' },
};

function branchGlyph(open: boolean) {
  return (
    <>
      <path
        strokeWidth={1.85}
        d={
          open
            ? 'M1 5.5H35M9.5 5.5V16.5H20.5M28 12.5V20.5M24 16.5H32'
            : 'M1 5.5H35M3.5 16.5H26.5V5.5M14.5 12.5L18.5 16.5L14.5 20.5'
        }
      />
      <circle cx={open ? 9.5 : 26.5} cy={5.5} r={2.8} fill="currentColor" stroke="none" />
    </>
  );
}

const DIAGRAM_ICONS: Record<string, ReactNode> = {
  'branch-open': branchGlyph(true),
  'branch-close': branchGlyph(false),
  branch: (
    <>
      <path strokeWidth={1.85} d="M1.5 11H12.5V5.5H33M12.5 11V16.5H33M28.5 2L33 5.5L28.5 9M28.5 13L33 16.5L28.5 20" />
      <circle cx={12.5} cy={11} r={2.5} fill="currentColor" stroke="none" />
    </>
  ),
  'insert-input': (
    <>
      <rect x={15} y={2.5} width={18} height={17} rx={2.5} fill="var(--logic-icon-fill)" strokeWidth={1.75} />
      <path strokeWidth={1.7} d="M15 6.5H33M2 6.5H15M2 15.5H10M6 11.5V19.5" />
    </>
  ),
  jump: (
    <>
      <path strokeWidth={1.85} d="M1 11H13M8.5 6L13.5 11L8.5 16M14 6L19 11L14 16" />
      <rect x={21.5} y={4} width={13} height={14} rx={2.5} fill="var(--logic-icon-fill)" strokeWidth={1.75} />
      <path strokeWidth={1.6} d="M25.5 11H30.5" />
    </>
  ),
  label: (
    <>
      <path
        d="M5 3.5H27L33 11L27 18.5H5Q3 18.5 3 16.5V5.5Q3 3.5 5 3.5Z"
        fill="var(--logic-icon-fill)"
        strokeWidth={1.8}
      />
      <path strokeWidth={2.4} d="M7 5V17" />
      <path strokeWidth={1.7} d="M12.5 8V14.5H17.5" />
      <circle cx={21.5} cy={9.2} r={1.1} fill="currentColor" stroke="none" />
      <circle cx={21.5} cy={13.5} r={1.1} fill="currentColor" stroke="none" />
    </>
  ),
  return: (
    <>
      <path strokeWidth={1.75} d="M1 11H7" />
      <rect x={7} y={3.5} width={27.5} height={15} rx={3} fill="var(--logic-icon-fill)" strokeWidth={1.75} />
      <path strokeWidth={1.9} d="M27.5 7.5V12.5H14.5M18.5 8.5L14.5 12.5L18.5 16.5" />
    </>
  ),
  pair: (
    <>
      <rect x={9} y={2} width={18} height={10} rx={2} fill="var(--logic-icon-fill)" strokeWidth={1.75} />
      <path strokeWidth={1.75} d="M18 12V21" />
      <path strokeWidth={3.1} d="M11 17.5H25" />
    </>
  ),
  alt: (
    <>
      <path strokeWidth={1.85} d="M18 1V6M7.5 21V6H28.5V21" />
      <path strokeWidth={3.1} d="M3 13.5H12M24 13.5H33" />
    </>
  ),
  sim: (
    <>
      <path strokeWidth={1.85} d="M18 1V5.2M9.5 9.2V21M26.5 9.2V21" />
      <path strokeWidth={2.2} d="M3.5 5.2H32.5M3.5 9.2H32.5" />
    </>
  ),
  initial: (
    <>
      <rect x={5.5} y={2} width={25} height={18} rx={2.5} fill="var(--logic-icon-fill)" strokeWidth={1.75} />
      <rect x={9} y={5.5} width={18} height={11} rx={1.2} strokeWidth={1.45} />
    </>
  ),
  chart: (
    <>
      <rect x={2} y={2.5} width={20} height={17} rx={2.2} fill="var(--logic-icon-fill)" strokeWidth={1.7} />
      <rect x={5.2} y={5.7} width={13.6} height={10.6} rx={1} strokeWidth={1.35} />
      <path strokeWidth={2} d="M25.5 11H34.5M30 6.5V15.5" />
    </>
  ),
  'sfc-jump': (
    <>
      <path strokeWidth={1.85} d="M10 1.5V14.5H27.5" />
      <path strokeWidth={1.85} d="M23.5 9.5L29 14.5L23.5 19.5" />
    </>
  ),
  end: (
    <>
      <path strokeWidth={1.8} d="M18 1V5.5M18 15.5V19.5" />
      <rect x={8} y={5.5} width={20} height={10} rx={2} fill="var(--logic-icon-fill)" strokeWidth={1.75} />
      <path strokeWidth={2.5} d="M11 20H25" />
    </>
  ),
  'box:NOT': (
    <>
      <path strokeWidth={1.7} d="M1 11H6.5M32.5 11H35.5" />
      <rect x={6.5} y={2} width={20} height={18} rx={2.5} fill="var(--logic-icon-fill)" strokeWidth={1.65} />
      <path strokeWidth={1.35} opacity={0.45} d="M7.5 5.5H25.5" />
      <path strokeWidth={1.8} d="M14.8 9.2L16.8 7.5V15.5M14.6 15.5H19" />
      <circle cx={29.5} cy={11} r={2.8} fill="var(--c-surface)" strokeWidth={1.7} />
    </>
  ),
  assign: (
    <>
      <path strokeWidth={1.75} d="M1 11H7.5" />
      <path
        d="M12 4H33Q35 4 35 6V16Q35 18 33 18H12L7.5 11Z"
        fill="var(--logic-icon-fill)"
        strokeWidth={1.75}
      />
      <path strokeWidth={1.9} d="M17.5 9H27.5M17.5 13H27.5" />
    </>
  ),
  'assign-negated': (
    <>
      <path strokeWidth={1.75} d="M1 11H4.2" />
      <circle cx={7.2} cy={11} r={2.8} fill="var(--c-surface)" strokeWidth={1.75} />
      <path
        d="M14.5 4H33Q35 4 35 6V16Q35 18 33 18H14.5L10.2 11Z"
        fill="var(--logic-icon-fill)"
        strokeWidth={1.75}
      />
      <path strokeWidth={1.9} d="M19 9H28.5M19 13H28.5" />
    </>
  ),
};

const OPERATORS: Record<string, string> = {
  AND: '&',
  OR: '≥1',
  XOR: '=1',
  NOT: '1',
  GT: '>',
  GE: '≥',
  EQ: '=',
  NE: '≠',
  LE: '≤',
  LT: '<',
  ADD: '+',
  SUB: '−',
  MUL: '×',
  DIV: '÷',
  SQRT: '√',
  ABS: '|x|',
  EXPT: 'xⁿ',
};

const FB_STANDARD = new Set(['TON', 'TOF', 'TP', 'CTU', 'CTD', 'CTUD', 'R_TRIG', 'F_TRIG', 'SR', 'RS']);

/**
 * Unified 36 × 22 symbol for every palette and favourites-bar button across LD, FBD, and SFC.
 * Keeps zero visible text nodes inside the button (WCAG 2.5.3 + palette tests) while retaining `data-symbol`.
 */
export function InstructionSymbol({ id, symbol, language }: { id: string; symbol: string; language: string }) {
  const bit = BIT_ITEMS[id];
  const drawing = DIAGRAM_ICONS[language === 'sfc' && id === 'jump' ? 'sfc-jump' : id];
  const action = id.startsWith('action:');
  const type = id.startsWith('box:') ? id.slice(4) : '';
  const code = action ? symbol : id === 'empty' ? '?' : id === 'box' ? 'Fn' : (OPERATORS[type] ?? type);
  const gateClasses = [
    'logic-gate',
    id === 'empty' ? 'is-empty' : '',
    id === 'box' ? 'is-call' : '',
    FB_STANDARD.has(type) ? 'is-fb' : '',
    code.length >= 4 ? 'is-compact' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <span className="ld-instruction__symbol" data-symbol={symbol} aria-hidden="true">
      {bit || drawing ? (
        <svg viewBox="0 0 36 22" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round">
          {bit ? <BitSymbol bit={bit} /> : drawing}
        </svg>
      ) : action ? (
        <span className="logic-action" data-code={code} />
      ) : (
        <span className={gateClasses} data-code={code} />
      )}
    </span>
  );
}
