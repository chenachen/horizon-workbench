import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { errorMessage, type DirectoryEntry, type DirectoryPage } from '../../../../../packages/editor/src/types';
import { FileKindIcon } from './FileKindIcon';
import { FolderKindIcon } from './FolderKindIcon';
import { findEntry, pickerReader, projectPath, resolveFolders, visibleEntry } from './directoryNavigation';

type Props = {
  projectId: string;
  projectEpoch: number;
  fileId: string;
  path: string;
  showHidden: boolean | 'auto';
  index: number;
  trigger: HTMLButtonElement;
  onClose: () => void;
  onOpen: (fileId: string) => void;
};
type Branch = { page?: DirectoryPage; busy?: boolean; error?: string };
type Row = { parent: string; level: number; entry?: DirectoryEntry; message?: string; retry?: boolean };

// This popup owns expansion and keyboard focus. It only shares directory data
// with the sidebar, so browsing here never selects or expands a sidebar row.
export function BreadcrumbPicker({ projectId, projectEpoch, fileId, path, showHidden, index, trigger, onClose, onOpen }: Props) {
  const parts = useMemo(() => projectPath(path), [path]);
  const depth = Math.min(index + 1, parts.length - 1);
  const read = useMemo(() => pickerReader(projectId, projectEpoch), [projectId, projectEpoch]);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const [root, setRoot] = useState('');
  const [branches, setBranches] = useState(new Map<string, Branch>());
  const [cursor, setCursor] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [height, setHeight] = useState(26);
  const [attempt, setAttempt] = useState(0);
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const node = panel.current!;
    const anchor = trigger.getBoundingClientRect();
    node.style.left = Math.max(8, Math.min(anchor.left, innerWidth - node.offsetWidth - 8)) + 'px';
    node.style.top = (anchor.bottom + 5) + 'px';
    node.style.maxHeight = Math.min(390, innerHeight - anchor.bottom - 13) + 'px';
    setHeight(Math.max(26, Math.ceil(parseFloat(getComputedStyle(node).fontSize) * 1.5) + 6));
    node.focus({ preventScroll: true });
    const dismiss = () => close.current();
    const outside = (event: Event) => {
      if (!node.contains(event.target as Node) && !trigger.contains(event.target as Node)) dismiss();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    const bar = trigger.closest('.editor-breadcrumb');
    bar?.addEventListener('scroll', dismiss);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      bar?.removeEventListener('scroll', dismiss);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [trigger]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const start = async () => {
      const folders = await resolveFolders(read, parts.slice(0, depth), signal);
      if (signal.aborted) return;
      if (!folders) throw new Error('目录已变化，请重新打开。');
      const parent = folders.at(-1) ?? '';
      const match = await findEntry(read, parent || null, item => depth === parts.length - 1
        ? item.file.fileId === fileId : item.name === parts[depth], signal);
      if (!match || signal.aborted) return;
      setRoot(parent);
      setBranches(new Map([[parent, { page: match.page }]]));
      const items = match.page.entries.filter(item => visibleEntry(item.name, showHidden));
      setCursor(Math.max(0, items.findIndex(item => item === match.entry)));
    };
    void start().catch(error => {
      if (!signal.aborted) setBranches(new Map([['', { error: errorMessage(error) }]]));
    });
    return () => controller.abort();
  }, [read, depth, parts, fileId, showHidden, attempt]);

  const rows = useMemo(() => {
    const result: Row[] = [];
    const walk = (parent: string, level: number) => {
      const branch = branches.get(parent);
      const first = result.length;
      for (const entry of branch?.page?.entries ?? []) {
        if (!visibleEntry(entry.name, showHidden)) continue;
        result.push({ parent, level, entry });
        if (entry.kind === 'directory' && branches.has(entry.entryId)) walk(entry.entryId, level + 1);
      }
      const retry = !!branch?.error || !!branch?.page?.nextCursor;
      const message = !branch || branch.busy ? '正在读取目录…' : branch.error ? branch.error + ' · 重试'
        : retry ? '加载更多…' : first === result.length ? '目录中没有可见文件' : '';
      if (message) result.push({ parent, level, message, retry: retry && !branch?.busy });
    };
    walk(root, 1);
    return result;
  }, [branches, root, showHidden]);
  const current = Math.min(cursor, rows.length - 1);
  useLayoutEffect(() => {
    const node = panel.current!;
    const top = current * height;
    if (top < node.scrollTop || top + height > node.scrollTop + node.clientHeight - 8) {
      node.scrollTop = top - (node.clientHeight - height) / 2;
    }
    setScroll(node.scrollTop);
  }, [current, height, rows]);

  const load = async (parent: string, page?: DirectoryPage) => {
    const request: Branch = { busy: true, page };
    setBranches(old => new Map(old).set(parent, request));
    const commit = (next: Branch) => setBranches(old => old.get(parent) === request ? new Map(old).set(parent, next) : old);
    try { commit({ page: await read(parent || null, page) }); }
    catch (error) { commit({ page, error: errorMessage(error) }); }
  };
  const choose = (i: number) => {
    setCursor(i);
    const { entry, parent, retry } = rows[i];
    if (!entry) {
      if (!retry) return;
      const page = branches.get(parent)?.page;
      if (parent === root && !page) { setBranches(new Map()); setAttempt(n => n + 1); }
      else void load(parent, page);
    } else if (entry.kind !== 'directory') {
      onClose();
      onOpen(entry.file.fileId);
    } else if (branches.has(entry.entryId)) {
      setBranches(old => { const next = new Map(old); next.delete(entry.entryId); return next; });
    } else void load(entry.entryId);
  };
  const keys = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const { entry, parent } = rows[current];
    const folder = entry?.kind === 'directory';
    const expanded = folder && branches.has(entry.entryId);
    switch (event.key) {
      case 'Escape': case 'Tab': onClose(); trigger.focus({ preventScroll: true }); break;
      case 'Home': setCursor(0); break;
      case 'End': setCursor(rows.length - 1); break;
      case 'ArrowUp': setCursor(Math.max(0, current - 1)); break;
      case 'ArrowDown': setCursor(Math.min(rows.length - 1, current + 1)); break;
      case 'ArrowRight':
        if (expanded) setCursor(current + 1);
        else if (folder) choose(current);
        break;
      case 'ArrowLeft':
        if (expanded) choose(current);
        else if (parent !== root) setCursor(rows.findIndex(item => item.entry?.entryId === parent));
        break;
      case 'Enter': case ' ': choose(current); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  // Leave a few extra rows beyond each edge of the 390px viewport.
  const start = Math.max(0, Math.floor(scroll / height) - 4);
  return createPortal(<div ref={panel} className="action-menu breadcrumb-picker" tabIndex={-1} role="tree"
    aria-label={`${parts[depth - 1] ?? '项目根目录'} 下的文件`}
    aria-activedescendant={current >= start && current < start + 24 ? `${id}-${current}` : undefined}
    onKeyDown={keys} onScroll={event => setScroll(event.currentTarget.scrollTop)}>
    <div style={{ position: 'relative', height: rows.length * height }}>
      {rows.slice(start, start + 24).map(({ entry, level, message, retry }, offset) => {
        const i = start + offset;
        const folder = entry?.kind === 'directory', expanded = folder && branches.has(entry.entryId);
        return <div key={i} id={`${id}-${i}`} role="treeitem" aria-level={level} aria-selected={current === i}
          aria-current={entry?.file.fileId === fileId ? 'page' : undefined} aria-expanded={folder ? expanded : undefined}
          aria-disabled={!entry && !retry || undefined} title={entry?.file.displayPath ?? message}
          style={{ top: i * height, height, paddingLeft: 6 + (level - 1) * 14 }} onClick={() => choose(i)}>
          {folder ? expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : <i className="tree-arrow-space" />}
          {folder ? <FolderKindIcon name={entry.name} expanded={expanded} />
            : entry && <FileKindIcon projectId={projectId} path={entry.name} />}
          <bdi>{entry?.name ?? message}</bdi>
        </div>;
      })}
    </div>
  </div>, document.body);
}
