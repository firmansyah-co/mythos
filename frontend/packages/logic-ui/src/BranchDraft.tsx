import { useState } from 'react';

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
