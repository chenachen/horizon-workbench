import type { ChangeSet } from '@codemirror/state';
import { bufferKey, errorMessage, type DiskComparison, type DiskRevision, type EditorBuffer, type EditorDocumentChange, type EditorProject, type EditorSnapshot, type EditorTransport, type FileAccessError, type FileRef, type FileRelocationPlan, type FileRelocationResult, type OpenDocument, type ProjectSession, type RecoveryDraft, type SaveResult, type Selection } from './types';
import { beginEditorOpen } from './metrics';
import { clampSelection, editorTextLength } from './selection';

export type RestoreTicket = { readonly epoch: number; readonly generation: number };
type OpenIntent = { fileId: string; preview: boolean; line?: number; column?: number; version: number };
type PendingOpen = { ticket: RestoreTicket; intent?: OpenIntent; promise: Promise<EditorBuffer | undefined> };
const fileAccessError = (error: unknown): FileAccessError => ({ code: typeof error === 'object' && error && 'code' in error ? String(error.code) : 'IO_ERROR', message: errorMessage(error) });

/** Text belongs to document models; snapshots publish metadata only, not each keystroke. */
export class EditorStore {
  private buffers = new Map<string, EditorBuffer>();
  private projects = new Map<string, EditorProject>();
  private detachedProjects = new Set<string>();
  private projectGenerations = new Map<string, number>();
  private pendingSessions = new Map<string, ProjectSession>();
  private restoringSessions = new Map<string, RestoreTicket>();
  private listeners = new Set<() => void>();
  private editListeners = new Set<(key: string) => void>();
  private documentChangeListeners = new Set<(event: EditorDocumentChange) => void>();
  private rekeyListeners = new Set<(previousKey: string, buffer: EditorBuffer, preserveHistory: boolean) => void>();
  private saves = new Map<string, Promise<boolean>>();
  private diskComparisons = new WeakMap<DiskComparison, EditorBuffer>();
  private checkpoints = new Map<string, Promise<void>>();
  private opens = new Map<string, PendingOpen>();
  private latestReload = new WeakMap<EditorBuffer, RestoreTicket>();
  private navigation = new Map<string, OpenIntent>();
  private draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private maxDraftTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private marks = new Map<string, Promise<unknown>>();
  private sessionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sessionWrites = new Map<string, Promise<void>>();
  private closeQueue: { projectId: string; fileId: string }[] = [];
  private processingCloseQueue = false;
  private snapshot: EditorSnapshot = { revision: 0, activeProjectId: null, projects: this.projects, buffers: this.buffers, pendingClose: null, error: null };
  constructor(private transport: EditorTransport, private cleanLimit = 20, private cleanBytesLimit = 64 * 1024 * 1024) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  subscribeEdits = (listener: (key: string) => void) => { this.editListeners.add(listener); return () => { this.editListeners.delete(listener); }; };
  subscribeDocumentChanges = (listener: (event: EditorDocumentChange) => void) => { this.documentChangeListeners.add(listener); return () => { this.documentChangeListeners.delete(listener); }; };
  subscribeRekeys = (listener: (previousKey: string, buffer: EditorBuffer, preserveHistory: boolean) => void) => { this.rekeyListeners.add(listener); return () => { this.rekeyListeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;
  getBuffer = (projectId: string, fileId: string) => this.buffers.get(bufferKey(projectId, fileId));
  private nextNavigation(project: EditorProject) {
    return project.navigationVersion = (project.navigationVersion ?? 0) + 1;
  }
  private selectFile(project: EditorProject, fileId: string, version = this.nextNavigation(project)) {
    project.activeFileId = fileId;
    project.activationVersion = version;
    project.recentFileIds = [fileId, ...(project.recentFileIds ?? []).filter(id => id !== fileId)].slice(0, 100);
  }
  getActive = (projectId = this.snapshot.activeProjectId ?? '') => { const file = this.projects.get(projectId)?.activeFileId; return file ? this.getBuffer(projectId, file) : undefined; };
  getProjectLoadState = (projectId: string): 'restoring' | 'opening' | undefined => {
    const restoring = this.restoringSessions.get(projectId);
    if (restoring && this.projectIsLive(projectId, restoring)) return 'restoring';
    const prefix = bufferKey(projectId, '');
    for (const [key, opening] of this.opens) if (key.startsWith(prefix) && this.projectIsLive(projectId, opening.ticket)) return 'opening';
    return undefined;
  };
  private emit(error: string | null = this.snapshot.error) { this.snapshot = { ...this.snapshot, revision: this.snapshot.revision + 1, projects: this.projects, buffers: this.buffers, error }; this.listeners.forEach(fn => fn()); }
  reportError = (error: unknown) => this.emit(errorMessage(error));
  clearError = () => this.emit(null);
  captureRestoreTicket = (projectId: string, expectedEpoch: number): RestoreTicket | undefined => {
    const project = this.projects.get(projectId);
    return project?.epoch === expectedEpoch ? { epoch: expectedEpoch, generation: this.projectGenerations.get(projectId) ?? 0 } : undefined;
  };
  private ticketMatches(projectId: string, ticket: RestoreTicket) {
    return this.projects.get(projectId)?.epoch === ticket.epoch && (this.projectGenerations.get(projectId) ?? 0) === ticket.generation;
  }
  private projectIsLive(projectId: string, ticket: RestoreTicket) { return this.ticketMatches(projectId, ticket) && !this.detachedProjects.has(projectId); }
  setProject = (id: string, epoch: number, session?: ProjectSession) => {
    const old = this.snapshot.activeProjectId;
    if (old && old !== id) void this.flushDrafts(old).catch(this.reportError);
    let project = this.projects.get(id);
    if (!project) { project = { id, epoch, tabs: [], activeFileId: null, expanded: new Set(session?.expandedEntryIds ?? []), searchDraft: session?.searchDraft ?? '', restored: false }; this.projects.set(id, project); }
    else if (project.epoch !== epoch) { this.projectGenerations.set(id, (this.projectGenerations.get(id) ?? 0) + 1); this.navigation.delete(id); }
    project.epoch = epoch; this.snapshot = { ...this.snapshot, activeProjectId: id }; this.emit();
    if (session && !project.restored) this.pendingSessions.set(id, session);
  };
  /** The host calls this only after the editor's view activation has succeeded. */
  restoreProjectSession = async (projectId: string, ticket = this.captureRestoreTicket(projectId, this.projects.get(projectId)?.epoch ?? -1)) => {
    const project = this.projects.get(projectId), session = this.pendingSessions.get(projectId);
    if (!project || !ticket || !this.ticketMatches(projectId, ticket)) return;
    const restoring = this.restoringSessions.get(projectId);
    if (restoring && restoring.epoch === ticket.epoch && restoring.generation === ticket.generation) return;
    const reattached = this.detachedProjects.delete(projectId);
    if (!session || project.restored) {
      const active = this.getActive(projectId);
      if (active?.evicted) await this.openFile(active.fileId, { projectId, preview: active.preview });
      if (reattached && this.projectIsLive(projectId, ticket)) this.persistSession(projectId);
      return;
    }
    this.restoringSessions.set(projectId, ticket);
    // The activation response carries paths and positions. Reuse the evicted-tab
    // path to defer reading every other document until it is selected.
    const activeAtStart = project.activeFileId, navigation = this.navigation.get(projectId);
    const restoreVersion = this.nextNavigation(project);
    const tabOrder = new Set<string>();
    for (const tab of session.tabs) {
      const { fileId } = tab;
      tabOrder.add(fileId);
      const key = bufferKey(projectId, fileId);
      if (!this.buffers.has(key)) this.buffers.set(key, {
        key, projectId, fileId, path: tab.displayPath ?? fileId, mode: 'unavailable', evicted: true,
        preview: !tab.pinned, selection: tab.selection, scrollTop: tab.scrollTop,
        simplified: false, dirty: false, saving: false, conflict: false, loading: false,
        version: 0, savedVersion: 0, contentVersion: 0, checkpointVersion: -1, lastUsed: 0, getText: () => '',
      });
    }
    for (const id of project.tabs) tabOrder.add(id);
    project.tabs = [...tabOrder];
    const target = activeAtStart ?? (session.activeFileId && tabOrder.has(session.activeFileId) ? session.activeFileId : project.tabs[0]);
    this.emit();
    try {
      const tab = target && this.getBuffer(projectId, target);
      if (tab && tab.evicted) {
        beginEditorOpen(projectId, tab.fileId, 'cold');
        await this.openFile(tab.fileId, { projectId, preview: tab.preview, activate: false });
      }
      if (!this.projectIsLive(projectId, ticket)) return;
      if (target && project.activeFileId === activeAtStart && this.navigation.get(projectId) === navigation && this.getBuffer(projectId, target)) {
        this.selectFile(project, target, restoreVersion);
      }
      project.restored = true; if (this.pendingSessions.get(projectId) === session) this.pendingSessions.delete(projectId);
    } finally {
      if (this.restoringSessions.get(projectId) === ticket) { this.restoringSessions.delete(projectId); this.emit(); }
      if (this.projectIsLive(projectId, ticket)) this.persistSession(projectId);
    }
  };
  openFile = async (fileId: string, options: { projectId?: string; preview?: boolean; line?: number; column?: number; activate?: boolean } = {}): Promise<EditorBuffer | undefined> => {
    const projectId = options.projectId ?? this.snapshot.activeProjectId;
    if (!projectId || !this.projects.has(projectId) || this.detachedProjects.has(projectId)) return;
    const key = bufferKey(projectId, fileId), project = this.projects.get(projectId)!;
    const ticket = this.captureRestoreTicket(projectId, project.epoch)!;
    let buffer = this.buffers.get(key);
    if (options.activate !== false) beginEditorOpen(projectId, fileId, buffer && !buffer.evicted && buffer.mode !== 'unavailable' ? 'warm' : 'cold');
    if (buffer && !buffer.evicted && buffer.mode !== 'unavailable') { if (!options.preview) buffer.preview = false; if (options.activate !== false) this.activate(fileId, projectId); if (options.line !== undefined) { buffer.reveal = { line: options.line, column: options.column ?? 0, nonce: Date.now() }; this.emit(); } return buffer; }
    const intent = options.activate === false ? undefined : {
      fileId, preview: !!options.preview, line: options.line, column: options.column, version: this.nextNavigation(project),
    };
    if (intent) this.navigation.set(projectId, intent);
    const existing = this.opens.get(key);
    if (existing && existing.ticket.epoch === ticket.epoch && existing.ticket.generation === ticket.generation) { if (intent) existing.intent = intent; return existing.promise; }
    if (buffer?.accessError) { buffer.loading = true; this.emit(); }
    let pending: PendingOpen | undefined;
    const activation = () => {
      const requested = pending?.intent ?? intent;
      return requested && (this.navigation.get(projectId) === requested || !project.activeFileId) ? requested : undefined;
    };
    const opening: Promise<EditorBuffer | undefined> = (async () => {
      try {
        const draft = buffer?.evicted && buffer.recoveryPending && buffer.checkpointId ? await this.transport.call<RecoveryDraft>('recovery_read', { checkpointId: buffer.checkpointId }, projectId) : undefined;
        if (!this.projectIsLive(projectId, ticket)) return;
        const result = await this.transport.call<OpenDocument>('document_open', { fileId, mode: 'auto' }, projectId);
        if (!this.projectIsLive(projectId, ticket)) return;
        if (activation()?.preview && (!buffer || (buffer.preview && this.buffers.get(key) === buffer))) {
          const previous = project.tabs.map(f => this.getBuffer(projectId, f)).find(b => b?.fileId !== fileId && b?.preview && !b.dirty && !b.saving);
          if (previous) await this.closeTab(previous.fileId, 'saved', projectId, true);
          if (!this.projectIsLive(projectId, ticket)) return;
        }
        // The tab may be closed while reading. Release the cold handle, unless
        // another live buffer now owns it, and honor any subsequent reopen.
        const closedWhileReading = buffer && this.buffers.get(key) !== buffer;
        if (closedWhileReading && this.buffers.has(key)) return;
        const previous = buffer;
        const requested = pending?.intent ?? intent;
        const preview = previous ? previous.preview && (requested?.preview ?? true) : requested?.preview ?? !!options.preview;
        if (closedWhileReading || (preview && !previous && requested && !activation() && project.activeFileId)) {
          if (result.mode === 'editor') await this.transport.call('document_close', { documentId: result.meta.documentId, expectedEditorRevision: result.meta.editorRevision, decision: 'saved' }, projectId);
          if (!this.projectIsLive(projectId, ticket)) return;
          const latest = pending?.intent;
          if (latest && this.navigation.get(projectId) === latest) {
            if (this.opens.get(key)?.ticket === ticket) this.opens.delete(key);
            return this.openFile(fileId, { projectId, ...latest });
          }
          return;
        }
        buffer = this.fromOpen(projectId, fileId, result, preview);
        if (previous) { buffer.selection = clampSelection(previous.selection, editorTextLength(buffer.getText())); buffer.scrollTop = previous.scrollTop; buffer.contentVersion = previous.contentVersion + 1; }
        if (draft && buffer.meta && buffer.mode === 'editor') {
          buffer.conflict = buffer.meta.baseDiskRevision.token !== draft.baseDiskRevision.token;
          buffer.meta.baseDiskRevision = draft.baseDiskRevision; buffer.getText = () => draft.text; buffer.dirty = true; buffer.preview = false;
          buffer.version = Math.max(buffer.version + 1, draft.editorRevision); buffer.selection = clampSelection(draft.selection, editorTextLength(draft.text));
          await this.transport.call('document_mark_dirty', { documentId: buffer.meta.documentId, editorRevision: buffer.version, dirty: true }, projectId);
          if (!this.projectIsLive(projectId, ticket)) return;
          await this.checkpoint(buffer);
          if (!this.projectIsLive(projectId, ticket)) return;
          if (draft.checkpointId !== buffer.checkpointId) await this.transport.call('recovery_resolve', { checkpointId: draft.checkpointId, replacementDocumentId: buffer.meta.documentId }, projectId);
          if (!this.projectIsLive(projectId, ticket)) return;
        }
        const location = pending?.intent ?? options;
        if (location.line !== undefined) buffer.reveal = { line: location.line, column: location.column ?? 0, nonce: Date.now() };
        this.buffers.set(key, buffer); if (!project.tabs.includes(fileId)) project.tabs.push(fileId);
        const active = activation();
        if (active) this.selectFile(project, fileId, active.version);
        this.emit(null); this.persistSession(projectId); this.evictClean();
        return buffer;
      } catch (error) {
        if (!this.projectIsLive(projectId, ticket) || this.snapshot.activeProjectId !== projectId || (buffer && !this.buffers.has(key))) return undefined;
        const file = typeof error === 'object' && error && 'details' in error ? (error as { details?: { file?: FileRef } }).details?.file : undefined;
        if (!buffer && file?.projectId === projectId && file.fileId === fileId && typeof file.displayPath === 'string') {
          buffer = { key, projectId, fileId, path: file.displayPath, mode: 'unavailable', simplified: false, dirty: false, saving: false, conflict: false, preview: false, loading: false, version: 0, savedVersion: 0, contentVersion: 0, selection: { anchor: 0, head: 0 }, scrollTop: 0, getText: () => '', checkpointVersion: -1, lastUsed: Date.now() };
          this.buffers.set(key, buffer); if (!project.tabs.includes(fileId)) project.tabs.push(fileId);
        }
        if (buffer) {
          if (file?.projectId === projectId && file.fileId === fileId && file.displayPath) buffer.path = file.displayPath;
          buffer.loading = false; buffer.accessError = fileAccessError(error);
          const active = activation();
          if (active) { project.activeFileId = fileId; project.activationVersion = active.version; }
          this.emit(null); this.persistSession(projectId); return buffer;
        }
        this.reportError(error); return undefined;
      }
    })();
    pending = { ticket, intent, promise: opening };
    this.opens.set(key, pending); this.emit();
    try { return await opening; }
    finally { if (this.opens.get(key)?.ticket === ticket) { this.opens.delete(key); this.emit(); } }
  };
  prepareFileRelocation = async (fileId: string, projectId: string): Promise<FileRelocationPlan | null> => {
    const buffer = this.getBuffer(projectId, fileId);
    if (!buffer || buffer.closing || buffer.saving || buffer.composing || buffer.proposalPending) throw new Error('文档正在处理，请稍后重新定位。');
    buffer.proposalPending = true; this.emit();
    try {
      await this.marks.get(buffer.key);
      if (buffer.dirty) do { await this.checkpoint(buffer); } while (buffer.dirty && buffer.checkpointVersion !== buffer.version);
      const result = await this.transport.call<{ plan: FileRelocationPlan | null }>('document_relocate_prepare', { fileId, ...(buffer.meta ? { documentId: buffer.meta.documentId, expectedEditorRevision: buffer.version } : {}) }, projectId);
      if (!result.plan) this.cancelFileRelocation(fileId, projectId);
      return result.plan;
    } catch (error) { this.cancelFileRelocation(fileId, projectId); throw error; }
  };
  setProposalPending(buffer: EditorBuffer, pending: boolean) {
    buffer.proposalPending = pending;
    this.emit();
  }
  cancelFileRelocation = (fileId: string, projectId: string) => {
    const buffer = this.getBuffer(projectId, fileId);
    if (buffer?.proposalPending) this.setProposalPending(buffer, false);
  };
  retryFileAccess = async (fileId: string, projectId: string): Promise<boolean> => {
    const buffer = this.getBuffer(projectId, fileId);
    if (!buffer || buffer.saving || buffer.composing || buffer.proposalPending) return false;
    if (buffer.mode === 'unavailable' || buffer.evicted) { const opened = await this.openFile(fileId, { projectId }); return !!opened && !opened.accessError; }
    if (!buffer.dirty) { await this.reload(fileId, false, projectId); const current = this.getBuffer(projectId, fileId); return !!current && !current.accessError; }
    if (!buffer.meta) return false;
    buffer.loading = true; this.emit();
    try {
      const result = await this.transport.call<{ revision: NonNullable<EditorBuffer['revision']> }>('file_stat', { fileId }, projectId);
      buffer.error = undefined; buffer.accessError = undefined; buffer.conflict = result.revision.token !== buffer.meta.baseDiskRevision.token;
      return true;
    } catch (error) { buffer.accessError = fileAccessError(error); return false; }
    finally { buffer.loading = false; this.emit(); }
  };
  applyFileRelocation = async (plan: FileRelocationPlan, choice: FileRelocationResult['choice']): Promise<EditorBuffer> => {
    const { projectId, fileId } = plan.source, buffer = this.getBuffer(projectId, fileId), project = this.projects.get(projectId);
    if (!buffer || !project || !buffer.proposalPending) throw new Error('文档状态已变化，请重新选择文件。');
    if (choice === 'keepBuffer' && (!plan.dirty || !buffer.dirty || !plan.candidate.canKeepBuffer)) throw new Error('此文件不能关联当前编辑，请选择载入文件或另存副本。');
    const other = plan.candidate.fileId && this.getBuffer(projectId, plan.candidate.fileId);
    if (other && other !== buffer) throw new Error('选择的文件已在另一个标签中打开，请先处理并关闭那个标签。');
    try {
      const result = await this.transport.call<FileRelocationResult>('document_relocate_apply', { planId: plan.planId, digest: plan.digest, choice }, projectId);
      this.clearDraftTimers(buffer.key);
      const previousKey = buffer.key;
      let next: EditorBuffer;
      if (choice === 'keepBuffer' && result.opened.mode === 'editor') {
        next = buffer; next.fileId = result.file.fileId; next.key = bufferKey(projectId, next.fileId); next.path = result.file.displayPath; next.meta = result.opened.meta;
        next.conflict = false; next.savedContentIdentity = undefined;
      } else {
        next = this.fromOpen(projectId, result.file.fileId, result.opened, false);
        next.selection = clampSelection(buffer.selection, editorTextLength(next.getText())); next.scrollTop = buffer.scrollTop; next.contentVersion = buffer.contentVersion + 1;
      }
      next.error = undefined; next.accessError = undefined; next.checkpointError = undefined; next.proposalPending = false; buffer.proposalPending = false;
      this.buffers.delete(previousKey); this.buffers.set(next.key, next);
      project.tabs = project.tabs.map(id => id === fileId ? next.fileId : id);
      project.recentFileIds = project.recentFileIds?.filter(id => id !== fileId);
      if (project.activeFileId === fileId) this.selectFile(project, next.fileId);
      this.rekeyListeners.forEach(listener => listener(previousKey, next, choice === 'keepBuffer'));
      this.emit(null); this.persistSession(projectId); await this.flushSessions(projectId);
      return next;
    } catch (error) { buffer.proposalPending = false; this.emit(); throw error; }
  };
  private fromOpen(projectId: string, fileId: string, result: OpenDocument, preview: boolean): EditorBuffer {
    const text = result.mode === 'editor' ? result.text : '';
    return { key: bufferKey(projectId, fileId), projectId, fileId, path: result.mode === 'editor' ? result.meta.file.displayPath : result.file.displayPath, mode: result.mode,
      meta: result.mode === 'editor' ? result.meta : undefined, revision: result.mode === 'chunked' ? result.revision : undefined,
      simplified: result.mode === 'editor' && result.simplified, reason: result.mode === 'unsupported' ? result.reason : undefined,
      dirty: false, saving: false, conflict: false, preview, loading: false, version: result.mode === 'editor' ? result.meta.editorRevision : 0,
      savedVersion: result.mode === 'editor' ? result.meta.editorRevision : 0, contentVersion: 0, selection: { anchor: 0, head: 0 }, scrollTop: 0,
      getText: () => text, cursor: result.mode === 'chunked' ? result.cursor : undefined, checkpointVersion: -1, lastUsed: Date.now() };
  }
  activate = (fileId: string, projectId = this.snapshot.activeProjectId ?? '') => {
    const p = this.projects.get(projectId), b = this.getBuffer(projectId, fileId);
    if (!p || !b) return;
    if (b.evicted) { void this.openFile(fileId, { projectId, preview: b.preview }); return; }
    const intent = { fileId, preview: b.preview, version: this.nextNavigation(p) };
    this.navigation.set(projectId, intent);
    const pending = this.opens.get(bufferKey(projectId, fileId));
    if (pending) pending.intent = intent;
    beginEditorOpen(projectId, fileId, 'warm');
    this.selectFile(p, fileId, intent.version);
    b.lastUsed = Date.now(); this.evictClean(); this.emit(); this.persistSession(projectId);
  };
  keep = (fileId: string, projectId = this.snapshot.activeProjectId ?? '') => { const pending = this.opens.get(bufferKey(projectId, fileId)); if (pending?.intent) pending.intent.preview = false; const b = this.getBuffer(projectId, fileId); if (b) { b.preview = false; this.emit(); this.persistSession(projectId); } };
  nextTab = (direction: 1 | -1, projectId = this.snapshot.activeProjectId ?? '') => { const project = this.projects.get(projectId); if (!project?.tabs.length) return; const index = Math.max(0, project.tabs.indexOf(project.activeFileId ?? '')); this.activate(project.tabs[(index + direction + project.tabs.length) % project.tabs.length], projectId); };
  moveTab = (fileId: string, direction: 1 | -1, projectId = this.snapshot.activeProjectId ?? '') => { const project = this.projects.get(projectId); if (!project) return; const index = project.tabs.indexOf(fileId), target = index + direction; if (index < 0 || target < 0 || target >= project.tabs.length) return; [project.tabs[index], project.tabs[target]] = [project.tabs[target], project.tabs[index]]; this.emit(); this.persistSession(projectId); };
  private markDirty(buffer: EditorBuffer, dirty: boolean) {
    if (!buffer.meta) return Promise.resolve();
    const version = buffer.version, documentId = buffer.meta.documentId;
    const previous = this.marks.get(buffer.key), checkpoint = this.checkpoints.get(buffer.key);
    const next = Promise.all([previous?.catch(() => {}), checkpoint?.catch(() => {})]).then(() => this.transport.call('document_mark_dirty', { documentId, editorRevision: version, dirty }, buffer.projectId)).then(result => { if (!dirty && buffer.version === version) { buffer.checkpointId = undefined; buffer.checkpointVersion = -1; buffer.checkpointError = undefined; this.emit(); } return result; }).catch(error => { if ((error as { code?: string })?.code !== 'STALE_VERSION' || buffer.version === version) this.reportError(error); }).finally(() => { if (this.marks.get(buffer.key) === next) this.marks.delete(buffer.key); });
    this.marks.set(buffer.key, next); return next;
  }
  edited = (projectId: string, fileId: string, getText: () => string, selection: Selection, contentIdentity?: unknown, changes?: ChangeSet) => {
    const b = this.getBuffer(projectId, fileId); if (!b || b.mode !== 'editor' || b.meta?.readOnly) return;
    const previousContentIdentity = b.contentIdentity;
    b.getText = getText; b.contentIdentity = contentIdentity; b.selection = selection; b.version++; const wasDirty = b.dirty;
    b.dirty = b.conflict || !(contentIdentity !== undefined && b.savedContentIdentity !== undefined && b.contentEquals?.(contentIdentity, b.savedContentIdentity)); b.preview = false;
    if (this.documentChangeListeners.size) {
      const event: EditorDocumentChange = { buffer: b, key: b.key, version: b.version, previousContentIdentity, contentIdentity, changes };
      this.documentChangeListeners.forEach(listener => listener(event));
    }
    this.editListeners.forEach(listener => listener(b.key));
    if (wasDirty !== b.dirty) { this.emit(); if (!b.closing) void this.markDirty(b, b.dirty); }
    if (!b.dirty) { this.clearDraftTimers(b.key); b.checkpointError = undefined; return; }
    this.scheduleCheckpoint(b);
  };
  private clearDraftTimers(key: string) {
    for (const timers of [this.draftTimers, this.maxDraftTimers]) {
      clearTimeout(timers.get(key));
      timers.delete(key);
    }
  }
  private scheduleCheckpoint(b: EditorBuffer) {
    const old = this.draftTimers.get(b.key); if (old) clearTimeout(old);
    this.draftTimers.set(b.key, setTimeout(() => { this.draftTimers.delete(b.key); void this.checkpoint(b).catch(this.reportError); }, 2000));
    if (!this.maxDraftTimers.has(b.key)) this.maxDraftTimers.set(b.key, setTimeout(() => { this.maxDraftTimers.delete(b.key); void this.checkpoint(b).catch(this.reportError); }, 10000));
  };
  position = (projectId: string, fileId: string, selection: Selection, scrollTop?: number) => { const b = this.getBuffer(projectId, fileId); if (b) { b.selection = selection; if (scrollTop !== undefined) b.scrollTop = scrollTop; this.persistSession(projectId); } };
  private async checkpoint(b: EditorBuffer): Promise<void> {
    if (!b.dirty || !b.meta || b.checkpointVersion === b.version) return;
    const previous = this.checkpoints.get(b.key); if (previous) { await previous; if (b.checkpointVersion === b.version) return; }
    const version = b.version, text = b.getText();
    const pending = this.transport.call<{ checkpointId: string; editorRevision: number }>('document_checkpoint', { documentId: b.meta.documentId, editorRevision: version, baseDiskRevision: b.meta.baseDiskRevision, text, selection: b.selection }, b.projectId).then(result => { b.checkpointVersion = result.editorRevision; b.checkpointId = result.checkpointId; b.checkpointError = undefined; const timer = this.maxDraftTimers.get(b.key); if (timer) clearTimeout(timer); this.maxDraftTimers.delete(b.key); }).catch(error => { b.checkpointError = errorMessage(error); throw error; }).finally(() => { this.checkpoints.delete(b.key); this.emit(); });
    this.checkpoints.set(b.key, pending); return pending;
  }
  flushDrafts = async (projectId?: string) => { const buffers = [...this.buffers.values()].filter(b => b.dirty && (!projectId || b.projectId === projectId)); await Promise.all([this.flushSessions(projectId), ...buffers.map(async b => { const timer = this.draftTimers.get(b.key); if (timer) clearTimeout(timer); this.draftTimers.delete(b.key); await this.marks.get(b.key); do { await this.checkpoint(b); } while (b.dirty && b.checkpointVersion !== b.version); })]); };
  readDiskComparison = async (fileId: string, projectId = this.snapshot.activeProjectId ?? ''): Promise<DiskComparison | undefined> => {
    const b = this.getBuffer(projectId, fileId), project = this.projects.get(projectId);
    if (!b?.meta || !project || b.evicted) return;
    const ticket = this.captureRestoreTicket(projectId, project.epoch)!, documentId = b.meta.documentId;
    const result = await this.transport.call<{ text: string; revision: DiskRevision }>('document_disk_read', { documentId }, projectId);
    if (!this.projectIsLive(projectId, ticket) || this.getBuffer(projectId, fileId) !== b || b.meta?.documentId !== documentId) return;
    const comparison = { projectId, fileId, documentId, text: result.text, revision: result.revision };
    this.diskComparisons.set(comparison, b);
    return comparison;
  };
  /** Explicit confirmation replaces only the disk version shown in this comparison. */
  saveComparedDisk = (comparison: DiskComparison): Promise<boolean> => {
    const b = this.getBuffer(comparison.projectId, comparison.fileId);
    if (!b?.meta || this.diskComparisons.get(comparison) !== b || b.meta.documentId !== comparison.documentId || this.detachedProjects.has(comparison.projectId)) return Promise.resolve(false);
    return this.saveBuffer(b, comparison.revision);
  };
  saveActive = () => { const b = this.getActive(); return b ? this.save(b.fileId, b.projectId) : Promise.resolve(true); };
  save = (fileId: string, projectId = this.snapshot.activeProjectId ?? ''): Promise<boolean> => {
    const b = this.getBuffer(projectId, fileId);
    return b ? this.saveBuffer(b) : Promise.resolve(false);
  };
  private saveBuffer(b: EditorBuffer, diskRevision?: DiskRevision): Promise<boolean> {
    if (!b.meta || b.mode !== 'editor' || b.meta.readOnly || b.meta.eol === 'mixed' || b.closing || b.composing || b.proposalPending) return Promise.resolve(false);
    if (this.saves.has(b.key)) return this.saves.get(b.key)!;
    if (!b.dirty && !diskRevision) return Promise.resolve(true);
    const projectId = b.projectId, version = b.version, text = b.getText(), savedIdentity = b.contentIdentity, expectedDiskRevision = diskRevision ?? b.meta.baseDiskRevision;
    b.saving = true; b.error = undefined; this.emit();
    const pending = (async () => {
      try {
        await this.marks.get(b.key); await this.checkpoints.get(b.key);
        const result = await this.transport.call<SaveResult>('document_save', { documentId: b.meta!.documentId, editorRevision: version, expectedDiskRevision, text, encoding: b.meta!.encoding, eol: b.meta!.eol }, projectId);
        b.meta!.baseDiskRevision = result.diskRevision; b.savedVersion = result.savedEditorRevision; b.savedContentIdentity = savedIdentity; b.dirty = b.version !== version && !(savedIdentity !== undefined && b.contentIdentity !== undefined && b.contentEquals?.(b.contentIdentity, savedIdentity)); b.conflict = false;
        if (b.dirty) await this.checkpoint(b);
        else { if (b.version !== version) await this.markDirty(b, false); const timer = this.maxDraftTimers.get(b.key); if (timer) clearTimeout(timer); this.maxDraftTimers.delete(b.key); }
        return !b.dirty;
      } catch (error) { b.error = errorMessage(error); if ((error as { code?: string })?.code === 'FILE_CHANGED') b.conflict = true; return false; }
      finally { b.saving = false; this.saves.delete(b.key); this.emit(); }
    })(); this.saves.set(b.key, pending); return pending;
  }
  saveAll = async (projectId?: string) => { let ok = true; for (const b of this.buffers.values()) if (b.dirty && (!projectId || b.projectId === projectId)) ok = await this.save(b.fileId, b.projectId) && ok; return ok; };
  requestClose = (fileId?: string, projectId = this.snapshot.activeProjectId ?? '') => { this.closeQueue = []; const b = fileId ? this.getBuffer(projectId, fileId) : this.getActive(projectId); if (!b) return; if (b.dirty || b.saving) { this.snapshot = { ...this.snapshot, pendingClose: { projectId, fileId: b.fileId } }; this.emit(); } else void this.close(b.fileId, 'saved', projectId); };
  requestCloseMany = (fileIds: string[], projectId = this.snapshot.activeProjectId ?? '') => { this.closeQueue = [...new Set(fileIds)].map(fileId => ({ projectId, fileId })); void this.advanceCloseQueue(); };
  private async advanceCloseQueue() {
    if (this.processingCloseQueue) return; this.processingCloseQueue = true;
    try { while (this.closeQueue.length) { const next = this.closeQueue[0], buffer = this.getBuffer(next.projectId, next.fileId); if (!buffer) { this.closeQueue.shift(); continue; } if (buffer.dirty || buffer.saving || !await this.close(next.fileId, 'saved', next.projectId)) { this.snapshot = { ...this.snapshot, pendingClose: next }; this.emit(); return; } } }
    finally { this.processingCloseQueue = false; }
  }
  cancelClose = () => { this.closeQueue = []; this.snapshot = { ...this.snapshot, pendingClose: null }; this.emit(); };
  close = (fileId: string, decision: 'saved' | 'discard', projectId = this.snapshot.activeProjectId ?? '') =>
    this.closeTab(fileId, decision, projectId, false);
  private async closeTab(fileId: string, decision: 'saved' | 'discard', projectId: string, replacingPreview: boolean) {
    const b = this.getBuffer(projectId, fileId), p = this.projects.get(projectId); if (!b || !p) return true;
    const ticket = this.captureRestoreTicket(projectId, p.epoch)!;
    const ownsBuffer = () => this.projectIsLive(projectId, ticket) && this.getBuffer(projectId, fileId) === b;
    if (!ownsBuffer()) return false;
    if (b.closing || b.saving || b.composing || b.proposalPending) return false;
    const version = b.version;
    if (decision === 'saved' && b.dirty && !await this.save(fileId, projectId)) return false;
    if (!ownsBuffer() || b.version !== version) return false;
    if (b.meta) {
      const canClose = () => ownsBuffer() && b.version === version && !b.closing && !b.composing && !b.saving && !b.proposalPending;
      const documentId = b.meta.documentId;
      try {
        await this.marks.get(b.key);
        if (!canClose()) return false;
        await this.checkpoints.get(b.key);
        if (!canClose()) return false;
        if (b.dirty && decision === 'discard') {
          await this.transport.call('document_mark_dirty', { documentId, editorRevision: version, dirty: true }, projectId);
          if (!canClose()) return false;
        }
      } catch (error) { if (ownsBuffer()) { b.error = errorMessage(error); this.emit(); } return false; }
      b.closing = true;
      this.emit();
      try {
        await this.transport.call('document_close', { documentId, expectedEditorRevision: version, decision }, projectId);
        if (!ownsBuffer()) return false;
        if (b.version !== version) {
          // A final editor transaction can land before the read-only view commits.
          // The host has already retired the old handle. Keep the local document
          // and its disk baseline, and checkpoint it under a fresh handle.
          const reopened = await this.transport.call<OpenDocument>('document_open', { fileId, mode: 'auto' }, projectId);
          if (!ownsBuffer()) return false;
          if (reopened.mode !== 'editor') throw new Error('文件已无法编辑。关闭期间的输入仍保留在编辑器中，请先复制内容。');
          b.conflict ||= b.meta.baseDiskRevision.token !== reopened.meta.baseDiskRevision.token;
          b.meta.documentId = reopened.meta.documentId;
          b.meta.readOnly = reopened.meta.readOnly;
          b.version = Math.max(b.version, reopened.meta.editorRevision + 1);
          b.checkpointId = undefined; b.checkpointVersion = -1;
          b.dirty = true; b.preview = false;
          await this.markDirty(b, true);
          if (!ownsBuffer()) return false;
          await this.checkpoint(b);
          return false;
        }
      } catch (error) {
        if (ownsBuffer()) {
          b.error = errorMessage(error);
          if (b.version !== version && b.meta.documentId === documentId) void this.markDirty(b, b.dirty);
        }
        return false;
      } finally {
        b.closing = false;
        if (ownsBuffer() && (b.error || b.version !== version)) this.emit();
      }
    }
    if (!ownsBuffer()) return false;
    const i = p.tabs.indexOf(fileId);
    p.tabs = p.tabs.filter(f => f !== fileId);
    if (p.activeFileId === fileId) {
      p.activeFileId = p.tabs[i] ?? p.tabs[i - 1] ?? null;
      if (!replacingPreview) p.activationVersion = this.nextNavigation(p);
    }
    this.clearDraftTimers(b.key);
    const pendingRead = this.opens.get(b.key);
    if (pendingRead) pendingRead.intent = undefined;
    this.buffers.delete(b.key); this.snapshot = { ...this.snapshot, pendingClose: null };
    if (this.closeQueue[0]?.projectId === projectId && this.closeQueue[0]?.fileId === fileId) this.closeQueue.shift();
    // openFile publishes the replacement (or the final state on cancellation).
    // Publishing the temporary neighbour here would load it and reveal it in the tree.
    if (!replacingPreview) this.emit();
    this.persistSession(projectId);
    if (this.closeQueue.length && !this.processingCloseQueue) void this.advanceCloseQueue();
    return true;
  }
  reload = async (fileId: string, discardLocal: boolean, projectId = this.snapshot.activeProjectId ?? '') => {
    const b = this.getBuffer(projectId, fileId), project = this.projects.get(projectId);
    if (!b?.meta || !project || (b.dirty && !discardLocal)) return;
    const ticket = this.captureRestoreTicket(projectId, project.epoch)!;
    const idle = () => !b.closing && !b.saving && !b.proposalPending && !b.composing;
    if (!idle() || !this.projectIsLive(projectId, ticket)) return;
    // Two change events can both read the same buffer. Only the latest read
    // may replace it, even when the earlier response arrives first.
    this.latestReload.set(b, ticket);
    const ownsBuffer = () => this.latestReload.get(b) === ticket && this.projectIsLive(projectId, ticket) && this.buffers.get(b.key) === b;
    const version = b.version, documentId = b.meta.documentId;
    const canReload = () => ownsBuffer() && b.version === version && idle();
    try {
      if (b.dirty) await this.transport.call('document_mark_dirty', { documentId, editorRevision: version, dirty: true }, projectId);
      if (!canReload()) return;
      const stat = await this.transport.call<{ revision: DiskRevision }>('file_stat', { fileId }, projectId);
      if (!canReload()) return;
      // The host reuses documentId. Finish the old draft before reload removes it.
      this.clearDraftTimers(b.key);
      await this.checkpoints.get(b.key);
      if (!canReload()) return;
      const result = await this.transport.call<OpenDocument>('document_reload', { documentId, expectedEditorRevision: version, expectedDiskRevision: stat.revision, discardLocal }, projectId);
      if (!ownsBuffer()) return;
      if (b.version !== version) { b.conflict = true; await this.markDirty(b, true); this.emit(); return; }
      const fresh = this.fromOpen(projectId, fileId, result, b.preview); fresh.selection = clampSelection(b.selection, editorTextLength(fresh.getText())); fresh.scrollTop = b.scrollTop; fresh.contentVersion = b.contentVersion + 1;
      this.buffers.set(b.key, fresh); this.emit();
    } catch (error) {
      if (!ownsBuffer()) return;
      b.error = errorMessage(error); b.accessError = fileAccessError(error); b.conflict = b.dirty; this.emit();
    } finally {
      if (ownsBuffer() && b.dirty && b.checkpointVersion !== b.version && !this.draftTimers.has(b.key)) this.scheduleCheckpoint(b);
    }
  };
  externalChanged = async (projectId: string, entityId?: string) => { for (const b of this.buffers.values()) {
    if (b.projectId !== projectId || (entityId && entityId !== projectId && b.fileId !== entityId && b.meta?.documentId !== entityId) || b.closing || b.saving || b.proposalPending || !b.meta || b.evicted) continue;
    try { const stat = await this.transport.call<{ revision: NonNullable<EditorBuffer['revision']> }>('file_stat', { fileId: b.fileId }, projectId); if (stat.revision.token === b.meta.baseDiskRevision.token) continue; if (b.dirty) { b.conflict = true; this.emit(); } else await this.reload(b.fileId, false, projectId); }
    catch (error) { b.error = `磁盘文件不可用：${errorMessage(error)}。已保留打开内容，可另存副本。`; b.accessError = fileAccessError(error); b.conflict = true; this.emit(); }
  } };
  loadChunk = async (fileId: string, projectId = this.snapshot.activeProjectId ?? '') => {
    const b = this.getBuffer(projectId, fileId), project = this.projects.get(projectId);
    if (!b || !project || b.mode !== 'chunked' || !b.cursor || b.loading || b.evicted || b.accessError) return;
    const ticket = this.captureRestoreTicket(projectId, project.epoch)!;
    const ownsBuffer = () => this.projectIsLive(projectId, ticket) && this.getBuffer(projectId, fileId) === b;
    if (!ownsBuffer()) return;
    b.loading = true; this.emit(); try {
      const result = await this.transport.call<{ text: string; byteStart: string; byteEnd: string; nextCursor: string | null; revision: NonNullable<EditorBuffer['revision']> }>('file_read_chunk', { fileId, cursor: b.cursor, limitBytes: 262144 }, projectId);
      if (!ownsBuffer() || b.evicted) return;
      b.getText = () => result.text; b.byteStart = result.byteStart; b.byteEnd = result.byteEnd; b.cursor = result.nextCursor; b.revision = result.revision; b.contentVersion++; b.error = undefined;
    } catch (error) {
      if (!ownsBuffer() || b.evicted) return;
      b.error = errorMessage(error); b.accessError = fileAccessError(error); b.evicted = true; b.cursor = undefined;
    } finally { if (ownsBuffer()) { b.loading = false; this.emit(); } }
  };
  restoreDraft = async (checkpointId: string, projectId: string) => {
    const draft = await this.transport.call<RecoveryDraft>('recovery_read', { checkpointId }, projectId);
    if (draft.projectId !== projectId || (draft.file && draft.file.projectId !== projectId)) throw new Error('恢复草稿属于其他项目，请切换到原项目后恢复。');
    const fileId = draft.file?.fileId ?? draft.fileId;
    if (!fileId) throw new Error('恢复草稿缺少文件信息，请在设置中导出草稿。');
    const b = await this.openFile(fileId, { projectId, preview: false });
    if (!b?.meta || b.mode !== 'editor') throw new Error('原文件无法在编辑器中打开。恢复草稿仍已保留，可在设置中导出。');
    if (b.dirty || b.saving || b.composing || b.proposalPending) throw new Error('当前文件有未保存编辑或正在处理。请先保存当前编辑，或关闭文件并明确放弃后，再恢复草稿。');
    if (b.meta.readOnly) throw new Error('当前文件只读，无法直接恢复。请在设置中导出恢复草稿。');
    b.conflict = b.meta.baseDiskRevision.token !== draft.baseDiskRevision.token; b.meta.baseDiskRevision = draft.baseDiskRevision;
    b.getText = () => draft.text; b.version = Math.max(b.version + 1, draft.editorRevision); b.dirty = true; b.selection = clampSelection(draft.selection, editorTextLength(draft.text)); b.contentVersion++;
    b.checkpointId = checkpointId; b.checkpointVersion = -1; this.emit();
    await this.transport.call('document_mark_dirty', { documentId: b.meta.documentId, editorRevision: b.version, dirty: true }, projectId);
    await this.checkpoint(b);
    if (checkpointId !== b.checkpointId) await this.transport.call('recovery_resolve', { checkpointId, replacementDocumentId: b.meta.documentId }, projectId);
  };
  setExpanded = (projectId: string, id: string, expanded: boolean) => { const p = this.projects.get(projectId); if (!p) return; if (expanded) p.expanded.add(id); else p.expanded.delete(id); this.persistSession(projectId); };
  collapseFolders = (projectId: string) => {
    const project = this.projects.get(projectId);
    if (!project?.expanded.size) return;
    project.expanded.clear();
    this.persistSession(projectId);
  };
  setSearchDraft = (projectId: string, text: string) => { const p = this.projects.get(projectId); if (p) { p.searchDraft = text; this.persistSession(projectId); } };
  rename = (projectId: string, fileId: string, path: string) => { const b = this.getBuffer(projectId, fileId); if (b) { b.path = path; if (b.meta) b.meta.file.displayPath = path; this.emit(); } };
  renamePath = (projectId: string, oldPath: string, newPath: string, displacedEntryIds: string[] = [], separator = '/') => {
    const project = this.projects.get(projectId);
    if (!project) return;
    const renamed = (path: string) => path === oldPath || path.startsWith(oldPath + separator)
      ? newPath + path.slice(oldPath.length) : path;
    const displaced = new Set(displacedEntryIds);
    for (const b of this.buffers.values()) {
      if (b.projectId !== projectId) continue;
      const path = renamed(b.path);
      if (path === b.path) continue;
      b.path = path;
      if (b.meta) b.meta.file.displayPath = path;
    }
    // The file tree can be used before the editor plugin is activated.
    const pending = this.pendingSessions.get(projectId);
    if (pending) {
      pending.tabs = pending.tabs.filter(tab => !displaced.has(tab.fileId));
      for (const tab of pending.tabs) if (tab.displayPath) tab.displayPath = renamed(tab.displayPath);
      if (pending.activeFileId && displaced.has(pending.activeFileId)) pending.activeFileId = null;
    }
    if (displaced.size) {
      // The host rejects collisions with open documents. Restored tabs may
      // still reference a retired ID without ever having opened a document.
      for (const id of displaced) {
        project.expanded.delete(id);
        const b = this.getBuffer(projectId, id);
        if (b && !b.meta && !b.dirty && !b.recoveryPending) this.buffers.delete(b.key);
      }
      project.tabs = project.tabs.filter(id => this.getBuffer(projectId, id));
      project.recentFileIds = project.recentFileIds?.filter(id => !displaced.has(id));
      if (project.activeFileId && !project.tabs.includes(project.activeFileId)) {
        project.activeFileId = project.tabs[0] ?? null;
        project.activationVersion = this.nextNavigation(project);
      }
      this.persistSession(projectId);
    }
    this.emit();
  };
  private persistSession(projectId: string) {
    if (this.restoringSessions.has(projectId) || this.detachedProjects.has(projectId)) return;
    const old = this.sessionTimers.get(projectId); if (old) clearTimeout(old);
    this.sessionTimers.set(projectId, setTimeout(() => { this.sessionTimers.delete(projectId); void this.writeSession(projectId).catch(this.reportError); }, 400));
  }
  private writeSession(projectId: string): Promise<void> {
    if (this.restoringSessions.has(projectId) || this.detachedProjects.has(projectId)) return Promise.resolve();
    const previous = this.sessionWrites.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const project = this.projects.get(projectId); if (!project || this.detachedProjects.has(projectId) || this.restoringSessions.has(projectId)) return;
      const pending = !project.restored ? this.pendingSessions.get(projectId) : undefined;
      const tabs = pending?.tabs ?? project.tabs.map(fileId => { const b = this.getBuffer(projectId, fileId)!; return { fileId, pinned: !b.preview, selection: b.selection, scrollTop: b.scrollTop }; });
      await this.transport.call('session_update', { tabs, activeFileId: pending?.activeFileId ?? project.activeFileId, expandedEntryIds: [...project.expanded], searchDraft: project.searchDraft }, projectId);
    }).finally(() => { if (this.sessionWrites.get(projectId) === next) this.sessionWrites.delete(projectId); });
    this.sessionWrites.set(projectId, next); return next;
  }
  flushSessions = async (projectId?: string) => { const ids = (projectId ? [projectId] : [...this.projects.keys()]).filter(id => !this.detachedProjects.has(id)); await Promise.all(ids.map(id => { const timer = this.sessionTimers.get(id); if (timer) clearTimeout(timer); this.sessionTimers.delete(id); return this.writeSession(id); })); };
  private evictClean() {
    const active = this.getActive();
    const clean = [...this.buffers.values()].filter(b => !b.dirty && !b.saving && !b.closing && !b.evicted && b.mode === 'editor').sort((a, b) => a.lastUsed - b.lastUsed);
    let count = clean.length, bytes = clean.reduce((total, b) => total + Number(b.meta?.baseDiskRevision.byteLength ?? 0), 0);
    for (const b of clean) { if (count <= this.cleanLimit && bytes <= this.cleanBytesLimit) break; if (b === active) continue; b.getText = () => ''; b.contentIdentity = undefined; b.savedContentIdentity = undefined; b.evicted = true; bytes -= Number(b.meta?.baseDiskRevision.byteLength ?? 0); count--; }
  }
  disposeProject = async (projectId?: string) => { await this.flushDrafts(projectId); for (const b of this.buffers.values()) { if (projectId && b.projectId !== projectId) continue; if (b.dirty) { const text = b.getText(); b.getText = () => text; } else { b.getText = () => ''; b.evicted = true; } this.clearDraftTimers(b.key); } this.emit(); };
  /** Call only after the host has resolved its stop plan and released document IDs. */
  hostClosedProject = (projectId?: string, decision: 'retainCheckpoint' | 'discard' = 'retainCheckpoint') => {
    for (const id of projectId ? [projectId] : this.projects.keys()) {
      this.projectGenerations.set(id, (this.projectGenerations.get(id) ?? 0) + 1);
      this.navigation.delete(id);
      this.detachedProjects.add(id);
      const timer = this.sessionTimers.get(id); if (timer) clearTimeout(timer); this.sessionTimers.delete(id);
    }
    for (const b of this.buffers.values()) {
      if (projectId && b.projectId !== projectId) continue;
      this.clearDraftTimers(b.key);
      if (b.dirty && decision === 'retainCheckpoint' && !b.checkpointId) { b.error = '宿主已停止，但缺少恢复草稿回执；当前文本已保留。'; continue; }
      b.recoveryPending = decision === 'retainCheckpoint' && (b.dirty || b.recoveryPending === true);
      b.getText = () => ''; b.contentIdentity = undefined; b.savedContentIdentity = undefined; b.evicted = true; b.saving = false; b.composing = false; b.dirty = false; b.meta = undefined;
      b.cursor = undefined; b.byteStart = undefined; b.byteEnd = undefined; b.loading = false;
      if (!b.recoveryPending) { b.conflict = false; b.checkpointId = undefined; b.checkpointVersion = -1; }
    }
    this.emit();
  };
}
