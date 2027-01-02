import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { Unplug } from 'lucide-react';
import type { Point, Port } from './BranchRoute';

export type Wire = { from: number; to: number; net: number; output: string; input: string; cut: boolean; start: Point; end: Point };
export function useWire(text: string) {
  const [wire, set] = useState<Wire | null>(null);
  const path = useRef<SVGPathElement | null>(null);
  useLayoutEffect(() => {
    set(null);
  }, [text]);
  useLayoutEffect(() => {
    const el = path.current;
    if (!wire || !el) return;
    const className = wire.cut ? 'is-disconnected' : 'is-wire-selected';
    el.classList.add(className);
    return () => el.classList.remove(className);
  }, [wire]);
  function select(e: MouseEvent, net = 0) {
    const target = e.target as Element;
    const link = target.matches('.wire-hit')
      ? (target.nextElementSibling as SVGPathElement)
      : target.closest<SVGPathElement>('[data-testid="ld-link"],[data-testid="sfc-link"],[data-testid="fbd-line"]');
    if (!link) return false;
    activate(link, net);
    return true;
  }
  function activate(link: SVGPathElement, net: number) {
    path.current = link;
    const start = link.getPointAtLength?.(0) ?? { x: 0, y: 0 };
    const end = link.getPointAtLength?.(link.getTotalLength()) ?? { x: 0, y: 0 };
    set({
      net, from: Number(link.dataset.from), to: Number(link.dataset.to),
      output: link.dataset.output ?? '', input: link.dataset.input ?? '',
      start, end, cut: false,
    });
  }
  // Traverse the same links the pointer can select, including overlapping
  // output branches. Imported networks kept verbatim have no editing tools.
  function cycle(e: KeyboardEvent<HTMLDivElement>) {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.key.toLowerCase() !== 'w') return false;
    const links = [...e.currentTarget.querySelectorAll<SVGPathElement>('.wire-hit + path')].filter((p) => !p.closest('[data-kept]'));
    if (!links.length) return false;
    const index = wire && path.current ? links.indexOf(path.current) : -1;
    const next = e.shiftKey ? (index <= 0 ? links.length - 1 : index - 1) : (index + 1) % links.length;
    const el = links[next]!;
    const network = el.closest<HTMLElement>('.ld-network');
    activate(el, network ? Number(network.dataset.network) - 1 : 0);
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    return true;
  }
  return { wire, select, set, cycle };
}

// The caption starts immediately above the node. Keep the selection and
// problem outlines around both, leaving the wire and pin geometry untouched.
export function outline(box: Point & { w: number; h: number }, caption: string | null | undefined, padding: number) {
  const w = Math.max(box.w, (caption?.length ?? 0) * 7);
  const extra = caption ? 16 : 0;
  return {
    x: box.x - padding - (w - box.w) / 2,
    y: box.y - padding - extra,
    width: w + padding * 2,
    height: box.h + padding * 2 + extra,
  };
}

export function WireTools({ wire, disconnect, reconnect, cancel, label, hint, children }: {
  wire: Wire;
  disconnect: () => void;
  reconnect: () => void;
  cancel: () => void;
  label?: string;
  hint?: string;
  children?: ReactNode;
}) {
  return (
    <div className="branch-bar wire-tools" data-testid="wire-tools" aria-live="polite">
      <strong>{label || `Link ${wire.from} → ${wire.to}`}</strong>
      {wire.cut ? (
        children ?? (
          <>
            <span>{hint ?? 'Tap both ends or drag between them.'}</span>
            <button type="button" className="btn btn--primary" onClick={reconnect}>
              Reconnect
            </button>
          </>
        )
      ) : (
        <button type="button" className="btn" onClick={disconnect}>
          <Unplug size={14} />
          Disconnect
        </button>
      )}
      <button type="button" className="btn" onClick={cancel}>
        Cancel
      </button>
    </div>
  );
}

// A serial link only has its two original sockets. FBD can also offer
// validated pins. Branch endpoints use BranchRoute instead.
type Moves = {
  fixed: Point;
  preview?: number;
  ports: Port[];
  choose: (value: number) => void;
  missed: () => void;
};
export function LooseWire({ wire, connect, moves }: { wire: Wire; connect: () => void; moves?: Moves }) {
  const [armed, set] = useState<Point | null>(null);
  const [tip, setTip] = useState<{ point: Point; target?: Port; socket: Point } | null>(null);
  const origin = useRef<{ id: number; x: number; y: number; socket: Point } | null>(null);
  const dragged = useRef(false);
  const sockets = [wire.start, wire.end];
  const distance = (p: Point, q: Point) => Math.hypot(p.x - q.x, p.y - q.y);
  const track = (e: PointerEvent<SVGGElement>) => {
    const m = e.currentTarget.getScreenCTM?.();
    const start = origin.current;
    if (!start || start.id !== e.pointerId || !m || Math.hypot(e.clientX - start.x, e.clientY - start.y) < 4) return null;
    const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    let nearest = Math.min(19, ...sockets.map((p) => distance(p, point)));
    let target: Port | undefined;
    for (const p of moves?.ports ?? []) {
      const d = distance(p, point);
      if (d < nearest) {
        nearest = d;
        target = p;
      }
    }
    return { point: target ?? point, target, socket: start.socket };
  };
  // The wire stays attached to the fixed pin. The loose end follows the
  // pointer, even when the drag started at the fixed pin.
  const anchor = moves?.fixed ?? tip?.socket ?? armed;
  // A picker change or a monitor update rebuilds the port objects mid-drag.
  // Resolve the current pin again instead of comparing stale object references.
  const target = moves?.ports.find((p) => p.value === (tip ? tip.target?.value : moves.preview));
  const point = target ?? tip?.point;
  return (
    <g className="loose-wire" onClick={(e) => e.stopPropagation()}>
      {anchor && point && (
        <g pointerEvents="none">
          <path className="branch-wire" data-testid="wire-preview"
            d={target ? `M${anchor.x} ${anchor.y}H${(anchor.x + point.x) / 2}V${point.y}H${point.x}` : `M${anchor.x} ${anchor.y}L${point.x} ${point.y}`} />
          {!target && <circle className="branch-dot is-armed" cx={point.x} cy={point.y} r="7" />}
        </g>
      )}
      {moves?.ports.map((p) => (
        <g
          key={p.value}
          className={target === p ? 'branch-port is-target' : 'branch-port'}
          transform={`translate(${p.x},${p.y})`}
          data-testid="wire-target"
          onClick={() => moves.choose(p.value)}
        >
          <title>{p.label}</title>
          <rect x="-14" y="-10" width="28" height="20" fill="transparent" />
          <circle r="7" className="branch-dot" />
          <path d="M-4 0H4 M0 -4V4" stroke="currentColor" strokeWidth="2" />
        </g>
      ))}
      {sockets.map((p, i) => (
        <g
          key={i}
          className="socket"
          data-testid="wire-port"
          onPointerDown={(e) => {
            if (e.button !== 0 || origin.current) return;
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragged.current = false;
            origin.current = { id: e.pointerId, x: e.clientX, y: e.clientY, socket: p };
            if (!armed) set(p);
          }}
          onClick={() => {
            // Complete a tap on click. Unmounting on pointerdown lets a phone's
            // synthetic click hit the restored line and select it a second time.
            if (dragged.current) return;
            if (armed && armed !== p) connect();
            else set(p);
          }}
          onPointerMove={(e) => {
            if (origin.current?.id === e.pointerId) setTip(track(e));
          }}
          onPointerUp={(e) => {
            if (origin.current?.id !== e.pointerId) return;
            const drag = track(e);
            origin.current = null;
            setTip(null);
            if (!drag) return;
            dragged.current = true;
            if (drag.target && moves) return moves.choose(drag.target.value);
            const other = i === 0 ? wire.end : wire.start;
            if (distance(other, drag.point) < Math.min(18, distance(p, drag.point))) return connect();
            set(null);
            moves?.missed();
          }}
          onLostPointerCapture={(e) => {
            if (origin.current?.id !== e.pointerId) return;
            origin.current = null;
            setTip(null);
            set(null);
          }}
        >
          <circle cx={p.x} cy={p.y} r={Math.min(moves ? 10 : 19, distance(wire.start, wire.end) / 2)} fill="transparent" />
          <circle
            cx={p.x}
            cy={p.y}
            r={point && anchor !== p ? 4 : 7}
            className={'branch-dot' + ((point ? anchor : armed) === p ? ' is-armed' : '')}
          />
        </g>
      ))}
    </g>
  );
}
