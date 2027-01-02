import { catalog, signature, type CallVariable } from './calls';
import { TextCall } from './CallCatalog';
import { useLibraryBoxes } from './LdInstructions';
// The Structured Text editor: a text area, with the same text painted beneath it in colour and
// a gutter of line numbers. The text area is the editor; the paint and the gutter only show.

import { forwardRef, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { Diagnostic } from './bridge';
import { useLineHistory, type SourceFile } from './useLineHistory';
import { lineEnds } from './library';
import { offsetOf, rangeOf, tokenize } from './st';

export interface SourceEditorHandle {
  /** Put the caret at a 1-based line and column, and the editor in focus. */
  goTo: (line: number, col: number) => void;
}

interface Props {
  source: string;
  file?: SourceFile;
  readOnly: boolean;
  /** The diagnostics of this very text; none when the last check was of another. */
  diagnostics: Diagnostic[];
  onChange: (source: string, instance?: CallVariable) => void;
  callVars?: CallVariable[];
  excludeCall?: string;
  stateless?: boolean;
  bodyRange?: [number, number];
  suggestions?: { name: string; type: string | null }[];
}

const INDENT = '  ';

export const SourceEditor = forwardRef<SourceEditorHandle, Props>(function SourceEditor(
  { source: given, file, readOnly, diagnostics, onChange, suggestions, callVars, excludeCall, stateless, bodyRange },
  ref
) {
  // A browser's text area holds its text with `\n` line ends whatever it is given, and places a
  // caret in that text: every offset here (a diagnostic's place, the caret, an indent) is of the
  // same text, so a file with `\r\n` line ends is shown and placed in as that text.
  const source = useMemo(() => lineEnds(given), [given]);
  const area = useRef<HTMLTextAreaElement>(null);
  const [completion, setCompletion] = useState<{ start: number; end: number; selected: number; names: string[] } | null>(null);
  const library = useLibraryBoxes();
  const [help, setHelp] = useState('');
  const calls = useMemo(
    () => (callVars ? catalog('st', library.boxes ?? [], excludeCall, stateless) : []),
    [library, callVars, excludeCall, stateless]
  );
  function signatureAt(input: HTMLTextAreaElement) {
    const head = input.value
      .slice(0, input.selectionStart)
      .match(/([a-z_]\w*)\s*\([^()]*$/i)?.[1]
      ?.toUpperCase();
    const type = callVars?.find((v) => v.name.toUpperCase() === head)?.type.toUpperCase() ?? head;
    const def = type && calls.find((d) => d.name.toUpperCase() === type);
    setHelp(def ? signature(def) : '');
  }
  function complete(element: HTMLTextAreaElement, explicit: boolean) {
    if (readOnly) return;
    const end = element.selectionStart;
    if (bodyRange && (end < bodyRange[0] || end > bodyRange[1])) {
      setCompletion(null);
      return;
    }
    const prefix = element.value.slice(0, end).match(/[A-Za-z_][\w.]*$/)?.[0] ?? '';
    const tags = (suggestions ?? []).filter((s) => s.type && /^(BOOL|SINT|INT|DINT|LINT|REAL|LREAL|TIME)$/.test(s.type)
      && s.name.toLowerCase().startsWith(prefix.toLowerCase()) && /^[a-z_]\w*(?:\.[a-z_]\w*)+$/i.test(s.name))
      .slice(0, 8).map((s) => s.name);
    const names = explicit || prefix.includes('.') ? tags : [];
    if (explicit || prefix.length >= 2) {
      const add = (name: string) => {
        if (name.toLowerCase().startsWith(prefix.toLowerCase()) && names.length < 8 && !names.includes(name)) names.push(name);
      };
      for (const v of callVars ?? [])
        if (calls.some((d) => d.kind === 'functionBlock' && d.name.toUpperCase() === v.type.toUpperCase())) add(v.name);
      for (const d of calls) if (d.kind === 'function') add(d.name);
    }
    setCompletion(names.length ? { start: end - prefix.length, end, selected: 0, names } : null);
  }
  function accept(name: string) {
    if (!completion) return;
    const { start, end } = completion;
    const isCall =
      calls.some((d) => d.kind === 'function' && d.name === name) ||
      callVars?.some(
        (v) => v.name === name && calls.some((d) => d.kind === 'functionBlock' && d.name.toUpperCase() === v.type.toUpperCase())
      );
    const parens = isCall && !source.slice(end).trimStart().startsWith('(');
    const inserted = name + (parens ? '()' : '');
    onChange(source.slice(0, start) + inserted + source.slice(end));
    setCompletion(null);
    queueMicrotask(() => {
      area.current?.focus();
      const caret = start + name.length + Number(parens);
      area.current?.setSelectionRange(caret, caret);
      if (area.current) signatureAt(area.current);
    });
  }
  const lines = useMemo(() => source.split('\n'), [source]);
  const history = useLineHistory(file);
  const [selectedLine, setSelectedLine] = useState(0);
  const author = history?.line(selectedLine);
  const selected = lines[selectedLine] ?? '';
  const tokens = useMemo(() => tokenize(source), [source]);
  const columns = useMemo(() => lines.reduce((widest, line) => Math.max(widest, line.length), 0), [lines]);

  // What the diagnostics are about, as stretches of the text in order, overlapping ones
  // joined: each is underlined whole, over as many words and lines as it takes.
  const marked = useMemo(() => {
    const ranges = diagnostics
      .map((diagnostic) => rangeOf(source, diagnostic))
      .filter((range): range is { from: number; to: number } => range !== null)
      .sort((a, b) => a.from - b.from);
    const joined: { from: number; to: number }[] = [];
    for (const range of ranges) {
      const last = joined[joined.length - 1];
      if (last && range.from <= last.to) last.to = Math.max(last.to, range.to);
      else joined.push({ ...range });
    }
    return joined;
  }, [diagnostics, source]);
  const byLine = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const diagnostic of diagnostics) {
      map.set(diagnostic.line, [...(map.get(diagnostic.line) ?? []), diagnostic.message]);
    }
    return map;
  }, [diagnostics]);

  useImperativeHandle(ref, () => ({
    goTo: (line, col) => {
      const element = area.current;
      const offset = offsetOf(source, line, col);
      if (!element || offset === null) return;
      element.focus();
      element.setSelectionRange(offset, offset);
    },
  }));

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Tab indents instead of leaving the editor; Escape then Tab leaves it, as editors do.
    if (event.ctrlKey && event.code === 'Space' && (suggestions || calls.length)) {
      event.preventDefault();
      complete(event.currentTarget, true);
      return;
    }
    if (completion) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const n = completion.names.length;
        setCompletion({ ...completion, selected: (completion.selected + n + (event.key === 'ArrowUp' ? -1 : 1)) % n });
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        accept(completion.names[completion.selected]!);
        return;
      }
      if (event.key === 'Escape' || event.key.startsWith('Arrow')) setCompletion(null);
    }
    if (event.key !== 'Tab' || event.shiftKey || readOnly) return;
    event.preventDefault();
    const element = event.currentTarget;
    const { selectionStart, selectionEnd } = element;
    onChange(source.slice(0, selectionStart) + INDENT + source.slice(selectionEnd));
    // After React has put the new text in, the caret goes behind the indent.
    queueMicrotask(() => element.setSelectionRange(selectionStart + INDENT.length, selectionStart + INDENT.length));
  };

  const painted = [];
  let key = 0;
  for (const token of tokens) {
    const end = token.offset + token.text.length;
    const className = token.kind === 'text' ? undefined : `logic-tok logic-tok--${token.kind}`;
    const inside = marked.filter((range) => range.from < end && range.to > token.offset);
    if (inside.length === 0) {
      painted.push(
        className === undefined ? (
          token.text
        ) : (
          <span key={key} className={className}>
            {token.text}
          </span>
        )
      );
    } else {
      // The parts of the token a diagnostic is about are underlined; the rest as it is.
      const parts = [];
      let at = token.offset;
      for (const range of inside) {
        const from = Math.max(range.from, token.offset);
        const to = Math.min(range.to, end);
        if (from > at) parts.push(source.slice(at, from));
        parts.push(
          <span key={from} className="logic-tok--error" data-testid="source-error-mark">
            {source.slice(from, to)}
          </span>
        );
        at = to;
      }
      if (at < end) parts.push(source.slice(at, end));
      painted.push(
        <span key={key} className={className}>
          {parts}
        </span>
      );
    }
    key += 1;
  }

  return (
    <>
      {!readOnly && callVars && (
        <div className="logic-source__calls">
          <TextCall
            site="st"
            label="Insert function or function block"
            vars={callVars}
            exclude={excludeCall}
            stateless={stateless}
            onPick={(choice) => {
              const el = area.current;
              if (!el) return;
              let { selectionStart: start, selectionEnd: end } = el;
              const append = bodyRange && (start < bodyRange[0] || end >= bodyRange[1]);
              if (append) start = end = bodyRange[1];
              const insertion = choice.text + (append ? '\n' : '');
              onChange(
                source.slice(0, start) + insertion + source.slice(end),
                choice.declare && choice.instance ? { name: choice.instance, type: choice.def.name } : undefined
              );
              queueMicrotask(() => {
                el.focus();
                el.setSelectionRange(start + choice.text.length, start + choice.text.length);
              });
            }}
          />
          {help && <code role="status">{help}</code>}
        </div>
      )}
      <div className="logic-source" data-testid="source-editor">
        <div className="logic-source__gutter" aria-hidden>
          {lines.map((_line, index) => {
            const messages = byLine.get(index + 1);
            return (
              <span
                key={index}
                className={messages ? 'logic-source__line has-error' : 'logic-source__line'}
                data-uncommitted={history?.line(index)?.pending || undefined}
                title={messages?.join('\n') ?? history?.line(index)?.label}
                data-testid={messages ? 'source-error-line' : undefined}
              >
                {index + 1}
              </span>
            );
          })}
        </div>
        <div className="logic-source__body" style={{ minWidth: `${columns + 2}ch` }}>
          <pre className="logic-source__paint" aria-hidden>
            {painted}
            {'\n'}
          </pre>
          <textarea
            ref={area}
            className="logic-source__area"
            aria-label="Structured Text source"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap="off"
            rows={lines.length}
            value={source}
            readOnly={readOnly}
            onChange={(event) => {
              onChange(event.target.value);
              complete(event.currentTarget, false);
            }}
            onSelect={(event) => {
              const input = event.currentTarget;
              signatureAt(input);
              setSelectedLine(input.value.slice(0, input.selectionStart).split('\n').length - 1);
            }}
            onClick={() => setCompletion(null)}
            onBlur={() => setCompletion(null)}
            onKeyDown={onKeyDown}
          />
          {author && !completion && (
            <div className="logic-line-history" style={{ top: 'calc(6px + ' + selectedLine * 1.5 + 'em)' }}>
              <span aria-hidden>{selected}</span>
              <button
                type="button"
                title={[author.label, author.date, 'Open file history'].filter(Boolean).join(' · ')}
                onClick={history?.inspect}
              >
                {author.label}
              </button>
            </div>
          )}
          {completion && (
            <div className="logic-completion" role="listbox" aria-label="Project symbols">
              {completion.names.map((name, i) => (
                <button
                  type="button"
                  role="option"
                  key={name}
                  tabIndex={-1}
                  aria-selected={completion.selected === i}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => accept(name)}
                >
                  {name}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
});
