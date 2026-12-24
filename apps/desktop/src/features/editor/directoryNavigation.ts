import { call } from '../../bridge';
import type { DirectoryEntry, DirectoryPage } from '../../../../../packages/editor/src/types';

export type SearchDirectory = { directoryId: string; displayPath: string };

export function absoluteProjectPath(root: string, relative: string) {
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(root)) {
    return root.replaceAll('/', '\\').replace(/\\+$/, '') + '\\' + relative.replaceAll('/', '\\');
  }
  return root.replace(/\/+$/, '') + '/' + relative;
}

const defaultExcludes = new Set(['.git', '.svn', '.hg', '.jj', '.DS_Store', 'Thumbs.db']);
export function visibleEntry(name: string, showHidden: boolean | 'auto') {
  if (showHidden === true) return true;
  return !defaultExcludes.has(name) && (showHidden === 'auto' || !name.startsWith('.'));
}

const PAGE_SIZE = 200;
export const CACHE_LIMIT = 10_000;

export async function readDirectory(projectId: string, directoryId: string | null, old: DirectoryPage | undefined, more: boolean, selected: string | null, pageSize = PAGE_SIZE) {
  const read = (limit: number, cursor?: string | null) =>
    call<DirectoryPage>('directory_list', { directoryId, limit, ...(cursor ? { cursor } : {}) }, projectId);
  if (more && old?.nextCursor) {
    try {
      const next = await read(pageSize, old.nextCursor);
      return { page: { ...next, entries: [...old.entries, ...next.entries] }, appended: true };
    } catch (error) {
      if ((error as { code?: string }).code !== 'STALE_CURSOR') throw error;
      // The directory changed between pages. Rebuild the whole requested prefix.
    }
  }
  const target = Math.max(PAGE_SIZE, Math.ceil((old?.entries.length ?? 0) / PAGE_SIZE) * PAGE_SIZE + (more ? pageSize : 0));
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

// A display path can also belong to a stand-alone, explicitly authorized file.
// Only descend from the project root, using IDs returned by directory_list.
export function projectPath(path: string) {
  const parts = path.split(/[\\/]/);
  return /^[a-z]:/i.test(path) || parts.some(p => !p || p === '.' || p === '..') ? [] : parts;
}

// Passing a previous page asks for a longer prefix. Both consumers can await
// the same in-flight read, even if the explorer is still restoring a project.
export type DirectoryReader = (id: string | null, previous?: DirectoryPage) => Promise<DirectoryPage>;
const readers = new Map<string, { epoch: number; read: DirectoryReader }>();

export function shareDirectoryReader(projectId: string, epoch: number, read: DirectoryReader) {
  readers.set(projectId, { epoch, read });
  return () => { if (readers.get(projectId)?.read === read) readers.delete(projectId); };
}

export function pickerReader(projectId: string, epoch: number): DirectoryReader {
  // Search and Git replace the file sidebar. In that case keep the pages
  // local to this popup, without mounting or switching the sidebar.
  return async (id, previous) => {
    const shared = readers.get(projectId);
    if (shared?.epoch === epoch) return shared.read(id, previous);
    if (previous && previous.entries.length >= CACHE_LIMIT) throw new Error('目录过大，请使用快速打开查找文件。');
    return (await readDirectory(projectId, id, previous, !!previous, null, 1000)).page;
  };
}

export async function findEntry(read: DirectoryReader, parent: string | null, matches: (entry: DirectoryEntry) => boolean, signal: AbortSignal) {
  let page: DirectoryPage | undefined;
  while (!signal.aborted) {
    const next = await read(parent, page);
    if (signal.aborted) return;
    const match = next.entries.find(matches);
    if (match || !next.nextCursor || next.nextCursor === page?.nextCursor || !next.entries.length) {
      return { entry: match, page: next };
    }
    page = next;
  }
}

export async function resolveFolders(read: DirectoryReader, names: string[], signal: AbortSignal) {
  const ids: string[] = [];
  for (const name of names) {
    const match = await findEntry(read, ids.at(-1) ?? null, item => item.kind === 'directory' && item.name === name, signal);
    if (!match?.entry) return;
    ids.push(match.entry.entryId);
  }
  return ids;
}
