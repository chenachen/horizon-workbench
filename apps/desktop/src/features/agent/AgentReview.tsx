import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, FileDiff, RefreshCw, Trash2, TriangleAlert, X } from 'lucide-react';
import { call, errorMessage, getProjectEpoch, start } from '../../bridge';
import { Modal } from '../../components/Modal';
import { reviewDiff } from './reviewDiff';
import type { Review, ReviewFile } from './types';

type Side = 'baseline' | 'after';
type FilePage = { text: string; binary: boolean; nextCursor: string | null };
type Preview = { file: ReviewFile; baseline: FilePage; after: FilePage };
type ApplyResult = { results: { fileId: string; state: string; error?: { message: string }; applicationId?: string; detail?: { documentId: string; expectedEditorRevision: number; text: string; proposalId: string } }[] };
const EMPTY: FilePage = { text: '', binary: false, nextCursor: null };
const PAGE_ROWS = 300;

async function readPage(projectId: string, reviewId: string, file: ReviewFile, side: Side, cursor?: string): Promise<FilePage> {
  const expected = side === 'baseline' ? file.baselineHash : file.afterHash;
  if (expected === null) return EMPTY;
  const result = await call<FilePage & { contentHash: string }>('review_file_read',
    { reviewId, fileId: file.file.fileId, side, cursor, limitBytes: 128 * 1024 }, projectId);
  if (result.contentHash !== expected) throw new Error('文件内容已变化，请刷新任务审查。');
  return { ...result, text: result.text ?? '' };
}

function FullFile({ projectId, reviewId, preview, onClose }: {
  projectId: string; reviewId: string; preview: Preview; onClose: () => void;
}) {
  const { file } = preview;
  const [side, setSide] = useState<Side>(file.afterHash === null ? 'baseline' : 'after');
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState(preview[side]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const navigate = async (target: Side, stack: string[]) => {
    setLoading(true); setError('');
    try {
      const next = stack.length ? await readPage(projectId, reviewId, file, target, stack.at(-1)) : preview[target];
      if (live.current) { setSide(target); setPage(next); setCursors(stack); }
    } catch (cause) { if (live.current) setError(errorMessage(cause)); }
    finally { if (live.current) setLoading(false); }
  };
  return <Modal title="查看完整文件" wide onClose={onClose} className="agent-review-modal">
    <strong>{file.relativePath}</strong>
    <div className="agent-button-row">
      {file.baselineHash !== null && <button disabled={loading} aria-pressed={side === 'baseline'} onClick={() => void navigate('baseline', [])}>原始基线</button>}
      {file.afterHash !== null && <button disabled={loading} aria-pressed={side === 'after'} onClick={() => void navigate('after', [])}>任务副本</button>}
    </div>
    <pre key={side + cursors.length} tabIndex={0} aria-busy={loading}>{page.text || '（空文件）'}</pre>
    {error && <p role="alert">{error}</p>}
    <div className="agent-review-paging">
      <button disabled={loading || !cursors.length} onClick={() => void navigate(side, cursors.slice(0, -1))}>上一页</button>
      <span>第 {cursors.length + 1} 页{!page.nextCursor && ' · 已到文件末尾'}</span>
      <button disabled={loading || !page.nextCursor} onClick={() => void navigate(side, [...cursors, page.nextCursor!])}>下一页</button>
    </div>
  </Modal>;
}

export function AgentReview({ projectId, reviewId, onClose, onDiscard, onRevealEditor }: { projectId: string; reviewId: string; onClose: () => void; onDiscard: () => void; onRevealEditor?: () => void }) {
  const [review, setReview] = useState<Review | null>(null), [selected, setSelected] = useState<ReviewFile | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null), [previewError, setPreviewError] = useState('');
  const [busy, setBusy] = useState(false), [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false), [page, setPage] = useState(0);
  const [full, setFull] = useState(false);
  const [confirmation, setConfirmation] = useState<{ files: ReviewFile[]; warnings: string[] } | null>(null);
  const shown = useRef(new Map<ReviewFile, { pages: Set<number>; reason: string }>());
  const live = useRef(true), epoch = useRef(getProjectEpoch(projectId)), generation = useRef(0);
  const current = () => live.current && epoch.current === getProjectEpoch(projectId);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const refresh = async () => {
    const token = ++generation.current;
    setRefreshing(true); setConfirmation(null); setFull(false); setError('');
    try {
      const result = await call<Review>('review_get', { reviewId }, projectId);
      if (!current() || token !== generation.current) return;
      shown.current.clear();
      setReview(result); setSelected(value => result.files.find(file => file.file.fileId === value?.file.fileId) ?? result.files[0] ?? null);
    } catch (cause) {
      if (current() && token === generation.current) { setError(errorMessage(cause)); setSelected(null); setReview(null); }
    } finally { if (current() && token === generation.current) setRefreshing(false); }
  };
  useEffect(() => { void refresh(); }, [projectId, reviewId]);
  useEffect(() => {
    let active = true;
    setPreview(null); setPage(0); setPreviewError('');
    if (!selected) return;
    void Promise.all([readPage(projectId, reviewId, selected, 'baseline'), readPage(projectId, reviewId, selected, 'after')])
      .then(([baseline, after]) => { if (active && current()) setPreview({ file: selected, baseline, after }); })
      .catch(e => { if (active && current()) setPreviewError(errorMessage(e)); });
    return () => { active = false; };
  }, [projectId, reviewId, selected]);

  const visible = preview?.file === selected ? preview : null;
  const binary = visible?.baseline.binary || visible?.after.binary;
  const diff = useMemo(() => reviewDiff(visible?.baseline.text ?? '', visible?.after.text ?? ''), [visible]);
  const partial = Boolean(visible?.baseline.nextCursor || visible?.after.nextCursor || diff.truncated);
  const pages = Math.max(1, Math.ceil(diff.rows.length / PAGE_ROWS));
  useEffect(() => {
    if (!visible) return;
    const visited = shown.current.get(visible.file)?.pages ?? new Set<number>();
    visited.add(page);
    const reason = binary ? '二进制文件' : partial ? '部分差异' : visited.size < pages ? '尚有差异页未显示' : '';
    shown.current.set(visible.file, { pages: visited, reason });
  }, [visible, binary, partial, page, pages]);

  const requestApply = (files: ReviewFile[]) => {
    const warnings = files.flatMap(file => {
      const reason = shown.current.get(file)?.reason ?? '尚未预览';
      return reason ? [file.relativePath + ' · ' + reason] : [];
    });
    if (warnings.length) setConfirmation({ files, warnings });
    else void apply(files);
  };
  const apply = async (files: ReviewFile[]) => {
    if (!current() || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const targets = files.map(file => ({
        fileId: file.file.fileId, expectedAfterHash: file.afterHash,
        expectedDiskRevision: file.expectedDiskRevision, expectedEditorRevision: file.expectedEditorRevision,
      }));
      const handle = await start<ApplyResult>('review_apply', { reviewId, targets }, undefined, projectId);
      const result = await handle.result; let applied = 0; const failures: string[] = [];
      for (const file of result.results) {
        if (file.state === 'applied') { applied++; continue; }
        if (file.state !== 'proposed' || !file.detail) { failures.push(file.error?.message ?? '文件未应用'); continue; }
        const path = files.find(item => item.file.fileId === file.fileId)?.relativePath ?? '当前文档';
        try {
          let success = false;
          if (current()) {
            const { applyReviewedEdit, editorStore } = await import('../editor');
            if (current()) {
              onRevealEditor?.();
              await editorStore.openFile(file.fileId, { projectId, preview: false });
              if (current()) success = await applyReviewedEdit({ projectId, fileId: file.fileId, expectedEditorRevision: file.detail.expectedEditorRevision, text: file.detail.text, proposalId: file.detail.proposalId });
            }
          }
          await call('review_editor_result', { reviewId, applicationId: file.applicationId, documentId: file.detail.documentId, state: success ? 'applied' : 'rejected', editorRevision: file.detail.expectedEditorRevision + (success ? 1 : 0) }, projectId);
          if (success) applied++; else failures.push(`${path} 的编辑状态已变化，请刷新后重试。`);
        } catch (error) {
          failures.push(`${path}：${errorMessage(error)}`);
        }
      }
      if (!current()) return;
      setNotice(`${applied} 个文件已应用。打开的文档保持未保存，可撤销。`); await refresh(); if (current() && failures.length) setError(failures.join('；'));
    } catch (e) { if (current()) setError(errorMessage(e)); } finally { if (current()) setBusy(false); }
  };
  const discard = async () => { setBusy(true); try { await call('review_discard', { reviewId, deleteTaskCopy: true }, projectId); if (current()) { onDiscard(); onClose(); } } catch (e) { if (current()) setError(errorMessage(e)); } finally { if (current()) setBusy(false); } };
  const host = document.getElementById('agent-review-slot');
  if (!host) return null;
  return createPortal(<section className="agent-review-surface" aria-label="审查任务修改">
    <header className="agent-review-heading"><FileDiff size={17} /><strong>任务修改</strong><span>{review?.files.length ?? 0} 个文件</span><span className="agent-spacer" /><button className="icon-button" aria-label="刷新任务审查" disabled={busy || refreshing} onClick={() => void refresh()}><RefreshCw size={15} /></button><button className="icon-button" aria-label="关闭任务审查" onClick={onClose}><X size={17} /></button></header>
    <div className="agent-review-origin">任务工作副本 <span>基线 {review?.baseline ?? '读取中…'}</span></div>
    <nav className="agent-review-files" aria-label="任务改动文件">{review?.files.map(file => <button key={file.file.fileId} aria-current={selected?.file.fileId === file.file.fileId ? 'true' : undefined} onClick={() => setSelected(file)}><span className={`agent-change-kind ${file.kind}`}>{file.kind === 'added' ? 'A' : file.kind === 'deleted' ? 'D' : 'M'}</span><span>{file.relativePath}</span>{file.applied ? <Check size={12} aria-label="已应用" /> : null}</button>)}</nav>
    {selected ? <>
      <div className="agent-review-file-heading">
        <span title={selected.relativePath}>{selected.relativePath}</span>
        {visible && !binary && (partial
          ? <strong className="agent-review-partial">部分差异</strong>
          : <><span className="agent-diff-count added">+{diff.added}</span><span className="agent-diff-count removed">−{diff.removed}</span></>)}
        <span className="agent-spacer" />
        {selected.canApply ? <button className="tonal" disabled={busy || refreshing || !visible} onClick={() => requestApply([selected])}><Check size={14} />接受本文件</button> : <small>{selected.reason ?? (selected.applied ? '已应用' : '')}</small>}
      </div>
      <div key={selected.file.fileId + ':' + page} className="agent-review-code" aria-label={selected.relativePath + ' 任务差异'} aria-busy={!visible && !previewError}>
        {previewError ? <div className="agent-review-empty" role="alert">{previewError}</div>
          : !visible ? <div className="agent-review-empty">正在读取差异…</div>
          : binary ? <div className="agent-review-empty">二进制文件无法显示文本差异。</div>
          : diff.rows.slice(page * PAGE_ROWS, (page + 1) * PAGE_ROWS).map((row, index) =>
            <div key={index} className={'agent-diff-line ' + row.kind}>
              <span className="agent-diff-number">{row.oldLine ?? ''}</span>
              <span className="agent-diff-number">{row.newLine ?? ''}</span>
              <span className="agent-diff-sign">{row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' '}</span>
              <code>{row.text || ' '}</code>
            </div>)}
      </div>
      {!binary && pages > 1 && <div className="agent-review-paging">
        <button disabled={page === 0} onClick={() => setPage(value => value - 1)}>上一页</button>
        <span>第 {page + 1} / {pages} 页</span>
        <button disabled={page + 1 >= pages} onClick={() => setPage(value => value + 1)}>下一页</button>
      </div>}
      {!binary && partial && <div className="agent-review-limit">
        <span>每侧仅预览前 128 KiB、最多 5,000 行。后续改动未显示，接受时将应用完整文件。</span>
        <button onClick={() => setFull(true)}>查看完整文件</button>
      </div>}
    </> : <div className="agent-review-empty">{review ? '任务副本没有内容变化。' : refreshing ? '正在读取任务修改…' : '无法读取任务修改，请刷新审查。'}</div>}
    {full && visible && <FullFile projectId={projectId} reviewId={reviewId} preview={visible} onClose={() => setFull(false)} />}
    {confirmation && <Modal title="接受未完整展示的修改？" className="agent-review-modal" onClose={() => setConfirmation(null)}>
      <p>将应用 {confirmation.files.length} 个文件的完整修改。以下文件的差异未完整展示。</p>
      <ul>{confirmation.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
      <div className="agent-form-actions">
        <button onClick={() => setConfirmation(null)}>返回审查</button>
        <button className="filled" onClick={() => { setConfirmation(null); void apply(confirmation.files); }}>确认接受完整修改</button>
      </div>
    </Modal>}
    {error ? <div className="agent-notice error" role="alert"><TriangleAlert size={16} />{error}</div> : null}{notice ? <div className="agent-notice good" role="status">{notice}</div> : null}
    {confirmDiscard ? <div className="agent-notice"><div>删除任务副本及未应用结果。原项目、暂存区和未保存文档保持原样。<div className="agent-button-row"><button disabled={busy} onClick={() => setConfirmDiscard(false)}>保留副本</button><button className="danger" disabled={busy} onClick={() => void discard()}>确认放弃副本</button></div></div></div> : null}
    <footer className="agent-review-footer"><button className="outline-button" disabled={busy} onClick={() => setConfirmDiscard(true)}><Trash2 size={14} />放弃任务副本</button><span className="agent-spacer" /><button className="filled" disabled={busy || refreshing || !visible || !review?.files.some(file => file.canApply)} onClick={() => requestApply(review!.files.filter(file => file.canApply))}><Check size={15} />{busy ? '正在应用…' : '接受全部'}</button></footer>
  </section>, host);
}
