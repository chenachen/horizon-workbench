import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Compartment, Text, type Extension } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, drawSelection, highlightSpecialChars, keymap } from '@codemirror/view';
import { defaultKeymap } from '@codemirror/commands';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { theme, editabilityExtensions, editorPreferencesFrom, preferenceExtensions } from '../editor/codePresentation';
import { syntaxService } from '../editor/syntax';
import { useSettings } from '../settings/AppearanceProvider';
import { layoutDiffRows, collapseDiffRows, type DiffLine, type DiffRow, type FoldRow } from './diffModel';

type Row = DiffRow | FoldRow;
type Side = 'old' | 'new' | 'inline';
type Props = {
  projectId: string;
  path: string;
  originalPath?: string;
  lines: DiffLine[];
  split: boolean;
  hideUnchanged: boolean;
  onNearEnd?: () => void;
};
export type FullFileDiffHandle = { revealChange(index: number): void; resetExpanded(): void };

class ExpandLines extends WidgetType {
  constructor(private row: FoldRow, private expand: (start: number) => void) { super(); }
  toDOM() {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `展开 ${this.row.hiddenLines} 行未更改内容`;
    button.onclick = () => this.expand(this.row.start);
    return button;
  }
}

function displayText(row: Row, side: Side) {
  if (row.kind === 'fold') return '';
  return (side === 'old' ? row.oldText : side === 'new' ? row.newText : row.newText ?? row.oldText) ?? '';
}

function numberLabel(row: Row | undefined, side: Side) {
  if (!row || row.kind === 'fold') return '';
  if (side === 'old') return String(row.oldLine ?? '');
  if (side === 'new') return String(row.newLine ?? '');
  return (row.kind === 'removed' ? '−' : row.kind === 'added' ? '+' : '') + (row.newLine ?? row.oldLine);
}

function markRows(rows: Row[], side: Side, expand: (start: number) => void) {
  return EditorView.decorations.of(view => {
    const { doc } = view.state;
    const first = doc.lineAt(view.viewport.from).number, last = doc.lineAt(view.viewport.to).number;
    const marks = [];
    for (let n = first; n <= last; n++) {
      const row = rows[n - 1], { from } = doc.line(n);
      if (row.kind === 'fold') {
        marks.push(Decoration.line({ class: 'git-diff-fold' }).range(from));
        marks.push(Decoration.widget({ widget: new ExpandLines(row, expand), side: 1 }).range(from));
        continue;
      }
      const kind = row.kind === 'modified' ? (side === 'old' ? 'removed' : 'added')
        : (side === 'old' && !row.oldLine || side === 'new' && !row.newLine) ? 'gap' : row.kind;
      const attributes = row.changeIndex === undefined ? undefined : { 'data-change-index': String(row.changeIndex) };
      marks.push(Decoration.line({ class: 'git-diff-line ' + kind, attributes }).range(from));
    }
    return Decoration.set(marks);
  });
}

// Source documents contain neither alignment gaps nor folded placeholders.
// The inline view uses the original grammar state for deletions and the new state elsewhere.
function sourceDocument(lines: DiffLine[], key: 'oldLine' | 'newLine') {
  const text: string[] = [];
  let offset = 0;
  for (const line of lines) {
    const number = line[key];
    if (number === undefined) continue;
    if (!text.length) offset = number - 1;
    text.push(line.text);
  }
  return { doc: Text.of(text.length ? text : ['']), offset };
}

type Sources = { old: ReturnType<typeof sourceDocument>; new: ReturnType<typeof sourceDocument> };
function loadSyntax(projectId: string, path: string, originalPath: string, side: Side, rows: Row[], sources: Sources) {
  const load = (revision: 'old' | 'new') => {
    const { doc, offset } = sources[revision];
    return syntaxService.load(projectId, revision === 'old' ? originalPath : path, {
      doc,
      sourceLine(n) {
        const row = rows[n - 1];
        if (!row || row.kind === 'fold') return;
        if (side === 'inline' && (revision === 'old') !== (row.kind === 'removed')) return;
        const number = revision === 'old' ? row.oldLine : row.newLine;
        if (number !== undefined && number > offset && number <= doc.lines + offset) return number - offset;
      },
    });
  };
  return Promise.all(side === 'inline' ? [load('old'), load('new')] : [load(side)]);
}

type PaneProps = Pick<Props, 'projectId' | 'path' | 'originalPath'> & {
  side: Side; rows: Row[]; sources: Sources; expand(start: number): void;
  preferences: ReturnType<typeof editorPreferencesFrom>;
  scrollHandler: Extension;
  onScroll(view: EditorView): void;
};

const DiffPane = forwardRef<EditorView, PaneProps>(function DiffPane({
  side, projectId, path, originalPath, rows, sources, expand, preferences, scrollHandler, onScroll,
}, ref) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<EditorView | null>(null);
  const syntax = useMemo(() => new Compartment(), []);
  useLayoutEffect(() => syntaxService.retain(projectId), [projectId]);
  const presentation = useMemo(() => new Compartment(), []);
  const scroll = useRef(onScroll);
  useLayoutEffect(() => { scroll.current = onScroll; });
  useLayoutEffect(() => {
    const label = side === 'old' ? '原始文件' : side === 'new' ? '修改后文件' : '完整文件差异';
    const view = new EditorView({
      parent: host.current!,
      extensions: [
        theme, editabilityExtensions(true), drawSelection(), highlightSpecialChars(), highlightSelectionMatches(),
        EditorView.contentAttributes.of({ 'aria-label': label + '，只读' }),
        keymap.of([...searchKeymap, ...defaultKeymap]), scrollHandler, presentation.of([]), syntax.of([]),
      ],
    });
    instance.current = view;
    view.scrollDOM.classList.add(side === 'inline' ? 'git-file-diff' : 'git-diff-pane');
    view.scrollDOM.dataset.side = side;
    const moved = () => scroll.current(view);
    view.scrollDOM.addEventListener('scroll', moved);
    return () => {
      view.scrollDOM.removeEventListener('scroll', moved);
      view.destroy();
      instance.current = null;
    };
  }, [side, presentation, syntax, scrollHandler]);
  useImperativeHandle(ref, () => instance.current!, [side]);

  const doc = useMemo(() => {
    // A split pane without gaps or folds displays its syntax source verbatim.
    if (side !== 'inline' && rows.length === sources[side].doc.lines && !rows.some(row => row.kind === 'fold')) {
      return sources[side].doc;
    }
    return Text.of(rows.map(row => displayText(row, side)));
  }, [rows, side, sources]);
  useLayoutEffect(() => {
    const view = instance.current!;
    // Keep the common prefix and selection when a page finishes a partial line.
    const old = view.state.doc;
    let first = 0;
    if (old !== doc) {
      const a = old.iterLines(), b = doc.iterLines();
      for (let i = 0; i < Math.min(old.lines, doc.lines); i++) {
        const line = a.next().value;
        if (line !== b.next().value) break;
        first += line.length + (i ? 1 : 0);
      }
    }
    const extensions: Extension[] = [
      preferenceExtensions(side === 'inline' ? preferences : { ...preferences, wordWrap: 'off' }, n => numberLabel(rows[n - 1], side)),
      markRows(rows, side, expand),
    ];
    view.dispatch({
      changes: old === doc || (first === old.length && first === doc.length) ? undefined : { from: first, to: old.length, insert: doc.slice(first) },
      effects: [presentation.reconfigure(extensions), syntax.reconfigure([])],
    });
    let generation = 0;
    const highlight = () => {
      const request = ++generation;
      void loadSyntax(projectId, path, originalPath ?? path, side, rows, sources).then(extension => {
        if (generation === request) view.dispatch({ effects: syntax.reconfigure(extension) });
      }).catch(() => {
        // A missing/disabled grammar must leave the patch readable.
        if (generation === request) view.dispatch({ effects: syntax.reconfigure([]) });
      });
    };
    const unsubscribe = syntaxService.subscribe(highlight);
    highlight();
    return () => { generation++; unsubscribe(); };
  }, [doc, rows, sources, preferences, expand, side, projectId, path, originalPath, presentation, syntax]);

  const label = side === 'old' ? '原始文件' : side === 'new' ? '修改后文件' : '完整文件差异';
  return <div ref={host} role="region" aria-label={label} className="git-diff-editor" />;
});

export const FullFileDiff = forwardRef<FullFileDiffHandle, Props>(function FullFileDiff({
  projectId, path, originalPath, lines, split, hideUnchanged, onNearEnd,
}, ref) {
  const { settings } = useSettings(projectId);
  const effective = settings?.effective;
  const preferences = useMemo(() => editorPreferencesFrom(effective ?? {}), [effective]);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const expand = useCallback((start: number) => setExpanded(items => new Set([...items, start])), []);
  const previous = useRef<ReturnType<typeof layoutDiffRows> | undefined>(undefined);
  const layout = useMemo(() => layoutDiffRows(lines, split, previous.current), [lines, split]);
  useLayoutEffect(() => { previous.current = layout; }, [layout]);
  const rows = useMemo(() => hideUnchanged ? collapseDiffRows(layout.rows, expanded) : layout.rows, [layout, hideUnchanged, expanded]);
  const sources = useMemo(() => ({ old: sourceDocument(lines, 'oldLine'), new: sourceDocument(lines, 'newLine') }), [lines]);
  const left = useRef<EditorView>(null), right = useRef<EditorView>(null);
  const top = useRef(0);
  const anchor = useRef<{ sourceIndex: number; offset: number } | null>(null);
  const pending = useRef<{ pos: number; sourceIndex: number; offset?: number } | null>(null);
  const scrollTo = useCallback((position: number) => {
    for (const view of [left.current, right.current]) {
      if (view && view.scrollDOM.scrollTop !== position) {
        view.scrollDOM.scrollTop = position;
        view.requestMeasure();
      }
    }
    top.current = right.current?.scrollDOM.scrollTop ?? 0;
  }, []);
  // Let CodeMirror render the target first. An offscreen line's estimated
  // height can change substantially when the surrounding text wraps.
  const scrollHandler = useMemo(() => EditorView.scrollHandler.of((view, range) => {
    const target = pending.current;
    if (!target || view !== right.current || target.pos !== range.head) return false;
    pending.current = null;
    const lineTop = view.lineBlockAt(target.pos).top;
    scrollTo(Math.max(0, lineTop - (target.offset ?? view.scrollDOM.clientHeight / 3)));
    anchor.current = { sourceIndex: target.sourceIndex, offset: lineTop - top.current };
    return true;
  }), [scrollTo]);
  const revealRow = (row: number, offset?: number) => {
    const view = right.current;
    if (row < 0 || !view) return;
    const pos = view.state.doc.line(row + 1).from;
    pending.current = { pos, sourceIndex: rows[row].sourceIndex, offset };
    view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'start' }) });
  };
  const onScroll = (view: EditorView) => {
    const el = view.scrollDOM;
    const down = el.scrollTop > top.current;
    const block = view.lineBlockAtHeight(el.scrollTop ? el.scrollTop + el.clientHeight / 3 : 0);
    const row = rows[view.state.doc.lineAt(block.from).number - 1];
    anchor.current = { sourceIndex: row.sourceIndex, offset: block.top - el.scrollTop };
    scrollTo(el.scrollTop);
    if (down && el.scrollHeight - el.scrollTop - el.clientHeight < 12 * view.defaultLineHeight) onNearEnd?.();
  };
  const revealChange = (index: number) => {
    const row = rows.findIndex(r => r.kind !== 'fold' && r.changeIndex === index);
    revealRow(row);
  };
  useImperativeHandle(ref, () => ({ revealChange, resetExpanded: () => setExpanded(new Set()) }));
  useLayoutEffect(() => {
    const saved = anchor.current;
    if (!saved) {
      // A cached preview may switch to split mode before CodeMirror measures it.
      // Only a completed reveal or a scroll establishes a position to restore.
      revealChange(0);
      return;
    }
    // Use the visible source row, since wrapping and pairing change the display line numbers.
    const target = rows.findIndex(r => r.sourceIndex >= saved.sourceIndex ||
      (r.kind === 'fold' && saved.sourceIndex < (layout.rows[r.end]?.sourceIndex ?? Infinity)));
    revealRow(target, saved.offset);
  }, [rows]);
  const props = { projectId, path, originalPath, rows, sources, preferences, expand, scrollHandler, onScroll };
  return <div className={`git-diff-documents${split ? ' split' : ''}`}>
    {split && <DiffPane key="old" side="old" ref={left} {...props} />}
    <DiffPane side={split ? 'new' : 'inline'} ref={right} {...props} />
  </div>;
});
