import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2, ChevronUp, Ellipsis } from 'lucide-react';

interface Props {
  locked?: boolean;
  language: 'ld' | 'fbd';
  number: number;
  count: number;
  net: { title: string; comment: string; label: string };
  onSelect: () => void;
  onHeader: (what: 'title' | 'comment' | 'label', value: string) => void;
  onMove: (by: -1 | 1) => void;
  onDelete: () => void;
  onInsertAbove: () => void;
}

export function focusLabel(root: HTMLElement | null, number: number) {
  const section = root?.querySelector(`section[data-network="${number}"]`);
  section?.querySelector<HTMLButtonElement>('[data-network-options][aria-expanded=false]')?.click();
  queueMicrotask(() => section?.querySelector<HTMLInputElement>('.ld-network__label input')?.focus());
}

export function NetworkHeader({ locked, language, number, count, net, onHeader, onSelect, onMove, onDelete, onInsertAbove }: Props) {
  const [details, setDetails] = useState(false);
  const [title, setTitle] = useState(net.title);
  const [comment, setComment] = useState(net.comment);
  const [label, setLabelDraft] = useState(net.label);
  useEffect(() => setTitle(net.title), [net.title]);
  useEffect(() => setComment(net.comment), [net.comment]);
  useEffect(() => setLabelDraft(net.label), [net.label]);
  return (
    <>
      <header className="ld-network__header" inert={locked}>
        <button type="button" className="btn btn--flat ld-network__number" onClick={onSelect} data-testid={`${language}-network-select`}>
          Network {number}
        </button>
        <input
          className="ld-network__title"
          aria-label={`Title of network ${number}`}
          data-testid={`${language}-network-title`}
          placeholder="Title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => title !== net.title && onHeader('title', title)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
        />
        {!details && label && <code className="ld-network__tag">{label}</code>}
        <button
          type="button"
          className="icon-btn"
          aria-label={`Network ${number} options`}
          title="Label, comment and network actions"
          aria-expanded={details}
          data-network-options
          onClick={() => setDetails(!details)}
        >
          {details ? <ChevronUp size={15} /> : <Ellipsis size={16} />}
        </button>
      </header>
      <div className="ld-network__details" inert={locked} hidden={!details}>
        <label className="ld-network__label">
          <span className="muted">Label</span>
          <input
            className="mono"
            aria-label={`Label of network ${number}`}
            data-testid={`${language}-network-label`}
            data-network={number}
            value={label}
            size={8}
            onChange={(e) => setLabelDraft(e.target.value)}
            onBlur={() => label.trim() !== net.label && onHeader('label', label)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            }}
          />
        </label>
        <span className="ld-network__actions">
          <button
            type="button"
            className="icon-btn"
            aria-label={`Insert a network above network ${number}`}
            title="Insert a network above"
            onClick={onInsertAbove}
          >
            <Plus size={13} aria-hidden />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={`Move network ${number} up`}
            title="Move up (Alt+↑)"
            disabled={number === 1}
            onClick={() => onMove(-1)}
          >
            <ArrowUp size={13} aria-hidden />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={`Move network ${number} down`}
            title="Move down (Alt+↓)"
            disabled={number === count}
            onClick={() => onMove(1)}
          >
            <ArrowDown size={13} aria-hidden />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={`Delete network ${number}`}
            title="Delete the network"
            onClick={onDelete}
          >
            <Trash2 size={13} aria-hidden />
          </button>
        </span>
      </div>
      <textarea
        hidden={!details && !comment}
        className="ld-network__comment"
        aria-label={`Comment of network ${number}`}
        data-testid={`${language}-network-comment`}
        placeholder="Comment"
        rows={Math.max(1, comment.split('\n').length)}
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        onBlur={() => comment !== net.comment && onHeader('comment', comment)}
      />
    </>
  );
}
