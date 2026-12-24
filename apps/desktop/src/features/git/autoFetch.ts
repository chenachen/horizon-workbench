import { useEffect, useSyncExternalStore, type RefObject } from 'react';
import { start } from '../../bridge';
import type { GitSnapshot } from './types';
import { writes } from './write';

const period = 180_000;
type Check = {
  lastSuccess?: number;
  next: number;
  failures: number;
  refresh?: boolean;
};
// Survive sidebar remounts without retaining project snapshots, diff data or timers.
const checks = new Map<string, Check>();
const listeners = new Set<() => void>();
let revision = 0;
let active: { key: string; project: string; cancel: () => void } | undefined;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const version = () => revision;
function notify() {
  revision++;
  listeners.forEach(listener => listener());
}
function keyOf(snapshot: GitSnapshot | null) {
  return snapshot?.head.state === 'branch' && snapshot.head.name && snapshot.upstream
    ? JSON.stringify([snapshot.repoId, snapshot.head.name, snapshot.upstream.name]) : undefined;
}
function save(key: string, check: Check) {
  checks.delete(key);
  checks.set(key, check);
  if (checks.size > 64) checks.delete(checks.keys().next().value!);
}
function success(key: string, changed = false) {
  const now = Date.now();
  save(key, { lastSuccess: now, next: now + period, failures: 0, refresh: changed });
}
export function manualFetchCompleted(params: Record<string, unknown>, snapshot: GitSnapshot) {
  const key = keyOf(snapshot);
  if (!key || !snapshot.upstream || (params.operation !== 'fetch' && params.operation !== 'pull')) return;
  const target = params.upstream ?? (params.branch ? params.remote + '/' + params.branch : undefined);
  if (target ? target !== snapshot.upstream.name : !snapshot.upstream.name.startsWith(params.remote + '/')) return;
  success(key);
  notify();
}
export function interruptAutoFetch(project: string) {
  if (active?.project === project) active.cancel();
}

async function checkRemote(key: string, project: string, params: { repoId: string; sourceRef: string; upstream: string }) {
  // A manual sync can arrive before the native task has acknowledged start.
  let interrupted = false;
  const task = { key, project, cancel: () => { interrupted = true; } };
  active = task;
  notify();
  let timeout: number | undefined;
  const previous = checks.get(key);
  try {
    const handle = await start<{ changed: boolean }>('git_auto_fetch', params, undefined, project);
    task.cancel = () => { void handle.cancel().catch(() => {}); };
    if (interrupted) task.cancel();
    else timeout = window.setTimeout(task.cancel, 120_000);
    const result = await handle.result;
    if (previous === checks.get(key)) success(key, result.changed);
  } catch (error) {
    if (previous !== checks.get(key)) return;
    const code = (error as { code?: string })?.code;
    const failures = (previous?.failures ?? 0) + 1;
    const pause = code === 'GIT_AUTH_REQUIRED' || code === 'GIT_TARGET_REQUIRED';
    const delay = code === 'RESOURCE_BUSY'
      ? Math.min(30_000, 2_000 * failures)
      : Math.min(30 * 60_000, period * 2 ** (failures - 1));
    save(key, { lastSuccess: previous?.lastSuccess, failures, next: pause ? Infinity : Date.now() + delay });
  } finally {
    window.clearTimeout(timeout);
    active = undefined;
    notify();
  }
}

export function useAutoFetch(project: string, enabled: boolean, snapshot: GitSnapshot | null,
  current: RefObject<GitSnapshot | null>, refreshing: RefObject<boolean>, refresh: (quiet: boolean) => Promise<void>) {
  const tick = useSyncExternalStore(subscribe, version);
  const key = keyOf(snapshot);
  useEffect(() => {
    if (!enabled || !key) return;
    let timer: number | undefined;
    const pause = () => window.clearTimeout(timer);
    const schedule = () => {
      pause();
      const base = current.current;
      if (!base?.upstream || !base.head.name || keyOf(base) !== key ||
          document.visibilityState !== 'visible' || !document.hasFocus() || active || writes.has(project)) return;
      const check = checks.get(key);
      if (check?.next === Infinity) return;
      const delay = (check?.next ?? 0) - Date.now();
      if (!check?.refresh && delay > 0) {
        timer = window.setTimeout(schedule, Math.min(delay, period));
      } else if (refreshing.current) {
        timer = window.setTimeout(schedule, 500);
      } else if (check?.refresh) {
        // The snapshot token includes branch.ab. Publish fresh counts and the
        // matching token together, only when the tracking ref actually moved.
        check.refresh = false;
        void refresh(true);
        timer = window.setTimeout(schedule, Math.max(0, delay));
      } else {
        void checkRemote(key, project, { repoId: base.repoId, sourceRef: base.head.name, upstream: base.upstream.name });
      }
    };
    schedule();
    window.addEventListener('focus', schedule);
    window.addEventListener('blur', pause);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      pause();
      window.removeEventListener('focus', schedule);
      window.removeEventListener('blur', pause);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [project, enabled, key, current, refreshing, refresh, tick]);
  const checking = !!key && active?.key === key;
  const check = key ? checks.get(key) : undefined;
  const last = check?.lastSuccess ? '最近检查成功于 ' + new Date(check.lastSuccess).toLocaleTimeString() : '';
  const hint = checking ? '正在后台检查远端更新…' : !enabled ? '' : check?.next === Infinity
    ? '自动获取已暂停，请手动获取并确认凭据或上游。' : check?.failures ? '上次自动获取未完成，稍后重试。' : '';
  return { checking, title: [hint, last].filter(Boolean).join('\n') };
}
