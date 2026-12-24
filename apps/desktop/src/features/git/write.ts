import { useCallback, useSyncExternalStore } from 'react';
import { errorMessage, start, type TaskHandle } from '../../bridge';
import type { GitSnapshot, GitStatusFile, MutationResult } from './types';

type WriteError = { message: string; code: string };
export type GitWrite = { token: symbol; pending: boolean; operation: string; startedAt?: number; message?: string; base?: GitSnapshot; applied?: ReadonlySet<string>; task: TaskHandle<unknown> | null; progress: string; cancelRequested: boolean; error?: WriteError; failedOperation?: string; notice?: string; stale?: boolean; draftCleared?: boolean };

// Project only completed file writes into the sidebar while Git reads status.
// A projection never supplies a repository token for a commit or a later write.
export function visibleFiles(snapshot: GitSnapshot, write: GitWrite | null): GitStatusFile[] {
  if (!write?.applied || write.base?.repoToken !== snapshot.repoToken) return snapshot.files;
  const { applied, operation } = write;
  return snapshot.files.flatMap<GitStatusFile>(item => {
    if (!applied.has(item.file.fileId)) return [item];
    const { index, worktree, kind } = item;
    if (operation === 'discard') return ['.', '?'].includes(index) ? [] : [{ ...item, worktree: '.' }];
    if (operation === 'stage') {
      if (index === 'A' && worktree === 'D') return [];
      const next = kind === 'untracked' ? 'A' : worktree === 'D' ? 'D' : ['A', 'R'].includes(index) ? index : 'M';
      return [{ ...item, kind: next === 'R' ? 'rename' : 'ordinary', index: next, worktree: '.' }];
    }
    if (operation === 'unstage') {
      if (index === 'A' && worktree === 'D') return [];
      if (index === 'A' || index === 'R') return [{ file: item.file, index: '?', worktree: '?', kind: 'untracked' }];
      return [{ ...item, index: '.', worktree: index === 'D' || worktree === 'D' ? 'D' : 'M' }];
    }
    return [item];
  });
}
export const writes = new Map<string, GitWrite>();
const writeListeners = new Set<() => void>();
export const writeError = (error: unknown): WriteError => ({ message: errorMessage(error), code: typeof error === 'object' && error && 'code' in error ? String(error.code) : '' });
export function publishWrite(projectId: string, value: GitWrite | null) { if (value) writes.set(projectId, value); else writes.delete(projectId); writeListeners.forEach(listener => listener()); }
export function patchWrite(projectId: string, token: symbol, changes: Partial<GitWrite>) {
  const current = writes.get(projectId);
  if (current?.token !== token || Object.entries(changes).every(([key, value]) => current[key as keyof GitWrite] === value)) return;
  publishWrite(projectId, { ...current, ...changes });
}
export function releaseWrite(projectId: string, token: symbol) { const current = writes.get(projectId); if (current?.token === token && !current.pending) publishWrite(projectId, null); }
function subscribe(listener: () => void) {
  writeListeners.add(listener);
  return () => { writeListeners.delete(listener); };
}
export function useGitWrite(projectId: string) {
  return useSyncExternalStore(subscribe, useCallback(() => writes.get(projectId) ?? null, [projectId]));
}
export function useGitWriteLocked(projectId: string) {
  return useSyncExternalStore(subscribe, useCallback(() => writes.has(projectId), [projectId]));
}

export function stopWrite(projectId: string) {
  const current = writes.get(projectId); if (!current?.pending || !current.task || current.cancelRequested) return;
  patchWrite(projectId, current.token, { cancelRequested: true });
  void current.task.cancel().catch(error => { if (writes.get(projectId)?.pending) patchWrite(projectId, current.token, { cancelRequested: false, error: writeError(error) }); });
}

// Keep progress short and stable even when Git streams URLs, individual
// ref updates or arbitrary server output into stderr.
export function fetchProgress(phase: string) {
  const percent = phase.match(/\b(\d{1,3})%/)?.[1];
  const label = (text: string) => percent ? `${text} ${percent}%` : text + '…';
  if (phase === '正在连接远端…' || phase === '正在刷新 Git 状态…') return phase;
  if (/Enumerating objects|Counting objects|枚举对象|对象计数/i.test(phase)) return label('正在检查远端对象');
  if (/Compressing objects|压缩对象|对象压缩/i.test(phase)) return label('远端正在压缩对象');
  if (/Receiving objects|Unpacking objects|接收对象|解包对象|展开对象/i.test(phase)) return label('正在接收对象');
  if (/Resolving deltas|处理 delta|解析差异/i.test(phase)) return label('正在整理对象');
  if (/Checking connectivity|检查连通性/i.test(phase)) return label('正在校验对象');
  if (/ -> |^From |^来自 /.test(phase)) return '正在更新远端引用…';
}

// The sidebar and the review surface can be mounted independently. Serialize
// writes per project and expose the same progress and cancellation to both.
export function beginWrite(projectId: string, base: GitSnapshot, operation: string, message?: string) {
  if (writes.has(projectId)) throw new Error('请等待当前 Git 操作完成后再试。');
  const token = Symbol();
  const labels: Record<string, string> = {
    stage: '正在暂存…', unstage: '正在取消暂存…', discard: '正在放弃未暂存更改…',
    switch: '正在切换分支…', createBranch: '正在创建分支…', commit: '正在提交…',
    fetch: '正在检查获取目标…', pull: '正在拉取最新提交（仅快进）…', push: '正在推送…',
  };
  const progress = labels[operation] ?? '等待 Git…';
  const startedAt = performance.now();
  publishWrite(projectId, { token, pending: true, operation, message, base, task: null, progress, startedAt, cancelRequested: false });
  const execute = async <T,>(taskMethod: string, taskParams: Record<string, unknown>) => {
    if (writes.get(projectId)?.cancelRequested) throw { code: 'CANCELLED', message: '操作已取消' };
    patchWrite(projectId, token, { task: null });
    const ids = taskParams.fileIds as string[] | undefined;
    if (ids && (operation === 'stage' || operation === 'unstage')) {
      const byId = new Map(base.files.map(f => [f.file.fileId, f.fileToken]));
      const tokens = ids.map(id => byId.get(id));
      if (tokens.every(Boolean)) taskParams = { ...taskParams, expectedFileTokens: tokens };
    }
    const handle = await start<T>(taskMethod, taskParams, event => {
      if (ids && event.payload.type === 'data' && event.payload.kind === 'filesApplied' && Array.isArray(event.payload.data)) {
        const failed = new Set(event.payload.data);
        patchWrite(projectId, token, { applied: new Set(ids.filter((_, i) => !failed.has(i))), progress: '正在刷新 Git 状态…' });
      }
      if (event.payload.type === 'progress' && event.payload.phase) {
        const phase = operation === 'fetch' ? fetchProgress(event.payload.phase) : event.payload.phase;
        if (phase) patchWrite(projectId, token, { progress: phase });
      }
    }, projectId);
    patchWrite(projectId, token, { task: handle });
    if (writes.get(projectId)?.cancelRequested) void handle.cancel().catch(() => {});
    return handle.result;
  };
  return { token, execute, startedAt };
}

export async function stageDiff(projectId: string, base: GitSnapshot, fileId: string, operation: 'stage' | 'unstage', diskOnly: boolean) {
  const { token, execute } = beginWrite(projectId, base, operation);
  try {
    const result = await execute<MutationResult>('git_mutate', {
      operation, repoId: base.repoId, expectedRepoToken: base.repoToken, fileIds: [fileId], allowDirtyDisk: diskOnly,
    });
    return result.snapshot;
  } finally {
    if (writes.get(projectId)?.token === token) publishWrite(projectId, null);
  }
}
