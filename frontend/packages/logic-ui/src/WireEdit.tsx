import { useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { Unplug } from 'lucide-react';
import type { Point } from './BranchRoute';

export type Wire = { from: number; to: number; net: number; cut: boolean; start: Point; end: Point };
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
      : target.closest<SVGPathElement>('[data-testid="ld-link"],[data-testid="sfc-link"]');
    if (!link) return false;
    path.current = link;
    const start = link.getPointAtLength?.(0) ?? { x: 0, y: 0 };
    const end = link.getPointAtLength?.(link.getTotalLength()) ?? { x: 0, y: 0 };
    set({ net, from: Number(link.dataset.from), to: Number(link.dataset.to), start, end, cut: false });
    return true;
  }
  return { wire, select, set };
}

export function WireTools({ wire, disconnect, reconnect, cancel }: { wire: Wire; disconnect: () => void; reconnect: () => void; cancel: () => void }) {
  return (
    <div className="branch-bar wire-tools" data-testid="wire-tools">
      <strong>
        Link {wire.from} → {wire.to}
      </strong>
      {wire.cut ? (
        <>
          <span>Tap both ends or drag between them.</span>
          <button type="button" className="btn btn--primary" onClick={reconnect}>
            Reconnect
          </button>
        </>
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

// A serial edge can only close on its two original sockets. Arbitrary cross-wiring
// would orphan the items between them. Branch endpoints use BranchRoute instead.
export function LooseWire({ wire, connect }: { wire: Wire; connect: () => void }) {
  const [armed, set] = useState<Point | null>(null);
  const [tip, setTip] = useState<Point | null>(null);
  const local = (e: PointerEvent<SVGGElement>) => {
    const m = e.currentTarget.getScreenCTM?.();
    return m ? new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse()) : null;
  };
  return (
    <g className="loose-wire" onClick={(e) => e.stopPropagation()}>
      {armed && tip && <path className="branch-wire" d={`M${armed.x} ${armed.y}L${tip.x} ${tip.y}`} />}
      {[wire.start, wire.end].map((p, i) => (
        <g
          key={i}
          className="socket"
          data-testid="wire-port"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            if (!armed) set(p);
          }}
          onClick={() => {
            // Complete a tap on click. Unmounting on pointerdown lets a phone's
            // synthetic click hit the restored line and select it a second time.
            if (armed && armed !== p) connect();
            else set(p);
          }}
          onPointerMove={(e) => {
            if (e.buttons && armed === p) setTip(local(e));
          }}
          onPointerUp={(e) => {
            const q = local(e);
            const other = i === 0 ? wire.end : wire.start;
            setTip(null);
            if (q && Math.hypot(other.x - q.x, other.y - q.y) < 18 && Math.hypot(other.x - q.x, other.y - q.y) < Math.hypot(p.x - q.x, p.y - q.y))
              connect();
          }}
          onLostPointerCapture={() => setTip(null)}
        >
          <circle cx={p.x} cy={p.y} r={Math.min(19, Math.hypot(wire.start.x - wire.end.x, wire.start.y - wire.end.y) / 2)} fill="transparent" />
          <circle cx={p.x} cy={p.y} r="7" className={'branch-dot' + (armed === p ? ' is-armed' : '')} />
        </g>
      ))}
    </g>
  );
}
