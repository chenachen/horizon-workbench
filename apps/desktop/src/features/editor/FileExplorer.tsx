import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, Copy, ExternalLink, FilePlus, Folder, FolderOpen, FolderPlus, ListTree, MoreHorizontal, Pencil, Plus, RefreshCw, TextCursorInput, Trash2, X } from 'lucide-react';
import { call, subscribe } from '../../bridge';
import { platform } from '../../platform';
import { Loading } from '../../components/Modal';
import { editorStore, useEditor } from './store';
import { errorMessage, type DirectoryEntry, type DirectoryPage, type DiskRevision } from '../../../../../packages/editor/src/types';
import { FileKindIcon } from './FileKindIcon';
import { OutlinePanel } from './OutlinePanel';
const revealLabel = platform === 'windows' ? '在资源管理器中显示' : '在 Finder 中显示';
const trashLabel = platform === 'windows' ? '移到回收站' : '移到废纸篓';
type TreeState = { pages: Map<string, DirectoryPage>; errors: Map<string, string>; expanded: Set<string>; selected: string | null; hidden: boolean; scrollTop: number; outline: boolean };
const trees = new Map<string, TreeState>();
type TreeAction = 'newFile' | 'newDirectory' | 'refresh' | 'hidden';
const treeActions = new Map<string, (action: TreeAction) => void>();
export function FileExplorerToolbar({ projectId }: { projectId: string }) {
  return <div className="file-explorer-toolbar"><button title="新建文件" aria-label="新建文件" onClick={() => treeActions.get(projectId)?.('newFile')}><Plus size={14} /></button><button title="新建目录" aria-label="新建目录" onClick={() => treeActions.get(projectId)?.('newDirectory')}><FolderPlus size={14} /></button><button title="刷新文件树" aria-label="刷新文件树" onClick={() => treeActions.get(projectId)?.('refresh')}><RefreshCw size={13} /></button><button title="显示或隐藏点文件" aria-label="显示或隐藏点文件" onClick={() => treeActions.get(projectId)?.('hidden')}><MoreHorizontal size={15} /></button></div>;
}
export function disposeTrees(projectId?: string) { if (projectId) trees.delete(projectId); else trees.clear(); }
type Row = { entry: DirectoryEntry; level: number; parent: string | null };
export type FileExplorerProps = { projectId: string; projectEpoch: number; onOpenFile?: (fileId: string) => void; onRevealEditor?: () => void; showToolbar?: boolean; gitStatus?: Record<string, string> };
type TrashRequest = { entry: DirectoryEntry; parent: string | null; revision: DiskRevision; confirmationDigest: string };
type FileEvent = {
  scope?: { projectId?: string };
  fileChange?: { kind: 'content' } | { kind: 'directory'; directoryId: string | null };
};
const PAGE_SIZE = 200;
const CACHE_LIMIT = 10_000;

async function readDirectory(projectId: string, directoryId: string | null, old: DirectoryPage | undefined, more: boolean, selected: string | null) {
  const read = (limit: number, cursor?: string | null) =>
    call<DirectoryPage>('directory_list', { directoryId, limit, ...(cursor ? { cursor } : {}) }, projectId);
  if (more && old?.nextCursor) {
    try {
      const next = await read(PAGE_SIZE, old.nextCursor);
      return { page: { ...next, entries: [...old.entries, ...next.entries] }, appended: true };
    } catch (error) {
      if ((error as { code?: string }).code !== 'STALE_CURSOR') throw error;
      // The directory changed between pages. Rebuild the whole requested prefix.
    }
  }
  const target = Math.max(PAGE_SIZE, Math.ceil((old?.entries.length ?? 0) / PAGE_SIZE) * PAGE_SIZE + (more ? PAGE_SIZE : 0));
  const hadSelection = !!selected && old?.entries.some(entry => entry.entryId === selected);
  // The host accepts at most 1,000 entries per call. Publish only a complete
  // prefix, so refreshing never briefly collapses pages and clamps scrollTop.
  let page = await read(Math.min(1000, target));
  const entries = [...page.entries];
  while (page.nextCursor && page.entries.length && entries.length < target) {
    page = await read(Math.min(1000, target - entries.length), page.nextCursor);
    entries.push(...page.entries);
  }
  // Inserting an item above the last selected row can push it onto a new page.
  if (page.nextCursor && entries.length < CACHE_LIMIT && hadSelection && !entries.some(entry => entry.entryId === selected)) {
    page = await read(PAGE_SIZE, page.nextCursor);
    entries.push(...page.entries);
  }
  return { page: { ...page, entries }, appended: false };
}

export function FileExplorer(props: FileExplorerProps) {
  return <ProjectTree key={JSON.stringify([props.projectId, props.projectEpoch])} {...props} />;
}

function ProjectTree({ projectId, onOpenFile, onRevealEditor, showToolbar = true, gitStatus = {} }: FileExplorerProps) {
  const [revision, update] = useState(0), [menu, setMenu] = useState<string | null>(null), [edit, setEdit] = useState<{ kind: 'rename' | 'file' | 'directory'; parent: string | null; entry?: DirectoryEntry; name: string } | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [trash, setTrash] = useState<TrashRequest | null>(null);
  const [, updateViewport] = useState(0);
  const list = useRef<HTMLDivElement>(null), menuElement = useRef<HTMLDivElement>(null), snapshot = useEditor();
  const [menuPoint, setMenuPoint] = useState({ left: 16, top: 80 });
  const [rowHeight, setRowHeight] = useState(34);
  useEffect(() => { const refresh = () => { const row = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--h-row')); setRowHeight(Number.isFinite(row) ? row : 34); }; refresh(); const observer = new MutationObserver(refresh); observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-layout', 'data-density'] }); return () => observer.disconnect(); }, []);
  let tree = trees.get(projectId); if (!tree) { tree = { pages: new Map(), errors: new Map(), expanded: new Set(snapshot.projects.get(projectId)?.expanded ?? []), selected: null, hidden: false, scrollTop: 0, outline: false }; trees.set(projectId, tree); }
  const state = tree;
  const loading = useRef(new Map<string, symbol>()).current;
  const pending = useRef(new Set<string>()).current;
  const anchor = useRef<{ entryId: string; offset: number } | null>(null);
  const visibleRows = useRef<Row[]>([]);
  const rowSize = useRef(rowHeight);
  useLayoutEffect(() => () => { loading.clear(); pending.clear(); }, [loading, pending]);
  useEffect(() => { if (!menu) return; menuElement.current?.querySelector<HTMLButtonElement>('button')?.focus(); const outside = (event: PointerEvent) => { if (!menuElement.current?.contains(event.target as Node)) setMenu(null); }; document.addEventListener('pointerdown', outside); return () => document.removeEventListener('pointerdown', outside); }, [menu]);
  const render = useCallback(() => update(n => n + 1), []);
  const load = useCallback(async function load(directoryId: string | null, more = false) {
    const id = directoryId ?? '';
    if (loading.has(id)) {
      if (!more) pending.add(id);
      return;
    }
    const request = Symbol();
    loading.set(id, request);
    pending.delete(id);
    state.errors.delete(id);
    updateViewport(n => n + 1);
    try {
      const old = state.pages.get(id);
      const { page, appended } = await readDirectory(projectId, directoryId, old, more, state.selected);
      if (loading.get(id) !== request) return;
      let count = page.entries.length;
      for (const [key, value] of state.pages) if (key !== id) count += value.entries.length;
      for (const [key, value] of state.pages) {
        if (count <= CACHE_LIMIT) break;
        if (key && key !== id && !state.expanded.has(key)) { state.pages.delete(key); count -= value.entries.length; }
      }
      if (count > CACHE_LIMIT) throw new Error('目录缓存已达 10,000 项。折叠部分目录后重试，或用快速打开查找文件。');

      if (old && !appended) {
        const first = visibleRows.current[Math.floor(state.scrollTop / rowSize.current)];
        if (first && state.scrollTop > 0) anchor.current = { entryId: first.entry.entryId, offset: state.scrollTop % rowSize.current };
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
    } catch (error) {
      if (loading.get(id) === request) state.errors.set(id, errorMessage(error));
    } finally {
      if (loading.get(id) === request) {
        loading.delete(id);
        render();
        if (pending.has(id)) void load(directoryId);
      }
    }
  }, [projectId, state, render, pending, loading]);
  const refresh = useCallback(() => {
    void load(null);
    for (const id of state.expanded) void load(id);
  }, [load, state]);
  useEffect(() => {
    treeActions.set(projectId, action => {
      if (action === 'newFile' || action === 'newDirectory') setEdit({ kind: action === 'newFile' ? 'file' : 'directory', parent: null, name: '' });
      else if (action === 'refresh') refresh();
      else { state.hidden = !state.hidden; render(); }
    });
    return () => { treeActions.delete(projectId); };
  }, [projectId, refresh, state, render]);
  useEffect(() => {
    let gone = false, close: (() => Promise<unknown>) | undefined, timer: number | undefined;
    void subscribe<FileEvent>(['horizon.files.v1'], event => {
      if (gone || event.scope?.projectId !== projectId || event.fileChange?.kind === 'content') return;
      if (event.fileChange?.kind === 'directory') {
        const id = event.fileChange.directoryId ?? '';
        if (id && !state.expanded.has(id)) return;
        pending.add(id);
      } else {
        // Lost watcher events and older hosts do not supply a specific parent.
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
  const rows = useMemo(() => { const result: Row[] = [], seen = new Set<string>(); const walk = (parent: string | null, level: number) => { for (const entry of state.pages.get(parent ?? '')?.entries ?? []) { if (seen.has(entry.entryId) || (!state.hidden && entry.name.startsWith('.'))) continue; seen.add(entry.entryId); result.push({ entry, level, parent }); if (entry.kind === 'directory' && state.expanded.has(entry.entryId)) walk(entry.entryId, level + 1); } }; walk(null, 1); return result; }, [state, revision]);
  useLayoutEffect(() => {
    rowSize.current = rowHeight;
    visibleRows.current = rows;
    if (!list.current) return;
    const saved = anchor.current;
    anchor.current = null;
    const previous = state.scrollTop;
    if (saved) {
      const index = rows.findIndex(row => row.entry.entryId === saved.entryId);
      if (index >= 0) state.scrollTop = index * rowHeight + saved.offset;
    }
    list.current.scrollTop = state.scrollTop;
    state.scrollTop = list.current.scrollTop;
    if (previous !== state.scrollTop) updateViewport(n => n + 1);
  }, [rows, rowHeight, state, state.outline]);
  const focusedIndex = rows.findIndex(row => row.entry.entryId === state.selected);
  // Virtual rows keep a large expanded tree bounded. Pagination remains explicit per directory.
  const start = Math.max(0, Math.floor(state.scrollTop / rowHeight) - 12), end = Math.min(rows.length, start + Math.ceil((list.current?.clientHeight ?? 700) / rowHeight) + 24);
  const open = (entry: DirectoryEntry, keep = false) => {
    state.selected = entry.entryId;
    render();
    if (entry.kind === 'directory') {
      const expanded = !state.expanded.has(entry.entryId);
      if (expanded) {
        state.expanded.add(entry.entryId);
        void load(entry.entryId);
      } else state.expanded.delete(entry.entryId);
      editorStore.setExpanded(projectId, entry.entryId, expanded);
      render();
    } else {
      onRevealEditor?.();
      if (onOpenFile) onOpenFile(entry.file.fileId);
      else void editorStore.openFile(entry.file.fileId, { projectId, preview: !keep });
    }
  };
  const focusRow = (index: number) => { const row = rows[Math.max(0, Math.min(rows.length - 1, index))]; if (!row) return; state.selected = row.entry.entryId; const top = index * rowHeight; list.current?.scrollTo({ top: Math.max(0, top - (list.current.clientHeight / 2)) }); state.scrollTop = list.current?.scrollTop ?? 0; render(); requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.focus()); };
  const showMenu = (entryId: string, element: HTMLElement, point?: { x: number; y: number }) => { const rect = element.getBoundingClientRect(); state.selected = entryId; setMenuPoint({ left: Math.max(16, Math.min(point?.x ?? rect.left + 30, window.innerWidth - 436)), top: Math.max(16, Math.min(point?.y ?? rect.bottom, window.innerHeight - 390)) }); setMenu(entryId); };
  const keyDown = (event: KeyboardEvent, row: Row, index: number) => { if (event.nativeEvent.isComposing) return; if (event.key === 'ArrowDown') { event.preventDefault(); focusRow(index + 1); } else if (event.key === 'ArrowUp') { event.preventDefault(); focusRow(index - 1); } else if (event.key === 'Home') { event.preventDefault(); focusRow(0); } else if (event.key === 'End') { event.preventDefault(); focusRow(rows.length - 1); } else if (event.key === 'ArrowRight') { event.preventDefault(); if (row.entry.kind === 'directory' && !state.expanded.has(row.entry.entryId)) open(row.entry); else focusRow(index + 1); } else if (event.key === 'ArrowLeft') { event.preventDefault(); if (state.expanded.has(row.entry.entryId)) open(row.entry); else { const parent = rows.findIndex(r => r.entry.entryId === row.parent); if (parent >= 0) focusRow(parent); } } else if (event.key === 'Enter') { event.preventDefault(); open(row.entry, true); } else if (event.key === 'F2') { event.preventDefault(); setEdit({ kind: 'rename', parent: row.parent, entry: row.entry, name: row.entry.name }); } else if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) { event.preventDefault(); showMenu(row.entry.entryId, event.currentTarget as HTMLElement); } };
  const commitEdit = async () => { if (!edit || !edit.name.trim() || busy) return; setBusy(true); setError(''); try { let result: DirectoryEntry; if (edit.kind === 'rename') { const entry = edit.entry!; const b = editorStore.getBuffer(projectId, entry.file.fileId); if (b?.dirty || (entry.kind === 'directory' && [...editorStore.getSnapshot().buffers.values()].some(buffer => buffer.projectId === projectId && buffer.dirty && buffer.path.startsWith(`${entry.file.displayPath}/`)))) throw new Error('此路径内有未保存编辑。请先保存或关闭编辑，再重命名。'); const stat = await call<{ revision: DiskRevision }>('file_stat', { fileId: entry.file.fileId }, projectId); result = await call('file_rename', { entryId: entry.entryId, newName: edit.name.trim(), expectedRevision: stat.revision }, projectId); editorStore.renamePath(projectId, entry.file.displayPath, result.file.displayPath); } else result = await call('file_create', { parentEntryId: edit.parent, name: edit.name.trim(), kind: edit.kind }, projectId); await load(edit.parent); if (edit.kind === 'file') { onRevealEditor?.(); void editorStore.openFile(result.file.fileId, { projectId }); } setEdit(null); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); } };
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
    {state.outline ? <OutlinePanel buffer={editorStore.getActive(projectId)} onRevealEditor={onRevealEditor} /> : <div ref={list} className="file-tree-scroll" role="tree" aria-label="文件树" onScroll={e => { state.scrollTop = e.currentTarget.scrollTop; updateViewport(n => n + 1); }}>
      <div style={{ height: rows.length * rowHeight, position: 'relative' }}>{rows.slice(start, end).map((row, i) => { const { entry, level } = row, index = start + i, expanded = state.expanded.has(entry.entryId), selected = snapshot.projects.get(projectId)?.activeFileId === entry.file.fileId; return <div key={entry.entryId} style={{ position: 'absolute', top: index * rowHeight, height: rowHeight, paddingLeft: 8 + (level - 1) * 14 }} className={`file-tree-row${selected ? ' selected' : ''}`} role="treeitem" aria-level={level} aria-expanded={entry.kind === 'directory' ? expanded : undefined} aria-selected={selected} tabIndex={index === (focusedIndex < 0 ? 0 : focusedIndex) ? 0 : -1} data-index={index} title={entry.file.displayPath} onKeyDown={e => keyDown(e, row, index)} onClick={() => open(entry)} onDoubleClick={() => entry.kind !== 'directory' && editorStore.keep(entry.file.fileId, projectId)} onContextMenu={e => { e.preventDefault(); showMenu(entry.entryId, e.currentTarget, { x: e.clientX, y: e.clientY }); }}>
        {entry.kind === 'directory' ? expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : <span className="tree-arrow-space" />}{entry.kind === 'directory' ? expanded ? <FolderOpen size={15} /> : <Folder size={15} /> : <FileKindIcon projectId={projectId} path={entry.name} />}{edit?.kind === 'rename' && edit.entry?.entryId === entry.entryId ? <form className="tree-inline-rename" onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} onSubmit={event => { event.preventDefault(); void commitEdit(); }} onKeyDown={event => { event.stopPropagation(); if (!event.nativeEvent.isComposing && event.key === 'Escape' && !busy) { event.preventDefault(); setEdit(null); focusRow(index); } }}><input aria-label={`重命名 ${entry.name}`} autoFocus disabled={busy} value={edit.name} onFocus={event => event.currentTarget.setSelectionRange(0, entry.kind === 'file' && entry.name.lastIndexOf('.') > 0 ? entry.name.lastIndexOf('.') : entry.name.length)} onChange={event => setEdit({ ...edit, name: event.target.value })} title="Enter 确认，Esc 取消" /></form> : <span className="file-tree-name">{entry.name}</span>}{gitStatus[entry.file.fileId] && <span className="tree-git-status" aria-label={`Git 状态 ${gitStatus[entry.file.fileId]}`}>{gitStatus[entry.file.fileId]}</span>}{entry.kind === 'symlink' && <span title="符号链接">↗</span>}{loading.has(entry.entryId) && <span aria-label="加载中">…</span>}
        <button className="tree-more" tabIndex={-1} aria-label={`${entry.name} 操作`} onClick={e => { e.stopPropagation(); if (menu === entry.entryId) setMenu(null); else showMenu(entry.entryId, e.currentTarget); }}><MoreHorizontal size={14} /></button>
      </div>; })}</div>
      {loading.has('') && !rows.length && <Loading variant="tree" label="正在读取目录…" />}{!loading.has('') && !state.errors.has('') && state.pages.has('') && !rows.length && <div className="editor-empty"><p>目录中没有可见文件。</p><button onClick={() => setEdit({ kind: 'file', parent: null, name: '' })}><FilePlus size={14} />新建文件</button></div>}
      {[...state.errors].map(([id, message]) => <div className="editor-error" key={id}>{id ? '子目录' : '项目目录'}：{message}<button onClick={() => void load(id || null)}>重试</button></div>)}
      {[...state.pages].filter(([id, page]) => page.nextCursor && (!id || state.expanded.has(id))).map(([id]) => <button className="tree-more-page" key={id} onClick={() => void load(id || null, true)} disabled={loading.has(id)}>加载{rows.find(r => r.entry.entryId === id)?.entry.name ?? '根目录'}更多文件</button>)}
    </div>}
    {menu && (() => { const row = rows.find(r => r.entry.entryId === menu); if (!row) return null; const e = row.entry, parent = e.kind === 'directory' ? e.entryId : row.parent; return <div ref={menuElement} className="tree-context-menu" style={menuPoint} role="menu" aria-label={`${e.name} 操作`} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setMenu(null); focusRow(rows.indexOf(row)); } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')], index = items.indexOf(document.activeElement as HTMLButtonElement); const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; items[next]?.focus(); } }}><strong>{e.file.displayPath}</strong><button role="menuitem" onClick={() => { setEdit({ kind: 'file', parent, name: '' }); setMenu(null); }}><FilePlus size={16} />新建文件</button><button role="menuitem" onClick={() => { setEdit({ kind: 'directory', parent, name: '' }); setMenu(null); }}><FolderPlus size={16} />新建目录</button><hr />{e.kind === 'file' && <button role="menuitem" onClick={() => { open(e, true); setMenu(null); }}><Pencil size={16} />编辑文件</button>}<button role="menuitem" onClick={() => { setEdit({ kind: 'rename', parent: row.parent, entry: e, name: e.name }); setMenu(null); }}><TextCursorInput size={16} />重命名</button><button role="menuitem" onClick={() => { void navigator.clipboard.writeText(e.file.displayPath).catch(error => setError(errorMessage(error))); setMenu(null); }}><Copy size={16} />复制相对路径</button><button role="menuitem" onClick={() => { void call('file_reveal', { fileId: e.file.fileId }, projectId).catch(error => setError(errorMessage(error))); setMenu(null); }}><ExternalLink size={16} />{revealLabel}</button><hr /><button role="menuitem" className="danger-text" disabled={busy || !!trash} onClick={() => void prepareTrash(row)}><Trash2 size={16} />{trashLabel}…</button></div>; })()}
    {trash && <div className="editor-confirm" role="alertdialog" aria-modal="true" aria-label={trashLabel} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!busy) setTrash(null); } }}><p style={{ overflowWrap: 'anywhere', maxHeight: '25vh', overflow: 'auto' }}>将“{trash.entry.file.displayPath}”{trashLabel}？</p><button autoFocus onClick={() => setTrash(null)} disabled={busy}>取消</button><button onClick={() => void remove()} disabled={busy}>{trashLabel}</button></div>}
  </section>;
}
