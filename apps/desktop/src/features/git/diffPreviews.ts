import { useEffect, useRef, useSyncExternalStore } from 'react';
import { start } from '../../bridge';
import { reviewKey } from './reviewTabs';
import type { DiffBase, GitDiff, GitSnapshot, GitStatusFile } from './types';

type Preview = Pick<GitDiff, 'patch' | 'added' | 'removed' | 'nextCursor' | 'binary' | 'truncated'>;
type Entry = { projectId: string; version: string; preview: Preview };
type Batch = { items: { fileId: string; fileToken: string; patch: string }[] };
type Side = Exclude<DiffBase, 'commitToParent'>;

// Only text pages live here. In particular, the cache cannot supply a diff ID,
// an actionable repository version or an AI context.
const pages = new Map<string, Entry>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(fn => fn());
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const MAX_ENTRIES = 48;
const MAX_CHARS = 2 * 1024 * 1024;
let chars = 0;

function remove(key: string) {
  chars -= pages.get(key)?.preview.patch?.length ?? 0;
  pages.delete(key);
}
export function forgetPreview(key: string) {
  remove(key);
  notify();
}
export function clearPreviews(projectId: string) {
  for (const [key, entry] of pages) if (entry.projectId === projectId) remove(key);
  notify();
}
export function rememberPreview(projectId: string, key: string, version: string, value: Preview) {
  const { patch, added, removed, nextCursor, binary, truncated } = value;
  if (!patch || binary || patch.length > MAX_CHARS) return;
  remove(key);
  chars += patch.length;
  pages.set(key, { projectId, version, preview: { patch, added, removed, nextCursor, binary, truncated } });
  while (pages.size > MAX_ENTRIES || chars > MAX_CHARS) remove(pages.keys().next().value!);
  notify();
}
export function useDiffPreview(key: string, version: string, show: boolean) {
  return useSyncExternalStore(subscribe, () => {
    const entry = show ? pages.get(key) : undefined;
    return entry && entry.version === version ? entry.preview : undefined;
  });
}

export function previewToken(item?: GitStatusFile) {
  return item && !item.originalPath && (item.kind === 'ordinary' || item.kind === 'untracked')
    ? item.fileToken : undefined;
}

// Batch the visible change list. Hovering a file outside the first batch
// prioritizes it without starting one process for every passing pointer.
export function usePreloadDiffs(projectId: string, snapshot: GitSnapshot | null, active: boolean,
  disk: GitStatusFile[], index: GitStatusFile[]) {
  const hover = useRef<(file: GitStatusFile, side: Side) => void>(() => {});
  useEffect(() => {
    if (!active || !snapshot || snapshot.truncated) return;
    let disposed = false;
    let cancel: (() => Promise<unknown>) | undefined;
    let pointerTimer: number | undefined;
    let priority: [GitStatusFile, Side] | undefined;
    const backlog: [GitStatusFile[], Side][] = [[disk, 'indexToWorktree'], [index, 'headToIndex']];
    let running = false;
    const pump = async () => {
      if (disposed || running || document.visibilityState !== 'visible') return;
      while (priority || backlog.length) {
        const [files, base] = priority ? [[priority[0]], priority[1]] as const : backlog.shift()!;
        priority = undefined;
        const wanted = new Map<string, { key: string; token: string }>();
        for (const item of files.slice(0, 16)) {
          const token = previewToken(item);
          if (!token || item.file.projectId !== projectId) continue;
          const key = reviewKey(projectId, snapshot.repoId, { file: item.file, base });
          if (pages.get(key)?.version !== token) wanted.set(item.file.fileId, { key, token });
        }
        if (!wanted.size) continue;
        running = true;
        try {
          const handle = await start<Batch>('git_diff_previews', {
            repoId: snapshot.repoId, base, fileIds: [...wanted.keys()],
          }, undefined, projectId);
          if (disposed) { void handle.cancel().catch(() => {}); return; }
          cancel = () => handle.cancel();
          const { items } = await handle.result;
          if (disposed) return;
          for (const item of items) {
            const match = wanted.get(item.fileId);
            if (match && match.token === item.fileToken && pages.get(match.key)?.version !== match.token) {
              rememberPreview(projectId, match.key, match.token, { patch: item.patch, nextCursor: null, binary: false, truncated: false });
            }
          }
        } catch { /* Opening a file always has an independent, verified read. */ }
        finally { running = false; cancel = undefined; }
        if (disposed) return;
      }
    };
    // Start small lists on the next turn, as soon as the rows are available.
    const idle = window.setTimeout(() => void pump(), disk.length + index.length <= 16 ? 0 : 120);
    hover.current = (item, side) => {
      clearTimeout(pointerTimer);
      pointerTimer = window.setTimeout(() => { priority = [item, side]; void pump(); }, 85);
    };
    return () => {
      disposed = true;
      clearTimeout(idle);
      clearTimeout(pointerTimer);
      hover.current = () => {};
      void cancel?.().catch(() => {});
    };
  }, [projectId, snapshot, active, disk, index]);
  return hover;
}
