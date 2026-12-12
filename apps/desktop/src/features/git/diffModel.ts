export type DiffLine = {
  kind: 'context' | 'added' | 'removed';
  text: string;
  oldLine?: number;
  newLine?: number;
  changeIndex?: number;
};

export type DiffRow = {
  kind: 'context' | 'added' | 'removed' | 'modified';
  sourceIndex: number;
  oldLine?: number;
  newLine?: number;
  oldText?: string;
  newText?: string;
  changeIndex?: number;
};

export type FoldRow = {
  kind: 'fold';
  sourceIndex: number;
  start: number;
  end: number;
  hiddenLines: number;
};

function textColumns(text: string) {
  let columns = 0;
  for (const character of text) {
    if (character === '\t') columns += 4 - columns % 4;
    else columns += character.codePointAt(0)! > 255 ? 2 : 1;
  }
  return columns;
}

type DiffModel = {
  lines: DiffLine[];
  changes: number;
  added: number;
  removed: number;
  oldLines: number;
  newLines: number;
};

// A continuation starts from the preceding hunk state. Only complete patch lines
// advance that state; a page may end in the middle of a header or a source line.
export class DiffParser {
  readonly model: DiffModel;
  readonly maxColumns: { old: number; new: number };
  private position: { old: number; next: number; oldRemaining: number; newRemaining: number; change?: number };
  private fragment: string;

  constructor(previous?: DiffParser) {
    this.model = previous ? { ...previous.model, lines: previous.model.lines.slice() } :
      { lines: [], changes: 0, added: 0, removed: 0, oldLines: 0, newLines: 0 };
    this.maxColumns = previous ? { ...previous.maxColumns } : { old: 0, new: 0 };
    this.position = previous ? { ...previous.position } : { old: 0, next: 0, oldRemaining: 0, newRemaining: 0 };
    this.fragment = previous?.fragment ?? '';
  }

  visible(): DiffParser {
    // A long source line can occupy the entire page. Its prefix is readable now,
    // while the persisted parser waits for the rest before counting the line.
    if (!this.fragment || ![' ', '+', '-'].includes(this.fragment[0]) || (!this.position.oldRemaining && !this.position.newRemaining)) return this;
    const preview = new DiffParser(this);
    preview.append('', true);
    return preview;
  }

  append(patch: string, complete: boolean) {
    const end = complete ? patch.length : patch.lastIndexOf('\n') + 1;
    if (!end && !complete) { this.fragment += patch; return; }
    const text = this.fragment + patch.slice(0, end);
    this.fragment = patch.slice(end);
    const pos = this.position, model = this.model;
    for (const raw of text.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (header) {
        pos.old = Number(header[1]);
        pos.oldRemaining = header[2] === undefined ? 1 : Number(header[2]);
        pos.next = Number(header[3]);
        pos.newRemaining = header[4] === undefined ? 1 : Number(header[4]);
        pos.change = undefined;
        continue;
      }
      if (!pos.oldRemaining && !pos.newRemaining) continue;
      const kind = line[0];
      if (kind !== ' ' && kind !== '-' && kind !== '+') continue;
      const content = line.slice(1), width = textColumns(content);
      if (kind !== '+') this.maxColumns.old = Math.max(this.maxColumns.old, width);
      if (kind !== '-') this.maxColumns.new = Math.max(this.maxColumns.new, width);
      if (kind === ' ') {
        model.lines.push({ kind: 'context', text: content, oldLine: pos.old, newLine: pos.next });
        model.oldLines = Math.max(model.oldLines, pos.old++);
        model.newLines = Math.max(model.newLines, pos.next++);
        pos.oldRemaining--; pos.newRemaining--;
        pos.change = undefined;
      } else {
        if (pos.change === undefined) pos.change = model.changes++;
        if (kind === '-') {
          model.lines.push({ kind: 'removed', text: content, oldLine: pos.old, changeIndex: pos.change });
          model.oldLines = Math.max(model.oldLines, pos.old++);
          pos.oldRemaining--; model.removed++;
        } else {
          model.lines.push({ kind: 'added', text: content, newLine: pos.next, changeIndex: pos.change });
          model.newLines = Math.max(model.newLines, pos.next++);
          pos.newRemaining--; model.added++;
        }
      }
    }
  }
}
export function parseDiff(patch: string): DiffModel {
  const parser = new DiffParser();
  parser.append(patch, true);
  return parser.model;
}

type DiffRowLayout = {
  split: boolean;
  count: number;
  lastLine?: DiffLine;
  rows: DiffRow[];
  group?: { id: number; start: number; removed: number; added: number };
};

// An appended page can complete the opposite side of a replacement from the
// preceding page. Pair only the new source lines and keep earlier rows intact.
export function layoutDiffRows(lines: DiffLine[], split: boolean, previous?: DiffRowLayout): DiffRowLayout {
  const extend = previous && previous.split === split && previous.count > 0 && lines[previous.count - 1] === previous.lastLine;
  const rows = extend ? previous.rows.slice() : [];
  let group = extend && previous.group ? { ...previous.group } : undefined;
  for (let i = extend ? previous.count : 0; i < lines.length; i++) {
    const line = lines[i], left = line.kind !== 'added', right = line.kind !== 'removed';
    const row: DiffRow = { kind: line.kind, sourceIndex: i, oldLine: line.oldLine, newLine: line.newLine,
      oldText: left ? line.text : undefined, newText: right ? line.text : undefined, changeIndex: line.changeIndex };
    if (!split || line.changeIndex === undefined) { rows.push(row); group = undefined; continue; }
    if (group?.id !== line.changeIndex) group = { id: line.changeIndex, start: rows.length, removed: 0, added: 0 };
    const slot = group.start + (left ? group.removed++ : group.added++);
    const paired = rows[slot];
    if (paired) {
      rows[slot] = { ...paired, kind: 'modified', ...(left ? { oldLine: line.oldLine, oldText: line.text } : { newLine: line.newLine, newText: line.text }) };
    } else rows.push(row);
  }
  return { split, count: lines.length, lastLine: lines.at(-1), rows, group };
}

export function buildDiffRows(lines: DiffLine[], split: boolean) { return layoutDiffRows(lines, split).rows; }

export function collapseDiffRows(rows: DiffRow[], expanded: Set<number>, context = 3): (DiffRow | FoldRow)[] {
  if (!rows.some(row => row.kind !== 'context')) return rows;
  const result: (DiffRow | FoldRow)[] = [];
  const append = (start: number, end: number) => {
    for (let index = start; index < end; index++) result.push(rows[index]);
  };
  const keep = Math.max(0, Math.floor(context));
  for (let index = 0; index < rows.length;) {
    if (rows[index].kind !== 'context') {
      result.push(rows[index++]);
      continue;
    }
    const start = index;
    while (index < rows.length && rows[index].kind === 'context') index++;
    const end = index;
    const foldStart = start + (start > 0 ? keep : 0);
    const foldEnd = end - (end < rows.length ? keep : 0);
    if (foldEnd <= foldStart || expanded.has(foldStart)) {
      append(start, end);
      continue;
    }
    append(start, foldStart);
    result.push({ kind: 'fold', sourceIndex: rows[foldStart].sourceIndex, start: foldStart, end: foldEnd, hiddenLines: foldEnd - foldStart });
    append(foldEnd, end);
  }
  return result;
}
