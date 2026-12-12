import { useCallback, useSyncExternalStore } from 'react';
import { errorMessage, start, type TaskHandle } from '../../bridge';
import type { GitSnapshot, MutationResult } from './types';

type WriteError = { message: string; code: string };
export type GitWrite = { token: symbol; pending: boolean; operation: string; message?: string; base?: GitSnapshot; task: TaskHandle<unknown> | null; progress: string; cancelRequested: boolean; error?: WriteError; failedOperation?: string; notice?: string; stale?: boolean; draftCleared?: boolean };
export const writes = new Map<string, GitWrite>();
const writeListeners = new Set<() => void>();
export const writeError = (error: unknown): WriteError => ({ message: errorMessage(error), code: typeof error === 'object' && error && 'code' in error ? String(error.code) : '' });
export function publishWrite(projectId: string, value: GitWrite | null) { if (value) writes.set(projectId, value); else writes.delete(projectId); writeListeners.forEach(listener => listener()); }
export function patchWrite(projectId: string, token: symbol, changes: Partial<GitWrite>) { const current = writes.get(projectId); if (current?.token === token) publishWrite(projectId, { ...current, ...changes }); }
export function releaseWrite(projectId: string, token: symbol) { const current = writes.get(projectId); if (current?.token === token && !current.pending) publishWrite(projectId, null); }
export function useGitWrite(projectId: string) {
  return useSyncExternalStore(useCallback(listener => { writeListeners.add(listener); return () => { writeListeners.delete(listener); }; }, []), useCallback(() => writes.get(projectId) ?? null, [projectId]));
}

export function stopWrite(projectId: string) {
  const current = writes.get(projectId); if (!current?.pending || !current.task || current.cancelRequested) return;
  patchWrite(projectId, current.token, { cancelRequested: true });
  void current.task.cancel().catch(error => { if (writes.get(projectId)?.pending) patchWrite(projectId, current.token, { cancelRequested: false, error: writeError(error) }); });
}

// The sidebar and the review surface can be mounted independently. Serialize
// writes per project and expose the same progress and cancellation to both.
export function beginWrite(projectId: string, base: GitSnapshot, operation: string, message?: string) {
  if (writes.has(projectId)) throw new Error('请等待当前 Git 操作完成后再试。');
  const token = Symbol();
  publishWrite(projectId, { token, pending: true, operation, message, base, task: null, progress: '等待 Git…', cancelRequested: false });
  const execute = async <T,>(taskMethod: string, taskParams: Record<string, unknown>) => {
    if (writes.get(projectId)?.cancelRequested) throw { code: 'CANCELLED', message: '操作已取消' };
    patchWrite(projectId, token, { task: null });
    const handle = await start<T>(taskMethod, taskParams, event => {
      if (event.payload.type === 'progress') patchWrite(projectId, token, { progress: event.payload.phase ?? 'Git 正在处理…' });
    }, projectId);
    patchWrite(projectId, token, { task: handle });
    if (writes.get(projectId)?.cancelRequested) void handle.cancel().catch(() => {});
    return handle.result;
  };
  return { token, execute };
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
