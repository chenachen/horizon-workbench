import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import type { Terminal } from "@xterm/xterm";

type Match = { start: number; length: number };

// A JS string offset is not a terminal column. Count wide glyphs once,
// skip their trailing cells, and join only soft-wrapped rows.
export function findMatches(terminal: Terminal, query: string) {
  const matches: Match[] = [];
  const needle = query.toLowerCase();
  if (!needle) return matches;
  const buffer = terminal.buffer.active;
  let text = "";
  let firstRow = 0;
  const cell = buffer.getNullCell();
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row)!;
    const wrapped = buffer.getLine(row + 1)?.isWrapped;
    text += line.translateToString(!wrapped).toLowerCase();
    if (wrapped) continue;
    let pos = text.indexOf(needle);
    if (pos !== -1) {
      const columns: number[] = [];
      if (!/^[\x20-\x7e]*$/.test(text)) {
        for (let y = firstRow; y <= row; y++) {
          const part = buffer.getLine(y)!;
          for (let x = 0; x < part.length && columns.length < text.length; x++) {
            const glyph = part.getCell(x, cell);
            if (!glyph?.getWidth()) continue;
            const chars = (glyph.getChars() || " ").toLowerCase();
            for (let j = 0; j < chars.length; j++) columns.push(y * terminal.cols + x);
          }
        }
      }
      while (pos !== -1) {
        const start = columns[pos] ?? firstRow * terminal.cols + pos;
        const last = columns[pos + needle.length - 1] ?? start + needle.length - 1;
        const lastLine = buffer.getLine(Math.floor(last / terminal.cols));
        const width = lastLine?.getCell(last % terminal.cols)?.getWidth() || 1;
        matches.push({ start, length: last + width - start });
        pos = text.indexOf(needle, pos + needle.length);
      }
    }
    firstRow = row + 1;
    text = "";
  }
  return matches;
}

export function TerminalFind({ terminal, onClose }: { terminal: Terminal; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Match[]>([]);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const step = (delta: number) => {
    if (matches.length) setIndex((index + delta + matches.length) % matches.length);
  };
  useEffect(() => {
    input.current?.focus();
    const refresh = () => {
      const results = findMatches(terminal, query);
      setMatches(results);
      setIndex(Math.max(0, results.length - 1));
    };
    refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!timer) timer = setTimeout(() => { timer = undefined; refresh(); }, 200);
    };
    const resize = terminal.onResize(schedule);
    const output = terminal.onWriteParsed(schedule);
    return () => { clearTimeout(timer); resize.dispose(); output.dispose(); };
  }, [query, terminal]);
  useEffect(() => {
    const match = matches[index];
    if (!match) return;
    const row = Math.floor(match.start / terminal.cols);
    const top = terminal.buffer.active.viewportY;
    if (row < top || row >= top + terminal.rows) terminal.scrollToLine(Math.max(0, row - 2));
    terminal.select(match.start % terminal.cols, row, match.length);
    return () => terminal.clearSelection();
  }, [index, matches, terminal]);

  return <div className="terminal-find" onKeyDown={e => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") { e.preventDefault(); onClose(); }
    if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
  }}>
    <input ref={input} type="text" aria-label="查找终端输出" placeholder="查找" value={query}
      onChange={e => setQuery(e.target.value)} />
    <span role="status">{matches.length ? (index + 1) + "/" + matches.length : query ? "无结果" : ""}</span>
    <button aria-label="上一个结果" disabled={!matches.length} onClick={() => step(-1)}><ArrowUp size={15} /></button>
    <button aria-label="下一个结果" disabled={!matches.length} onClick={() => step(1)}><ArrowDown size={15} /></button>
    <button aria-label="关闭查找" onClick={onClose}><X size={15} /></button>
  </div>;
}
