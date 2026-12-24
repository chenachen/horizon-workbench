import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Command, FolderSearch, Search, SearchX, X } from 'lucide-react';
import { call, start, type TaskHandle } from '../../bridge';
import { errorMessage, type FileRef, type SearchMatch } from '../../../../../packages/editor/src/types';
import { editorStore } from './store';
import { editorCommands } from './commands';
import { FileKindIcon } from './FileKindIcon';
import type { SearchDirectory } from './directoryNavigation';
type SearchParameters = { query: string; regex: boolean; caseSensitive: boolean; wholeWord: boolean; directory?: SearchDirectory; include: string; exclude: string; includeIgnored: boolean };
const searchParameters = (state: SearchParameters): SearchParameters => ({ query: state.query, regex: state.regex, caseSensitive: state.caseSensitive, wholeWord: state.wholeWord, directory: state.directory, include: state.include, exclude: state.exclude, includeIgnored: state.includeIgnored });
type SearchState = SearchParameters & { appliedRequest?: number; resultSnapshot?: { startedAt: number; parameters: SearchParameters }; matches: SearchMatch[]; status: 'idle' | 'loading' | 'cancelling' | 'ready' | 'cancelled' | 'error'; error: string; truncated: boolean; task?: TaskHandle<unknown>; generation: number; lastUsed: number; scrollTop: number; collapsed: Set<string>; focused: number; occurrence: number };
const searches = new Map<string, SearchState>();
export async function disposeSearches(projectId?: string) { for (const [id, state] of searches) if (!projectId || id === projectId) { state.generation++; await state.task?.cancel().catch(() => {}); state.task = undefined; searches.delete(id); } }
type SearchPanelProps = {
  projectId: string; projectEpoch: number; focusRequest?: number;
  // A regular sidebar visit preserves the last scope. An explicit project search clears it.
  directoryRequest?: SearchDirectory | null;
  onOpenFile?: (fileId: string) => void; onRevealEditor?: () => void;
};
export function SearchPanel({ projectId, projectEpoch, focusRequest = 0, directoryRequest, onOpenFile, onRevealEditor }: SearchPanelProps) {
  const [, render] = useState(0); const [, renderViewport] = useState(0); let cached = searches.get(projectId);
  if (!cached) { cached = { query: editorStore.getSnapshot().projects.get(projectId)?.searchDraft ?? '', regex: false, caseSensitive: false, wholeWord: false, include: '', exclude: '', includeIgnored: false, matches: [], status: 'idle', error: '', truncated: false, generation: 0, lastUsed: Date.now(), scrollTop: 0, collapsed: new Set(), focused: 0, occurrence: 0 }; searches.set(projectId, cached); }
  const state = cached, alive = useRef(true), results = useRef<HTMLDivElement>(null), queryInput = useRef<HTMLInputElement>(null), queryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { alive.current = true; state.lastUsed = Date.now(); const inactive = [...searches].filter(([id, value]) => id !== projectId && value.matches.length).sort((left, right) => right[1].lastUsed - left[1].lastUsed); for (const [, old] of inactive.slice(4)) { old.generation++; old.matches = []; old.resultSnapshot = undefined; old.status = 'idle'; if (old.task) void old.task.cancel().catch(() => {}); old.task = undefined; } if (results.current) results.current.scrollTop = state.scrollTop; return () => { alive.current = false; if (queryTimer.current) clearTimeout(queryTimer.current); state.generation++; if (state.task) void state.task.cancel().catch(() => {}); state.task = undefined; if (state.status === 'loading' || state.status === 'cancelling') state.status = 'cancelled'; }; }, [projectId, projectEpoch, state]);
  const streamFrame = useRef<number | null>(null);
  const cancelFrame = () => {
    if (streamFrame.current !== null) cancelAnimationFrame(streamFrame.current);
    streamFrame.current = null;
  };
  useEffect(() => cancelFrame, [state, projectEpoch]);
  const update = () => { cancelFrame(); if (alive.current) render(n => n + 1); };
  const parametersChanged = () => { state.generation++; const task = state.task; state.task = undefined; if (task) void task.cancel().catch(() => {}); if (state.status === 'loading' || state.status === 'cancelling') state.status = 'idle'; update(); };
  const search = async () => {
    if (!state.query.trim()) return;
    if (state.regex) { try { new RegExp(state.query); } catch (e) { state.error = `正则表达式无效：${errorMessage(e)}`; state.status = 'error'; update(); return; } }
    const parameters = searchParameters(state);
    const generation = ++state.generation;
    const prior = state.task; state.task = undefined; if (prior) void prior.cancel().catch(() => {});
    state.status = 'loading'; state.resultSnapshot = { startedAt: Date.now(), parameters }; state.matches = []; state.error = ''; state.truncated = false; state.scrollTop = 0; state.focused = 0; state.occurrence = 0; if (results.current) results.current.scrollTop = 0; update();
    try {
      const task = await start<{ matches: number; files: number; truncated: boolean; elapsedMs: number }>('search_start', {
        query: parameters.query, regex: parameters.regex, caseSensitive: parameters.caseSensitive, wholeWord: parameters.wholeWord,
        directoryId: parameters.directory?.directoryId,
        includeGlobs: parameters.include.split(',').map(s => s.trim()).filter(Boolean),
        excludeGlobs: parameters.exclude.split(',').map(s => s.trim()).filter(Boolean),
        includeIgnored: parameters.includeIgnored, maxMatches: 10000,
      }, event => {
        if (generation !== state.generation) return;
        if (event.payload.type === 'data' && event.payload.kind === 'search.matches') {
          const data = event.payload.data as { items?: SearchMatch[] };
          for (const match of data.items ?? []) {
            // The host sends at most 100 ranges per record, even across batch boundaries.
            const previous = state.matches.at(-1);
            if (previous && previous.file.fileId === match.file.fileId && previous.line === match.line) {
              previous.ranges.push(...match.ranges);
            } else state.matches.push({ ...match, ranges: [...match.ranges] });
          }
          // Ingest every batch immediately, but group and paint at most once
          // per frame. Completion, cancellation and user actions flush now.
          streamFrame.current ??= requestAnimationFrame(update);
        }
      }, projectId);
      if (generation !== state.generation) { void task.cancel().catch(() => {}); return; }
      state.task = task; update(); const result = await task.result;
      if (generation === state.generation) { state.status = 'ready'; state.truncated = result.truncated; state.task = undefined; update(); }
    } catch (e) { if (generation !== state.generation) return; state.status = (e as { code?: string })?.code === 'CANCELLED' ? 'cancelled' : 'error'; state.error = state.status === 'error' ? errorMessage(e) : ''; state.task = undefined; update(); }
  };
  const resetResults = () => {
    clearTimeout(queryTimer.current);
    state.status = 'idle';
    state.matches = [];
    state.truncated = false;
    state.resultSnapshot = undefined;
    state.error = '';
    parametersChanged();
  };
  const updateQuery = (value: string, composing: boolean) => {
    state.query = value;
    editorStore.setSearchDraft(projectId, value);
    resetResults();
    if (!composing) queryTimer.current = setTimeout(() => void search(), 150);
  };
  const changeDirectory = (directory: SearchDirectory | null) => {
    state.directory = directory ?? undefined;
    resetResults();
    queryInput.current?.focus();
    void search();
  };
  useLayoutEffect(() => {
    if (!focusRequest) return;
    // Remounting this project's sidebar must not restore a directory the user cleared.
    if (directoryRequest !== undefined && state.appliedRequest !== focusRequest) {
      state.appliedRequest = focusRequest;
      if (directoryRequest || state.directory) changeDirectory(directoryRequest);
    }
    queryInput.current?.focus();
    queryInput.current?.select();
  }, [focusRequest, directoryRequest, state]);
  const { fileCount, hitCount, visible } = useMemo(() => {
    const groups = new Map<string, { file: FileRef; count: number; lines: SearchMatch[] }>();
    let hitCount = 0;
    for (const match of state.matches) {
      const { file } = match;
      let group = groups.get(file.fileId);
      if (!group) {
        group = { file, count: 0, lines: [] };
        groups.set(file.fileId, group);
      }
      hitCount += match.ranges.length;
      group.count += match.ranges.length;
      if (!state.collapsed.has(file.fileId)) group.lines.push(match);
    }
    const visible: { file: FileRef; count?: number; match?: SearchMatch }[] = [];
    for (const { file, count, lines } of groups.values()) {
      visible.push({ file, count });
      for (const match of lines) visible.push({ file, match });
    }
    return { fileCount: groups.size, hitCount, visible };
  }, [state.matches, state.matches.length, state.matches.at(-1)?.ranges.length, state.collapsed]);
  const rowHeight = 28, from = Math.max(0, Math.floor(state.scrollTop / rowHeight) - 8), to = Math.min(visible.length, from + Math.ceil((results.current?.clientHeight ?? 600) / rowHeight) + 16);
  const focusResult = (index: number) => { state.occurrence = 0; state.focused = Math.max(0, Math.min(visible.length - 1, index)); const y = state.focused * rowHeight; if (results.current && (y < results.current.scrollTop || y > results.current.scrollTop + results.current.clientHeight - rowHeight)) results.current.scrollTop = Math.max(0, y - results.current.clientHeight / 2); state.scrollTop = results.current?.scrollTop ?? 0; renderViewport(n => n + 1); requestAnimationFrame(() => results.current?.querySelector<HTMLButtonElement>(`[data-result-index="${state.focused}"]`)?.focus()); };
  const openResult = (item: (typeof visible)[number]) => {
    onRevealEditor?.();
    if (!item.match && onOpenFile) onOpenFile(item.file.fileId);
    else {
      const range = item.match?.ranges[state.occurrence];
      void editorStore.openFile(item.file.fileId, { projectId, preview: true, line: item.match?.line, column: range?.unit === 'utf16' ? range.from : 0 });
    }
  };
  const clearRange = () => { state.include = ''; state.exclude = ''; state.includeIgnored = false; changeDirectory(null); };
  const filtered = !!(state.include || state.exclude || state.includeIgnored);
  const limited = !!state.directory || filtered;
  const resultsOutdated = !!state.resultSnapshot && Object.entries(state.resultSnapshot.parameters).some(([key, value]) => state[key as keyof SearchParameters] !== value);
  return <section className="project-search" aria-label="项目文本搜索">
    <header className="editor-panel-heading"><span>搜索</span><span className="muted">磁盘内容</span></header>
    <form className="search-form" onSubmit={e => { e.preventDefault(); clearTimeout(queryTimer.current); void search(); }}>
      <div className="search-input-wrap"><Search size={15} />
        <input ref={queryInput} aria-label="搜索文本" placeholder={state.directory ? '搜索目录内容' : '搜索项目内容'} value={state.query}
          onChange={e => updateQuery(e.target.value, (e.nativeEvent as InputEvent).isComposing)}
          onCompositionEnd={e => updateQuery(e.currentTarget.value, false)}
          onKeyDown={e => { if (e.nativeEvent.isComposing && e.key === 'Enter') e.preventDefault(); }} />
      </div>
      {state.directory && <div className="search-directory">
        <FolderSearch size={14} aria-hidden="true" />
        <span title={state.directory.displayPath}><bdi>{state.directory.displayPath}</bdi></span>
        <button type="button" aria-label="清除目录限制" title="清除目录限制" onClick={() => changeDirectory(null)}><X size={14} /></button>
      </div>}
      <div className="search-options">
        <label title="区分大小写"><input type="checkbox" checked={state.caseSensitive} onChange={e => { state.caseSensitive = e.target.checked; parametersChanged(); }} />Aa</label>
        <label title="全词匹配"><input type="checkbox" checked={state.wholeWord} onChange={e => { state.wholeWord = e.target.checked; parametersChanged(); }} />全词</label>
        <label title="正则表达式"><input type="checkbox" checked={state.regex} onChange={e => { state.regex = e.target.checked; parametersChanged(); }} />.*</label>
      </div>
      <details>
        <summary>范围{filtered ? ' · 已应用' : ''}</summary>
        <label>包含路径<input value={state.include} placeholder="src/**, *.md" onChange={e => { state.include = e.target.value; parametersChanged(); }} /></label>
        <label>排除路径<input value={state.exclude} placeholder="dist/**" onChange={e => { state.exclude = e.target.value; parametersChanged(); }} /></label>
        <label className="search-check"><input type="checkbox" checked={state.includeIgnored} onChange={e => { state.includeIgnored = e.target.checked; parametersChanged(); }} />包含忽略项</label>
      </details>
      <div className="search-actions">
        <button type="submit" disabled={!state.query.trim()}>搜索</button>
        {state.task && <button type="button" disabled={state.status === 'cancelling'} onClick={() => { state.status = 'cancelling'; update(); void state.task?.cancel().catch(e => { state.error = errorMessage(e); update(); }); }}>{state.status === 'cancelling' ? '正在停止…' : '停止'}</button>}
      </div>
    </form>
    {state.error && <p className="editor-error" role="alert">{state.error}</p>}<div className="search-summary" aria-live="polite">{state.status === 'loading' ? '正在搜索… ' : state.status === 'cancelled' ? '已取消，保留已有结果。' : state.status === 'idle' ? state.resultSnapshot ? '仅显示此前已接收的部分结果。' : state.directory ? '输入文字，搜索此目录及其子目录。' : '输入文字，搜索当前项目。' : ''}{hitCount > 0 && `${hitCount} 处匹配 · ${fileCount} 个文件`}{state.truncated && ' · 已达到上限，请缩小范围。'}{state.resultSnapshot && <span> · 搜索发起于 <time dateTime={new Date(state.resultSnapshot.startedAt).toISOString()}>{new Date(state.resultSnapshot.startedAt).toLocaleString()}</time>{resultsOutdated ? ' · 搜索条件已更改，请重新搜索。' : ' · 结果为该次搜索快照。'}</span>}</div><div className="search-results" ref={results} role="tree" aria-label="搜索结果" onScroll={e => { state.scrollTop = e.currentTarget.scrollTop; renderViewport(n => n + 1); }}>
      {state.status === 'ready' && !state.matches.length && !resultsOutdated && <div className="search-empty-state">
        <SearchX size={27} /><h3>没有找到结果</h3>
        <p>{limited ? '试试移除文件范围限制。' : '试试修改搜索文字或匹配选项。'}</p>
        {limited && <>
          <small>{[state.directory?.displayPath, state.include && `包含 ${state.include}`, state.exclude && `排除 ${state.exclude}`, state.includeIgnored && '包含忽略项'].filter(Boolean).join(' · ')}</small>
          <button onClick={clearRange}>清除范围限制</button>
        </>}
      </div>}
      <div style={{ height: visible.length * rowHeight, position: 'relative' }}>{visible.slice(from, to).map((item, offset) => {
        const index = from + offset, { match, file } = item;
        const collapsed = state.collapsed.has(file.fileId);
        const selected = state.focused === index;
        const occurrence = selected ? state.occurrence : 0;
        const count = match?.ranges.length ?? 0;
        const multiple = count > 1;
        const selectHit = (hit: number) => {
          state.focused = index;
          state.occurrence = hit;
          renderViewport(n => n + 1);
        };
        const toggleGroup = (collapse: boolean) => {
          state.focused = index;
          state.occurrence = 0;
          state.collapsed = new Set(state.collapsed);
          if (collapse) state.collapsed.add(file.fileId); else state.collapsed.delete(file.fileId);
          update();
        };
        return <button key={`${file.fileId}-${match?.line ?? 'group'}`} role="treeitem" aria-level={match ? 2 : 1}
          aria-expanded={match ? undefined : !collapsed} aria-selected={selected} tabIndex={selected ? 0 : -1}
          data-result-index={index} className={match ? 'search-match' : 'search-file'}
          style={{ position: 'absolute', top: index * rowHeight, height: rowHeight, left: 0, right: 0 }}
          title={match?.lineText ?? file.displayPath}
          onClick={event => {
            const hit = (event.target as HTMLElement).dataset.occurrence;
            selectHit(hit == null ? occurrence : Number(hit));
            openResult(item);
          }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              focusResult(index + (e.key === 'ArrowDown' ? 1 : -1));
            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault();
              if (!match) toggleGroup(e.key === 'ArrowLeft');
              else if (multiple) selectHit((occurrence + (e.key === 'ArrowLeft' ? -1 : 1) + count) % count);
            } else if (e.key === 'Home' || e.key === 'End') {
              e.preventDefault();
              focusResult(e.key === 'Home' ? 0 : visible.length - 1);
            }
          }}>
          {match ? <>
            <span>{match.line + 1}</span>
            <MatchText match={match} occurrence={occurrence} selected={selected} />
            {multiple && <small className="search-occurrence" data-occurrence={(occurrence + 1) % count}
              title="点击跳至下一处，或用左右键选择、回车打开"
              aria-label={`本行第 ${occurrence + 1} 处，共 ${count} 处。左右键选择，回车打开`}>{occurrence + 1}/{count} ›</small>}
          </> : <>
            <span className="search-collapse" onClick={e => { e.stopPropagation(); toggleGroup(!collapsed); }}>{collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}</span>
            <FileKindIcon path={file.displayPath} projectId={projectId} />
            <span className="search-path">{file.displayPath}</span><span>{item.count}</span>
          </>}
        </button>;
      })}</div>
    </div>
  </section>;
}
function MatchText({ match, occurrence, selected }: { match: SearchMatch; occurrence: number; selected: boolean }) {
  const active = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const mark = active.current, code = mark?.parentElement;
    if (!mark || !code) return;
    const offset = mark.offsetLeft - code.offsetLeft;
    if (offset < code.scrollLeft || offset + mark.offsetWidth > code.scrollLeft + code.clientWidth) {
      code.scrollLeft = Math.max(0, offset - 12);
    }
  }, [match, occurrence]);
  const target = match.ranges[occurrence];
  if (!target) return <code>{match.lineText}</code>;
  if (target.unit === 'byte') return <code>字节偏移 {target.from}，请在系统中查看文件。</code>;
  if (match.lineText == null) return <code>第 {target.from + 1} 列，行内容过长。</code>;
  const text = match.lineText, parts: React.ReactNode[] = [];
  // A single line can contain all 10,000 hits. Keep its preview bounded as well.
  const from = Math.max(0, occurrence - 12), to = Math.min(match.ranges.length, occurrence + 48);
  const first = match.ranges[from];
  let at = from && first.unit === 'utf16' ? first.from : 0;
  if (at) parts.push('…');
  for (let i = from; i < to; i++) {
    const range = match.ranges[i];
    if (range.unit !== 'utf16' || range.from < at) continue;
    const current = occurrence === i;
    parts.push(text.slice(at, range.from));
    parts.push(<mark key={i} data-occurrence={i} ref={current ? active : undefined}
      className={selected && current ? 'current-hit' : undefined}>{text.slice(range.from, range.to) || '▏'}</mark>);
    at = range.to;
  }
  parts.push(to < match.ranges.length ? '…' : text.slice(at));
  return <code>{parts}</code>;
}
export type QuickOpenMode = 'files' | 'commands';
export type QuickOpenProps = { open: boolean; projectId: string; projectEpoch: number; initialMode?: QuickOpenMode; onClose: () => void; onRevealEditor?: () => void; onCommand?: (commandId: string) => void | Promise<unknown>; commands?: { id: string; title: string; shortcut?: string; disabled?: boolean; disabledReason?: string }[] };
const defaultCommands = [{ id: 'file.save', title: '保存当前文件', shortcut: '⌘S' }, { id: 'editor.find', title: '当前文件查找 / 替换', shortcut: '⌘F' }, { id: 'editor.gotoLine', title: '跳转到行', shortcut: '⌃G' }, { id: 'editor.definition', title: '跳转到定义', shortcut: 'F12' }, { id: 'app.settings', title: '打开设置', shortcut: '⌘,' }];
type QuickResult = { file: FileRef; score: number };
type FileMatches = { items: QuickResult[]; truncated: boolean; indexTruncated?: boolean; needsRefresh?: boolean };
const quickQueries = new Map<string, { files: string; commands: string }>();
export function QuickOpen({ open, initialMode = 'files', ...props }: QuickOpenProps) {
  const wasOpen = useRef(false), focusOrigin = useRef<HTMLElement | null>(null);
  if (open && !wasOpen.current) focusOrigin.current = document.activeElement as HTMLElement;
  wasOpen.current = open;
  return open ? <QuickOpenDialog key={`${props.projectId}:${props.projectEpoch}:${initialMode}`} {...props} initialMode={initialMode} focusOrigin={focusOrigin.current} /> : null;
}
function QuickOpenDialog({ projectId, projectEpoch, initialMode, focusOrigin, onClose, onRevealEditor, onCommand, commands = defaultCommands }: Omit<QuickOpenProps, 'open'> & { initialMode: QuickOpenMode; focusOrigin: HTMLElement | null }) {
  const [query, setQuery] = useState(() => { const remembered = quickQueries.get(projectId)?.[initialMode] ?? ''; return initialMode === 'commands' ? `>${remembered}` : remembered; });
  const [items, setItems] = useState<QuickResult[]>([]), [selected, setSelected] = useState(0), [status, setStatus] = useState(''), [loading, setLoading] = useState(false), [composing, setComposing] = useState(false);
  const input = useRef<HTMLInputElement>(null), generation = useRef(0), composingRef = useRef(false), returnFocus = useRef(focusOrigin), restoreFocus = useRef(true);
  const commandMode = query.startsWith('>');
  useEffect(() => { input.current?.focus(); input.current?.select(); return () => { if (restoreFocus.current && returnFocus.current?.isConnected) returnFocus.current.focus(); }; }, []);
  const warming = useRef<Promise<unknown> | null>(null);
  useEffect(() => {
    const request = ++generation.current;
    setStatus(''); setSelected(0); setLoading(!commandMode && !composing);
    if (commandMode || composing) return;
    const project = editorStore.getSnapshot().projects.get(projectId);
    const recentFileIds = project && project.epoch === projectEpoch
      ? [...new Set([...(project.activeFileId ? [project.activeFileId] : []), ...(project.recentFileIds ?? []), ...project.tabs])].slice(0, 100)
      : [];
    const search = (preview: boolean) => call<FileMatches>('path_query', {
      query, generation: request, limit: 100, quickOpen: true, preview, recentFileIds,
    }, projectId);
    const show = (result: FileMatches) => {
      setItems(result.items);
      setLoading(false);
      setStatus(result.needsRefresh ? '正在更新文件列表…' : result.indexTruncated ? '项目文件过多，索引仅覆盖部分文件。'
        : result.truncated ? '仅显示前 100 项，请缩小范围。' : result.items.length ? '' : query ? '没有匹配文件。' : '输入文件名或路径以搜索。');
    };
    const load = async () => {
      const result = await search(true);
      if (request !== generation.current) return;
      show(result);
      if (!result.needsRefresh) return;
      // Share the scan across keystrokes. Only rank the latest query after it completes.
      warming.current ??= call('path_query', { query: '', generation: request, warmup: true }, projectId)
        .finally(() => { warming.current = null; });
      await warming.current;
      if (request !== generation.current) return;
      const fresh = await search(false);
      if (request !== generation.current) return;
      setSelected(index => index > 0
        ? Math.max(0, fresh.items.findIndex(item => item.file.fileId === result.items[index]?.file.fileId))
        : 0);
      show(fresh);
    };
    void load().catch(error => {
      if (request !== generation.current) return;
      setItems([]); setLoading(false); setStatus(errorMessage(error));
    });
    return () => { generation.current++; };
  }, [query, commandMode, composing, projectId, projectEpoch]);
  const commandItems = commands.filter(command => command.title.toLowerCase().includes(query.slice(1).trim().toLowerCase()));
  const count = commandMode ? commandItems.length : items.length, activeIndex = Math.max(0, Math.min(count - 1, selected));
  useEffect(() => { document.getElementById(`quick-result-${activeIndex}`)?.scrollIntoView({ block: 'nearest' }); }, [activeIndex, commandMode]);
  const updateQuery = (value: string) => {
    const remembered = quickQueries.get(projectId) ?? { files: '', commands: '' };
    // A bare mode marker restores its own query; explicit pasted/edited text stays literal.
    const next = !commandMode && value === '>' ? `>${remembered.commands}` : value;
    if (next.startsWith('>')) remembered.commands = next.slice(1); else remembered.files = next;
    quickQueries.set(projectId, remembered);
    if (query === next) return;
    generation.current++;
    if (next.startsWith('>')) setItems([]);
    setStatus(''); setLoading(!next.startsWith('>') && !composingRef.current); setSelected(0); setQuery(next);
  };
  const runCommand = async (id: string) => {
    if (onCommand) { await onCommand(id); return; }
    if (id === 'file.save') await editorStore.saveActive();
    else if (id === 'editor.find') await editorCommands.find();
    else if (id === 'editor.gotoLine') await editorCommands.gotoLine();
    else if (id === 'editor.definition') await editorCommands.definition();
    else throw new Error('此命令需要由工作台执行。');
  };
  const execute = (index = activeIndex) => {
    if (composingRef.current) return;
    const command = commandMode ? commandItems[index] : undefined, file = !commandMode && !loading ? items[index]?.file : undefined;
    if (commandMode ? !command || command.disabled : !file) return;
    restoreFocus.current = false; onClose();
    if (file) onRevealEditor?.();
    void (command ? runCommand(command.id) : editorStore.openFile(file!.fileId, { projectId, preview: false }).then(opened => {
      if (opened && editorStore.getActive() === opened && document.activeElement === document.body) return editorCommands.focus();
    })).catch(editorStore.reportError);
  };
  return <div className="editor-modal-backdrop quick-open-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><div className="quick-open" role="dialog" aria-modal="true" aria-label="快速打开" onKeyDown={event => {
    if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); setSelected(Math.max(0, Math.min(count - 1, activeIndex + 1))); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setSelected(Math.max(0, activeIndex - 1)); }
    else if (event.key === 'Enter') { event.preventDefault(); execute(); }
    else if (event.key === 'Tab') { event.preventDefault(); input.current?.focus(); }
  }}><div className="quick-open-input"><Search size={18} /><input ref={input} role="combobox" aria-expanded="true" aria-controls="quick-open-results" aria-activedescendant={count ? `quick-result-${activeIndex}` : undefined} value={query} onChange={event => updateQuery(event.target.value)} onCompositionStart={() => { composingRef.current = true; generation.current++; setComposing(true); setItems([]); setLoading(false); }} onCompositionEnd={event => { composingRef.current = false; setComposing(false); updateQuery(event.currentTarget.value); }} placeholder="搜索文件，输入 > 运行命令" aria-label="文件名或命令" /><button tabIndex={-1} aria-label="关闭快速打开" onClick={onClose}><X size={16} /></button></div><div className="quick-open-scope">{commandMode ? '命令' : '当前项目中的文件'}<span>{commandMode ? 'Esc 关闭' : '输入 > 执行命令'}</span></div><div className="quick-open-results" aria-busy={loading} role="listbox" id="quick-open-results">
    {commandMode ? commandItems.map((command, index) => <button tabIndex={-1} role="option" aria-selected={index === activeIndex} disabled={command.disabled} id={`quick-result-${index}`} key={command.id} onMouseDown={event => event.preventDefault()} onMouseMove={() => setSelected(index)} onClick={() => execute(index)}><Command size={15} /><span className="quick-result-copy"><strong>{command.title}</strong>{command.disabled && <small>{command.disabledReason ?? '当前上下文不可用'}</small>}</span><kbd>{command.shortcut}</kbd></button>) : items.map((item, index) => <button tabIndex={-1} role="option" aria-selected={index === activeIndex} disabled={loading} id={`quick-result-${index}`} key={item.file.fileId} onMouseDown={event => event.preventDefault()} onMouseMove={() => setSelected(index)} onClick={() => execute(index)}><FileKindIcon projectId={projectId} path={item.file.displayPath} /><span className="quick-result-copy"><strong>{item.file.displayPath.split(/[\\/]/).pop()}</strong><small>{item.file.displayPath}</small></span>{index === activeIndex && <span className="quick-enter">↵</span>}</button>)}
    </div><footer>{commandMode ? commandItems.length ? '↑↓ 选择 · Enter 执行 · Esc 关闭' : '没有匹配命令。' : loading ? '正在查询…' : status || '↑↓ 选择 · Enter 打开 · Esc 关闭'}</footer></div></div>;
}
