import { useId, useState } from 'react';
import type { VarInfo } from './ldmodel';

export function BranchDraft({
  vars,
  cancel,
  place,
}: {
  vars: VarInfo[];
  cancel: () => void;
  place: (operand: string, negated: boolean) => void;
}) {
  const id = useId();
  const [name, setName] = useState('');
  const [negated, setNegated] = useState(false);
  const options = vars.filter((v) => v.type.toUpperCase() === 'BOOL');
  return (
    <div className="ld-branch-draft" data-testid="ld-branch-open">
      <span>Tap the last contact on the same path, then choose the parallel contact.</span>
      <select aria-label="Parallel contact" value={negated ? 'nc' : 'no'} onChange={(e) => setNegated(e.target.value === 'nc')}>
        <option value="no">Normally open</option>
        <option value="nc">Normally closed</option>
      </select>
      <input
        list={id}
        aria-label="Parallel operand"
        placeholder="BOOL operand"
        value={name}
        autoCapitalize="none"
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && name.trim()) place(name, negated);
          if (e.key === 'Escape') cancel();
        }}
      />
      <datalist id={id}>
        {options.map((v) => (
          <option key={v.name}>{v.name}</option>
        ))}
      </datalist>
      <button type="button" className="btn btn--primary" disabled={!name.trim()} onClick={() => place(name, negated)}>
        Add path
      </button>
      <button type="button" className="btn" onClick={cancel}>
        Cancel
      </button>
    </div>
  );
}

export function BranchChoice({ onPick }: { onPick: (type: 'alt' | 'sim') => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="sfc-branch-choice">
      <button type="button" className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        Branch
      </button>
      {open && (
        <div role="group" aria-label="Branch type">
          <button
            type="button"
            className="btn"
            onClick={() => {
              setOpen(false);
              onPick('alt');
            }}
          >
            Alternative · choose one path
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setOpen(false);
              onPick('sim');
            }}
          >
            Simultaneous · run both paths
          </button>
        </div>
      )}
    </div>
  );
}
