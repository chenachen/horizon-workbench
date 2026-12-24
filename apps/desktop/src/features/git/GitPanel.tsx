import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, Check, ChevronDown, CloudUpload, Download, GitBranch, GitCommitHorizontal, History, List, ListTree, Plus, RefreshCw, Undo2, X } from 'lucide-react';
import { call, errorMessage, start, subscribe, type TaskHandle } from '../../bridge';
import { ActionMenu } from '../../components/ActionMenu';
import { platform } from '../../platform';
import { usePluginEnabled } from '../plugins/service';
import { useSettings } from '../settings/AppearanceProvider';
import { FileKindIcon } from '../editor/FileKindIcon';
import { DirtyStageDialog, dirtyFiles } from './DirtyStageDialog';
import { beginWrite, patchWrite, publishWrite, releaseWrite, stopWrite, useGitWrite, visibleFiles, writeError, writes, type GitWrite } from './write';
import { ChangeTree, changePath } from './ChangeTree';
import { BranchPicker } from './BranchPicker';
import { ConflictViewer } from './ConflictViewer';
import { DiffViewer } from './DiffViewer';
import { usePreloadDiffs } from './diffPreviews';
import { interruptAutoFetch, manualFetchCompleted, useAutoFetch } from './autoFetch';
import { GitModal } from './Modal';
import type { DiffSelection, DiscardPlan, GitBranches, GitCommit, GitFile, GitSnapshot, GitStatusFile, MutationResult } from './types';
import { resolveRemoteTarget } from './remoteTarget';
import './git.css';

export type GitPanelProps = { projectId: string; sidebarVisible?: boolean; reviewVisible?: boolean; activeDiff?: DiffSelection; sharedSnapshot?: GitSnapshot; onOpenFile?: (file: GitFile) => void; onError?: (error: unknown) => void; onOpenDiff?: (review: { pinned?: boolean; projectId: string; selection: DiffSelection; snapshot: GitSnapshot; onRefreshSnapshot?: (snapshot: GitSnapshot) => void }) => void; onSnapshot?: (value: { projectId: string; snapshot: GitSnapshot }) => void; conflictTargetId?: string; conflictVisible?: boolean; onConflictVisibilityChange?: (projectId: string, visible: boolean) => void };
type Page = { items: GitCommit[]; nextCursor: string | null; shallow: boolean };
type DiscardScope = 'file' | 'all' | { directory: string };
type DiscardReview = { scope: DiscardScope; files: DiscardPlan['files']; repoToken: string } &
  ({ expectedFileTokens: string[] } | { planId: string; digest: string });
type Compare = { commit?: GitCommit; source: string | null; target: string; items: { file: GitFile; status: string; originalPath?: string }[]; truncated: boolean };
const staged = (f: GitStatusFile) => f.index !== '.' && f.index !== ' ' && f.index !== '?' && f.kind !== 'unmerged';
const unstaged = (f: GitStatusFile) => f.worktree !== '.' && f.worktree !== ' ' && f.kind !== 'unmerged';
const FILE_VIEW = 'horizon.git.changeView';
const DRAFT = 'horizon.git.commitDraft.';
const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
function persistDraft(projectId: string, commitDraft: string) {
  clearTimeout(draftTimers.get(projectId));
  draftTimers.set(projectId, setTimeout(() => { draftTimers.delete(projectId); void call('session_update', { commitDraft }, projectId).catch(() => {}); }, 600));
}
function clearCommittedDraft(projectId: string, message: string | undefined) {
  if (message === undefined || sessionStorage.getItem(DRAFT + projectId) !== message) return false;
  sessionStorage.setItem(DRAFT + projectId, '');
  persistDraft(projectId, '');
  return true;
}
function settleWrite(projectId: string, token: symbol, outcome: Pick<GitWrite, 'error' | 'failedOperation' | 'notice' | 'stale'>) {
  const current = writes.get(projectId); if (current?.token !== token) return;
  const draftCleared = current.draftCleared || (!outcome.error && current.operation === 'commit' && clearCommittedDraft(projectId, current.message));
  // A hidden terminal record needs no file list, result snapshot or live handle.
  publishWrite(projectId, { token, pending: false, operation: current.operation, message: current.message, task: null, progress: '', cancelRequested: false, draftCleared, ...outcome });
}
const recoveryText: Record<string, string> = { GIT_AUTH_REQUIRED: '请检查系统 Git 凭据助手、SSH 密钥与远端权限，再重试。', GIT_NON_FAST_FORWARD: '远端与本地历史分歧。请获取远端并比较分支，再在外部 Git 处理；不会强制推送。', GIT_LOCKED: '其他 Git 操作可能正在运行。结束该操作后刷新；不会自动删除锁。', OUTCOME_UNKNOWN: '请先刷新并核对 HEAD、暂存区和远端，再决定是否重试。', GIT_NOT_FOUND: '请在设置中配置可用的 Git 路径。', NOT_FOUND: '可单独添加真正的仓库根目录；不会自动初始化仓库。', STALE_VERSION: '仓库已变化。刷新后重新核对范围，再执行操作。' };
const errorSummary: Record<string, string> = { GIT_AUTH_REQUIRED: '远端身份验证未通过。', GIT_NON_FAST_FORWARD: '远端包含本地尚未合并的提交。', GIT_LOCKED: 'Git 仓库被其他操作锁定。', GIT_COMMAND_FAILED: 'Git 命令未完成，请展开查看原因。', OUTCOME_UNKNOWN: '任务已停止，操作结果需要核对。', GIT_NOT_FOUND: '未找到可用的 Git。' };
const operationInProgress = '请先完成当前 Git 操作，再切换分支或拉取。';
function ErrorContent({ error, operation }: { error: { message: string; code: string }; operation: string }) {
  if (['switch', 'pull', 'createBranch'].includes(operation) && ['GIT_COMMAND_FAILED', 'GIT_CONFLICT'].includes(error.code)) {
    const action = operation === 'pull' ? '拉取' : operation === 'switch' ? '切换分支' : '创建分支';
    return <div className="git-error-details"><strong>{action}未完成</strong><pre>{error.message}</pre></div>;
  }
  const summary = errorSummary[error.code] ?? error.message;
  return <><strong>{summary}</strong>{recoveryText[error.code] && error.code !== 'NOT_FOUND' ? <p>{recoveryText[error.code]}</p> : null}{summary !== error.message ? <details className="git-error-details"><summary>查看 Git 详情</summary><pre>{error.message}</pre></details> : null}</>;
}

function successNotice(params: Record<string, unknown>, before: GitSnapshot, result: MutationResult, startedAt: number) {
  const { head, upstream } = result.snapshot;
  const target = params.upstream ?? `${params.remote}/${params.branch ?? params.targetRef}`;
  switch (params.operation) {
    case 'switch': return `已切换到 ${head.name}${params.trackRemote && upstream ? '，跟踪 ' + upstream.name : ''}。`;
    case 'createBranch': return `已创建${params.switchAfter ? '并切换到' : ''}分支 ${params.name}。`;
    case 'pull': return before.head.oid === head.oid
      ? `已检查 ${target}，无需拉取。`
      : `${head.name ?? 'HEAD'} 已快进到 ${head.oid?.slice(0, 8)}。`;
    case 'fetch': {
      const all = !params.upstream && !params.branch;
      const tracked = all ? upstream?.name.startsWith(params.remote + '/') : upstream?.name === target;
      const elapsed = (performance.now() - startedAt) / 1000;
      const duration = elapsed < 0.1 ? '不到 0.1 秒' : ` ${elapsed.toFixed(1)} 秒`;
      const behind = tracked && upstream?.behind ? `当前分支落后 ${upstream.behind} 个提交。` : '';
      return `已获取 ${all ? params.remote + ' 的所有分支' : target}，用时${duration}。${behind}`;
    }
    case 'push': return `已推送到 ${target}。`;
    default: return result.commitOid ? `已提交 ${result.commitOid.slice(0, 9)}，尚未推送。` : '操作已完成。';
  }
}

function FetchElapsed({ startedAt }: { startedAt: number }) {
  const elapsed = () => Math.floor((performance.now() - startedAt) / 1000);
  const [seconds, setSeconds] = useState(elapsed);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(elapsed()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  return <time aria-hidden="true" dateTime={`PT${seconds}S`}>{seconds} 秒</time>;
}

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return <span className={`git-refresh-icon${spinning ? ' is-spinning' : ''}`} aria-hidden="true"><RefreshCw size={14} /></span>;
}

export function GitPanel({ projectId, sidebarVisible = true, reviewVisible = false, activeDiff, sharedSnapshot, onOpenFile, onOpenDiff, onSnapshot, conflictTargetId, conflictVisible, onConflictVisibilityChange }: GitPanelProps) {
  const enabled = usePluginEnabled('horizon.git', projectId);
  const [snapshot, setSnapshot] = useState<GitSnapshot | null>(null), [stale, setStaleState] = useState(false), [loading, setLoading] = useState(false);
  const staleRef = useRef(false);
  const setStale = useCallback((value: boolean) => { staleRef.current = value; setStaleState(value); }, []);
  const [error, setError] = useState<{ message: string; code: string } | null>(null), [notice, setNotice] = useState(''), [failedOperation, setFailedOperation] = useState('');
  const { settings } = useSettings(projectId);
  const autoRefresh = settings?.effective['git.autoRefresh'] !== false;
  const autoFetch = settings?.effective['git.autoFetch'] === true;
  const [treeView, setTreeView] = useState(() => {
    try { return localStorage.getItem(FILE_VIEW) !== 'list'; } catch { return true; }
  });
  const switchView = () => {
    setTreeView(!treeView);
    try { localStorage.setItem(FILE_VIEW, treeView ? 'list' : 'tree'); } catch { /* Storage can be unavailable in private sessions. */ }
  };
  const viewLabel = treeView ? '以列表显示更改' : '以树形显示更改';
  const [filePages, setFilePages] = useState({ index: 0, disk: 0 });
  const [tab, setTab] = useState<'changes' | 'history' | 'branches'>('changes'), [draft, setDraft] = useState(() => sessionStorage.getItem(DRAFT + projectId) ?? '');
  const visible = sidebarVisible || reviewVisible;
  const includeBranches = useRef(false);
  includeBranches.current = sidebarVisible && tab === 'branches';
  const refreshedBranches = useRef<{ snapshot: GitSnapshot; list: GitBranches } | null>(null);
  const [readTask, setReadTask] = useState<TaskHandle<GitSnapshot> | null>(null);
  const write = useGitWrite(projectId), task = write?.pending ? write.task : null, busy = !!write?.pending, progress = write?.progress ?? '', cancelRequested = write?.cancelRequested ?? false;
  const [selection, setSelection] = useState<DiffSelection | null>(null), [conflictFile, setConflictFile] = useState<GitFile | null>(null), [dirtyStage, setDirtyStage] = useState<GitStatusFile[] | null>(null);
  const [plan, setPlan] = useState<DiscardReview | null>(null);
  const [preparingDiscard, setPreparingDiscard] = useState(false);
  const [commitAction, setCommitAction] = useState<'commit' | 'push'>('commit');
  const pushAfterCommit = commitAction === 'push' && snapshot?.head.state === 'branch';
  const [commitTrigger, setCommitTrigger] = useState<HTMLButtonElement | null>(null);
  const commitMenuId = useId();
  const closeCommitMenu = (restoreFocus: boolean) => {
    setCommitTrigger(null);
    if (restoreFocus) commitTrigger?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!sidebarVisible || busy || !snapshot || tab === 'history') setCommitTrigger(null);
  }, [sidebarVisible, busy, snapshot, tab]);
  const [historySelection, setHistorySelection] = useState('');
  const [history, setHistory] = useState<Page | null>(null), [branches, setBranches] = useState<GitBranches | null>(null), [compare, setCompare] = useState<Compare | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false), [branchesLoading, setBranchesLoading] = useState(false), [compareLoading, setCompareLoading] = useState(false);
  const [remote, setRemote] = useState(''), [remoteBranch, setRemoteBranch] = useState(''), [newBranch, setNewBranch] = useState(''), [startPoint, setStartPoint] = useState('HEAD'), [switchAfter, setSwitchAfter] = useState(true);
  const [editTarget, setEditTarget] = useState(false);
  const [findingRemote, setFindingRemote] = useState(false);
  const remoteRequest = useRef(0);
  const [compareSource, setCompareSource] = useState('HEAD'), [compareTarget, setCompareTarget] = useState('');
  const conflictListener = useRef(onConflictVisibilityChange); conflictListener.current = onConflictVisibilityChange;
  useEffect(() => { conflictListener.current?.(projectId, !!conflictFile); return () => { conflictListener.current?.(projectId, false); }; }, [projectId, conflictFile?.fileId]);
  // A new conflict selection publishes its visibility before the parent can update this prop.
  useEffect(() => {
    if (conflictVisible === false) setConflictFile(null);
  }, [projectId, conflictVisible]);
  const snapshotRef = useRef<GitSnapshot | null>(null);
  const snapshotListener = useRef(onSnapshot); snapshotListener.current = onSnapshot;
  const refreshing = useRef(false);
  const resetIdlePoll = useRef<((reading?: boolean) => void) | null>(null);
  const generation = useRef(0), statusRequest = useRef(0), branchRequest = useRef(0), busyRef = useRef(false), currentProject = useRef(projectId);
  const mounted = useRef(false), enabledRef = useRef(enabled);
  const historyRequest = useRef(0), compareRequest = useRef(0);
  const historyHead = useRef<string | null>(null), historyPending = useRef<string | null>(null);
  currentProject.current = projectId;
  enabledRef.current = enabled;
  busyRef.current = busy;
  const consumedWrite = useRef<symbol | null>(null);
  const branchEdits = useRef({ remote: false, target: false, compareTarget: false });
  const fail = useCallback((e: unknown) => { setError({ message: errorMessage(e), code: typeof e === 'object' && e && 'code' in e ? String(e.code) : '' }); }, []);
  const acceptSnapshot = useCallback((value: GitSnapshot) => {
    snapshotListener.current?.({ projectId, snapshot: value });
    if (currentProject.current !== projectId || !enabledRef.current) return;
    statusRequest.current++;
    snapshotRef.current = value;
    staleRef.current = false;
    refreshing.current = false;
    if (mounted.current) {
      setSnapshot(value);
      setStale(false);
      setReadTask(null);
      setLoading(false);
    }
  }, [projectId, setStale]);
  const refresh = useCallback(async (quiet = false) => {
    if (!enabled || writes.get(projectId)?.pending) return;
    const version = generation.current, request = ++statusRequest.current;
    const params = includeBranches.current ? { refresh: true, includeBranches: true } : { refresh: true };
    refreshing.current = true;
    if (!quiet) {
      resetIdlePoll.current?.(true);
      setLoading(true);
    }
    try {
      let response: GitSnapshot & { branches?: GitBranches };
      if (quiet) response = await call('git_status', params, projectId);
      else {
        const handle = await start<typeof response>('git_status', params, undefined, projectId);
        if (version === generation.current) setReadTask(handle);
        response = await handle.result;
      }
      if (version !== generation.current || request !== statusRequest.current) return;
      const { branches: list, ...value } = response;
      refreshedBranches.current = list ? { snapshot: value, list } : null;
      snapshotRef.current = value;
      setSnapshot(value);
      setStale(false);
      if (!quiet) setError(null);
      snapshotListener.current?.({ projectId, snapshot: value });
    }
    catch (e) { if (version === generation.current && request === statusRequest.current) { setStale(true); if (!quiet) fail(e); } }
    finally { if (version === generation.current && request === statusRequest.current) { refreshing.current = false; setReadTask(null); setLoading(false); } }
  }, [projectId, enabled, fail, setStale]);
  useEffect(() => {
    mounted.current = true;
    generation.current++;
    branchRequest.current++;
    remoteRequest.current++;
    setFindingRemote(false);
    historyRequest.current++;
    compareRequest.current++;
    historyHead.current = null;
    historyPending.current = null;
    branchEdits.current = { remote: false, target: false, compareTarget: false };
    setEditTarget(false);
    setNewBranch('');
    setStartPoint('HEAD');
    setTab(tab => tab === 'branches' ? 'changes' : tab);
    setCompareSource('HEAD');
    setCompareTarget('');
    consumedWrite.current = null;
    const pending = writes.get(projectId);
    const base = pending?.pending ? pending.base ?? null : sharedSnapshot ?? null;
    snapshotRef.current = base;
    setSnapshot(base);
    setReadTask(null);
    setLoading(false);
    setHistoryLoading(false);
    setBranchesLoading(false);
    setCompareLoading(false);
    refreshing.current = false;
    setHistory(null);
    setBranches(null);
    setCompare(null);
    setSelection(null);
    setConflictFile(null);
    setPlan(null);
    setPreparingDiscard(false);
    setDirtyStage(null);
    setCommitTrigger(null);
    setCommitAction('commit');
    setDraft(sessionStorage.getItem(DRAFT + projectId) ?? '');
    setError(null);
    setNotice('');
    setFailedOperation('');
    setRemote('');
    setRemoteBranch('');
    if (base && pending?.pending) snapshotListener.current?.({ projectId, snapshot: base });
    refreshedBranches.current = null;
    return () => { mounted.current = false; generation.current++; statusRequest.current++; };
  }, [projectId, enabled]);
  useEffect(() => {
    const current = snapshotRef.current;
    if (sharedSnapshot && current?.repoId === sharedSnapshot.repoId && current.repoToken !== sharedSnapshot.repoToken) acceptSnapshot(sharedSnapshot);
  }, [projectId, sharedSnapshot, snapshot?.repoToken, acceptSnapshot]);
  useEffect(() => {
    if (!enabled || !write || writes.get(projectId)?.token !== write.token) return;
    if (write.pending) { if (write.error) setError(write.error); return; }
    if (consumedWrite.current === write.token) return; consumedWrite.current = write.token;
    const version = generation.current;
    setError(write.error ?? null); setNotice(write.notice ?? ''); setFailedOperation(write.failedOperation ?? ''); setStale(write.stale ?? false);
    if (write.draftCleared) setDraft(value => value === write.message ? '' : value);
    if (write.error) setLoading(true);
    void refresh(!!write.error).finally(() => { if (version === generation.current && currentProject.current === projectId) releaseWrite(projectId, write.token); });
  }, [projectId, enabled, write, refresh]);
  useEffect(() => { let alive = true; void call<{ commitDraft?: string }>('session_get', {}, projectId).then(session => { if (alive && sessionStorage.getItem(DRAFT + projectId) === null) { const value = session.commitDraft ?? ''; setDraft(value); sessionStorage.setItem(DRAFT + projectId, value); } }).catch(() => {}); return () => { alive = false; }; }, [projectId]);
  useEffect(() => {
    if (!enabled || !visible) return;
    const onReveal = () => {
      if (document.visibilityState === 'visible' && !writes.has(projectId) && !refreshing.current) void refresh(!!snapshotRef.current);
    };
    onReveal();
    document.addEventListener('visibilitychange', onReveal);
    return () => document.removeEventListener('visibilitychange', onReveal);
  }, [enabled, visible, projectId, refresh]);
  useEffect(() => {
    if (!enabled || !visible || !autoRefresh) return;
    // Native file events exclude .git, and some projects have no watcher yet.
    // Keep a bounded fallback for external index, HEAD and branch changes.
    const initialDelay = 6_000, maxDelay = 60_000, settle = 400;
    let delay = initialDelay, alive = true;
    let timer: number | undefined, firstChange: number | undefined;
    let lastReveal = -Infinity, lastFileRead = -Infinity;
    const schedule = (ms: number) => {
      clearTimeout(timer);
      timer = undefined;
      if (alive && document.visibilityState === 'visible') timer = window.setTimeout(poll, ms);
    };
    const poll = async () => {
      timer = undefined;
      if (!alive || document.visibilityState !== 'visible') return;
      if (busyRef.current || refreshing.current) {
        schedule(firstChange === undefined ? initialDelay : settle);
        return;
      }
      const fallback = firstChange === undefined;
      if (!fallback) lastFileRead = performance.now();
      firstChange = undefined;
      const before = snapshotRef.current?.repoToken;
      await refresh(true);
      // A notification during the scan already scheduled a follow-up.
      if (!alive || timer !== undefined) return;
      const unchanged = before === snapshotRef.current?.repoToken;
      delay = fallback && (unchanged || staleRef.current)
        ? Math.min(delay * 2, maxDelay) : initialDelay;
      schedule(delay);
    };
    const reset = (reading = false) => {
      // A fresh read covers notifications already waiting on the debounce timer.
      if (reading) firstChange = undefined;
      delay = initialDelay;
      if (firstChange === undefined) schedule(delay);
    };
    const filesChanged = () => {
      if (!alive || document.visibilityState !== 'visible') return;
      const now = performance.now();
      firstChange ??= now;
      // Bound reads during build bursts, but flush at least once in six seconds.
      const deadline = firstChange + initialDelay;
      if (now >= deadline) return;
      schedule(Math.max(lastFileRead + 1_500 - now, Math.min(settle, deadline - now)));
    };
    const onVisibility = () => {
      lastReveal = performance.now();
      reset(true);
    };
    const onFocus = () => {
      if (document.visibilityState !== 'visible' || performance.now() - lastReveal < settle) return;
      if (busyRef.current || refreshing.current) return;
      reset(true);
      void refresh(true);
    };
    resetIdlePoll.current = reset;
    reset();
    const files = subscribe(['horizon.files.v1'], filesChanged, projectId).catch(() => undefined);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      clearTimeout(timer);
      resetIdlePoll.current = null;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      void files.then(subscription => subscription?.close()).catch(() => {});
    };
  }, [enabled, visible, autoRefresh, projectId, refresh]);
  useEffect(() => { resetIdlePoll.current?.(); }, [loading, busy, snapshot?.repoToken, tab]);
  const background = useAutoFetch(projectId,
    enabled && autoFetch && sidebarVisible && !write && !loading && !stale && !snapshot?.operation,
    snapshot, snapshotRef, refreshing, refresh);
  const writeDraft = (value: string) => { setDraft(value); sessionStorage.setItem(DRAFT + projectId, value); persistDraft(projectId, value); };
  const openDiff = (selection: DiffSelection, pinned = false) => {
    compareRequest.current++;
    setCompareLoading(false);
    setConflictFile(null);
    if (tab === 'branches') setTab('changes');
    const current = snapshotRef.current;
    if (onOpenDiff && current) onOpenDiff({ projectId, selection, pinned, snapshot: current, onRefreshSnapshot: onSnapshot ? snapshot => onSnapshot({ projectId, snapshot }) : acceptSnapshot });
    else setSelection(selection);
  };
  const run = async (params: Record<string, unknown>, method = 'git_mutate', pushCommitted = false): Promise<boolean> => {
    const base = snapshotRef.current;
    if (!base || writes.has(projectId) || busyRef.current || staleRef.current || !enabled) return false;
    if (['switch', 'pull'].includes(String(params.operation)) || (params.operation === 'createBranch' && params.switchAfter)) {
      const dirty = dirtyFiles(projectId); if (dirty.length) { fail(new Error(`请先保存或关闭 ${dirty.length} 个未保存文件，再切换分支或拉取。`)); return false; }
      if (base.operation) { fail(new Error(operationInProgress)); return false; }
    }
    const version = generation.current;
    const currentView = () => version === generation.current && currentProject.current === projectId;
    if (pushCommitted || ['switch', 'createBranch', 'pull', 'push', 'fetch'].includes(String(params.operation))) {
      interruptAutoFetch(projectId);
    }
    busyRef.current = true; ++statusRequest.current; ++branchRequest.current; refreshing.current = false; setReadTask(null); setLoading(false); setBranchesLoading(false);
    const { token, execute, startedAt } = beginWrite(projectId, base, String(params.operation ?? method), params.operation === 'commit' ? String(params.message) : undefined);
    setError(null); setFailedOperation(''); setNotice('');
    try {
      let result = await execute<MutationResult>(method, { repoId: base.repoId, expectedRepoToken: base.repoToken, ...params });
      const failures = result.perFile?.filter(f => f.state === 'failed');
      const firstFailure = failures?.length && base.files.find(item => item.file.fileId === failures[0].fileId)?.file.displayPath;
      const error = failures?.length ? writeError(new Error(params.operation === 'discard'
        ? `${failures.length} 个文件未能放弃更改。请核对刷新后的列表。\n${firstFailure ? `「${firstFailure}」` : ''}${failures[0].error?.message ?? ''}`
        : failures.map(f => f.error?.message ?? '部分文件操作失败').join('；'))) : undefined;
      let notice = error ? '' : successNotice(params, base, result, startedAt);
      if (!error) manualFetchCompleted(params, result.snapshot);
      let chooseRemote = false;
      if (!error && pushCommitted && result.commitOid) {
        const committedOid = result.commitOid;
        const committed = result.snapshot;
        const draftCleared = clearCommittedDraft(projectId, String(params.message));
        patchWrite(projectId, token, { operation: 'push', base: committed, draftCleared, progress: '正在确认推送目标…' });
        snapshotListener.current?.({ projectId, snapshot: committed });
        if (currentView()) {
          snapshotRef.current = committed;
          setSnapshot(committed);
          if (draftCleared) setDraft(value => value === params.message ? '' : value);
        }
        const available = committed.upstream ? null : await execute<GitBranches>('git_branches', { repoId: committed.repoId, refsOnly: true });
        if (available?.repoToken && available.repoToken !== committed.repoToken) throw { code: 'STALE_VERSION', message: '提交已保存，仓库随后发生变化。请刷新并确认推送目标。' };
        const target = available && resolveRemoteTarget(committed, available.remotes);
        if (!available || target) {
          patchWrite(projectId, token, { progress: '正在推送提交…' });
          const destination = target ? { remote: target.remote, sourceRef: committed.head.name, targetRef: target.branch, setUpstream: true } : { upstream: committed.upstream?.name, sourceRef: committed.head.name };
          result = await execute<MutationResult>('git_mutate', { repoId: committed.repoId, expectedRepoToken: committed.repoToken, operation: 'push', ...destination });
          notice = `已提交并推送 ${committedOid.slice(0, 9)}。`;
        } else {
          chooseRemote = true;
          if (currentView()) refreshedBranches.current = { snapshot: committed, list: available };
          notice = '提交已保存在本地，请选择远端与目标分支继续推送。';
        }
      }
      if (currentView()) consumedWrite.current = token;
      settleWrite(projectId, token, { error, notice, stale: false });
      snapshotListener.current?.({ projectId, snapshot: result.snapshot });
      if (!currentView() || writes.get(projectId)?.token !== token) return false;
      snapshotRef.current = result.snapshot; setSnapshot(result.snapshot); setStale(false); ++branchRequest.current;
      if (writes.get(projectId)?.draftCleared) setDraft(value => value === params.message ? '' : value);
      if (error) setError(error); else setNotice(notice);
      if (chooseRemote) selectTab('branches');
      if (params.operation === 'switch' || params.operation === 'createBranch' && params.switchAfter) {
        setBranches(null);
        selectTab('changes');
      }
      releaseWrite(projectId, token); busyRef.current = false; return !error;
    } catch (error) {
      const operation = writes.get(projectId)?.operation ?? String(params.operation ?? method);
      if (currentView()) consumedWrite.current = token;
      settleWrite(projectId, token, { error: writeError(error), failedOperation: operation, stale: true });
      if (!currentView() || writes.get(projectId)?.token !== token) return false;
      const chooseTarget = writeError(error).code === 'GIT_TARGET_REQUIRED';
      setFailedOperation(chooseTarget ? '' : operation); fail(error); setStale(true);
      if (chooseTarget && operation !== 'fetch') selectTab('branches');
      await refresh(true);
      if (currentView()) { releaseWrite(projectId, token); busyRef.current = false; } return false;
    }
  };
  const stageFiles = async (files: GitStatusFile[], diskOnly = false) => {
    if (!files.length) return false;
    const fileIds = files.map(item => item.file.fileId);
    if (!diskOnly) {
      const dirty = new Set(dirtyFiles(projectId).map(buffer => buffer.fileId));
      if (dirty.size && fileIds.some(id => dirty.has(id))) {
        setDirtyStage(files);
        return false;
      }
    }
    return run({ operation: 'stage', fileIds, allowDirtyDisk: diskOnly });
  };
  const stageFile = (file: GitStatusFile, diskOnly = false) => stageFiles([file], diskOnly);
  const discardBlocked = (files: GitFile[]) => {
    const dirty = new Set(dirtyFiles(projectId).map(buffer => buffer.fileId));
    const first = files.find(file => dirty.has(file.fileId));
    if (!first) return false;
    fail(new Error(`「${first.displayPath}」有未保存内容。请先保存或关闭该文件，再放弃磁盘更改。`));
    onOpenFile?.(first);
    return true;
  };
  const discard = async (items: GitStatusFile[], scope: DiscardScope = 'file') => {
    if (!snapshot || !items.length || preparingDiscard || busyRef.current || staleRef.current || snapshot.truncated) return;
    const files = items.map(item => item.file);
    if (discardBlocked(files)) return;
    setError(null);
    setNotice('');
    const tokens = items.map(item => item.fileToken);
    if (tokens.every((token): token is string => !!token)) {
      setPlan({
        scope, repoToken: snapshot.repoToken, expectedFileTokens: tokens,
        files: items.map(({ file, kind }) => ({ file, fileId: file.fileId, operation: kind === 'untracked' ? 'trash' : 'restore' })),
      });
      return;
    }
    // Older sidecars provide only a repository token and a cached discard plan.
    const version = generation.current;
    const current = () => generation.current === version && currentProject.current === projectId;
    const ids = new Set(files.map(file => file.fileId));
    setPreparingDiscard(true);
    try {
      const result = await call<DiscardPlan>('git_discard_plan', { repoId: snapshot.repoId, fileIds: [...ids], source: 'index' }, projectId);
      if (!current() || busyRef.current) return;
      const matches = result.files.length === ids.size && result.files.every(item => ids.delete(item.fileId));
      if (!matches || result.repoToken !== snapshot.repoToken || result.repoToken !== snapshotRef.current?.repoToken) {
        fail(new Error('仓库或文件清单已变化，请刷新后重新确认。'));
        void refresh(true);
        return;
      }
      setPlan({ ...result, scope });
    } catch (e) {
      if (current()) fail(e);
    } finally {
      if (current()) setPreparingDiscard(false);
    }
  };
  const planExpired = useMemo(() => {
    if (!plan || !snapshot || stale || snapshot.truncated) return true;
    if (!('expectedFileTokens' in plan)) return plan.repoToken !== snapshot.repoToken;
    const current = new Map(snapshot.files.map(f => [f.file.fileId, f.fileToken]));
    return plan.files.some(({ fileId }, i) => current.get(fileId) !== plan.expectedFileTokens[i]);
  }, [plan, snapshot, stale]);
  const trashCount = useMemo(() => plan?.files.filter(file => file.operation === 'trash').length ?? 0, [plan]);
  const confirmDiscard = () => {
    if (!plan || planExpired || busyRef.current) return;
    setPlan(null);
    if (discardBlocked(plan.files.map(item => item.file))) return;
    const selection = 'expectedFileTokens' in plan
      ? { fileIds: plan.files.map(item => item.fileId), expectedFileTokens: plan.expectedFileTokens }
      : { planId: plan.planId, planDigest: plan.digest, expectedRepoToken: plan.repoToken };
    void run({ operation: 'discard', ...selection });
  };
  const loadHistory = async (more = false) => {
    const base = snapshotRef.current;
    if (!base) return;
    const head = `${base.repoId}:${base.head.oid ?? ''}`;
    const append = more && historyHead.current === head;
    const version = generation.current, request = ++historyRequest.current;
    historyPending.current = head;
    setHistoryLoading(true);
    try {
      const page = await call<Page>('git_history', { repoId: base.repoId, limit: 30, cursor: append ? history?.nextCursor : undefined }, projectId);
      const current = snapshotRef.current;
      if (version !== generation.current || request !== historyRequest.current || !current || `${current.repoId}:${current.head.oid ?? ''}` !== head) return;
      historyHead.current = head;
      setHistory(old => append && old ? { ...page, items: [...old.items, ...page.items] } : page);
    } catch (error) {
      if (version === generation.current && request === historyRequest.current) fail(error);
    } finally {
      if (version === generation.current && request === historyRequest.current) {
        historyPending.current = null;
        setHistoryLoading(false);
      }
    }
  };
  const loadBranches = async () => {
    const base = snapshotRef.current; if (!base) return;
    const version = generation.current, request = ++branchRequest.current; setBranchesLoading(true);
    try {
      const combined = refreshedBranches.current;
      refreshedBranches.current = null;
      const result = combined?.snapshot === base ? combined.list : await call<GitBranches>('git_branches', { repoId: base.repoId, refsOnly: true }, projectId);
      if (version !== generation.current || request !== branchRequest.current || snapshotRef.current?.repoToken !== base.repoToken) return;
      if (result.repoToken && result.repoToken !== base.repoToken) { setStale(true); fail({ code: 'STALE_VERSION', message: '仓库已变化，请刷新后重新核对分支与同步目标。' }); return; }
      setBranches(result);
      const head = result.items.find(b => b.current);
      if (!result.repoToken && head && (head.name !== base.head.name || head.oid !== base.head.oid)) {
        setStale(true);
        await refresh(true);
        return;
      }
      const target = error?.code === 'GIT_TARGET_REQUIRED' ? null : resolveRemoteTarget(base, result.remotes);
      if (!branchEdits.current.remote) setRemote(target?.remote ?? '');
      if (!branchEdits.current.target) setRemoteBranch(target?.branch ?? (!base.upstream ? base.head.name : undefined) ?? '');
      if (!branchEdits.current.compareTarget) setCompareTarget(base.upstream?.name ?? '');
    } catch (e) {
      if (version === generation.current && request === branchRequest.current) {
        setBranches(null);
        fail(e);
      }
    }
    finally { if (version === generation.current && request === branchRequest.current) setBranchesLoading(false); }
  };
  useEffect(() => {
    if (!enabled || !sidebarVisible || !snapshot || busy || tab !== 'history') return;
    const head = `${snapshot.repoId}:${snapshot.head.oid ?? ''}`;
    if (historyHead.current !== head && historyPending.current !== head) void loadHistory();
  }, [tab, enabled, sidebarVisible, snapshot?.repoId, snapshot?.head.oid, history, busy]);
  useEffect(() => {
    branchEdits.current = { remote: false, target: false, compareTarget: false };
    setEditTarget(false);
    setRemote('');
    setRemoteBranch('');
  }, [snapshot?.head.name, snapshot?.upstream?.name, tab]);
  useEffect(() => {
    if (enabled && sidebarVisible && snapshot && !busy && tab === 'branches') void loadBranches();
    return () => { branchRequest.current++; };
  }, [tab, enabled, sidebarVisible, snapshot, busy]);
  const showCompare = async (target: string, source?: string, commit?: GitCommit) => {
    const base = snapshotRef.current;
    if (!base) return;
    const version = generation.current, request = ++compareRequest.current;
    const currentView = () => version === generation.current && request === compareRequest.current;
    setCompareLoading(true);
    try {
      const result = await call<Compare>('git_compare', { repoId: base.repoId, target, source }, projectId);
      if (!currentView()) return;
      if (commit && result.items[0]) {
        setHistorySelection(commit.oid);
        const item = result.items[0];
        openDiff({ file: item.file, base: 'commitToParent', commitOid: result.target, parentOid: result.source ?? undefined, originalPath: item.originalPath, commit, commitFiles: result.items });
      } else {
        setTab('changes');
        setCompare({ ...result, commit });
      }
    } catch (error) { if (currentView()) fail(error); }
    finally { if (currentView()) setCompareLoading(false); }
  };
  const selectTab = (value: typeof tab) => {
    compareRequest.current++;
    setCompareLoading(false);
    setTab(value);
  };
  const runRemote = async (operation: 'fetch' | 'pull' | 'push') => {
    const base = snapshotRef.current;
    if (!base || busyRef.current || staleRef.current) return false;
    if (base.upstream) {
      return run({ operation, sourceRef: base.head.name, upstream: base.upstream.name, ...(operation === 'pull' ? { strategy: 'ffOnly' } : {}) });
    }
    // Without an upstream, only publishing has an implicit target. In
    // particular, auto-fetch must never sweep an arbitrary remote.
    if (operation !== 'push') return false;
    const version = generation.current, request = ++remoteRequest.current;
    const currentView = () => generation.current === version && request === remoteRequest.current && currentProject.current === projectId;
    setFindingRemote(true);
    try {
      const available = await call<GitBranches>('git_branches', { repoId: base.repoId, refsOnly: true }, projectId);
      if (!currentView() || snapshotRef.current?.repoToken !== base.repoToken) return false;
      if (available.repoToken && available.repoToken !== base.repoToken) {
        await refresh();
        if (currentView()) setNotice('仓库状态已更新，请确认后重试。');
        return false;
      }
      const target = resolveRemoteTarget(base, available.remotes);
      if (!target) {
        refreshedBranches.current = { snapshot: snapshotRef.current, list: available };
        selectTab('branches');
        return false;
      }
      return run({ operation, remote: target.remote, sourceRef: base.head.name, targetRef: target.branch, setUpstream: true });
    } catch (error) { if (currentView()) fail(error); return false; }
    finally { if (currentView()) setFindingRemote(false); }
  };
  const commit = async () => {
    if (!snapshot || !draft.trim()) return;
    await run({ operation: 'commit', message: draft, stagedFileIds: stagedFiles.map(file => file.file.fileId) }, 'git_mutate', pushAfterCommit);
  };
  const shown = useMemo(() => snapshot ? visibleFiles(snapshot, write) : [], [snapshot, write?.applied]);
  const [conflicts, stagedFiles, unstagedFiles] = useMemo(() => {
    const files = shown.filter(file => file.kind !== 'ignored');
    return [files.filter(file => file.kind === 'unmerged'), files.filter(staged), files.filter(unstaged)];
  }, [shown]);
  const previewHover = usePreloadDiffs(projectId, snapshot,
    enabled && sidebarVisible && tab === 'changes' && !busy && !stale && !loading && !plan,
    unstagedFiles, stagedFiles);
  const group = (title: string, items: GitStatusFile[], index: boolean) => {
    const key = index ? 'index' : 'disk';
    const page = Math.min(filePages[key], Math.max(0, Math.ceil(items.length / 100) - 1));
    const toggleStage = (files: GitStatusFile[]) => index
      ? void run({ operation: 'unstage', fileIds: files.map(item => item.file.fileId) })
      : void stageFiles(files);
    const renderGroupActions = (path: string | null, getFiles: () => GitStatusFile[]) => {
      const disabled = busy || stale || preparingDiscard || snapshot?.truncated;
      const action = index ? '取消暂存' : '暂存';
      const stageLabel = path === null ? `全部${action}` : `${action}目录 ${path}`;
      const discardLabel = path === null ? '放弃全部未暂存更改' : `放弃目录 ${path} 的未暂存更改`;
      return <span className="git-group-actions">
        {!index && <button className="git-group-action git-discard-action" aria-label={discardLabel}
          title={discardLabel} disabled={disabled} aria-busy={path === null && preparingDiscard}
          onClick={() => void discard(getFiles(), path === null ? 'all' : { directory: path })}>
          {path === null && preparingDiscard ? <RefreshIcon spinning /> : <Undo2 size={14} />}
        </button>}
        <button className="git-group-action" disabled={disabled} onClick={() => toggleStage(getFiles())}
          aria-label={stageLabel} title={stageLabel}>{index ? '−' : <Plus size={14} />}</button>
      </span>;
    };
    const base = index ? 'headToIndex' : 'indexToWorktree';
    const active = activeDiff ?? selection;
    const renderFile = (file: GitStatusFile) => {
      const { name, parts } = changePath(file.file.displayPath);
      return <div className="git-file-row" key={`${key}-${file.file.fileId}`}
        onMouseEnter={() => previewHover.current(file, base)}>
        <button className="git-file-name" disabled={write?.applied?.has(file.file.fileId)}
          aria-current={active?.base === base && active.file.fileId === file.file.fileId || undefined} title={file.originalPath ? `${file.originalPath} → ${file.file.displayPath}` : file.file.displayPath} onClick={event => openDiff({ file: file.file, base, originalPath: file.originalPath }, event.detail >= 2)}>
          <FileKindIcon path={file.file.displayPath} projectId={projectId} />
          <span className="git-file-label"><span>{name}</span>{!treeView && parts.length > 0 && <small className="git-path-tail"><bdi>{parts.join('/')}</bdi></small>}</span>
          <span className="git-status-code">{file.kind === 'untracked' ? '?' : index ? file.index : file.worktree}</span>
        </button>
        <button disabled={busy || stale || snapshot?.truncated} title={`${index ? '取消暂存' : '暂存磁盘内容'} ${file.file.displayPath}`} aria-label={`${index ? '取消暂存' : '暂存'} ${file.file.displayPath}`} onClick={() => index ? void run({ operation: 'unstage', fileIds: [file.file.fileId] }) : void stageFile(file)}>{index ? '−' : '+'}</button>
        {!index ? <button className="git-danger-text" disabled={busy || stale || preparingDiscard || snapshot?.truncated} title={`放弃 ${file.file.displayPath} 的未暂存更改`} aria-label={`放弃 ${file.file.displayPath} 的未暂存更改`} onClick={() => void discard([file])}><Undo2 size={14} /></button> : null}
      </div>;
    };
    return <section className="git-file-group" key={key}>
      <h3 title={index ? 'HEAD → 暂存区' : '暂存区 → 磁盘'}>
        <span>{title}<span className="git-group-count">{items.length}</span></span>
        {renderGroupActions(null, () => items)}
      </h3>
      {treeView ? <ChangeTree key={projectId + key} files={items} renderFile={renderFile} renderFolderActions={renderGroupActions} /> :
        items.slice(page * 100, (page + 1) * 100).map(renderFile)}
      {!treeView && items.length > 100 ? <div className="git-list-pages">
        <button aria-label={`${title}上一页`} disabled={page === 0} onClick={() => setFilePages(pages => ({ ...pages, [key]: page - 1 }))}>‹</button>
        <span>{page + 1}/{Math.ceil(items.length / 100)}</span>
        <button aria-label={`${title}下一页`} disabled={(page + 1) * 100 >= items.length} onClick={() => setFilePages(pages => ({ ...pages, [key]: page + 1 }))}>›</button>
      </div> : null}
    </section>;
  };
  const renderConflict = (file: GitStatusFile) => (
    <button className="git-conflict-file" key={file.file.fileId} title={file.file.displayPath}
      onClick={() => setConflictFile(file.file)}>! {treeView ? changePath(file.file.displayPath).name : file.file.displayPath}</button>
  );
  // Typing a message and receiving task progress do not change the file tree.
  const changeGroups = useMemo(() => !snapshot || tab === 'history' ? null : <>
    {conflicts.length ? <section className="git-file-group"><h3><span>冲突<span className="git-group-count">{conflicts.length}</span></span></h3>{treeView ? <ChangeTree key={projectId} files={conflicts} renderFile={renderConflict} /> : conflicts.map(renderConflict)}</section> : null}
    {stagedFiles.length ? group('已暂存', stagedFiles, true) : null}
    {unstagedFiles.length ? group('更改', unstagedFiles, false) : null}
    {!shown.length ? <div className="git-clean-state"><Check size={22} /><strong>{write?.applied ? '正在刷新 Git 状态…' : '工作区干净'}</strong>{!write?.applied && <p>{snapshot.upstream?.ahead ? `${snapshot.upstream.ahead} 个提交待推送` : '所有更改均已提交'}</p>}</div> : null}
  </>, [snapshot, shown, tab, enabled, projectId, busy, stale, preparingDiscard, selection, activeDiff, treeView, filePages, onSnapshot, onOpenDiff, onOpenFile]);
  const stop = () => stopWrite(projectId);
  const pushFailed = !!error && failedOperation === 'push';
  const remoteAvailable = !!remote && (!branches?.repoToken || branches.repoToken === snapshot?.repoToken) && !!branches?.remotes.includes(remote);
  const noRepository = !snapshot && error?.code === 'NOT_FOUND' && error.message.includes('不是 Git 仓库');
  const conflictTarget = conflictTargetId ? document.getElementById(conflictTargetId) : null;
  const conflictContent = snapshot && conflictFile ? <ConflictViewer inline={!!conflictTarget} projectId={projectId} file={conflictFile} snapshot={snapshot} busy={busy} onStop={task ? stop : undefined} stopping={cancelRequested} error={error ? errorSummary[error.code] ?? error.message : undefined} progress={progress} onClose={() => setConflictFile(null)} onOpenFile={onOpenFile ? () => { onOpenFile(conflictFile); setConflictFile(null); } : undefined} onChoose={choice => { if (dirtyFiles(projectId).some(b => b.fileId === conflictFile.fileId)) { fail(new Error('请先保存或关闭此文件的未保存内容。')); return; } void run({ fileId: conflictFile.fileId, choice }, 'git_conflict_resolve'); }} onStage={() => { const f = snapshot.files.find(f => f.file.fileId === conflictFile.fileId); if (f) void stageFile(f).then(ok => { if (ok) setConflictFile(null); }); }} /> : null;
  const canCommit = !!snapshot && !busy && !stale && !!draft.trim() && !!stagedFiles.length && !conflicts.length && !snapshot.truncated;
  const commitShortcut = platform === 'macos' ? '⌘ + Enter' : 'Ctrl + Enter';
  const branchLabel = snapshot?.head.state === 'detached' ? `HEAD · ${snapshot.head.oid?.slice(0, 8)}` : snapshot?.head.name ?? '检测仓库…';
  const branchTooltip = useMemo(() => {
    const parts: string[] = [];
    if (snapshot?.head.state === 'branch') {
      parts.push(snapshot.upstream ? `${branchLabel} → ${snapshot.upstream.name}` : `${branchLabel}（尚未发布）`);
    } else if (snapshot?.head.state === 'unborn') {
      parts.push(`${branchLabel}（尚无提交）`);
    } else if (snapshot?.head.state === 'detached') {
      parts.push(`${branchLabel}（分离 HEAD）`);
    }
    if (snapshot?.rootDisplayPath) parts.push(snapshot.rootDisplayPath);
    parts.push('管理分支');
    return parts.join(' · ');
  }, [snapshot?.head.state, snapshot?.upstream?.name, snapshot?.rootDisplayPath, branchLabel]);
  if (!enabled) return <div className="git-panel"><p className="git-empty">Git 扩展未启用。可在插件中心恢复。</p></div>;
  const blocked = !!snapshot?.operation;
  const syncDisabled = busy || stale || branchesLoading || !remoteAvailable;
  const fetchingTarget = background.checking && snapshot?.upstream?.name === `${remote}/${remoteBranch}`;
  const elapsed = busy && write.operation === 'fetch' && write.startedAt != null
    ? <FetchElapsed startedAt={write.startedAt} /> : null;
  const showTarget = editTarget || !snapshot?.upstream || !remoteAvailable;
  const remoteIcon = (operation: string, icon: React.ReactNode) =>
    (busy && write.operation === operation) || (operation === 'fetch' && background.checking) ? <RefreshIcon spinning /> : icon;
  return <div className="git-panel" aria-label="Git 源代码管理">
    <header className="git-repository-header">
      <button className="git-branch-picker" onClick={() => { setNotice(''); selectTab('branches'); }} disabled={!snapshot || busy || findingRemote} title={branchTooltip} aria-label={`管理分支 ${branchLabel}`}>
        <GitBranch size={14} /><span>{branchLabel}</span><ChevronDown size={12} />
      </button>
      <div className="git-header-actions">
        {snapshot?.head.state === 'unborn' ? <span className="git-initial-branch">尚无提交</span> : null}
        {snapshot?.head.state === 'branch' ? (snapshot.upstream ? <div className="git-remote-actions">
          <button disabled={busy || stale || background.checking} onClick={() => void runRemote('fetch')} aria-label="获取远端更新" aria-busy={background.checking || (busy && write.operation === 'fetch')}
            title={[`仅获取 ${snapshot.upstream.name} 的更新，不改动本地分支。可在「分支与同步」中获取所有分支。`, background.title].filter(Boolean).join('\n')}>{remoteIcon('fetch', <Download size={14} />)}<span className="git-fetch-label">获取</span></button>
          <button className={snapshot.upstream.behind ? 'is-pending' : undefined} disabled={busy || stale} onClick={() => void runRemote('pull')} title={`从 ${snapshot.upstream.name} 拉取最新提交（仅快进，无需先获取）`} aria-label={`拉取 ${snapshot.upstream.behind ?? '未知数量'} 个提交`}>{remoteIcon('pull', <ArrowDown size={14} />)}<span className="git-action-label">拉取</span><span>{snapshot.upstream.behind ?? '—'}</span></button>
          <button className={snapshot.upstream.ahead ? 'is-pending' : undefined} disabled={busy || stale} onClick={() => void runRemote('push')} title={`推送到 ${snapshot.upstream.name}`} aria-label={`推送 ${snapshot.upstream.ahead ?? '未知数量'} 个提交`}>{remoteIcon('push', <ArrowUp size={14} />)}<span className="git-action-label">推送</span><span>{snapshot.upstream.ahead ?? '—'}</span></button>
        </div> : <button className="git-publish-action" disabled={busy || stale || findingRemote} onClick={() => void runRemote('push')} title="发布当前分支到远端">{findingRemote ? <RefreshIcon spinning /> : <CloudUpload size={13} />}<span>{findingRemote ? '读取远端…' : '发布分支'}</span></button>) : null}
        {snapshot?.head.state === 'branch' || snapshot?.head.state === 'unborn' ? <span className="git-header-divider" aria-hidden="true" /> : null}
        <button className="git-header-action" onClick={() => { if (loading && readTask) void readTask.cancel().catch(fail); else void refresh(); }} disabled={busy || (loading && !readTask)} aria-label={loading ? '停止刷新 Git 状态' : '刷新 Git 状态'} title={loading ? '停止刷新 Git 状态' : '刷新 Git 状态'} aria-busy={loading}><RefreshIcon spinning={loading} /></button>
      </div>
    </header>
    {snapshot ? <nav className="git-view-tabs" aria-label="Git 视图">
      <button aria-pressed={tab !== 'history'} onClick={() => selectTab('changes')}>更改<span>{shown.length}</span></button>
      <button aria-pressed={tab === 'history'} onClick={() => selectTab('history')}><History size={13} />历史</button>
      {tab !== 'history' && <button className="git-change-view" title={viewLabel} aria-label={viewLabel} onClick={switchView}>
        {treeView ? <List size={15} /> : <ListTree size={15} />}
      </button>}
    </nav> : null}
    {snapshot && tab !== 'history' ? <form className="git-commit" onSubmit={event => { event.preventDefault(); if (canCommit) void commit(); }}>
      <label htmlFor="git-commit-message">提交说明</label>
      <textarea id="git-commit-message" rows={2} value={draft} placeholder={`提交到 ${snapshot.head.name ?? 'HEAD'}`} title={`提交到 ${snapshot.head.name ?? 'HEAD'}（${commitShortcut}）`} onChange={event => writeDraft(event.target.value)} onKeyDown={event => { if (event.nativeEvent.isComposing) return; if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); if (canCommit) void commit(); } }} />
      <div className="git-commit-actions split-button">
        <button className="git-primary" type="submit" disabled={!canCommit}>
          {pushAfterCommit ? <ArrowUp size={15} /> : <GitCommitHorizontal size={15} />}
          {busy && write?.operation === 'commit' ? '提交中…' : pushAfterCommit ? '提交并推送' : '提交'}
          {stagedFiles.length ? <span className="git-commit-count">{stagedFiles.length}</span> : null}
        </button>
        <button type="button" className="git-commit-menu" aria-label="选择提交方式" title="选择提交方式"
          disabled={busy} aria-haspopup="menu" aria-expanded={!!commitTrigger} aria-controls={commitTrigger ? commitMenuId : undefined}
          onClick={event => setCommitTrigger(commitTrigger ? null : event.currentTarget)}
          onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setCommitTrigger(event.currentTarget); } }}>
          <ChevronDown size={15} />
        </button>
        {commitTrigger && <ActionMenu id={commitMenuId} className="git-commit-options" label="提交方式"
          trigger={commitTrigger} onClose={closeCommitMenu}>
          <button type="button" role="menuitemradio" aria-checked={!pushAfterCommit} disabled={busy}
            onClick={() => { setCommitAction('commit'); closeCommitMenu(true); }}>
            <GitCommitHorizontal size={16} />提交{!pushAfterCommit && <Check size={15} />}
          </button>
          <button type="button" role="menuitemradio" aria-checked={pushAfterCommit} disabled={busy || snapshot.head.state !== 'branch'}
            onClick={() => { setCommitAction('push'); closeCommitMenu(true); }}>
            <ArrowUp size={16} />提交并推送{pushAfterCommit && <Check size={15} />}
          </button>
        </ActionMenu>}
      </div>
      <span className="git-commit-scope">
        <span>{stagedFiles.length ? `${stagedFiles.length} 个已暂存文件` : '选择更改旁的 + 暂存文件'}</span>
        <kbd>{commitShortcut}</kbd>
      </span>
    </form> : null}
    <div className="git-panel-body">
      <div className="git-content-scroll">
        {noRepository ? <section className="git-repository-empty" aria-label="未发现 Git 仓库">
          <span className="git-repository-symbol" aria-hidden="true"><GitBranch size={19} /></span>
          <h3>尚未发现 Git 仓库</h3>
          <p>当前目录未启用 Git。<br />可添加已有仓库的根目录。</p>
          <button onClick={() => void refresh()} disabled={loading} aria-busy={loading}><RefreshIcon spinning={loading} />重新检测</button>
        </section> : null}
        {changeGroups}
        {snapshot && tab === 'history' ? <section className="git-history" aria-busy={historyLoading || compareLoading}>
          <div className="git-history-heading"><span>{historyLoading ? '读取历史…' : compareLoading ? '读取提交差异…' : '提交记录'}</span><button onClick={() => void loadHistory()} disabled={historyLoading} aria-label="刷新提交历史" aria-busy={historyLoading}><RefreshIcon spinning={historyLoading} /></button></div>
          {history?.shallow ? <p className="git-hint">浅克隆：只显示本地已有历史。</p> : null}
          {history?.items.map(item => <button key={item.oid} className="git-history-item" aria-pressed={historySelection === item.oid} onClick={() => void showCompare(item.oid, undefined, item)}><strong>{item.subject}</strong><span>{item.author} · {item.oid.slice(0, 7)}</span><time dateTime={item.time}>{new Date(item.time).toLocaleDateString()}</time></button>)}
          {history && !history.items.length ? <p className="git-empty">尚无提交。</p> : null}
          {history?.nextCursor ? <button className="git-load-more" disabled={historyLoading} onClick={() => void loadHistory(true)}>{historyLoading ? '读取中…' : '加载更多历史'}</button> : null}
          {!history && historyLoading ? <p className="git-empty">读取历史…</p> : null}
        </section> : null}
      </div>
      <div className="git-panel-feedback">
        {!noRepository && error && (tab !== 'branches' || !snapshot) && !plan && !dirtyStage && !conflictFile ? <div className="git-error" role="alert"><ErrorContent error={error} operation={failedOperation} /><div className="git-error-actions"><button onClick={() => void refresh()} disabled={loading}><RefreshIcon spinning={loading} />刷新状态</button><button onClick={() => setError(null)}>关闭</button></div></div> : null}
        {notice && tab !== 'branches' ? <div className="git-notice" role="status"><span>{notice}</span><button aria-label="关闭 Git 提示" onClick={() => setNotice('')}><X size={12} /></button></div> : null}
        {!autoRefresh ? <p className="git-hint">自动刷新已暂停</p> : null}
        {stale && snapshot ? <p className="git-warning">当前快照已过期，请刷新后操作。</p> : null}
        {snapshot?.operation ? <p className="git-warning">{snapshot.operation === 'merge' ? '正在合并。解决并暂存全部冲突后，可在此提交完成合并。' : `正在 ${snapshot.operation}。请处理冲突；继续/中止该流程请使用外部 Git。`}</p> : null}
        {busy && tab !== 'branches' ? <div className="git-progress" role="status"><span>{progress}</span>{elapsed}{!write?.applied && <button disabled={!task || cancelRequested} onClick={stop}>{cancelRequested ? '正在停止…' : '停止'}</button>}</div> : null}
        {loading && readTask && !snapshot && !noRepository ? <div className="git-progress" role="status"><span>读取真实仓库状态…</span><button onClick={() => void readTask.cancel().catch(fail)}>停止读取</button></div> : null}
        {snapshot?.truncated ? <p className="git-warning">更改超过 10,000 项，仅显示部分文件。请在外部 Git 缩小范围后操作。</p> : null}
      </div>
    </div>
    {snapshot && tab === 'branches' ? <GitModal title={pushFailed ? '推送未完成' : '分支与同步'} onClose={() => selectTab('changes')} busy={busy} onStop={task ? stop : undefined} stopping={cancelRequested}>
      <div className="git-panel-feedback">
        {error && <div className="git-error" role="alert">
          <ErrorContent error={error} operation={failedOperation} />
          <button onClick={() => void refresh()} disabled={busy || loading}>刷新状态</button>
        </div>}
        {busy ? <div className="git-progress" role="status"><RefreshIcon spinning /><span>{progress}</span>{elapsed}</div>
          : notice && !error && <div className="git-notice" role="status">{notice}</div>}
      </div>
      <section className="git-branches" aria-busy={branchesLoading || compareLoading}>
        {pushFailed ? <>
          <h3 className="git-sync-state-title">当前状态</h3>
          <div className="git-sync-state-row"><span>本地分支</span><span>{snapshot.head.name ?? '分离 HEAD'}{snapshot.upstream ? ` · 领先 ${snapshot.upstream.ahead ?? '?'}` : ''}</span></div>
          <div className="git-sync-state-row"><span>远端分支</span><span>{remote}/{remoteBranch}{snapshot.upstream ? ` · 落后 ${snapshot.upstream.behind ?? '?'}` : ''}</span></div>
          <footer className="git-toolbar">
            <button disabled={busy} onClick={() => selectTab('changes')}>稍后处理</button>
            <button className="git-primary" disabled={syncDisabled || fetchingTarget || !remoteBranch.trim()} onClick={() => void run({ operation: 'fetch', remote, branch: remoteBranch })}>获取并检查</button>
          </footer>
        </> : <>
          <BranchPicker branches={branches} loading={branchesLoading} disabled={busy || stale || blocked || branchesLoading}
            onSwitch={target => void run({ operation: 'switch', ...target })} />
          {blocked && <p className="git-hint git-branch-blocked">
            {operationInProgress}
            <button disabled={busy} onClick={() => selectTab('changes')}>查看更改</button>
          </p>}
          <section className="git-sync">
            <div className="git-sync-heading">
              <h3>远端同步</h3>
              {snapshot.upstream && remoteAvailable && <button aria-expanded={editTarget} disabled={busy}
                onClick={() => setEditTarget(!editTarget)}>{editTarget ? '收起目标' : '更改目标'}<ChevronDown size={13} /></button>}
            </div>
            {snapshot.upstream && <p className="git-hint">{snapshot.upstream.name} · 领先 {snapshot.upstream.ahead ?? '?'} / 落后 {snapshot.upstream.behind ?? '?'}</p>}
            {branches && !branches.remotes.length ? <p className="git-hint">尚未配置远端。可用外部 Git 添加远端后刷新。</p>
              : !branches ? <p className="git-hint">{branchesLoading ? '正在读取远端…' : '远端尚未载入'}</p> : <>
                {showTarget && <div className="git-sync-fields">
                  <label>远端<select disabled={busy} value={remote} onChange={e => { branchEdits.current.remote = true; setRemote(e.target.value); }}>
                    <option value="">选择远端</option>
                    {remote && !branches.remotes.includes(remote) && <option value={remote}>{remote} · 已移除</option>}
                    {branches.remotes.map(r => <option key={r}>{r}</option>)}
                  </select></label>
                  <label>目标分支<input disabled={busy} value={remoteBranch} onChange={e => { branchEdits.current.target = true; setRemoteBranch(e.target.value); }} /></label>
                </div>}
                {!snapshot.upstream && <p className="git-hint">尚未设置上游，推送后将跟踪所选目标。</p>}
                {snapshot.upstream && remoteAvailable && remote + '/' + remoteBranch !== snapshot.upstream.name &&
                  <p className="git-warning">本次目标为 {remote}/{remoteBranch || '未选择分支'}</p>}
                <div className="git-toolbar">
                  <button disabled={syncDisabled || fetchingTarget || !remoteBranch.trim()} title={`仅获取 ${remote}/${remoteBranch} 的更新`} onClick={() => void run({ operation: 'fetch', remote, branch: remoteBranch })}>{fetchingTarget && <RefreshIcon spinning />}获取</button>
                  <button disabled={syncDisabled} title={`获取 ${remote} 的所有分支，不改动本地分支`} onClick={() => void run({ operation: 'fetch', remote })}>获取所有分支</button>
                  <button className="git-primary" disabled={syncDisabled || blocked || !remoteBranch.trim()}
                    onClick={() => void run({ operation: 'pull', remote, branch: remoteBranch, strategy: 'ffOnly' })}>仅快进拉取</button>
                  <button disabled={syncDisabled || !remoteBranch.trim() || snapshot.head.state !== 'branch'}
                    onClick={() => void run({ operation: 'push', remote, sourceRef: snapshot.head.name, targetRef: remoteBranch, setUpstream: !snapshot.upstream })}>推送 {snapshot.head.name ?? 'HEAD'}</button>
                </div>
              </>}
          </section>
          <details><summary>新建分支</summary>
            <form onSubmit={e => { e.preventDefault(); void run({ operation: 'createBranch', name: newBranch, startOid: startPoint, switchAfter }).then(ok => { if (ok) setNewBranch(''); }); }}>
              <label>新分支名<input value={newBranch} onChange={e => setNewBranch(e.target.value)} required /></label>
              <label>起点<input value={startPoint} onChange={e => setStartPoint(e.target.value)} required /></label>
              <label className="git-check"><input type="checkbox" checked={switchAfter} onChange={e => setSwitchAfter(e.target.checked)} />创建后切换</label>
              <button disabled={busy || stale || !newBranch.trim() || snapshot.head.state === 'unborn' || (blocked && switchAfter)}>创建分支</button>
            </form>
          </details>
          <details><summary>比较两个引用</summary>
            <form onSubmit={e => { e.preventDefault(); void showCompare(compareTarget, compareSource); }}>
              <label>起点<input value={compareSource} onChange={e => setCompareSource(e.target.value)} /></label>
              <label>终点<input value={compareTarget} onChange={e => { branchEdits.current.compareTarget = true; setCompareTarget(e.target.value); }} /></label>
              <button disabled={busy || compareLoading || !compareSource || !compareTarget}>{compareLoading ? '读取差异…' : '比较差异'}</button>
            </form>
          </details>
    </>} </section></GitModal> : null}
    {snapshot && selection ? <DiffViewer projectId={projectId} selection={selection} snapshot={snapshot} onRefreshSnapshot={acceptSnapshot} onSelectDiff={setSelection} onClose={() => setSelection(null)} onOpenFile={onOpenFile ? () => { onOpenFile(selection.file); setSelection(null); } : undefined} /> : null}
    {conflictTarget && conflictContent ? createPortal(conflictContent, conflictTarget) : conflictContent}
    {plan && <GitModal title={plan.scope === 'all' ? '放弃全部未暂存更改' : '放弃未暂存更改'} onClose={() => setPlan(null)}
      busy={busy} onStop={task ? stop : undefined} stopping={cancelRequested}>
      {typeof plan.scope === 'object' && <p>目录 <code className="git-discard-directory">{plan.scope.directory}</code> 及其子目录</p>}
      {trashCount < plan.files.length && <p>将把 {plan.files.length - trashCount} 个文件恢复为暂存区版本，保留已暂存的内容。被覆盖的修改无法通过 Git 恢复。</p>}
      {trashCount > 0 && <p className="git-discard-trash">将把 {trashCount} 个未跟踪文件移到系统回收站。</p>}
      <ul className="git-discard-files" aria-label="待处理文件" tabIndex={0}>
        {plan.files.map(f => <li key={f.fileId}>
          <code>{f.file.displayPath}</code>
          {f.operation === 'trash' ? <span className="git-discard-trash">未跟踪文件 · 移到回收站</span> : <span>恢复为暂存区版本</span>}
        </li>)}
      </ul>
      {busy ? <p className="git-progress" role="status">{progress || '正在处理…'}</p>
        : planExpired && <p className="git-warning" role="alert">仓库状态已变化，请取消并重新确认文件清单。</p>}
      <footer className="git-toolbar">
        <button autoFocus data-initial-focus disabled={busy} onClick={() => setPlan(null)}>取消</button>
        <button className="git-danger" disabled={busy || planExpired} onClick={() => void confirmDiscard()}>
          {plan.scope === 'file' ? '放弃清单中的未暂存更改' : `放弃 ${plan.files.length} 个文件的更改`}
        </button>
      </footer>
    </GitModal>}
    {dirtyStage ? <DirtyStageDialog key={projectId} projectId={projectId} files={dirtyStage} onClose={() => setDirtyStage(null)} onStage={async diskOnly => {
      const version = generation.current;
      setDirtyStage(null);
      if (!diskOnly) await refresh();
      if (generation.current === version && currentProject.current === projectId) await stageFiles(dirtyStage, diskOnly);
    }} /> : null}
    {compare ? <GitModal title={compare.source ? '引用比较' : `提交 ${compare.target.slice(0, 9)}`} onClose={() => setCompare(null)}><p className="git-hint">{compare.source?.slice(0, 12) ?? '父提交'} → {compare.target.slice(0, 12)}</p>{compare.items.map(item => <button className="git-history-file" key={item.file.fileId} onClick={() => { openDiff({ file: item.file, base: 'commitToParent', commitOid: compare.target, parentOid: compare.source ?? undefined, originalPath: item.originalPath, commitFiles: compare.items }); setCompare(null); }}>{item.status} {item.file.displayPath}</button>)}{!compare.items.length ? <p className="git-empty">没有文件差异。</p> : null}{compare.truncated ? <p className="git-warning">列表过大，仅显示部分结果。</p> : null}</GitModal> : null}
  </div>;
}
