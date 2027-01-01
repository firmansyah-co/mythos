// A revision marker behind the normal editor symbol. It never sets a live state.
export type DiffMarks = ReadonlyMap<number, 'added' | 'removed' | 'modified'>;

export function DiffMark({ id, marks, box }: {
  id: number; marks: DiffMarks; box: { x: number; y: number; w: number; h: number };
}) {
  const change = marks.get(id);
  if (!change) return null;
  return <rect data-change={change} data-local-id={id} x={box.x - 5} y={box.y - 5}
    width={box.w + 10} height={box.h + 10} rx={4}
    fill="currentColor" fillOpacity={0.14} stroke="currentColor" strokeWidth={1.6}
    strokeDasharray={change === 'removed' ? '4 2' : undefined}>
    <title>{change} · #{id}</title>
  </rect>;
}
