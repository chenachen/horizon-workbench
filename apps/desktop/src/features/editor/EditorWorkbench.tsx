import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, ChevronRight, Code2, Columns2, FileCode2, FileText, MoreHorizontal, PanelLeft, Save, Search, X } from 'lucide-react';
import { call, subscribe } from '../../bridge';
import { errorMessage, type DiskComparison, type EditorBuffer, type EditorPreferences } from '../../../../../packages/editor/src/types';
import { useSettings } from '../settings/AppearanceProvider';
import { defaultShortcuts, shortcutDisplay } from '../settings/shortcuts';
import { platform } from '../../platform';
import { usePluginEnabled } from '../plugins/service';
import { editorStore, useEditor } from './store';
import { editorCommands } from './commands';
import { FileKindIcon } from './FileKindIcon';
import { tabLabels } from './tabLabels';
import { RecoveryNotice } from './RecoveryNotice';
import { Loading, Modal } from '../../components/Modal';
import { FileRecovery } from './FileRecovery';
import './editor.css';
const CodeSurface = lazy(() => import('./CodeSurface'));
const Preview = lazy(() => import('./Preview'));
export type EditorWorkbenchProps = { projectId: string; projectEpoch: number; onQuickOpen?: () => void; onRevealEditor?: () => void; onToggleSidebar?: () => void; previewEnabled?: boolean; editorPreferences?: EditorPreferences };
function CloseDialog() {
  const snapshot = useEditor(), pending = snapshot.pendingClose;
  const [busy, setBusy] = useState(false), cancel = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  useEffect(() => { if (!pending) return; returnFocus.current = document.activeElement as HTMLElement; cancel.current?.focus(); return () => { const target = returnFocus.current; if (target?.isConnected && target !== document.body) target.focus(); else void editorCommands.focus(); }; }, [pending]);
  if (!pending) return null;
  const buffer = editorStore.getBuffer(pending.projectId, pending.fileId); if (!buffer) return null;
  const close = async (decision: 'saved' | 'discard') => { setBusy(true); try { await editorStore.close(pending.fileId, decision, pending.projectId); } finally { setBusy(false); } };
  return <div className="editor-modal-backdrop close-document-backdrop"><section className="editor-close-dialog document-close-dialog" role="alertdialog" aria-modal="true" aria-labelledby="close-title" onKeyDown={e => { if (e.key === 'Escape' && !busy) editorStore.cancelClose(); if (e.key === 'Tab') { const nodes = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]; const first = nodes[0], last = nodes.at(-1); if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); } } }}><header><h2 id="close-title">保存对 {buffer.path.split('/').pop()} 的修改？</h2><button disabled={busy} onClick={() => editorStore.cancelClose()} aria-label="取消关闭文件"><X size={17} /></button></header><p>这个文件有未保存的编辑。关闭前，可以保存或放弃本次编辑。</p><code className="close-document-path">{buffer.path}</code>{buffer.error && <p className="editor-error" role="alert">{buffer.error}</p>}<div className="dialog-actions"><button ref={cancel} disabled={busy} onClick={() => editorStore.cancelClose()}>取消</button><button className="danger-text" disabled={busy} onClick={() => void close('discard')}>放弃本次编辑</button><button className="primary" disabled={busy} onClick={() => void close('saved')}>{busy ? '正在处理…' : <><Save size={14} />保存并关闭</>}</button></div></section></div>;
}
function LargeFile({ buffer }: { buffer: EditorBuffer }) {
  useEffect(() => { if (buffer.byteStart === undefined) void editorStore.loadChunk(buffer.fileId, buffer.projectId); }, [buffer.fileId, buffer.projectId]);
  const text = buffer.getText();
  const lineNumbers = useMemo(() => text ? text.split(/\r\n?|\n/).map((_, index) => index + 1).join('\n') : '', [text]);
  return <section className="large-file">
    <div className="large-file-notice"><FileText size={20} strokeWidth={1.5} /><div><h2 title={buffer.path}>大文件阅读模式 · {buffer.path.split('/').pop()}</h2><p>文件大小 {formatBytes(buffer.revision?.byteLength)}。每次最多读取 256 KiB，按顺序分块只读查看；当前仅载入部分内容，不能保存覆盖原文件。</p></div></div>
    <div className="large-file-range"><span>当前字节 {buffer.byteStart ?? '0'}—{buffer.byteEnd ?? '0'} <small>· 只读 · 当前分块内行号</small></span><div className="large-file-actions"><button disabled={buffer.loading || !buffer.cursor} onClick={() => void editorStore.loadChunk(buffer.fileId, buffer.projectId)}>{buffer.loading ? '正在读取…' : buffer.cursor ? '下一块' : '已到文件末尾'}</button><button onClick={() => void call('file_open_external', { fileId: buffer.fileId }, buffer.projectId).catch(editorStore.reportError)}>用系统应用打开</button></div></div>
    {buffer.error && <p className="editor-error">{buffer.error}</p>}<div className="large-file-content"><pre className="large-file-gutter" aria-hidden="true">{lineNumbers}</pre><pre tabIndex={0} aria-label="大文件当前分块，只读；左侧为当前分块内行号">{text}</pre></div>
  </section>;
}
const formatBytes = (bytes?: string) => { const size = Number(bytes ?? 0); return size >= 1048576 ? `${(size / 1048576).toFixed(1)} MiB` : `${(size / 1024).toFixed(1)} KiB`; };
export function EditorWorkbench({ projectId, projectEpoch, onQuickOpen, onRevealEditor, onToggleSidebar, previewEnabled = true, editorPreferences }: EditorWorkbenchProps) {
  const snapshot = useEditor(), project = snapshot.projects.get(projectId), buffer = editorStore.getActive(projectId);
  const loadState = editorStore.getProjectLoadState(projectId);
  const documentLoading = !buffer?.accessError && (!!buffer?.evicted || (!buffer && loadState !== undefined));
  const loadLabel = loadState === 'restoring' ? '正在恢复文件…' : '正在读取文件…';
  const editorEnabled = usePluginEnabled('horizon.editor', projectId);
  const { settings } = useSettings(projectId);
  const effective = settings?.effective ?? {};
  const shortcuts = { ...defaultShortcuts, ...(effective.shortcuts as Record<string, string> ?? {}) };
  const openShortcut = shortcutDisplay(shortcuts['file.open']), saveShortcut = shortcutDisplay(shortcuts['file.save']), commandShortcut = shortcutDisplay(shortcuts['command.open']);
  // CodeMirror searchKeymap binds find to Mod-f independently of workbench shortcuts.
  const findShortcut = shortcutDisplay(platform === 'macos' ? 'Meta+F' : 'Ctrl+F');
  const preferences: EditorPreferences = editorPreferences ?? { autoSave: effective['editor.autoSave'] as EditorPreferences['autoSave'] ?? 'off', autoSaveDelay: Number(effective['editor.autoSaveDelay'] ?? 1000), wordWrap: effective['editor.wordWrap'] as EditorPreferences['wordWrap'] ?? 'off', tabSize: Number(effective['editor.tabSize'] ?? 2), insertSpaces: effective['editor.insertSpaces'] !== false, lineNumbers: effective['editor.lineNumbers'] !== false, fontFamily: String(effective['editor.fontFamily'] ?? 'Menlo') };
  const [preview, setPreview] = useState(false), [compare, setCompare] = useState<DiskComparison | null>(null), [compareOpen, setCompareOpen] = useState(false), [saveComparedConfirm, setSaveComparedConfirm] = useState(false), [reloadConfirm, setReloadConfirm] = useState(false), [saveAs, setSaveAs] = useState(false), [saveAsName, setSaveAsName] = useState(''), [savingAs, setSavingAs] = useState(false), [copyNotice, setCopyNotice] = useState('');
  const [narrowPreview, setNarrowPreview] = useState(false);
  const activeTab = useRef<HTMLButtonElement>(null), documentTabs = useRef<HTMLDivElement>(null);
  // The store mutates tab order and file paths in place. Recompute only when the paths change.
  const tabPaths = project?.tabs.map(id => editorStore.getBuffer(projectId, id)!.path).join('\0');
  const labels = useMemo(() => tabPaths ? tabLabels(tabPaths.split('\0')) : [], [tabPaths]);
  const [tabMenu, setTabMenu] = useState<string | null>(null);
  useEffect(() => { activeTab.current?.parentElement?.scrollIntoView({ inline: 'nearest', block: 'nearest' }); setCompare(null); setCompareOpen(false); setSaveComparedConfirm(false); setReloadConfirm(false); setSaveAs(false); setNarrowPreview(false); }, [buffer?.key]);
  useEffect(() => {
    const tabs = documentTabs.current; if (!tabs) return;
    let width = -1;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      activeTab.current?.parentElement?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    });
    observer.observe(tabs);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { if (editorEnabled && buffer?.evicted && !buffer.accessError) void editorStore.openFile(buffer.fileId, { projectId, preview: buffer.preview }); }, [editorEnabled, projectId, buffer?.key, buffer?.evicted, !!buffer?.accessError]);
  useEffect(() => {
    setTabMenu(null);
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector('[aria-modal="true"],dialog[open]')) return;
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === 'Tab') {
        const tabs = documentTabs.current;
        if (!tabs || tabs.closest('[hidden],[inert]') || getComputedStyle(tabs).visibility !== 'visible' ||
            document.querySelector('#agent-review-slot:not([hidden]) > *')) return;
        if (!editorStore.getSnapshot().projects.get(projectId)?.tabs.length) return;
        event.preventDefault();
        onRevealEditor?.();
        editorStore.nextTab(event.shiftKey ? -1 : 1, projectId);
      }
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, [projectId, onRevealEditor]);
  useEffect(() => { let closed = false, close: (() => Promise<unknown>) | undefined; void subscribe<{ scope?: { projectId?: string }; entityId?: string; change?: string }>(['horizon.document.v1', 'horizon.files.v1'], event => { if (event.scope?.projectId !== projectId || event.change === 'upsert') return; void editorStore.externalChanged(projectId, event.entityId); }, projectId).then(subscription => { if (closed) void subscription.close(); else close = subscription.close; }).catch(editorStore.reportError); return () => { closed = true; void close?.(); }; }, [projectId, projectEpoch]);
  useEffect(() => { const checkpoint = () => { if (document.visibilityState === 'hidden') void editorStore.flushDrafts(projectId).catch(editorStore.reportError); }; document.addEventListener('visibilitychange', checkpoint); return () => document.removeEventListener('visibilitychange', checkpoint); }, [projectId]);
  const comparison = compare && compare.projectId === projectId && compare.fileId === buffer?.fileId && compare.documentId === buffer.meta?.documentId ? compare : null;
  const compareDisk = async () => { if (!buffer?.meta) return; try { const result = await editorStore.readDiskComparison(buffer.fileId, projectId); if (result) { setCompare(result); setCompareOpen(true); } } catch (e) { editorStore.reportError(e); } };
  const saveCompared = async () => { if (!comparison) return; try { await editorStore.saveComparedDisk(comparison); } finally { setSaveComparedConfirm(false); setCompareOpen(false); setCompare(null); } };
  const saveCopy = async () => { if (!buffer?.meta || !saveAsName.trim()) return; setSavingAs(true); try { const pick = await call<{ selectionToken: string | null }>('project_pick_directory'); if (!pick.selectionToken) return; const result = await call<{ file: { fileId: string; displayPath: string } }>('document_save_as', { documentId: buffer.meta.documentId, editorRevision: buffer.version, text: buffer.getText(), encoding: buffer.meta.encoding.startsWith('utf16') ? 'utf8' : buffer.meta.encoding, eol: buffer.meta.eol === 'crlf' ? 'crlf' : 'lf', destinationSelectionToken: pick.selectionToken, name: saveAsName.trim(), expectedDestinationRevision: null }, projectId); setSaveAs(false); setCopyNotice(`副本 ${result.file.displayPath} 已保存。原文件与当前编辑保持原状。`); if (result.file.fileId !== buffer.fileId) await editorStore.openFile(result.file.fileId, { projectId }); } catch (e) { editorStore.reportError(e); } finally { setSavingAs(false); } };
  const image = !!buffer && /\.(png|jpe?g|webp)$/i.test(buffer.path), canPreview = image || !!buffer && buffer.mode === 'editor' && !buffer.simplified && /\.(md|markdown|json)$/i.test(buffer.path);
  const fileUnavailable = !!buffer?.accessError && (buffer.mode === 'unavailable' || !!buffer.evicted);
  const recovery = buffer?.accessError ? <FileRecovery key={buffer.key} buffer={buffer} onSaveCopy={buffer.meta && !buffer.evicted ? () => { setSaveAsName(buffer.path.split('/').pop() ?? '副本'); setSaveAs(true); } : undefined} /> : null;
  const editorToolbar = buffer && !fileUnavailable ? <div className="editor-file-toolbar"><div className="editor-breadcrumb" title={buffer.path}>{buffer.path.split('/').map((part, i) => <span key={i}>{i > 0 && <ChevronRight size={11} />}{part}</span>)}</div><div><button title="查找与替换" aria-label="查找与替换" onClick={() => void editorCommands.find()} disabled={buffer.mode !== 'editor'}><Search size={14} /></button>{canPreview && previewEnabled && !image && <button title="切换预览" aria-label="切换预览" aria-pressed={preview} onClick={() => { setPreview(v => !v); setNarrowPreview(true); }}><Columns2 size={15} /></button>}<button title={buffer.meta?.readOnly ? '当前文件只读' : buffer.mode !== 'editor' ? '当前内容不支持编辑' : saveShortcut ? `保存 ${saveShortcut}` : '保存'} aria-label="保存文件" disabled={!buffer.dirty || buffer.saving || buffer.proposalPending || buffer.meta?.readOnly || buffer.mode !== 'editor'} onClick={() => void editorStore.save(buffer.fileId, projectId)}><ArrowDownToLine size={14} /><span>{buffer.saving ? '保存中' : '保存'}</span></button></div></div> : null;
  return <section className="editor-workbench" aria-label="编辑工作台"><div className="document-tabs-row">{onToggleSidebar && <button className="editor-sidebar-toggle" title="切换文件侧栏" aria-label="切换文件侧栏" onClick={onToggleSidebar}><PanelLeft size={16} /></button>}<div ref={documentTabs} className="document-tabs" role="tablist" aria-label="打开的文件">{project?.tabs.map((fileId, index) => { const b = editorStore.getBuffer(projectId, fileId)!; const active = fileId === project.activeFileId; const label = labels[index]; const description = b.path + (b.dirty ? ' · 未保存' : ''); return <div className={`document-tab${active ? ' active' : ''}${b.preview ? ' preview-tab' : ''}`} key={fileId} onContextMenu={event => { event.preventDefault(); setTabMenu(fileId); }}><button ref={active ? activeTab : undefined} id={`tab-${fileId}`} role="tab" aria-selected={active} aria-controls="editor-document-panel" tabIndex={active ? 0 : -1} title={description} aria-label={description} onClick={() => editorStore.activate(fileId, projectId)} onDoubleClick={() => editorStore.keep(fileId, projectId)} onKeyDown={e => { if (e.nativeEvent.isComposing) return; const tabs = project.tabs; const next = e.key === 'ArrowRight' ? (index + 1) % tabs.length : e.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null; if (next !== null) { e.preventDefault(); editorStore.activate(tabs[next], projectId); documentTabs.current?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus(); } }}><FileKindIcon projectId={projectId} path={b.path} /><span>{label.name}</span>{label.directory && <small className="tab-directory">{label.directory}</small>}{b.dirty && <span className="dirty-dot" aria-label="未保存">●</span>}</button><button className="tab-close" tabIndex={active ? 0 : -1} aria-label={`关闭 ${b.path}`} onClick={() => editorStore.requestClose(fileId, projectId)}><X size={12} /></button></div>; })}</div><button className="tab-menu-trigger" title="文件标签操作" aria-label="文件标签操作" disabled={!buffer} onClick={() => setTabMenu(tabMenu ? null : buffer?.fileId ?? null)}><MoreHorizontal size={15} /></button></div>
    {(documentLoading || (buffer?.mode !== 'editor' && buffer?.mode !== 'chunked')) && editorToolbar}
    <RecoveryNotice projectId={projectId} projectEpoch={projectEpoch} />
    {copyNotice && <div className="editor-notice" role="status">{copyNotice}<button onClick={() => setCopyNotice('')}>关闭</button></div>}
    {snapshot.error && <div className="editor-error" role="alert">{snapshot.error}<button onClick={editorStore.clearError}>关闭</button></div>}
    {!fileUnavailable && recovery}
    {buffer?.conflict && !buffer.accessError && <div className="editor-notice conflict-notice" role="status"><strong>磁盘文件已变化，当前编辑已保留。</strong><button disabled={buffer.saving} onClick={() => void compareDisk()}>比较磁盘内容</button>{comparison && <button disabled={buffer.saving || buffer.meta?.readOnly || buffer.composing || buffer.proposalPending} onClick={() => setSaveComparedConfirm(true)}>保存当前编辑到原文件…</button>}<button onClick={() => { setSaveAsName(buffer.path.split('/').pop() ?? '副本'); setSaveAs(true); }}>另存副本</button><button onClick={() => setReloadConfirm(true)}>放弃编辑并重新载入…</button></div>}
    {buffer?.error && !buffer.accessError && <div className="editor-error" role="alert">{buffer.error}<button onClick={() => void editorStore.save(buffer.fileId, projectId)} disabled={buffer.saving || !buffer.dirty}>重试保存</button></div>}
    {!fileUnavailable && buffer?.meta?.readOnly && <div className="editor-notice">只读：{buffer.simplified ? '文件较大或包含超长行，已切换为简化阅读。' : buffer.meta.eol === 'mixed' ? '混合换行，另存副本后编辑。' : '当前编码或文件权限不支持写入。'}<button onClick={() => { setSaveAsName(buffer.path.split('/').pop() ?? '副本'); setSaveAs(true); }}>另存副本</button></div>}
    {!fileUnavailable && buffer?.simplified && <div className="editor-notice">简化阅读 · {formatBytes(buffer.meta?.baseDiskRevision.byteLength)}：大文件或超长行，已关闭语法分析与折叠。{buffer.meta?.readOnly ? '当前只读。' : '可使用基础编辑。'}</div>}
    {buffer?.checkpointError && <div className="editor-error" role="alert">恢复草稿写入失败：{buffer.checkpointError}。文本仍在当前编辑器，请保存文件。<button onClick={() => void editorStore.flushDrafts(projectId).catch(editorStore.reportError)}>重试恢复草稿</button></div>}
    {!fileUnavailable && preview && canPreview && previewEnabled && !image && <div className="preview-mode-switch" aria-label="源码与预览"><button aria-pressed={!narrowPreview} onClick={() => setNarrowPreview(false)}>源码</button><button aria-pressed={narrowPreview} onClick={() => setNarrowPreview(true)}>预览</button><button className="preview-mode-close" onClick={() => setPreview(false)} aria-label="关闭预览"><X size={14} /></button></div>}
    <div id="editor-document-panel" className={`editor-document-panel${!fileUnavailable && !documentLoading && preview && canPreview && previewEnabled && !image ? ` with-preview${narrowPreview ? ' preview-show-preview' : ''}` : ''}`} role="tabpanel" aria-labelledby={buffer ? `tab-${buffer.fileId}` : undefined}><div className="code-region" style={{ display: buffer?.mode === 'editor' && !fileUnavailable && !documentLoading ? undefined : 'none' }}>{buffer?.mode === 'editor' && editorToolbar}<Suspense fallback={<Loading variant="editor" label="正在加载编辑器…" />}><CodeSurface projectId={projectId} preferences={preferences} /></Suspense></div>
      {fileUnavailable && recovery}
      {documentLoading && <Loading variant="editor" label={loadLabel} />}
      {!buffer && !documentLoading && <div className="editor-welcome"><div className="editor-welcome-icon"><Code2 size={42} strokeWidth={1.2} /></div><h2>从一个文件开始</h2><p>选择左侧文件，或快速打开项目中的内容。</p><button className="primary" onClick={onQuickOpen}><Search size={15} />快速打开 {openShortcut ? <kbd>{openShortcut}</kbd> : null}</button><div className="editor-shortcut-hints">{saveShortcut ? <span>保存 <kbd>{saveShortcut}</kbd></span> : null}<span>查找 <kbd>{findShortcut}</kbd></span>{commandShortcut ? <span>命令 <kbd>{commandShortcut}</kbd></span> : null}</div></div>}
      {!fileUnavailable && !buffer?.evicted && buffer?.mode === 'chunked' && <LargeFile buffer={buffer} />}
      {!fileUnavailable && !buffer?.evicted && buffer?.mode === 'unsupported' && !(image && previewEnabled) && <div className="editor-welcome"><FileCode2 size={36} /><h2>{buffer.reason === 'encoding' ? '不支持此文件编码' : '二进制文件'}</h2><p>此内容不能作为文本保存。</p><button onClick={() => void call('file_open_external', { fileId: buffer.fileId }, projectId).catch(editorStore.reportError)}>用系统应用打开</button></div>}
      {buffer && !fileUnavailable && !documentLoading && canPreview && previewEnabled && (preview || image) && <Suspense fallback={<p className="editor-empty">正在加载预览…</p>}><Preview buffer={buffer} onClose={image ? undefined : () => setPreview(false)} /></Suspense>}
    </div>
    {compareOpen && comparison && buffer && <section className="disk-compare" aria-label="外部修改比较"><header><strong>当前编辑与磁盘内容</strong><span><button disabled={buffer.saving || buffer.meta?.readOnly || buffer.composing || buffer.proposalPending} onClick={() => { setCompareOpen(false); setSaveComparedConfirm(true); }}>保存当前编辑到原文件…</button><button onClick={() => setCompareOpen(false)} aria-label="关闭比较，继续编辑"><X size={16} /></button></span></header><div><section><h3>当前未保存编辑</h3><pre>{buffer.getText()}</pre></section><section><h3>磁盘内容</h3><pre>{comparison.text}</pre></section></div></section>}
    {saveComparedConfirm && comparison && buffer && <Modal title="保存当前编辑到原文件？" onClose={() => { if (!buffer.saving) setSaveComparedConfirm(false); }}><p>将当前编辑写回“{buffer.path}”，替换刚比较的磁盘版本。若磁盘再次变化，保存会停止，请重新比较。</p><div className="dialog-actions"><button autoFocus disabled={buffer.saving} onClick={() => setSaveComparedConfirm(false)}>取消</button><button className="primary" disabled={buffer.saving || buffer.composing || buffer.proposalPending} onClick={() => void saveCompared()}>{buffer.saving ? '保存中…' : '保存当前编辑到原文件'}</button></div></Modal>}
    {reloadConfirm && buffer && <div className="editor-modal-backdrop"><section className="editor-close-dialog" role="alertdialog" aria-modal="true" aria-label="放弃本次编辑"><h2>放弃本次编辑并重新载入？</h2><p>“{buffer.path}”将恢复为当前磁盘内容。</p><button autoFocus onClick={() => setReloadConfirm(false)}>取消</button><button onClick={() => { void editorStore.reload(buffer.fileId, true, projectId); setReloadConfirm(false); setCompare(null); setCompareOpen(false); }}>放弃并重新载入</button></section></div>}
    {saveAs && <div className="editor-modal-backdrop"><form className="editor-close-dialog" role="dialog" aria-modal="true" aria-label="另存副本" onSubmit={e => { e.preventDefault(); void saveCopy(); }}><h2>另存副本</h2><label>文件名<input autoFocus value={saveAsName} onChange={e => setSaveAsName(e.target.value)} /></label><p>下一步选择保存目录，已有同名文件不会被覆盖。混合换行将转为 LF，非 UTF-8 文档转为 UTF-8；原文件不变。</p><button type="button" disabled={savingAs} onClick={() => setSaveAs(false)}>取消</button><button disabled={savingAs || !saveAsName.trim()} type="submit">{savingAs ? '正在保存…' : '选择目录并保存'}</button></form></div>}
    {tabMenu && project && <div className="document-tab-menu" role="menu" aria-label="文件标签操作" onKeyDown={event => { if (event.key === 'Escape') setTabMenu(null); }}>
      <strong>{editorStore.getBuffer(projectId, tabMenu)?.path.split('/').pop()}</strong>
      <button role="menuitem" onClick={() => { editorStore.keep(tabMenu, projectId); setTabMenu(null); }}>固定标签</button>
      <button role="menuitem" disabled={project.tabs.indexOf(tabMenu) <= 0} onClick={() => { editorStore.moveTab(tabMenu, -1, projectId); setTabMenu(null); }}>向左移动</button>
      <button role="menuitem" disabled={project.tabs.indexOf(tabMenu) >= project.tabs.length - 1} onClick={() => { editorStore.moveTab(tabMenu, 1, projectId); setTabMenu(null); }}>向右移动</button>
      <button role="menuitem" onClick={() => { editorStore.requestClose(tabMenu, projectId); setTabMenu(null); }}>关闭</button>
      <button role="menuitem" onClick={() => { editorStore.requestCloseMany(project.tabs.filter(id => id !== tabMenu), projectId); setTabMenu(null); }}>关闭其他文件</button>
      <button role="menuitem" onClick={() => { editorStore.requestCloseMany(project.tabs, projectId); setTabMenu(null); }}>关闭全部文件</button>
      <button role="menuitem" onClick={() => setTabMenu(null)}>取消</button>
    </div>}
    <CloseDialog />
  </section>;
}
