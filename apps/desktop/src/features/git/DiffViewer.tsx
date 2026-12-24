import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Plus } from 'lucide-react';
import { call, errorMessage, start, subscribe, type TaskHandle } from '../../bridge';
import { usePluginEnabled } from '../plugins/service';
import { useSettings } from '../settings/AppearanceProvider';
import { GitModal } from './Modal';
import { DirtyStageDialog, dirtyFiles } from './DirtyStageDialog';
import { stageDiff, useGitWriteLocked } from './write';
import { FullFileDiff, type FullFileDiffHandle } from './FullFileDiff';
import { DiffHeader } from './DiffHeader';
import { DiffParser } from './diffModel';
import { reviewKey } from './reviewTabs';
import { clearPreviews, forgetPreview, previewToken, rememberPreview, useDiffPreview } from './diffPreviews';
import type { DiffBase, DiffSelection, GitDiff, GitSnapshot } from './types';

const SOURCE: Record<DiffBase, [string, string]> = { indexToWorktree: ['暂存区', '磁盘文件'], headToIndex: ['HEAD', '暂存区'], commitToParent: ['父提交', '所选提交'] };
type PatchPage = { patch: string; nextCursor: string | null };

export type DiffSelectionProps = { projectId: string; selection: DiffSelection; snapshot: GitSnapshot; onClose(): void; onRefreshSnapshot?: (snapshot: GitSnapshot) => void; onSelectDiff?: (selection: DiffSelection) => void; onOpenFile?: (file: DiffSelection['file']) => void };
export function DiffViewer(props: DiffSelectionProps) { return <GitModal title={props.selection.file.displayPath} wide hideHeader onClose={props.onClose}><GitDiffSurface {...props} /></GitModal>; }
type DiffViewState = {
  key: string;
  fileToken?: string;
  diff: GitDiff | null;
  parser?: DiffParser;
  navigation?: { index: number };
  nextCursor: string | null;
  paging: boolean;
  loading: boolean;
  error: string;
  stale: boolean;
  contextNotice: string;
};
const EMPTY_VIEW: DiffViewState = {
  key: '', diff: null, nextCursor: null, paging: false,
  loading: true, error: '', stale: false, contextNotice: '',
};

export function GitDiffSurface({ projectId, selection: requestedSelection, snapshot, onClose, onOpenFile, onSelectDiff, onRefreshSnapshot }: DiffSelectionProps) {
  const enabled = usePluginEnabled('horizon.git', projectId);
  const requestedKey = reviewKey(projectId, snapshot.repoId, requestedSelection);
  const [historyFile, setHistoryFile] = useState<{ key: string; fileId: string } | null>(null);
  const historyItem = historyFile?.key === requestedKey ? requestedSelection.commitFiles?.find(item => item.file.fileId === historyFile.fileId) : undefined;
  const selectHistoryItem = (item: NonNullable<DiffSelection['commitFiles']>[number]) => ({
    ...requestedSelection, file: item.file, originalPath: item.originalPath,
  });
  const selection = historyItem ? selectHistoryItem(historyItem) : requestedSelection;
  const selectionKey = historyItem ? reviewKey(projectId, snapshot.repoId, selection) : requestedKey;
  const [view, setView] = useState<DiffViewState>(EMPTY_VIEW);
  const current = view.key === selectionKey ? view : EMPTY_VIEW;
  const { diff, nextCursor, paging, loading, error, stale, contextNotice } = current;
  const selectedStatus = useMemo(() => snapshot.files.find(item => item.file.fileId === selection.file.fileId), [snapshot.files, selection.file.fileId]);
  const reliable = !snapshot.truncated && selectedStatus?.kind !== 'unmerged';
  const hasIndex = !!selectedStatus && !['.', ' ', '?'].includes(selectedStatus.index);
  const hasDisk = !!selectedStatus && !['.', ' '].includes(selectedStatus.worktree);
  const indexSide = selection.base === 'headToIndex';
  const canToggleStage = reliable && (indexSide ? hasIndex : hasDisk);
  const sameFile = reliable && !!current.fileToken && current.fileToken === selectedStatus?.fileToken;
  const verified = !!diff && (diff.repoToken === snapshot.repoToken || sameFile);
  const reviewedOnly = selection.base !== 'commitToParent' && reliable && !canToggleStage && !!diff && diff.repoToken !== snapshot.repoToken;
  const fileVersion = reliable && selection.base !== 'commitToParent' ? previewToken(selectedStatus) : undefined;
  const preview = useDiffPreview(selectionKey, fileVersion ?? snapshot.repoToken, enabled && loading && !diff && !stale);
  const visibleDiff = diff ?? preview;
  // A verified first page normally has exactly the preview text. Keep the same
  // lines so CodeMirror doesn't rebuild decorations and syntax on confirmation.
  const parsed = useMemo(() => {
    if (current.parser) return current.parser;
    const parser = new DiffParser();
    if (visibleDiff?.patch) parser.append(visibleDiff.patch, !visibleDiff.nextCursor);
    return parser;
  }, [current.parser, visibleDiff?.patch, visibleDiff?.nextCursor]);
  const { model } = useMemo(() => parsed.visible(), [parsed]);
  const fullFile = useRef<FullFileDiffHandle>(null);
  const [hideUnchanged, setHideUnchanged] = useState(false);
  const { navigation } = current;
  const activeChange = Math.min(navigation?.index ?? 0, Math.max(0, model.changes - 1));
  useLayoutEffect(() => {
    if (navigation) fullFile.current?.revealChange(navigation.index);
  }, [navigation]);
  const [staging, setStaging] = useState(false);
  const [confirmation, setConfirmation] = useState<{ key: string; repoToken: string } | null>(null);
  const writeLocked = useGitWriteLocked(projectId);
  const { settings, refresh: refreshSettings } = useSettings();
  const [split, setSplit] = useState(() => settings?.effective['git.diffView'] !== 'inline');
  const [savingMode, setSavingMode] = useState(false);
  const savingModeRef = useRef(false);
  useEffect(() => { if (settings) setSplit(settings.effective['git.diffView'] !== 'inline'); }, [settings?.effective['git.diffView']]);
  const updateView = (changes: Partial<DiffViewState>) => setView(value => value.key === selectionKey ? { ...value, ...changes } : value);
  const toggleMode = async () => {
    if (savingModeRef.current) return;
    savingModeRef.current = true;
    setSavingMode(true);
    const previous = split, next = !split;
    setSplit(next);
    try {
      const current = await call<{ revision: number }>('settings_get', {});
      await call('settings_patch', { scope: 'global', expectedRevision: current.revision, set: { 'git.diffView': next ? 'split' : 'inline' }, unset: [] });
      const refreshed = await refreshSettings();
      window.dispatchEvent(new CustomEvent('horizon:settings-changed', { detail: { refreshedProject: refreshed ? null : undefined } }));
    } catch (cause) { setSplit(previous); updateView({ error: errorMessage(cause) }); }
    finally { savingModeRef.current = false; setSavingMode(false); }
  };
  const host = useRef<HTMLDivElement>(null), [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!host.current) return;
    setWidth(host.current.getBoundingClientRect().width);
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  const request = useRef(0);
  const pageRequest = useRef<symbol | null>(null);
  const readTask = useRef<TaskHandle<GitDiff> | null>(null);
  const contextTask = useRef<TaskHandle<GitDiff> | null>(null);
  const [addingContext, setAddingContext] = useState(false);
  const load = async (fresh = false) => {
    const version = ++request.current;
    pageRequest.current = null;
    void contextTask.current?.cancel().catch(() => {});
    contextTask.current = null;
    setAddingContext(false);
    void readTask.current?.cancel().catch(() => {});
    readTask.current = null;
    setView(value => {
      const retained = value.key === selectionKey ? value : EMPTY_VIEW;
      const changed = selection.base !== 'commitToParent' && !!retained.diff && (fresh || retained.diff.repoToken !== snapshot.repoToken);
      return { ...retained, key: selectionKey, loading: true, paging: false, error: '', contextNotice: '', stale: retained.stale || changed };
    });
    try {
      // During rapid navigation the cached text is already visible. Avoid
      // spawning verification processes for files the user has passed over.
      if (!fresh && preview && fileVersion) {
        await new Promise(resolve => window.setTimeout(resolve, 70));
        if (version !== request.current) return;
      }
      const repository = fresh ? await call<GitSnapshot>('git_status', { refresh: true }, projectId) : snapshot;
      if (version !== request.current) return;
      const selected = fresh ? repository.files.find(f => f.file.fileId === selection.file.fileId) : selectedStatus;
      const expectedFileToken = selection.base !== 'commitToParent' && !repository.truncated && !selection.originalPath
        ? previewToken(selected) : undefined;
      const handle = await start<GitDiff>('git_diff', {
        repoId: repository.repoId, fileId: selection.file.fileId, base: selection.base, fullContext: true,
        commitOid: selection.commitOid, parentOid: selection.parentOid, originalPath: selection.originalPath,
        expectedRepoToken: selection.base === 'commitToParent' ? undefined : repository.repoToken, expectedFileToken,
      }, undefined, projectId);
      if (version !== request.current) { void handle.cancel().catch(() => {}); return; }
      readTask.current = handle;
      const value = await handle.result;
      if (version !== request.current) return;
      const fileToken = selection.base !== 'commitToParent' && value.repoToken === repository.repoToken
        ? selected?.fileToken : undefined;
      setView({ ...EMPTY_VIEW, key: selectionKey, diff: value, fileToken, nextCursor: value.nextCursor, loading: false });
      if (value.repoToken === repository.repoToken) {
        rememberPreview(projectId, selectionKey, expectedFileToken ?? repository.repoToken, value);
      }
      if (fresh) onRefreshSnapshot?.(repository);
    } catch (cause) {
      if (version === request.current) {
        forgetPreview(selectionKey);
        updateView({ error: errorMessage(cause) });
      }
    } finally {
      if (version === request.current) {
        readTask.current = null;
        updateView({ loading: false });
      }
    }
  };
  const repoToken = selection.base === 'commitToParent' ? undefined : snapshot.repoToken;
  useEffect(() => {
    setConfirmation(null);
    if (enabled && reviewedOnly) {
      // The new status already proves this side is clean. Keep the reviewed
      // version read-only instead of queueing a whole-file read behind the write.
      setAddingContext(false);
      updateView({ stale: true, loading: false, paging: false, error: '', contextNotice: '' });
    } else if (enabled && sameFile && !loading && !error) {
      // An unrelated write advanced the repository version. The viewed path,
      // both Git blobs, modes and disk content still match the verified diff.
      setAddingContext(false);
      updateView({ stale: false, paging: false });
    } else if (enabled) {
      const loaded = view.key === selectionKey && !view.loading && !view.stale && view.diff?.repoToken === snapshot.repoToken;
      if (!loaded) void load();
    }
    else {
      clearPreviews(projectId);
      setView({ ...EMPTY_VIEW, key: selectionKey, loading: false });
    }
    return () => { request.current++; pageRequest.current = null; void readTask.current?.cancel().catch(() => {}); readTask.current = null; void contextTask.current?.cancel().catch(() => {}); contextTask.current = null; };
  }, [enabled, selectionKey, repoToken]);
  useEffect(() => {
    if (!enabled || selection.base === 'commitToParent') return;
    let active = true;
    let close: (() => Promise<unknown>) | undefined;
    void subscribe<{ entityRevision?: number }>(['horizon.git.v1'], event => {
      if (!active || (event?.entityRevision ?? Infinity) <= snapshot.generation) return;
      // Unrelated previews are keyed by their own file versions. The next
      // snapshot will reject only entries whose index or disk content changed.
      forgetPreview(selectionKey);
      request.current++;
      pageRequest.current = null;
      void readTask.current?.cancel().catch(() => {});
      void contextTask.current?.cancel().catch(() => {});
      setAddingContext(false);
      updateView({ stale: true, loading: false, paging: false });
    }, projectId)
      .then(subscription => { if (active) close = subscription.close; else void subscription.close(); }).catch(() => {});
    return () => { active = false; void close?.(); };
  }, [enabled, selectionKey, snapshot.generation]);
  const remainingChanges = (parser: DiffParser) => !diff || diff.added === undefined || diff.removed === undefined ||
    parser.model.added < diff.added || parser.model.removed < diff.removed;
  const readMore = async (goal: 'page' | 'first' | 'next' | 'last' = 'page') => {
    if (!enabled || !diff || !nextCursor || loading || pageRequest.current) return;
    const ticket = Symbol(), parser = new DiffParser(parsed);
    pageRequest.current = ticket;
    updateView({ paging: true, error: '' });
    const wanted = model.changes ? activeChange + 1 : 0;
    let cursor: string | null = nextCursor;
    try {
      do {
        const page: PatchPage = await call('git_diff_page', {
          diffId: diff.diffId, cursor, throughFirstChange: goal === 'first' || undefined,
        }, projectId);
        if (pageRequest.current !== ticket) return;
        cursor = page.nextCursor;
        parser.append(page.patch, !cursor);
        if (goal === 'first' && parser.visible().model.changes) break;
      } while (cursor && goal !== 'page' && remainingChanges(parser) && (goal === 'last' || parser.model.changes <= wanted));
      updateView({ parser, nextCursor: cursor, paging: false });
      if ((goal === 'next' || goal === 'last') && parser.model.changes) {
        updateView({ navigation: { index: goal === 'last' ? parser.model.changes - 1 : wanted % parser.model.changes } });
      }
    } catch (cause) {
      if (pageRequest.current === ticket) updateView({ parser, nextCursor: cursor, paging: false, error: errorMessage(cause) });
    } finally {
      if (pageRequest.current === ticket) pageRequest.current = null;
    }
  };
  // Only verified pages have a usable cursor. Leave the initial reveal to
  // FullFileDiff so a reader who already scrolled keeps their position.
  useEffect(() => {
    if (!diff || diff.binary || loading || stale || paging || error || current.parser) return;
    if (nextCursor && !model.changes && (diff.added || diff.removed)) void readMore('first');
  }, [diff, loading, stale, paging, error, current.parser, nextCursor, model.changes]);
  const moreChanges = !!nextCursor && remainingChanges(parsed);
  const navigate = (direction: number) => {
    const index = model.changes ? activeChange + direction : 0;
    if (moreChanges && (index < 0 || index >= model.changes)) {
      void readMore(direction > 0 ? 'next' : 'last');
    } else if (model.changes) {
      updateView({ navigation: { index: (index + model.changes) % model.changes } });
    }
  };
  const stopRead = () => {
    if (pageRequest.current) {
      pageRequest.current = null;
      updateView({ paging: false, error: '读取已停止。' });
      return;
    }
    request.current++;
    void readTask.current?.cancel().catch(() => {});
    readTask.current = null;
    updateView({ loading: false, error: '读取已停止。' });
  };
  const deleted = selection.base === 'commitToParent' ? requestedSelection.commitFiles?.find(item => item.file.fileId === selection.file.fileId)?.status === 'D' : selectedStatus?.worktree === 'D' || (selection.base === 'headToIndex' && selectedStatus?.index === 'D');
  const toggleStage = async (source?: 'disk' | 'saved') => {
    if (!onRefreshSnapshot || !selectedStatus || selection.base === 'commitToParent') return;
    const operation = selection.base === 'headToIndex' ? 'unstage' : 'stage';
    const fileId = selection.file.fileId;
    if (!source && operation === 'stage' && dirtyFiles(projectId).some(buffer => buffer.fileId === fileId)) {
      setConfirmation({ key: selectionKey, repoToken: snapshot.repoToken });
      return;
    }
    setConfirmation(null);
    const version = request.current;
    if (stale || !verified || (source && confirmation?.repoToken !== snapshot.repoToken)) {
      updateView({ stale: true });
      return;
    }
    setStaging(true);
    try {
      // Saving changes the file on disk. Only this explicit choice permits
      // taking a new snapshot instead of staging the version under review.
      const base = source === 'saved' ? await call<GitSnapshot>('git_status', { refresh: true }, projectId) : snapshot;
      if (version !== request.current) return;
      if (base.repoId !== snapshot.repoId || base.truncated) throw new Error('仓库状态已变化，请刷新差异后重试。');
      if (source === 'saved') {
        const file = base.files.find(item => item.file.fileId === fileId);
        if (!file || file.kind === 'unmerged' || ['.', ' '].includes(file.worktree)) {
          onRefreshSnapshot(base);
          return;
        }
      }
      const updated = await stageDiff(projectId, base, fileId, operation, source === 'disk');
      onRefreshSnapshot(updated);
    } catch (cause) {
      if (version === request.current) updateView({ error: errorMessage(cause), stale: true });
    }
    finally { setStaging(false); }
  };
  const labels: [string, string] = selection.parentOid ? ['比较起点', '比较终点'] : SOURCE[selection.base];
  const effectiveSplit = split && width >= 800;
  const addContext = async () => {
    if (!diff || loading || stale || reviewedOnly || addingContext) return;
    const version = request.current;
    setAddingContext(true);
    try {
      const handle = await start<GitDiff>('git_diff', { repoId: snapshot.repoId, fileId: selection.file.fileId, base: selection.base, fullContext: false, commitOid: selection.commitOid, parentOid: selection.parentOid, originalPath: selection.originalPath, expectedRepoToken: selection.base === 'commitToParent' ? undefined : snapshot.repoToken }, undefined, projectId);
      if (version !== request.current) { void handle.cancel().catch(() => {}); return; }
      contextTask.current = handle;
      const contextDiff = await handle.result;
      if (version !== request.current) return;
      const agent = await import('../agent/store');
      if (version !== request.current) return;
      agent.queueAgentContext(projectId, { key: diff.diffId, label: `${selection.file.displayPath} · ${labels[0]} → ${labels[1]}`, source: 'gitDiff', fileId: selection.file.fileId, diffId: contextDiff.diffId, expectedRepoToken: contextDiff.repoToken, byteLength: Number(contextDiff.byteLength) });
      updateView({ contextNotice: '已加入 AI 待发送上下文。' });
    } catch (cause) { if (version === request.current) updateView({ error: errorMessage(cause) }); }
    finally { if (version === request.current) { contextTask.current = null; setAddingContext(false); } }
  };
  return <div className="git-diff-surface" ref={host}>
    <DiffHeader projectId={projectId} path={selection.file.displayPath} base={selection.base} sources={labels}
      counts={visibleDiff && !visibleDiff.binary ? { added: visibleDiff.added ?? model.added, removed: visibleDiff.removed ?? model.removed, truncated: visibleDiff.truncated } : undefined}
      folded={hideUnchanged} onToggleFold={model.changes ? () => {
        fullFile.current?.resetExpanded();
        setHideUnchanged(value => !value);
      } : undefined}
      split={effectiveSplit} preferSplit={split} savingMode={savingMode} onToggleMode={toggleMode}
      stage={onRefreshSnapshot && selection.base !== 'commitToParent' ? {
        disabled: !enabled || !canToggleStage || stale || loading || staging || writeLocked || !verified,
        run: () => void toggleStage(),
      } : undefined}
      onOpenFile={onOpenFile && !deleted ? () => onOpenFile(selection.file) : undefined}
      onClose={onClose} />
    {selection.commit ? <section className="git-commit-detail"><h2>{selection.commit.subject}</h2><p>{selection.commit.author} · {selection.commit.oid.slice(0, 9)} · {new Date(selection.commit.time).toLocaleString()}</p><div className="git-commit-files" aria-label="提交中的文件">{selection.commitFiles?.map(item => <button key={item.file.fileId} title={item.file.displayPath} aria-pressed={item.file.fileId === selection.file.fileId} onClick={() => onSelectDiff ? onSelectDiff(selectHistoryItem(item)) : setHistoryFile({ key: requestedKey, fileId: item.file.fileId })}>{item.status} {item.file.displayPath}</button>)}</div></section> : null}
    <div className="git-diff-viewport" aria-busy={loading}>
      {diff?.binary ? <div className="git-empty git-diff-empty">二进制文件发生变化。请用适合的应用查看文件。</div> : model.lines.length ? <FullFileDiff ref={fullFile} key={selectionKey} projectId={projectId} path={selection.file.displayPath} originalPath={selection.originalPath} lines={model.lines} split={effectiveSplit} hideUnchanged={hideUnchanged} onNearEnd={nextCursor && !error ? () => void readMore() : undefined} /> : <div className="git-empty git-diff-empty">{!enabled ? 'Git 扩展已停用。' : loading ? '' : nextCursor ? '继续读取以显示后续行。' : diff ? '文件为空。' : '未能读取差异'}</div>}
      {loading ? <div className={preview ? 'git-diff-loading verifying' : 'git-diff-loading'} role="status"><span>{preview ? '正在核对差异…' : '读取完整文件…'}</span><button onClick={stopRead}>停止读取</button></div> : null}
      <div className="git-diff-feedback">
        {error ? <div className="git-error" role="alert">{error}<button onClick={() => void load(true)}>重新读取</button></div> : null}
        {reviewedOnly ? <div className="git-warning" role="status">
          当前已无{indexSide ? '已暂存' : '未暂存'}更改，保留上次查看的差异。
          {onSelectDiff && selectedStatus && (indexSide ? hasDisk : hasIndex) ?
            <button onClick={() => onSelectDiff({ file: selectedStatus.file, originalPath: selectedStatus.originalPath, base: indexSide ? 'indexToWorktree' : 'headToIndex' })}>查看{indexSide ? '未暂存' : '已暂存'}差异</button> :
            <button disabled={loading} onClick={() => void load(true)}>刷新差异</button>}
        </div> : stale ? <div className="git-warning" role="status">仓库已变化，这份差异已过期。<button onClick={() => void load(true)}>刷新差异</button></div> : null}
        {contextNotice ? <p className="git-notice" role="status">{contextNotice}</p> : null}
        {diff?.truncated ? <p className="git-warning">差异超过 16 MiB，只显示有界预览。完整差异请在外部 Git 查看。</p> : null}
      </div>
    </div>
    <footer className="git-toolbar git-diff-pagination">
      <span className="git-hint" title={nextCursor ? '已读取的文件行数' : '文件行数'}>{nextCursor ? '已读取 · ' : ''}旧 {model.oldLines} 行 · 新 {model.newLines} 行</span>
      {nextCursor && (paging ? <button onClick={stopRead}>停止续读</button> : <button disabled={loading || !enabled} onClick={() => void readMore()}>继续读取</button>)}
      <button className="git-context-action" aria-label="加入 AI 上下文" title="加入 AI 上下文" disabled={!diff || loading || stale || reviewedOnly || diff.binary || diff.truncated || addingContext} aria-busy={addingContext} onClick={() => void addContext()}><Plus size={14} /><span>加入 AI 上下文</span></button>
      <span className="git-spacer" />
      <button aria-label="上一处变更" disabled={loading || paging || (!model.changes && !moreChanges)} onClick={() => navigate(-1)}><ChevronUp size={14} />上一处</button>
      <span className="git-diff-change-number">{model.changes ? `${activeChange + 1} / ${model.changes}${moreChanges ? '+' : ''}` : moreChanges ? '后续页有变更' : '0 / 0'}</span>
      <button aria-label="下一处变更" disabled={loading || paging || (!model.changes && !moreChanges)} onClick={() => navigate(1)}><ChevronDown size={14} />下一处</button>
    </footer>
    {confirmation?.key === selectionKey && selectedStatus ? <DirtyStageDialog projectId={projectId} files={[selectedStatus]} onClose={() => setConfirmation(null)} onStage={diskOnly => toggleStage(diskOnly ? 'disk' : 'saved')} /> : null}
  </div>;
}
