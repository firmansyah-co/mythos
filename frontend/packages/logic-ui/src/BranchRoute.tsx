import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type PointerEvent } from 'react';
import { CircleDot, GitFork } from 'lucide-react';
import './branches.css';

export const BranchGuard = createContext<(active: boolean) => void>(() => {});
export function useBranchGuard(active: boolean) {
  const report = useContext(BranchGuard);
  useLayoutEffect(() => {
    if (!active) return;
    report(true);
    return () => report(false);
  }, [active, report]);
}

export function DraftStatus({ testId }: { testId: string }) {
  return (
    <span className="badge badge--neutral" role="status" data-testid={testId} data-state="neutral"
      title="Finish or cancel the connection to check the diagram.">
      DRAFT · NOT CHECKED
    </span>
  );
}

export type End = 'from' | 'to';
export type Route = { from: number; to: number | null; picking: End; loose?: End };
export type Stop = { value: number; label: string };
export type Point = { x: number; y: number };
export type Port = Stop & Point;
export type RouteProps = {
  route: Route;
  starts: Stop[];
  ends: Stop[];
  pick: (end: End) => void;
  choose: (end: End, value: number) => void;
};

export function RouteFields({ route, starts, ends, pick, choose }: RouteProps) {
  return (
    <div className="branch-route">
      {(['from', 'to'] as const).map((end) => {
        const label = end === 'from' ? 'From' : 'Join';
        return (
          <div key={end} className="branch-stop">
            <button
              type="button"
              className="btn"
              title={`Pick ${label.toLowerCase()} on diagram`}
              aria-pressed={route.picking === end}
              onClick={() => pick(end)}
            >
              {end === 'from' ? <GitFork size={14} /> : <CircleDot size={14} />} {label}
            </button>
            <select
              aria-label={end === 'from' ? 'Branch start' : 'Branch join'}
              value={route.loose === end ? '' : (route[end] ?? '')}
              onChange={(e) => choose(end, Number(e.target.value))}
            >
              {(end === 'to' || route.loose === end) && (
                <option value="" disabled>
                  Open end…
                </option>
              )}
              {(end === 'from' ? starts : ends).map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        );
      })}
    </div>
  );
}

// Bound text to the available lane. The opaque plate keeps a crossing line
// out of the glyphs, and the complete operand remains available on hover.
export function DraftLabel({ text, y, limit }: { text: string; y: number; limit: number }) {
  if (!text || limit < 2) return null;
  const chars = Array.from(text);
  const label = chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text;
  const width = Math.min(chars.length, limit) * 7 + 6;
  return (
    <g className="branch-label" transform={`translate(0 ${y})`}>
      <title>{text}</title>
      <rect x={-width / 2} y="-8" width={width} height="16" rx="3" />
      <text y="4">{label}</text>
    </g>
  );
}

// Use the overlay's SVG transform for hit testing, even when the diagram is scrolled or zoomed.
type Props = Omit<RouteProps, 'starts' | 'ends'> & {
  starts: Port[];
  ends: Port[];
  free: Point;
  looseStart?: Point;
  symbols: (from: Point, to: Point) => ReactNode;
  line: (from: Point, to: Point, open: boolean) => string;
};
export function BranchRoute({ route, starts, ends, pick, choose, free, looseStart, line, symbols }: Props) {
  const [drag, setDrag] = useState<{ end: End; point: Point; target?: Port } | null>(null);
  const origin = useRef<{ id: number; x: number; y: number } | null>(null);
  const active = drag?.end ?? route.picking;
  const targets = active === 'from' ? starts : ends;
  const from = starts.find((p) => p.value === route.from);
  const to = ends.find((p) => p.value === route.to);
  if (!from) return null;
  function track(e: PointerEvent<SVGGElement>, end: End) {
    const svg = e.currentTarget.ownerSVGElement;
    const transform = svg?.getScreenCTM?.();
    if (!transform) return;
    const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(transform.inverse());
    const distance = (p: Port) => Math.hypot(point.x - p.x, point.y - p.y);
    const target = (end === 'from' ? starts : ends).filter((p) => distance(p) <= 26).sort((a, b) => distance(a) - distance(b))[0];
    return { end, point, target };
  }
  const initial = route.loose === 'from' ? (looseStart ?? { x: from.x, y: free.y }) : from;
  const a = drag?.end === 'from' ? (drag.target ?? drag.point) : initial;
  const b = drag?.end === 'to' ? (drag.target ?? drag.point) : (to ?? free);
  return (
    <g className="branch-route-drawing" onClick={(e) => e.stopPropagation()}>
      <path d={line(a, b, !to && drag?.end !== 'to')} className="branch-wire" data-testid="branch-preview-wire" />
      {symbols(a, b)}
      {targets.map((p) => (
        <g
          key={p.value}
          transform={`translate(${p.x},${p.y})`}
          data-testid="branch-port"
          data-index={p.value}
          className={drag?.target?.value === p.value ? 'branch-port is-target' : 'branch-port'}
          onClick={() => choose(active, p.value)}
        >
          <title>{p.label}</title>
          <circle r="18" fill="transparent" />
          <circle r="5" className="branch-dot" />
        </g>
      ))}
      {(['from', 'to'] as const).map((end) => {
        // Move the captured grip with the path, leaving just a socket at its origin.
        const p = end === 'from' ? a : b;
        return (
          <g
            key={end}
            data-testid={`branch-${end}-handle`}
            transform={`translate(${p.x},${p.y})`}
            className={active === end ? 'branch-grip is-active' : 'branch-grip'}
            onPointerDown={(e) => {
              if (e.button !== 0 || origin.current) return;
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              origin.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
              pick(end);
            }}
            onPointerMove={(e) => {
              const o = origin.current;
              if (o?.id !== e.pointerId) return;
              if (Math.hypot(e.clientX - o.x, e.clientY - o.y) < 4) return setDrag(null);
              const next = track(e, end);
              if (next) setDrag(next);
            }}
            onPointerUp={(e) => {
              const o = origin.current;
              if (!o || o.id !== e.pointerId) return;
              origin.current = null;
              setDrag(null);
              if (Math.hypot(e.clientX - o.x, e.clientY - o.y) < 4) return;
              const target = track(e, end)?.target;
              if (target) choose(end, target.value);
            }}
            onLostPointerCapture={(e) => {
              if (origin.current?.id !== e.pointerId) return;
              origin.current = null;
              setDrag(null);
            }}
          >
            <title>{end === 'from' ? 'Move start' : 'Move join'}</title>
            <circle r="17" fill="transparent" />
            <circle r="8" className="branch-dot" />
            <path d={end === 'to' && !to ? 'M-4 0H4 M0 -4V4' : 'M-3 0H3'} stroke="currentColor" strokeWidth="2" />
          </g>
        );
      })}
    </g>
  );
}
