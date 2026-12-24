import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, ClipboardCopy, Copy, CopyMinus, ExternalLink, FilePlus, FolderPlus, FolderSearch, ListTree, MoreHorizontal, Pencil, RefreshCw, TextCursorInput, Trash2, Type, X } from 'lucide-react';
import { call, subscribe } from '../../bridge';
import { platform } from '../../platform';
import { ActionMenu } from '../../components/ActionMenu';
import { Loading } from '../../components/Modal';
import { editorStore } from './store';
import { errorMessage, type DirectoryEntry, type DirectoryPage, type DiskRevision } from '../../../../../packages/editor/src/types';
import { FileKindIcon } from './FileKindIcon';
import { FolderKindIcon } from './FolderKindIcon';
import { OutlinePanel } from './OutlinePanel';
import { absoluteProjectPath, CACHE_LIMIT, findEntry, projectPath, readDirectory, resolveFolders, shareDirectoryReader, visibleEntry, type DirectoryReader, type SearchDirectory } from './directoryNavigation';
const revealLabel = platform === 'windows' ? '在资源管理器中显示' : '在 Finder 中显示';
const trashLabel = platform === 'windows' ? '移到回收站' : '移到废纸篓';
type TreeState = { pages: Map<string, DirectoryPage>; errors: Map<string, string>; expanded: Set<string>; selected: string | null; scrollTop: number; rowHeight: number; outline: boolean; revealed?: string };
const trees = new Map<string, TreeState>();
type TreeAction = 'newFile' | 'newDirectory' | 'refresh' | 'collapseAll';
const treeActions = new Map<string, (action: TreeAction) => void>();
export function FileExplorerToolbar({ projectId }: { projectId: string }) {
  return <div className="file-explorer-toolbar">
    <button title="新建文件" aria-label="新建文件" onClick={() => treeActions.get(projectId)?.('newFile')}><FilePlus size={14} /></button>
    <button title="新建目录" aria-label="新建目录" onClick={() => treeActions.get(projectId)?.('newDirectory')}><FolderPlus size={14} /></button>
    <button title="刷新文件树" aria-label="刷新文件树" onClick={() => treeActions.get(projectId)?.('refresh')}><RefreshCw size={13} /></button>
    <button title="全部折叠" aria-label="全部折叠" onClick={() => treeActions.get(projectId)?.('collapseAll')}><CopyMinus size={14} /></button>
  </div>;
}
export function disposeTrees(projectId?: string) {
  if (projectId) trees.delete(projectId); else trees.clear();
}
type Row = { entry: DirectoryEntry; level: number; parent: string | null };
export type FileExplorerProps = {
  projectId: string; projectEpoch: number; rootDisplayPath?: string; visible?: boolean;
  onOpenFile?: (fileId: string) => void; onRevealEditor?: () => void;
  onSearchInDirectory?: (directory: SearchDirectory | null) => void;
  showToolbar?: boolean; showHidden?: boolean | 'auto'; gitStatus?: Record<string, string>;
};
type TrashRequest = { entry: DirectoryEntry; parent: string | null; revision: DiskRevision; confirmationDigest: string };
type FileEvent = {
  scope?: { projectId?: string };
  fileChange?: { kind: 'content' } | { kind: 'directory'; directoryId: string | null };
};
export function FileExplorer(props: FileExplorerProps) {
  return <ProjectTree key={JSON.stringify([props.projectId, props.projectEpoch])} {...props} />;
}

// Shift the virtual window in blocks, always keeping at least eight spare
// rows on either side. Pixel scroll position is still recorded on every event.
const windowStart = (top: number, height: number) => Math.max(0, Math.floor(top / (height * 8)) * 8 - 8);

function ProjectTree({ projectId, projectEpoch, rootDisplayPath, visible = true, onOpenFile, onRevealEditor, onSearchInDirectory, showToolbar = true, showHidden = 'auto', gitStatus = {} }: FileExplorerProps) {
  const [revision, update] = useState(0), [edit, setEdit] = useState<{ kind: 'rename' | 'file' | 'directory'; parent: string | null; entry?: DirectoryEntry; name: string } | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [trash, setTrash] = useState<TrashRequest | null>(null);
  const [, updateViewport] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ entryId: string; trigger: HTMLElement; point?: { x: number; y: number } } | null>(null);
  const rowProbe = useRef<HTMLDivElement>(null);
  let tree = trees.get(projectId);
  const [rowHeight, setRowHeight] = useState(tree?.rowHeight ?? 22); // Initial virtual scroll estimate only.
  if (!tree) { tree = { pages: new Map(), errors: new Map(), expanded: new Set(editorStore.getSnapshot().projects.get(projectId)?.expanded ?? []), selected: null, scrollTop: 0, rowHeight, outline: false }; trees.set(projectId, tree); }
  const state = tree;
  useLayoutEffect(() => {
    // Measure a single line outside the recycled rows, including both padding edges.
    const probe = rowProbe.current;
    if (!probe) return;
    const measure = () => {
      const height = probe.offsetHeight;
      if (height > 0) setRowHeight(height);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(probe, { box: 'border-box' });
    return () => observer.disconnect();
  }, [state.outline]);
  // A second Ctrl+P on the same file should reveal it again after a manual collapse.
  const navigation = useSyncExternalStore(editorStore.subscribe, () => {
    const snapshot = editorStore.getSnapshot();
    const project = snapshot.projects.get(projectId);
    const id = project?.activeFileId;
    return state.outline ? snapshot.revision : id && [projectEpoch, id, project.activationVersion, editorStore.getBuffer(projectId, id)?.path].join('\0');
  });
  const project = editorStore.getSnapshot().projects.get(projectId);
  const activeFileId = project?.activeFileId;
  const activationVersion = project?.activationVersion ?? 0;
  const reveal = useRef<AbortController | null>(null);
  const revealRow = useRef<string | null>(null);
  const ignoreThrough = useRef(-1);
  const browseTree = useCallback(() => {
    // An earlier document read may not have started its reveal yet. Keep the
    // editor open request, but let this interaction own the tree position.
    ignoreThrough.current = editorStore.getSnapshot().projects.get(projectId)?.navigationVersion ?? 0;
    reveal.current?.abort();
    revealRow.current = null;
  }, [projectId]);
  const [retry, setRetry] = useState(0);
  const loading = useRef(new Map<string, Promise<void>>()).current;
  const pending = useRef(new Set<string>()).current;
  const anchor = useRef<{ entryId: string; offset: number } | null>(null);
  const visibleRows = useRef<Row[]>([]);
  useLayoutEffect(() => () => { loading.clear(); pending.clear(); }, [loading, pending]);

  const render = useCallback(() => update(n => n + 1), []);
  const load = useCallback(function load(directoryId: string | null, more = false, pageSize?: number): Promise<void> {
    const id = directoryId ?? '';
    if (loading.has(id)) {
      if (!more) pending.add(id);
      return loading.get(id)!;
    }
    pending.delete(id);
    state.errors.delete(id);
    const request = Promise.resolve().then(async () => {
      if (loading.get(id) !== request) return;
      const old = state.pages.get(id);
      const { page, appended } = await readDirectory(projectId, directoryId, old, more, state.selected, pageSize);
      if (loading.get(id) !== request) return;
      let count = page.entries.length;
      for (const [key, value] of state.pages) if (key !== id) count += value.entries.length;
      for (const [key, value] of state.pages) {
        if (count <= CACHE_LIMIT) break;
        if (key && key !== id && !state.expanded.has(key)) { state.pages.delete(key); count -= value.entries.length; }
      }
      if (count > CACHE_LIMIT) throw new Error('目录缓存已达 10,000 项。折叠部分目录后重试，或用快速打开查找文件。');

      if (old && !appended) {
        const first = visibleRows.current[Math.floor(state.scrollTop / state.rowHeight)];
        if (first && state.scrollTop > 0) anchor.current = { entryId: first.entry.entryId, offset: state.scrollTop % state.rowHeight };
        const next = new Map(page.entries.map(entry => [entry.entryId, entry]));
        const forget = (child: string) => {
          for (const entry of state.pages.get(child)?.entries ?? []) if (entry.kind === 'directory') forget(entry.entryId);
          state.pages.delete(child);
          state.errors.delete(child);
          loading.delete(child);
          pending.delete(child);
          if (state.expanded.delete(child)) editorStore.setExpanded(projectId, child, false);
        };
        const refreshPaths = (child: string) => {
          if (!state.expanded.has(child)) return;
          void load(child);
          for (const entry of state.pages.get(child)?.entries ?? []) if (entry.kind === 'directory') refreshPaths(entry.entryId);
        };
        for (const entry of old.entries) {
          const current = next.get(entry.entryId);
          if (!current && entry.entryId === state.selected) state.selected = directoryId ?? page.entries[0]?.entryId ?? null;
          if (entry.kind !== 'directory') continue;
          if (current?.kind !== 'directory') forget(entry.entryId);
          else if (current.file.displayPath !== entry.file.displayPath) refreshPaths(entry.entryId);
        }
      }
      state.pages.set(id, page);
    }).catch(error => {
      if (loading.get(id) === request) state.errors.set(id, errorMessage(error));
    }).finally(() => {
      if (loading.get(id) === request) {
        loading.delete(id);
        if (!id || state.expanded.has(id)) render();
        else updateViewport(n => n + 1);
        if (pending.has(id)) void load(directoryId);
      }
    });
    loading.set(id, request);
    updateViewport(n => n + 1);
    return request;
  }, [projectId, state, render, pending, loading]);
  const read = useCallback<DirectoryReader>(async (directoryId, previous) => {
    const id = directoryId ?? '';
    const inFlight = loading.get(id);
    if (inFlight) await inFlight;
    const page = state.pages.get(id);
    if (!page || state.errors.has(id)) {
      if (!inFlight) await load(directoryId);
    } else if (previous && page.nextCursor && previous.entries.length >= page.entries.length) {
      await load(directoryId, true, 1000);
    }
    const result = state.pages.get(id);
    if (!result || state.errors.has(id)) throw new Error(state.errors.get(id) ?? '目录已变化，请重新打开。');
    return result;
  }, [load, loading, state]);
  useLayoutEffect(() => shareDirectoryReader(projectId, projectEpoch, read), [projectId, projectEpoch, read]);
  const refresh = useCallback(() => {
    for (const key of state.pages.keys()) if (key && !state.expanded.has(key)) state.pages.delete(key);
    void load(null);
    for (const id of state.expanded) void load(id);
  }, [load, state]);
  useEffect(() => {
    treeActions.set(projectId, action => {
      if (action === 'newFile' || action === 'newDirectory') setEdit({ kind: action === 'newFile' ? 'file' : 'directory', parent: null, name: '' });
      else if (action === 'refresh') refresh();
      else if (action === 'collapseAll') {
        browseTree();
        if (!state.expanded.size) return;
        state.expanded.clear();
        editorStore.collapseFolders(projectId);
        state.selected = null;
        state.scrollTop = 0;
        anchor.current = null;
        setMenu(null);
        render();
      }
    });
    return () => { treeActions.delete(projectId); };
  }, [projectId, refresh, state, render, browseTree]);
  useEffect(() => {
    let gone = false, close: (() => Promise<unknown>) | undefined, timer: number | undefined;
    void subscribe<FileEvent>(['horizon.files.v1'], event => {
      if (gone || event.scope?.projectId !== projectId || event.fileChange?.kind === 'content') return;
      if (event.fileChange?.kind === 'directory') {
        const id = event.fileChange.directoryId ?? '';
        if (id && !state.expanded.has(id)) {
          state.pages.delete(id);
          if (loading.has(id)) pending.add(id);
          return;
        }
        pending.add(id);
      } else {
        // Lost watcher events and older hosts do not supply a specific parent.
        for (const key of state.pages.keys()) if (key && !state.expanded.has(key)) state.pages.delete(key);
        pending.add('');
        for (const id of state.expanded) pending.add(id);
      }
      if (timer === undefined) timer = window.setTimeout(() => {
        timer = undefined;
        for (const id of [...pending]) void load(id || null);
      }, 80);
    }, projectId).then(subscription => {
      if (gone) void subscription.close(); else close = subscription.close;
    }).catch(error => { if (!gone) { state.errors.set('', errorMessage(error)); render(); } });
    // FileExplorer is unmounted on a sidebar switch. Reconcile changes made
    // while the tree was unsubscribed, including already loaded pages.
    refresh();
    return () => { gone = true; clearTimeout(timer); void close?.(); };
  }, [load, refresh, projectId, state, pending, render]);
  useEffect(() => {
    if (!visible || state.outline || !activeFileId || typeof navigation !== 'string' || state.revealed === navigation) return;
    if (activationVersion <= ignoreThrough.current) {
      state.revealed = navigation;
      return;
    }
    const buffer = editorStore.getBuffer(projectId, activeFileId);
    if (!buffer?.path || buffer.accessError) return;
    const parts = projectPath(buffer.path);
    if (!parts.length || parts.some(name => !visibleEntry(name, showHidden))) return;
    const controller = new AbortController();
    const { signal } = controller;
    reveal.current = controller;
    const follow = async () => {
      const folders = await resolveFolders(read, parts.slice(0, -1), signal);
      if (!folders || signal.aborted) return;
      const file = await findEntry(read, folders.at(-1) ?? null, item => item.file.fileId === activeFileId, signal);
      if (!file?.entry || signal.aborted || editorStore.getSnapshot().projects.get(projectId)?.activeFileId !== activeFileId) return;
      // Commit the whole path together. A superseded request can warm pages
      // but must never expand folders or move the current selection.
      for (const id of folders) {
        if (state.expanded.has(id)) continue;
        state.expanded.add(id);
        editorStore.setExpanded(projectId, id, true);
      }
      state.revealed = navigation;
      state.selected = revealRow.current = file.entry.entryId;
      render();
    };
    void follow().catch(() => { /* The directory's retry notice is rendered by load. */ });
    return () => { controller.abort(); revealRow.current = null; };
  }, [navigation, activeFileId, activationVersion, projectId, visible, state, state.outline, showHidden, read, render, retry]);
  const rows = useMemo(() => {
    const result: Row[] = [], seen = new Set<string>();
    const walk = (parent: string | null, level: number) => {
      for (const entry of state.pages.get(parent ?? '')?.entries ?? []) {
        if (seen.has(entry.entryId) || !visibleEntry(entry.name, showHidden)) continue;
        seen.add(entry.entryId);
        result.push({ entry, level, parent });
        if (entry.kind === 'directory' && state.expanded.has(entry.entryId)) walk(entry.entryId, level + 1);
      }
    };
    walk(null, 1);
    return result;
  }, [state, revision, showHidden]);
  useLayoutEffect(() => {
    visibleRows.current = rows;
    if (!list.current) return;
    const saved = anchor.current;
    anchor.current = null;
    const previous = state.scrollTop;
    if (saved) {
      const index = rows.findIndex(row => row.entry.entryId === saved.entryId);
      if (index >= 0) state.scrollTop = index * rowHeight + Math.min(saved.offset, rowHeight - 1);
    } else if (state.rowHeight !== rowHeight) {
      // Keep the same first visible entry when resizing or returning to this project.
      state.scrollTop = Math.round(previous * rowHeight / state.rowHeight);
    }
    state.rowHeight = rowHeight;
    if (revealRow.current) {
      const index = rows.findIndex(row => row.entry.entryId === revealRow.current);
      revealRow.current = null;
      const height = list.current.clientHeight;
      const top = index * rowHeight + parseFloat(getComputedStyle(list.current).paddingTop);
      if (index >= 0 && (top < state.scrollTop || top + rowHeight > state.scrollTop + height)) {
        state.scrollTop = Math.max(0, Math.round(top - (height - rowHeight) / 2));
      }
    }
    list.current.scrollTop = state.scrollTop;
    state.scrollTop = list.current.scrollTop;
    if (previous !== state.scrollTop) updateViewport(n => n + 1);
  }, [rows, rowHeight, state, state.outline]);
  const focusedIndex = useMemo(() => rows.findIndex(row => row.entry.entryId === state.selected), [rows, state.selected]);
  // Virtual rows keep a large expanded tree bounded. Pagination remains explicit per directory.
  const start = windowStart(state.scrollTop, rowHeight), end = Math.min(rows.length, start + Math.ceil((list.current?.clientHeight ?? 700) / rowHeight) + 24);
  const open = (entry: DirectoryEntry, keep = false) => {
    browseTree();
    state.selected = entry.entryId;
    if (entry.kind === 'directory') {
      const expanded = !state.expanded.has(entry.entryId);
      if (expanded) {
        state.expanded.add(entry.entryId);
        void load(entry.entryId);
      } else state.expanded.delete(entry.entryId);
      editorStore.setExpanded(projectId, entry.entryId, expanded);
      render();
    } else {
      updateViewport(n => n + 1);
      onRevealEditor?.();
      if (onOpenFile) onOpenFile(entry.file.fileId);
      else void editorStore.openFile(entry.file.fileId, { projectId, preview: !keep });
    }
  };
  const focusRow = (index: number) => { const row = rows[Math.max(0, Math.min(rows.length - 1, index))]; if (!row) return; state.selected = row.entry.entryId; const top = index * rowHeight; list.current?.scrollTo({ top: Math.max(0, top - (list.current.clientHeight / 2)) }); state.scrollTop = list.current?.scrollTop ?? 0; updateViewport(n => n + 1); requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.focus()); };
  const showMenu = (entryId: string, trigger: HTMLElement, point?: { x: number; y: number }) => {
    state.selected = entryId;
    setMenu({ entryId, trigger, point });
  };
  const copyText = async (text: string) => {
    setMenu(null);
    setError('');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('剪贴板不可用');
      await navigator.clipboard.writeText(text);
    } catch (error) { setError(`复制失败：${errorMessage(error)}`); }
  };
  const keyDown = (event: KeyboardEvent, row: Row, index: number) => { if (event.nativeEvent.isComposing) return; if (event.key === 'ArrowDown') { event.preventDefault(); focusRow(index + 1); } else if (event.key === 'ArrowUp') { event.preventDefault(); focusRow(index - 1); } else if (event.key === 'Home') { event.preventDefault(); focusRow(0); } else if (event.key === 'End') { event.preventDefault(); focusRow(rows.length - 1); } else if (event.key === 'ArrowRight') { event.preventDefault(); if (row.entry.kind === 'directory' && !state.expanded.has(row.entry.entryId)) open(row.entry); else focusRow(index + 1); } else if (event.key === 'ArrowLeft') { event.preventDefault(); if (state.expanded.has(row.entry.entryId)) open(row.entry); else { const parent = rows.findIndex(r => r.entry.entryId === row.parent); if (parent >= 0) focusRow(parent); } } else if (event.key === 'Enter') { event.preventDefault(); open(row.entry, true); } else if (event.key === 'F2') { event.preventDefault(); setEdit({ kind: 'rename', parent: row.parent, entry: row.entry, name: row.entry.name }); } else if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) { event.preventDefault(); showMenu(row.entry.entryId, event.currentTarget as HTMLElement); } };
  const commitEdit = async () => {
    if (!edit || !edit.name.trim() || busy) return;
    setBusy(true); setError('');
    try {
      const name = edit.name.trim();
      let result: DirectoryEntry;
      if (edit.kind === 'rename') {
        const entry = edit.entry!;
        const source = entry.file.displayPath;
        const separator = platform === 'windows' ? '\\' : '/';
        const recoveryFileIds: string[] = [];
        for (const buffer of editorStore.getSnapshot().buffers.values()) {
          if (buffer.projectId !== projectId) continue;
          if (buffer.dirty && (buffer.fileId === entry.file.fileId || (entry.kind === 'directory' && buffer.path.startsWith(source + separator)))) {
            throw new Error('此路径内有未保存编辑。请先保存或关闭编辑，再重命名。');
          }
          if (buffer.recoveryPending) recoveryFileIds.push(buffer.fileId);
        }
        const stat = await call<{ revision: DiskRevision }>('file_stat', { fileId: entry.file.fileId }, projectId);
        const renamed = await call<DirectoryEntry & { displacedEntryIds?: string[] }>('file_rename', {
          entryId: entry.entryId, newName: name, expectedRevision: stat.revision,
          ...(recoveryFileIds.length && { recoveryFileIds }),
        }, projectId);
        editorStore.renamePath(projectId, source, renamed.file.displayPath, renamed.displacedEntryIds, separator);
        for (const id of renamed.displacedEntryIds ?? []) {
          state.expanded.delete(id);
          state.pages.delete(id);
        }
        result = renamed;
      } else {
        result = await call('file_create', { parentEntryId: edit.parent, name, kind: edit.kind }, projectId);
      }
      await load(edit.parent);
      if (edit.kind === 'file') { onRevealEditor?.(); void editorStore.openFile(result.file.fileId, { projectId }); }
      setEdit(null);
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const prepareTrash = async (row: Row) => {
    if (busy || trash) return;
    setMenu(null); setBusy(true); setError('');
    try {
      const { displayPath, revision, confirmationDigest } = await call<{ displayPath?: string | null; revision: DiskRevision; confirmationDigest: string }>('file_stat', { fileId: row.entry.file.fileId }, projectId);
      if (displayPath !== undefined && displayPath !== row.entry.file.displayPath) throw new Error('路径已变化，请刷新目录后重新确认。');
      setTrash({ entry: row.entry, parent: row.parent, revision, confirmationDigest });
    } catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    if (!trash || busy) return;
    setBusy(true); setError('');
    const { entry, parent, revision, confirmationDigest } = trash;
    try {
      const buffer = editorStore.getBuffer(projectId, entry.file.fileId);
      if (buffer?.dirty || buffer?.saving) throw new Error(`此文件尚未保存。先保存或关闭编辑，才能${trashLabel}。`);
      const current = rows.find(row => row.entry.entryId === entry.entryId);
      if (current?.entry.file.displayPath !== entry.file.displayPath) throw new Error('路径已变化，请重新确认。');
      await call('file_trash', { entryId: entry.entryId, expectedRevision: revision, confirmationDigest }, projectId);
      if (buffer && editorStore.getBuffer(projectId, entry.file.fileId) === buffer && !buffer.dirty && !buffer.saving) await editorStore.close(buffer.fileId, 'saved', projectId);
      await load(parent);
    } catch (error) {
      const code = (error as { code?: string }).code;
      setError(code === 'FILE_CHANGED' || code === 'STALE_VERSION' ? '文件已变化，未移除。请核对内容后重新确认。' : errorMessage(error));
    } finally { setTrash(null); setBusy(false); }
  };
  return <section className="file-explorer" aria-label="项目文件"><header className="file-explorer-view-switch"><div aria-label="文件侧栏视图"><button aria-pressed={!state.outline} onClick={() => { state.outline = false; render(); }}>目录</button><button aria-pressed={state.outline} onClick={() => { state.outline = true; setMenu(null); setEdit(null); render(); }}><ListTree size={12} />结构</button></div>{showToolbar && !state.outline && <FileExplorerToolbar projectId={projectId} />}</header>
    {edit && edit.kind !== 'rename' && <form className="tree-edit" onSubmit={e => { e.preventDefault(); void commitEdit(); }}><label>{edit.kind === 'file' ? '新建文件' : '新建目录'}<input autoFocus value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} onKeyDown={e => { if (e.nativeEvent.isComposing) return; if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!busy) setEdit(null); } }} /></label><button disabled={busy || !edit.name.trim()} type="submit">{busy ? '处理中…' : '确定'}</button><button type="button" disabled={busy} onClick={() => setEdit(null)}>取消</button></form>}
    {error && <div className="file-tree-notice" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{error}</span><button type="button" className="file-tree-notice-close" aria-label="关闭提示" title="关闭提示" onClick={() => setError('')}><X size={13} aria-hidden="true" /></button></div>}
    {state.outline ? <OutlinePanel buffer={editorStore.getActive(projectId)} onRevealEditor={onRevealEditor} /> : <div ref={list} className="file-tree-scroll" role="tree" aria-label="文件树"
      onWheel={browseTree}
      onScroll={e => {
        const top = e.currentTarget.scrollTop;
        if (top !== state.scrollTop) browseTree();
        state.scrollTop = top;
        if (windowStart(top, rowHeight) !== start) updateViewport(n => n + 1);
      }}>
      <div style={{ height: rows.length * rowHeight, position: 'relative' }}
        onPointerDownCapture={browseTree} onKeyDownCapture={browseTree}>
        <div ref={rowProbe} className="file-tree-probe" aria-hidden="true">Ag</div>
        {rows.slice(start, end).map((row, i) => { const { entry, level } = row, index = start + i, expanded = state.expanded.has(entry.entryId), selected = activeFileId === entry.file.fileId; return <div key={entry.entryId} style={{ position: 'absolute', top: index * rowHeight, paddingLeft: `min(8px + ${level - 1} * var(--tree-indent), max(24px, 100% - 144px))` }} className={`file-tree-row${selected ? ' selected' : ''}`} role="treeitem" aria-level={level} aria-expanded={entry.kind === 'directory' ? expanded : undefined} aria-selected={selected} tabIndex={index === (focusedIndex < 0 ? 0 : focusedIndex) ? 0 : -1} data-index={index} title={entry.file.displayPath} onKeyDown={e => keyDown(e, row, index)} onClick={() => open(entry)} onDoubleClick={() => entry.kind !== 'directory' && editorStore.keep(entry.file.fileId, projectId)} onContextMenu={e => { e.preventDefault(); showMenu(entry.entryId, e.currentTarget, { x: e.clientX, y: e.clientY }); }}>
        {entry.kind === 'directory' ? expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : <span className="tree-arrow-space" />}{entry.kind === 'directory' ? <FolderKindIcon name={entry.name} expanded={expanded} /> : <FileKindIcon projectId={projectId} path={entry.name} />}{edit?.kind === 'rename' && edit.entry?.entryId === entry.entryId ? <form className="tree-inline-rename" onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} onSubmit={event => { event.preventDefault(); void commitEdit(); }} onKeyDown={event => { event.stopPropagation(); if (!event.nativeEvent.isComposing && event.key === 'Escape' && !busy) { event.preventDefault(); setEdit(null); focusRow(index); } }}><input aria-label={`重命名 ${entry.name}`} autoFocus disabled={busy} value={edit.name} onFocus={event => event.currentTarget.setSelectionRange(0, entry.kind === 'file' && entry.name.lastIndexOf('.') > 0 ? entry.name.lastIndexOf('.') : entry.name.length)} onChange={event => setEdit({ ...edit, name: event.target.value })} title="Enter 确认，Esc 取消" /></form> : <span className="file-tree-name">{entry.name}</span>}{gitStatus[entry.file.fileId] && <span className="tree-git-status" aria-label={`Git 状态 ${gitStatus[entry.file.fileId]}`}>{gitStatus[entry.file.fileId]}</span>}{entry.kind === 'symlink' && <span title="符号链接">↗</span>}{loading.has(entry.entryId) && <span aria-label="加载中">…</span>}
        <button className="tree-more" tabIndex={-1} aria-label={`${entry.name} 操作`} onClick={e => { e.stopPropagation(); if (menu?.entryId === entry.entryId) setMenu(null); else showMenu(entry.entryId, e.currentTarget); }}><MoreHorizontal size={14} /></button>
      </div>; })}</div>
      {loading.has('') && !rows.length && <Loading variant="tree" label="正在读取目录…" />}{!loading.has('') && !state.errors.has('') && state.pages.has('') && !rows.length && <div className="editor-empty"><p>目录中没有可见文件。</p><button onClick={() => setEdit({ kind: 'file', parent: null, name: '' })}><FilePlus size={14} />新建文件</button></div>}
      {[...state.errors].map(([id, message]) => <div className="editor-error" key={id}>{id ? '子目录' : '项目目录'}：{message}<button onClick={() => {
        void load(id || null);
        if (!reveal.current?.signal.aborted) setRetry(n => n + 1);
      }}>重试</button></div>)}
      {[...state.pages].filter(([id, page]) => page.nextCursor && (!id || state.expanded.has(id))).map(([id]) => <button className="tree-more-page" key={id} onClick={() => void load(id || null, true)} disabled={loading.has(id)}>加载{rows.find(r => r.entry.entryId === id)?.entry.name ?? '根目录'}更多文件</button>)}
    </div>}
    {menu && (() => {
      const row = rows.find(r => r.entry.entryId === menu.entryId);
      if (!row) return null;
      const e = row.entry, parent = e.kind === 'directory' ? e.entryId : row.parent;
      const directory = e.kind === 'directory' ? e : parent && rows.find(r => r.entry.entryId === parent)?.entry;
      return <ActionMenu className="tree-context-menu" label={`${e.name} 操作`} trigger={menu.trigger} point={menu.point}
        onClose={restoreFocus => { setMenu(null); if (restoreFocus) focusRow(rows.indexOf(row)); }}>
        <strong title={e.file.displayPath}><bdi>{e.file.displayPath}</bdi></strong>
        <button role="menuitem" onClick={() => { setEdit({ kind: 'file', parent, name: '' }); setMenu(null); }}><FilePlus size={16} />新建文件</button>
        <button role="menuitem" onClick={() => { setEdit({ kind: 'directory', parent, name: '' }); setMenu(null); }}><FolderPlus size={16} />新建目录</button>
        <hr />
        {e.kind === 'file' && <button role="menuitem" onClick={() => { open(e, true); setMenu(null); }}><Pencil size={16} />编辑文件</button>}
        {onSearchInDirectory && <button role="menuitem" onClick={() => {
          setMenu(null);
          onSearchInDirectory(directory ? { directoryId: directory.entryId, displayPath: directory.file.displayPath } : null);
        }}><FolderSearch size={16} />{e.kind === 'directory' ? '在此目录中搜索' : directory ? '搜索所在目录' : '在项目中搜索'}</button>}
        <button role="menuitem" onClick={() => { void call('file_reveal', { fileId: e.file.fileId }, projectId).catch(error => setError(errorMessage(error))); setMenu(null); }}><ExternalLink size={16} />{revealLabel}</button>
        <hr />
        <button role="menuitem" onClick={() => void copyText(e.name)}><Type size={16} />复制名称</button>
        {rootDisplayPath && <button role="menuitem" onClick={() => void copyText(absoluteProjectPath(rootDisplayPath, e.file.displayPath))}><ClipboardCopy size={16} />复制绝对路径</button>}
        <button role="menuitem" onClick={() => void copyText(e.file.displayPath)}><Copy size={16} />复制相对路径</button>
        <hr />
        <button role="menuitem" onClick={() => { setEdit({ kind: 'rename', parent: row.parent, entry: e, name: e.name }); setMenu(null); }}><TextCursorInput size={16} />重命名</button>
        <button role="menuitem" className="danger-text" disabled={busy || !!trash} onClick={() => void prepareTrash(row)}><Trash2 size={16} />{trashLabel}…</button>
      </ActionMenu>;
    })()}
    {trash && <div className="editor-confirm" role="alertdialog" aria-modal="true" aria-label={trashLabel} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!busy) setTrash(null); } }}><p style={{ overflowWrap: 'anywhere', maxHeight: '25vh', overflow: 'auto' }}>将“{trash.entry.file.displayPath}”{trashLabel}？</p><button autoFocus onClick={() => setTrash(null)} disabled={busy}>取消</button><button onClick={() => void remove()} disabled={busy}>{trashLabel}</button></div>}
  </section>;
}
