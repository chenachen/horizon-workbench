import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorStore } from './store';
import type { DiskRevision, EditorTransport, FileRelocationPlan, OpenDocument } from './types';
import { EditorState, Text, type Transaction } from '@codemirror/state';
import { history, redo, undo } from '@codemirror/commands';

const revision = (token: string, byteLength = '5'): DiskRevision => ({ token, contentHash: token, byteLength, modifiedAt: '2026-10-31T00:00:00Z' });
const opened = (projectId: string, fileId: string, text = 'hello'): OpenDocument => ({ mode: 'editor', meta: { documentId: `doc-${projectId}-${fileId}`, file: { projectId, fileId, displayPath: `${fileId}.ts` }, editorRevision: 0, baseDiskRevision: revision('disk-0'), encoding: 'utf8bom', eol: 'crlf', state: 'clean', readOnly: false }, text, simplified: false });
const relocationPlan = (): FileRelocationPlan => ({ planId: 'plan', digest: 'digest', expiresAt: '2099-01-01', source: { projectId: 'a', fileId: 'one', displayPath: 'one.ts' }, hasBuffer: true, dirty: true, candidate: { fileId: 'relocated', displayPath: 'relocated.ts', mode: 'editor', diskRevision: revision('candidate'), encoding: 'utf8', eol: 'lf', readOnly: false, simplified: false, canKeepBuffer: true, text: 'candidate contents', previewTruncated: false } });
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }
function fixture(overrides: Record<string, (params: Record<string, unknown>, projectId?: string) => unknown> = {}, limit = 20) {
  const call = vi.fn(async (method: string, params: Record<string, unknown> = {}, projectId?: string): Promise<unknown> => {
    if (overrides[method]) return overrides[method](params, projectId);
    if (method === 'document_open') return opened(projectId!, String(params.fileId));
    if (method === 'document_checkpoint') return { checkpointId: params.documentId, editorRevision: params.editorRevision };
    if (method === 'document_save') return { savedEditorRevision: params.editorRevision, diskRevision: revision('disk-saved'), recoveryCheckpointId: null };
    if (method === 'file_stat') return { revision: revision('disk-0') };
    return {};
  });
  const store = new EditorStore({ call } as EditorTransport, limit);
  store.setProject('a', 1);
  const edit = (fileId: string, text: string, projectId = 'a') => store.edited(projectId, fileId, () => text, { anchor: text.length, head: text.length });
  return { store, call, edit };
}
async function tick() { await vi.advanceTimersByTimeAsync(0); }

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('does not checkpoint discarded edits after a reload reuses the document ID', async () => {
  const { store, call, edit } = fixture({ document_reload: () => opened('a', 'one', 'from disk') });
  await store.openFile('one');
  edit('one', 'discard this');
  await store.reload('one', true);
  await vi.advanceTimersByTimeAsync(10_050);
  expect(store.getBuffer('a', 'one')?.getText()).toBe('from disk');
  expect(call.mock.calls.filter(([method]) => method === 'document_checkpoint')).toHaveLength(0);
});

it('waits for the outstanding draft before discarding it, then resumes checkpoints if reload fails', async () => {
  const pending = deferred<{ checkpointId: string; editorRevision: number }>();
  const { store, call, edit } = fixture({
    document_checkpoint: params => params.editorRevision === 1 ? pending.promise : { checkpointId: 'draft', editorRevision: params.editorRevision },
    document_reload: () => { throw new Error('reload failed'); },
  });
  await store.openFile('one');
  edit('one', 'first');
  await vi.advanceTimersByTimeAsync(2000);
  edit('one', 'second');
  const reload = store.reload('one', true);
  await tick();
  expect(call.mock.calls.some(([method]) => method === 'document_reload')).toBe(false);
  pending.resolve({ checkpointId: 'draft', editorRevision: 1 });
  await reload;
  expect(store.getActive()).toMatchObject({ dirty: true, error: 'reload failed' });
  await vi.advanceTimersByTimeAsync(2000);
  expect(store.getActive()?.checkpointVersion).toBe(2);
});

it('keeps recent files ordered per project, including closed tabs but excluding background reads', async () => {
  const { store } = fixture();
  await store.openFile('one');
  await store.openFile('two');
  await store.openFile('background', { activate: false });
  store.activate('one');
  await store.close('one', 'saved');
  expect(store.getSnapshot().projects.get('a')?.recentFileIds).toEqual(['one', 'two']);
  store.setProject('b', 1);
  await store.openFile('other');
  expect(store.getSnapshot().projects.get('b')?.recentFileIds).toEqual(['other']);
  expect(store.getSnapshot().projects.get('a')?.recentFileIds).toEqual(['one', 'two']);
});

describe('incremental document subscriptions', () => {
  it('publishes exact changes and version identities without materializing text or publishing every edit', async () => {
    const initial = EditorState.create({ doc: 'const 猫 = "🧭";\n猫();' });
    const { store } = fixture({ document_open: () => opened('a', 'one', initial.doc.toString()) });
    await store.openFile('one');
    const buffer = store.getActive()!;
    buffer.contentIdentity = buffer.savedContentIdentity = initial.doc;
    buffer.contentEquals = (left, right) => left instanceof Text && right instanceof Text && left.eq(right);
    const changed = vi.fn(); store.subscribeDocumentChanges(changed);
    const first = initial.update({ changes: [{ from: 6, to: 7, insert: '方向' }, { from: initial.doc.length, insert: '\n方向();' }] });
    const getFirst = vi.fn(() => first.state.doc.toString());
    store.edited('a', 'one', getFirst, { anchor: 0, head: 0 }, first.state.doc, first.changes);
    const firstEvent = changed.mock.calls[0][0];
    expect(firstEvent).toMatchObject({ buffer, key: buffer.key, version: 1 });
    expect(firstEvent.changes).toBe(first.changes);
    expect(firstEvent.previousContentIdentity).toBe(initial.doc);
    expect(firstEvent.contentIdentity).toBe(first.state.doc);
    expect(firstEvent.changes.apply(firstEvent.previousContentIdentity).eq(firstEvent.contentIdentity)).toBe(true);
    expect(getFirst).not.toHaveBeenCalled();

    const metadata = store.getSnapshot();
    const second = first.state.update({ changes: { from: 0, to: 5, insert: 'let' } });
    const getSecond = vi.fn(() => second.state.doc.toString());
    store.edited('a', 'one', getSecond, { anchor: 0, head: 0 }, second.state.doc, second.changes);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(changed.mock.calls[1][0]).toMatchObject({ version: 2, previousContentIdentity: first.state.doc, contentIdentity: second.state.doc });
    expect(firstEvent.version).toBe(1);
    expect(firstEvent.contentIdentity).toBe(first.state.doc);
    expect(store.getSnapshot()).toBe(metadata);
    expect(getSecond).not.toHaveBeenCalled();
  });

  it('includes background edits without deltas and supports unsubscribing independently of legacy listeners', async () => {
    const { store } = fixture();
    await store.openFile('one'); await store.openFile('two');
    const buffer = store.getBuffer('a', 'one')!;
    const changed = vi.fn(), legacy = vi.fn();
    const unsubscribe = store.subscribeDocumentChanges(changed);
    store.subscribeEdits(legacy);
    const getText = vi.fn(() => 'background change');
    store.edited('a', 'one', getText, { anchor: 0, head: 0 });
    expect(store.getActive()!.fileId).toBe('two');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.calls[0][0]).toMatchObject({ buffer, key: buffer.key, version: 1, changes: undefined });
    expect(getText).not.toHaveBeenCalled();
    expect(legacy).toHaveBeenCalledWith(buffer.key);
    unsubscribe();
    store.edited('a', 'one', () => 'later background change', { anchor: 0, head: 0 });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(legacy).toHaveBeenCalledTimes(2);
  });

  it('does not publish rejected edits to missing or read-only buffers', async () => {
    const { store } = fixture();
    await store.openFile('one');
    store.getActive()!.meta!.readOnly = true;
    const changed = vi.fn(); store.subscribeDocumentChanges(changed);
    store.edited('a', 'one', () => 'readonly', { anchor: 0, head: 0 });
    store.edited('a', 'missing', () => 'missing', { anchor: 0, head: 0 });
    expect(changed).not.toHaveBeenCalled();
    expect(store.getActive()!.version).toBe(0);
  });
});

describe('compared disk saves', () => {
  it('writes the chosen current text even when undo returned it to the original saved content', async () => {
    const comparedRevision = revision('disk-external');
    const { store, call } = fixture({ document_disk_read: () => ({ text: 'external edit', revision: comparedRevision }) });
    await store.openFile('one'); const buffer = store.getActive()!;
    let state = EditorState.create({ doc: 'hello', extensions: [history()] });
    buffer.contentIdentity = buffer.savedContentIdentity = state.doc;
    buffer.contentEquals = (left, right) => left instanceof Text && right instanceof Text && left.eq(right);
    const dispatch = (transaction: Transaction) => { state = transaction.state; const text = state.doc; store.edited('a', 'one', () => text.toString(), { anchor: 0, head: 0 }, text); };
    dispatch(state.update({ changes: { from: 5, insert: ' local' } }));
    const comparison = (await store.readDiskComparison('one', 'a'))!;
    expect(undo({ state, dispatch })).toBe(true); expect(buffer.dirty).toBe(false);
    expect(await store.saveActive()).toBe(true);
    expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
    expect(await store.saveComparedDisk(comparison)).toBe(true);
    expect(call.mock.calls.find(([method]) => method === 'document_save')![1]).toMatchObject({ text: 'hello', expectedDiskRevision: comparedRevision, editorRevision: 2 });
  });

  it('writes a manual merge against the compared disk revision and preserves undo history', async () => {
    const comparedRevision = revision('disk-external');
    const { store, call } = fixture({
      file_stat: () => ({ revision: comparedRevision }),
      document_disk_read: () => ({ text: 'external edit', revision: comparedRevision }),
      document_save: params => {
        if ((params.expectedDiskRevision as DiskRevision).token !== comparedRevision.token) throw Object.assign(new Error('磁盘文件已变化'), { code: 'FILE_CHANGED' });
        return { savedEditorRevision: params.editorRevision, diskRevision: revision('disk-merged'), recoveryCheckpointId: null };
      },
    });
    await store.openFile('one'); const buffer = store.getActive()!;
    let state = EditorState.create({ doc: 'hello', extensions: [history()] });
    buffer.contentIdentity = buffer.savedContentIdentity = state.doc;
    buffer.contentEquals = (left, right) => left instanceof Text && right instanceof Text && left.eq(right);
    const dispatch = (transaction: Transaction) => { state = transaction.state; const text = state.doc; store.edited('a', 'one', () => text.toString(), { anchor: 0, head: 0 }, text); };
    dispatch(state.update({ changes: { from: 0, to: state.doc.length, insert: 'local edit' } }));
    await store.externalChanged('a', 'one');
    const comparison = (await store.readDiskComparison('one', 'a'))!;
    expect(comparison).toMatchObject({ projectId: 'a', fileId: 'one', documentId: 'doc-a-one', text: 'external edit', revision: comparedRevision });
    expect(buffer.meta!.baseDiskRevision.token).toBe('disk-0');
    expect(buffer).toMatchObject({ dirty: true, conflict: true });
    expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
    expect(await store.saveActive()).toBe(false);
    expect(call.mock.calls.find(([method]) => method === 'document_save')![1]?.expectedDiskRevision).toEqual(revision('disk-0'));
    dispatch(state.update({ changes: { from: 0, to: state.doc.length, insert: 'local edit + external edit' } }));
    expect(await store.saveComparedDisk(comparison)).toBe(true);
    expect(call.mock.calls.filter(([method]) => method === 'document_save').at(-1)?.[1]).toMatchObject({ expectedDiskRevision: comparedRevision, editorRevision: 2, text: 'local edit + external edit' });
    expect(store.getActive()).toBe(buffer);
    expect(buffer).toMatchObject({ dirty: false, conflict: false, contentVersion: 0 });
    expect(buffer.meta!.baseDiskRevision.token).toBe('disk-merged');
    expect(undo({ state, dispatch })).toBe(true); expect(buffer.dirty).toBe(true);
    expect(redo({ state, dispatch })).toBe(true); expect(buffer.dirty).toBe(false);
    expect(buffer.getText()).toBe('local edit + external edit');
  });

  it('refuses a compared save after a second disk change without advancing the baseline', async () => {
    const comparedRevision = revision('disk-external'); let disk = comparedRevision;
    const { store, edit, call } = fixture({
      file_stat: () => ({ revision: disk }),
      document_disk_read: () => ({ text: 'external edit', revision: disk }),
      document_save: params => {
        if ((params.expectedDiskRevision as DiskRevision).token !== disk.token) throw Object.assign(new Error('磁盘内容已变化，请比较或重新加载'), { code: 'FILE_CHANGED' });
        throw new Error('A stale comparison must never reach a write');
      },
    });
    await store.openFile('one'); edit('one', 'manual merge'); await store.externalChanged('a', 'one');
    const buffer = store.getActive()!, comparison = (await store.readDiskComparison('one', 'a'))!;
    disk = revision('disk-external-again');
    expect(await store.saveComparedDisk(comparison)).toBe(false);
    expect(buffer).toMatchObject({ dirty: true, conflict: true, version: 1, savedVersion: 0 });
    expect(buffer.meta!.baseDiskRevision.token).toBe('disk-0');
    expect(buffer.getText()).toBe('manual merge');
    expect(call.mock.calls.find(([method]) => method === 'document_save')![1]?.expectedDiskRevision).toEqual(comparedRevision);
  });

  it('keeps input made during a compared save dirty and checkpoints it against the saved disk revision', async () => {
    const saved = deferred<unknown>(), comparedRevision = revision('disk-external');
    const { store, edit, call } = fixture({
      file_stat: () => ({ revision: comparedRevision }),
      document_disk_read: () => ({ text: 'external edit', revision: comparedRevision }),
      document_save: () => saved.promise,
    });
    await store.openFile('one'); edit('one', 'manual merge'); await store.externalChanged('a', 'one');
    const buffer = store.getActive()!, comparison = (await store.readDiskComparison('one', 'a'))!;
    const saving = store.saveComparedDisk(comparison);
    expect(store.saveComparedDisk(comparison)).toBe(saving);
    edit('one', 'manual merge + continued input'); await tick();
    expect(call.mock.calls.find(([method]) => method === 'document_save')![1]).toMatchObject({ editorRevision: 1, text: 'manual merge', expectedDiskRevision: comparedRevision });
    saved.resolve({ savedEditorRevision: 1, diskRevision: revision('disk-merged'), recoveryCheckpointId: null });
    expect(await saving).toBe(false);
    expect(buffer).toMatchObject({ dirty: true, conflict: false, version: 2, savedVersion: 1, checkpointVersion: 2 });
    expect(buffer.getText()).toBe('manual merge + continued input');
    expect(call.mock.calls.filter(([method]) => method === 'document_checkpoint').at(-1)?.[1]).toMatchObject({ text: 'manual merge + continued input', baseDiskRevision: revision('disk-merged') });
  });

  it('cannot reuse a comparison after reloading replaces its buffer', async () => {
    const { store, edit, call } = fixture({
      document_disk_read: () => ({ text: 'external edit', revision: revision('disk-external') }),
      document_reload: () => opened('a', 'one', 'reloaded'),
    });
    await store.openFile('one'); edit('one', 'local edit');
    const comparison = (await store.readDiskComparison('one', 'a'))!;
    await store.reload('one', true, 'a'); edit('one', 'new draft');
    expect(await store.saveComparedDisk(comparison)).toBe(false);
    expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
    expect(store.getActive()?.getText()).toBe('new draft');
  });
});

describe('versioned editor documents', () => {
  it.each(['NOT_FOUND', 'PERMISSION_DENIED'])('keeps a failed %s file in its own retryable tab without replacing another draft', async code => {
    let unavailable = true;
    const { store, call, edit } = fixture({ document_open: (params, projectId) => {
      if (params.fileId === 'missing' && unavailable) throw Object.assign(new Error('cannot read this file'), { code, details: { file: { projectId, fileId: 'missing', displayPath: 'src/missing.ts' } } });
      return opened(projectId!, String(params.fileId));
    } });
    await store.openFile('one'); edit('one', 'keep this unsaved text');
    await store.openFile('missing', { preview: true });
    expect(store.getActive()).toMatchObject({ fileId: 'missing', path: 'src/missing.ts', mode: 'unavailable', dirty: false, accessError: { code } });
    expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['one', 'missing']);
    expect(store.getBuffer('a', 'one')!.getText()).toBe('keep this unsaved text');
    expect(store.getSnapshot().error).toBeNull();
    unavailable = false; await store.openFile('missing');
    expect(store.getActive()).toMatchObject({ fileId: 'missing', mode: 'editor', loading: false });
    expect(store.getActive()!.accessError).toBeUndefined();
    expect(store.getBuffer('a', 'one')!.dirty).toBe(true);
    expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
  });

  it('closes an unreadable placeholder without closing or saving the previous document', async () => {
    const { store, call } = fixture({ document_open: (params, projectId) => {
      if (params.fileId === 'missing') throw Object.assign(new Error('missing'), { code: 'NOT_FOUND', details: { file: { projectId, fileId: 'missing', displayPath: 'missing.ts' } } });
      return opened(projectId!, String(params.fileId));
    } });
    await store.openFile('one'); await store.openFile('missing');
    expect(await store.close('missing', 'saved', 'a')).toBe(true);
    expect(store.getActive()!.fileId).toBe('one');
    expect(call.mock.calls.some(([method]) => method === 'document_close' || method === 'document_save')).toBe(false);
  });

  it('relocates a dirty document without replacing its buffer, content, or editor history identity', async () => {
    const plan = relocationPlan(), selected = opened('a', 'relocated', 'retained draft');
    if (selected.mode !== 'editor') throw new Error('fixture');
    selected.meta = { ...selected.meta, documentId: 'doc-a-one', editorRevision: 1, state: 'dirty', baseDiskRevision: revision('candidate') };
    const { store, call, edit } = fixture({ document_relocate_prepare: () => ({ plan }), document_relocate_apply: () => ({ previousFileId: 'one', choice: 'keepBuffer', file: selected.meta.file, opened: selected }) });
    await store.openFile('one'); edit('one', 'retained draft');
    const original = store.getActive()!; original.scrollTop = 725; original.savedContentIdentity = 'old source baseline';
    const rekey = vi.fn(); store.subscribeRekeys(rekey);
    expect(await store.prepareFileRelocation('one', 'a')).toEqual(plan);
    expect(original.checkpointId).toBe('doc-a-one'); expect(original.proposalPending).toBe(true);
    const result = await store.applyFileRelocation(plan, 'keepBuffer');
    expect(result).toBe(original); expect(store.getBuffer('a', 'one')).toBeUndefined();
    expect(store.getActive()).toMatchObject({ fileId: 'relocated', path: 'relocated.ts', dirty: true, scrollTop: 725, proposalPending: false, checkpointId: 'doc-a-one' });
    expect(result.getText()).toBe('retained draft'); expect(result.savedContentIdentity).toBeUndefined();
    expect(result.meta!.baseDiskRevision.token).toBe('candidate');
    expect(rekey).toHaveBeenCalledWith('a\u0000one', original, true);
    expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['relocated']);
    expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
  });

  it('keeps the original draft and association when a relocation candidate changes', async () => {
    const plan = relocationPlan();
    const { store, edit } = fixture({ document_relocate_prepare: () => ({ plan }), document_relocate_apply: () => { throw Object.assign(new Error('candidate changed'), { code: 'FILE_CHANGED' }); } });
    await store.openFile('one'); edit('one', 'keep original'); const original = store.getActive()!;
    await store.prepareFileRelocation('one', 'a');
    await expect(store.applyFileRelocation(plan, 'keepBuffer')).rejects.toThrow('candidate changed');
    expect(store.getActive()).toBe(original); expect(original.fileId).toBe('one'); expect(original.getText()).toBe('keep original');
    expect(original.dirty).toBe(true); expect(original.proposalPending).toBe(false);
  });

  it('does not remove a clean document checkpoint identity until native cleanup is acknowledged', async () => {
    const cleanup = deferred<unknown>();
    const { store } = fixture({ document_mark_dirty: params => params.dirty ? {} : cleanup.promise });
    await store.openFile('one'); const buffer = store.getActive()!;
    buffer.savedContentIdentity = 'saved'; buffer.contentEquals = (a, b) => a === b;
    store.edited('a', 'one', () => 'changed', { anchor: 7, head: 7 }, 'changed'); await store.flushDrafts('a');
    const checkpointId = buffer.checkpointId;
    store.edited('a', 'one', () => 'hello', { anchor: 5, head: 5 }, 'saved'); await tick();
    expect(buffer.dirty).toBe(false); expect(buffer.checkpointId).toBe(checkpointId);
    const changed = vi.fn(); store.subscribe(changed);
    cleanup.resolve({}); await tick();
    expect(buffer.checkpointId).toBeUndefined(); expect(buffer.checkpointVersion).toBe(-1); expect(changed).toHaveBeenCalled();
  });

  it('saves the captured revision while newer input remains dirty, and serializes duplicate saves', async () => {
    const saved = deferred<unknown>();
    const { store, call, edit } = fixture({ document_save: () => saved.promise });
    await store.openFile('one'); edit('one', 'first edit');
    const saving = store.saveActive(); expect(store.saveActive()).toBe(saving);
    edit('one', 'first edit + 中文 🧭'); await tick();
    const request = call.mock.calls.find(([method]) => method === 'document_save')![1];
    expect(request).toMatchObject({ editorRevision: 1, text: 'first edit', encoding: 'utf8bom', eol: 'crlf' });
    saved.resolve({ savedEditorRevision: 1, diskRevision: revision('disk-1'), recoveryCheckpointId: null });
    expect(await saving).toBe(false);
    expect(store.getActive()).toMatchObject({ dirty: true, version: 2, savedVersion: 1, checkpointVersion: 2 });
    expect(store.getActive()!.getText()).toBe('first edit + 中文 🧭');
    expect(store.getActive()!.meta!.baseDiskRevision.token).toBe('disk-1');
    expect(call.mock.calls.filter(([method]) => method === 'document_save')).toHaveLength(1);
  });

  it('keeps late project A reads and saves scoped to A while B is active', async () => {
    const read = deferred<OpenDocument>();
    const { store, call, edit } = fixture({ document_open: (params, project) => project === 'a' ? read.promise : opened(project!, String(params.fileId)) });
    const pending = store.openFile('a-file'); store.setProject('b', 2); await store.openFile('b-file');
    read.resolve(opened('a', 'a-file')); await pending;
    expect(store.getSnapshot().activeProjectId).toBe('b'); expect(store.getActive()!.fileId).toBe('b-file');
    edit('a-file', 'A draft', 'a'); await store.save('a-file', 'a');
    expect(call.mock.calls.find(([method]) => method === 'document_save')![2]).toBe('a');
    expect(store.getActive()!.getText()).toBe('hello');
  });

  it('drops a late document response after host stop without replacing B content or error', async () => {
    const read = deferred<OpenDocument>();
    const { store } = fixture({ document_open: (params, projectId) => projectId === 'a' ? read.promise : opened(projectId!, String(params.fileId)) });
    const pending = store.openFile('late');
    store.hostClosedProject('a'); store.setProject('b', 1); await store.openFile('current'); store.reportError(new Error('B current error'));
    read.resolve(opened('a', 'late', 'old response'));
    expect(await pending).toBeUndefined();
    expect(store.getBuffer('a', 'late')).toBeUndefined();
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual([]);
    expect(store.getActive()).toMatchObject({ projectId: 'b', fileId: 'current' });
    expect(store.getSnapshot().error).toBe('B current error');
  });

  it.each([false, true])('keeps a late A read failure out of B error state (host stopped: %s)', async stop => {
    const read = deferred<OpenDocument>();
    const { store } = fixture({ document_open: (params, projectId) => projectId === 'a' ? read.promise : opened(projectId!, String(params.fileId)) });
    const pending = store.openFile('late'); if (stop) store.hostClosedProject('a');
    store.setProject('b', 1); await store.openFile('current');
    read.reject(Object.assign(new Error('A scope expired'), { code: 'STALE_SCOPE' })); await pending;
    expect(store.getSnapshot().error).toBeNull(); expect(store.getActive()?.fileId).toBe('current');
  });

  it('starts a new epoch read independently and keeps it deduplicated after the old read settles', async () => {
    const oldRead = deferred<OpenDocument>(), newRead = deferred<OpenDocument>(); let reads = 0;
    const { store, call } = fixture({ document_open: () => ++reads === 1 ? oldRead.promise : newRead.promise });
    const oldTicket = store.captureRestoreTicket('a', 1)!;
    const oldOpen = store.openFile('one'); store.setProject('a', 2);
    expect(store.captureRestoreTicket('a', 1)).toBeUndefined();
    expect(store.captureRestoreTicket('a', 2)?.generation).not.toBe(oldTicket.generation);
    const newOpen = store.openFile('one'); oldRead.resolve(opened('a', 'one', 'old epoch'));
    expect(await oldOpen).toBeUndefined(); expect(store.getBuffer('a', 'one')).toBeUndefined();
    const duplicate = store.openFile('one');
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(2);
    newRead.resolve(opened('a', 'one', 'new epoch')); await Promise.all([newOpen, duplicate]);
    expect(store.getActive()?.getText()).toBe('new epoch');
  });

  it('rejects a pre-stop restore ticket and lets a fresh same-epoch activation reopen the retained tab', async () => {
    const { store, call } = fixture(); await store.openFile('one'); await store.flushDrafts('a');
    const oldTicket = store.captureRestoreTicket('a', 1)!; store.hostClosedProject('a');
    store.setProject('a', 1); call.mockClear();
    await store.restoreProjectSession('a', oldTicket);
    expect(await store.openFile('one')).toBeUndefined();
    expect(store.getActive()?.evicted).toBe(true);
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(0);
    const newTicket = store.captureRestoreTicket('a', 1)!;
    expect(newTicket.generation).not.toBe(oldTicket.generation);
    await store.restoreProjectSession('a', newTicket);
    expect(store.getActive()?.evicted).not.toBe(true);
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(1);
  });

  it('keeps the rebound preview buffer and tab when its pre-sleep document close replies late', async () => {
    const closing = deferred<unknown>(); let opens = 0;
    const { store, call } = fixture({
      document_open: (params, projectId) => { const result = opened(projectId!, String(params.fileId), `read-${++opens}`); if (result.mode === 'editor') result.meta.documentId = `handle-${opens}`; return result; },
      document_close: () => closing.promise,
    });
    await store.openFile('one', { preview: true }); await store.flushDrafts('a');
    const oldBuffer = store.getActive(); const replacing = store.openFile('two', { preview: true }); await tick();
    expect(call.mock.calls.filter(([method]) => method === 'document_close')).toHaveLength(1);
    store.hostClosedProject('a');
    await store.restoreProjectSession('a', store.captureRestoreTicket('a', 1));
    const rebound = store.getActive()!;
    expect(rebound).not.toBe(oldBuffer); expect(rebound.meta?.documentId).toBe('handle-3');
    closing.resolve({}); expect(await replacing).toBeUndefined();
    expect(store.getActive()).toBe(rebound); expect(store.getBuffer('a', 'two')).toBeUndefined();
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual(['one']);
    expect(rebound.getText()).toBe('read-3'); expect(store.getSnapshot().error).toBeNull();
  });

  it('abandons an interrupted session read and retries only the active tab on a fresh activation', async () => {
    const firstRead = deferred<OpenDocument>(); let first = true;
    const { store, call } = fixture({ document_open: (params, projectId) => { if (first) { first = false; return firstRead.promise; } return opened(projectId!, String(params.fileId)); } });
    store.setProject('a', 1, { schemaVersion: 1, revision: 1, tabs: ['one', 'two'].map(fileId => ({ fileId, pinned: true, selection: { anchor: 1, head: 1 }, scrollTop: 10 })), activeFileId: 'two', expandedEntryIds: [], searchDraft: '' });
    const restore = store.restoreProjectSession('a', store.captureRestoreTicket('a', 1));
    store.hostClosedProject('a'); firstRead.resolve(opened('a', 'two')); await restore;
    expect(store.getSnapshot().projects.get('a')?.restored).toBe(false);
    expect(store.getBuffer('a', 'one')).toMatchObject({ evicted: true, meta: undefined });
    expect(store.getBuffer('a', 'two')).toMatchObject({ evicted: true, meta: undefined });
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(1);
    await store.restoreProjectSession('a', store.captureRestoreTicket('a', 1));
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual(['one', 'two']);
    expect(store.getSnapshot().projects.get('a')?.restored).toBe(true);
    expect(store.getActive()?.fileId).toBe('two');
    expect(call.mock.calls.filter(([method]) => method === 'document_open').map(([, p]) => p?.fileId)).toEqual(['two', 'two']);
  });

  it('does not let an old restore clear the new restore session-write barrier', async () => {
    const oldRead = deferred<OpenDocument>(), newRead = deferred<OpenDocument>(); let reads = 0;
    const { store, call } = fixture({ document_open: () => ++reads === 1 ? oldRead.promise : newRead.promise });
    store.setProject('a', 1, { schemaVersion: 1, revision: 1, tabs: [{ fileId: 'one', pinned: true, selection: { anchor: 1, head: 1 }, scrollTop: 10 }], activeFileId: 'one', expandedEntryIds: [], searchDraft: '' });
    const oldRestore = store.restoreProjectSession('a', store.captureRestoreTicket('a', 1));
    store.hostClosedProject('a'); store.setProject('a', 2);
    const newRestore = store.restoreProjectSession('a', store.captureRestoreTicket('a', 2));
    oldRead.resolve(opened('a', 'one', 'old')); await oldRestore; await store.flushSessions('a');
    expect(call.mock.calls.filter(([method]) => method === 'session_update')).toHaveLength(0);
    newRead.resolve(opened('a', 'one', 'new')); await newRestore; await store.flushSessions('a');
    expect(store.getActive()?.getText()).toBe('new');
    expect(call.mock.calls.filter(([method]) => method === 'session_update')).toHaveLength(1);
  });

  it.each(['recovery_read', 'document_mark_dirty', 'document_checkpoint', 'recovery_resolve'])('stops retained draft reopening after host stop during %s', async blockedMethod => {
    const blocked = deferred<unknown>(); let reopening = false;
    const draft = { checkpointId: 'retained', projectId: 'a', fileId: 'one', editorRevision: 3, baseDiskRevision: revision('disk-0'), text: 'retained draft', selection: { anchor: 2, head: 2 } };
    const resultFor = (method: string, params: Record<string, unknown>) => method === 'recovery_read' ? draft : method === 'document_checkpoint' ? { checkpointId: reopening ? 'replacement' : 'retained', editorRevision: params.editorRevision } : {};
    const overrides = Object.fromEntries(['recovery_read', 'document_mark_dirty', 'document_checkpoint', 'recovery_resolve'].map(method => [method, (params: Record<string, unknown>) => reopening && method === blockedMethod ? blocked.promise : resultFor(method, params)]));
    const { store, edit, call } = fixture(overrides);
    await store.openFile('one'); edit('one', 'retained draft'); await store.flushDrafts('a'); store.hostClosedProject('a');
    reopening = true; call.mockClear(); const restore = store.restoreProjectSession('a', store.captureRestoreTicket('a', 1)); await tick();
    expect(call.mock.calls.some(([method]) => method === blockedMethod)).toBe(true);
    store.hostClosedProject('a'); store.setProject('b', 1); await store.openFile('current');
    blocked.resolve(resultFor(blockedMethod, { editorRevision: 3 })); await restore;
    expect(store.getBuffer('a', 'one')).toMatchObject({ evicted: true, recoveryPending: true, meta: undefined, checkpointId: 'retained' });
    expect(store.getActive()?.fileId).toBe('current'); expect(store.getSnapshot().error).toBeNull();
    if (blockedMethod === 'recovery_read') expect(call.mock.calls.filter(([method, , projectId]) => method === 'document_open' && projectId === 'a')).toHaveLength(0);
    if (blockedMethod !== 'recovery_resolve') expect(call.mock.calls.filter(([method]) => method === 'recovery_resolve')).toHaveLength(0);
  });

  it('retains content and refuses close after a disk-version conflict', async () => {
    const { store, edit, call } = fixture({ document_save: () => { throw Object.assign(new Error('磁盘文件已变化'), { code: 'FILE_CHANGED' }); } });
    await store.openFile('one'); edit('one', 'unsaved');
    expect(await store.close('one', 'saved', 'a')).toBe(false);
    expect(store.getActive()).toMatchObject({ dirty: true, conflict: true });
    expect(store.getActive()!.getText()).toBe('unsaved');
    expect(call.mock.calls.some(([method]) => method === 'document_close')).toBe(false);
  });

  it('cannot save a partially loaded 50 MiB file and keeps only the current chunk', async () => {
    const { store, call } = fixture({ document_open: () => ({ mode: 'chunked', file: { projectId: 'a', fileId: 'large', displayPath: 'large.log' }, revision: revision('large', '52428800'), cursor: 'cursor-0' }), file_read_chunk: params => ({ text: params.cursor === 'cursor-0' ? 'chunk 1' : 'chunk 2', byteStart: params.cursor === 'cursor-0' ? '0' : '262144', byteEnd: params.cursor === 'cursor-0' ? '262144' : '524288', nextCursor: params.cursor === 'cursor-0' ? 'cursor-1' : null, revision: revision('large', '52428800') }) });
    await store.openFile('large'); await store.loadChunk('large'); await store.loadChunk('large');
    expect(store.getActive()!.getText()).toBe('chunk 2');
    expect(store.getActive()).toMatchObject({ byteStart: '262144', byteEnd: '524288', cursor: null });
    expect(await store.saveActive()).toBe(false);
    expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
  });

  it.each(['chunked', 'unsupported'] as const)('reopens a sleeping %s tab, reports a missing path, and retries with a fresh reader', async mode => {
    let missing = false, opens = 0;
    const { store, call } = fixture({
      document_open: (params, projectId) => {
        if (params.fileId === 'other') return opened(projectId!, 'other');
        opens++;
        if (missing) throw Object.assign(new Error('file was moved while asleep'), { code: 'NOT_FOUND' });
        const file = { projectId: 'a', fileId: 'readonly', displayPath: 'readonly.dat' };
        return mode === 'chunked' ? { mode, file, revision: revision('large', '105906176'), cursor: `reader-${opens}` } : { mode, file, reason: 'binary' };
      },
      file_read_chunk: params => ({ text: `contents from ${params.cursor}`, byteStart: '0', byteEnd: '262144', nextCursor: `${params.cursor}-next`, revision: revision('large', '105906176') }),
    });
    await store.openFile('other'); await store.openFile('readonly');
    if (mode === 'chunked') await store.loadChunk('readonly');
    const old = store.getActive()!; await store.flushSessions('a'); store.hostClosedProject('a');
    expect(old.evicted).toBe(true); expect(old.cursor).toBeUndefined();
    expect(old.byteStart).toBeUndefined(); expect(old.byteEnd).toBeUndefined();
    const readsBeforeWake = call.mock.calls.filter(([method]) => method === 'file_read_chunk').length;
    await store.loadChunk('readonly');
    expect(call.mock.calls.filter(([method]) => method === 'file_read_chunk')).toHaveLength(readsBeforeWake);

    missing = true; store.setProject('a', 2); await store.restoreProjectSession('a');
    expect(store.getActive()).toMatchObject({ fileId: 'readonly', evicted: true, accessError: { code: 'NOT_FOUND' }, loading: false });
    expect(store.getActive()!.cursor).toBeUndefined();
    store.activate('other', 'a'); await tick();
    expect(store.getActive()).toMatchObject({ fileId: 'other', mode: 'editor' });
    missing = false; expect(await store.retryFileAccess('readonly', 'a')).toBe(true);
    const fresh = store.getActive()!;
    expect(fresh).not.toBe(old); expect(fresh.mode).toBe(mode); expect(fresh.evicted).not.toBe(true); expect(fresh.accessError).toBeUndefined();
    if (mode === 'chunked') { expect(fresh.cursor).toBe('reader-3'); await store.loadChunk('readonly'); expect(fresh.getText()).toBe('contents from reader-3'); }
    expect(opens).toBe(3);
  });

  it('does not restore an old chunk cursor or text when a read finishes after host sleep', async () => {
    const pending = deferred<unknown>();
    const { store } = fixture({
      document_open: () => ({ mode: 'chunked', file: { projectId: 'a', fileId: 'large', displayPath: 'large.log' }, revision: revision('large', '105906176'), cursor: 'old-reader' }),
      file_read_chunk: () => pending.promise,
    });
    await store.openFile('large'); const old = store.getActive()!;
    const reading = store.loadChunk('large'); expect(old.loading).toBe(true);
    store.hostClosedProject('a');
    expect(old.loading).toBe(false); expect(old.cursor).toBeUndefined();
    pending.resolve({ text: 'obsolete chunk', byteStart: '0', byteEnd: '262144', nextCursor: 'obsolete-next', revision: revision('old') }); await reading;
    expect(old.getText()).toBe(''); expect(old.cursor).toBeUndefined(); expect(old.byteStart).toBeUndefined(); expect(old.evicted).toBe(true);
  });

  it('turns an expired chunk cursor into a retryable file access error and reopens from a new cursor', async () => {
    let opens = 0;
    const { store, call } = fixture({
      document_open: () => ({ mode: 'chunked', file: { projectId: 'a', fileId: 'large', displayPath: 'large.log' }, revision: revision('large', '105906176'), cursor: `reader-${++opens}` }),
      file_read_chunk: params => {
        if (params.cursor === 'reader-1') throw Object.assign(new Error('读取位置已失效'), { code: 'STALE_CURSOR' });
        return { text: 'fresh first chunk', byteStart: '0', byteEnd: '262144', nextCursor: 'reader-2-next', revision: revision('large', '105906176') };
      },
    });
    await store.openFile('large'); await store.loadChunk('large');
    expect(store.getActive()).toMatchObject({ evicted: true, accessError: { code: 'STALE_CURSOR' }, loading: false });
    expect(store.getActive()!.cursor).toBeUndefined();
    await store.loadChunk('large'); expect(call.mock.calls.filter(([method]) => method === 'file_read_chunk')).toHaveLength(1);
    expect(await store.retryFileAccess('large', 'a')).toBe(true); await store.loadChunk('large');
    expect(store.getActive()!.getText()).toBe('fresh first chunk'); expect(store.getActive()!.accessError).toBeUndefined();
    expect(store.getActive()).toMatchObject({ byteStart: '0', byteEnd: '262144', cursor: 'reader-2-next', loading: false });
  });

  it('blocks release when recovery persistence fails', async () => {
    const { store, edit } = fixture({ document_checkpoint: () => { throw new Error('磁盘已满'); } });
    await store.openFile('one'); edit('one', 'only copy');
    await expect(store.disposeProject('a')).rejects.toThrow('磁盘已满');
    expect(store.getActive()!.getText()).toBe('only copy'); expect(store.getActive()!.checkpointError).toBe('磁盘已满');
  });

  it('writes a recovery checkpoint at 2 seconds idle and within 10 seconds of continuous edits', async () => {
    const { store, call, edit } = fixture(); await store.openFile('one');
    edit('one', '1'); await vi.advanceTimersByTimeAsync(1999);
    expect(call.mock.calls.some(([method]) => method === 'document_checkpoint')).toBe(false);
    await vi.advanceTimersByTimeAsync(1); expect(store.getActive()!.checkpointVersion).toBe(1);
    for (let n = 2; n < 13; n++) { edit('one', String(n)); await vi.advanceTimersByTimeAsync(950); }
    expect(call.mock.calls.filter(([method]) => method === 'document_checkpoint').length).toBeGreaterThanOrEqual(2);
  });

  it('restores a draft as dirty and compares its disk baseline without writing the file', async () => {
    const { store, call } = fixture({ recovery_read: () => ({ checkpointId: 'cp-old', documentId: 'old', projectId: 'a', file: { projectId: 'a', fileId: 'one', displayPath: 'one.ts' }, editorRevision: 4, baseDiskRevision: revision('old-disk'), text: 'recovered draft', selection: { anchor: 2, head: 5 }, encoding: 'utf8bom', eol: 'crlf' }) });
    await store.restoreDraft('cp-old', 'a');
    expect(store.getActive()).toMatchObject({ dirty: true, conflict: true, selection: { anchor: 2, head: 5 }, checkpointVersion: 4 });
    expect(store.getActive()!.getText()).toBe('recovered draft');
    expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
    expect(call.mock.calls.find(([method]) => method === 'document_open')?.[1]).toMatchObject({ fileId: 'one' });
    expect(call.mock.calls.find(([method]) => method === 'recovery_resolve')?.[1]).toMatchObject({ checkpointId: 'cp-old', replacementDocumentId: 'doc-a-one' });
  });

  it('rejects recovery over existing edits and leaves both the live buffer and durable draft intact', async () => {
    const { store, call, edit } = fixture({ recovery_read: () => ({ checkpointId: 'cp-old', projectId: 'a', file: { projectId: 'a', fileId: 'one', displayPath: 'one.ts' }, editorRevision: 4, baseDiskRevision: revision('disk-0'), text: 'older draft', selection: { anchor: 0, head: 0 } }) });
    await store.openFile('one'); edit('one', 'current unsaved text');
    await expect(store.restoreDraft('cp-old', 'a')).rejects.toThrow('当前文件有未保存编辑');
    expect(store.getActive()!.getText()).toBe('current unsaved text');
    expect(call.mock.calls.some(([method]) => method === 'recovery_resolve' || method === 'document_save')).toBe(false);
  });

  it('rejects a recovery draft from another project before opening a file', async () => {
    const { store, call } = fixture({ recovery_read: () => ({ checkpointId: 'cp-other', projectId: 'b', file: { projectId: 'b', fileId: 'one', displayPath: 'one.ts' }, text: 'other project' }) });
    await expect(store.restoreDraft('cp-other', 'a')).rejects.toThrow('恢复草稿属于其他项目');
    expect(call.mock.calls.some(([method]) => method === 'document_open')).toBe(false);
  });

  it('bounds clean document text while preserving dirty buffers and tab metadata', async () => {
    const { store, edit } = fixture({}, 2); await store.openFile('dirty'); edit('dirty', 'do not evict');
    await store.openFile('one'); await store.openFile('two'); await store.openFile('three');
    expect(store.getBuffer('a', 'one')!.evicted).toBe(true);
    expect(store.getBuffer('a', 'dirty')!.getText()).toBe('do not evict');
    expect(store.getSnapshot().projects.get('a')!.tabs).toHaveLength(4);
    await store.openFile('one'); expect(store.getActive()!.getText()).toBe('hello'); expect(store.getActive()!.evicted).not.toBe(true);
  });

  it.each([true, false])('keeps the latest of two external writes (first response arrives first: %s)', async firstArrivesFirst => {
    const first = deferred<OpenDocument>(), second = deferred<OpenDocument>();
    let disk = 'first';
    const { store, call } = fixture({
      file_stat: () => ({ revision: revision(disk) }),
      document_reload: params => (params.expectedDiskRevision as DiskRevision).token === 'first' ? first.promise : second.promise,
    });
    await store.openFile('one');
    const a = store.externalChanged('a', 'one'); await tick();
    disk = 'second';
    const b = store.externalChanged('a', 'one'); await tick();
    expect(call.mock.calls.filter(([method]) => method === 'document_reload')).toHaveLength(2);
    const fromDisk = (token: string) => {
      const result = opened('a', 'one', token);
      if (result.mode === 'editor') result.meta.baseDiskRevision = revision(token);
      return result;
    };
    if (firstArrivesFirst) {
      first.resolve(fromDisk('first')); await a;
      second.resolve(fromDisk('second')); await b;
    } else {
      second.resolve(fromDisk('second')); await b;
      first.resolve(fromDisk('first')); await a;
    }
    expect(store.getActive()?.getText()).toBe('second');
    expect(store.getActive()?.meta?.baseDiskRevision.token).toBe('second');
  });

  it('retains input typed while an external clean-file reload is in flight', async () => {
    const reloaded = deferred<OpenDocument>();
    const { store, edit } = fixture({ document_reload: () => reloaded.promise });
    await store.openFile('one'); const reload = store.reload('one', false, 'a'); await tick();
    edit('one', 'typed during reload'); reloaded.resolve(opened('a', 'one', 'external contents')); await reload;
    expect(store.getActive()!.getText()).toBe('typed during reload'); expect(store.getActive()).toMatchObject({ dirty: true, conflict: true });
  });

  it('does not replace a dirty preview tab and blocks IME half-input saves', async () => {
    const { store, edit, call } = fixture(); await store.openFile('one', { preview: true }); edit('one', '中文');
    await store.openFile('two', { preview: true }); expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['one', 'two']);
    const buffer = store.getBuffer('a', 'one')!; buffer.composing = true;
    expect(await store.save('one', 'a')).toBe(false); expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
  });

  it('rebinds retained recovery drafts after the host has released old document handles', async () => {
    let documentNumber = 0;
    const drafts = new Map<string, Record<string, unknown>>();
    const { store, edit, call } = fixture({
      document_open: (params, projectId) => { const value = opened(projectId!, String(params.fileId)); if (value.mode === 'editor') value.meta.documentId = `document-${++documentNumber}`; return value; },
      document_checkpoint: params => { const checkpointId = String(params.documentId); drafts.set(checkpointId, { ...params, checkpointId, fileId: 'one', projectId: 'a', encoding: 'utf8bom', eol: 'crlf' }); return { checkpointId, editorRevision: params.editorRevision }; },
      recovery_read: params => drafts.get(String(params.checkpointId)),
      recovery_resolve: params => { drafts.delete(String(params.checkpointId)); return { resolved: true }; },
    });
    await store.openFile('one'); edit('one', 'retained after disable'); await store.flushDrafts('a');
    store.hostClosedProject('a', 'retainCheckpoint');
    expect(store.getActive()).toMatchObject({ evicted: true, recoveryPending: true, dirty: false, meta: undefined });
    expect(store.getActive()!.getText()).toBe('');
    await store.restoreProjectSession('a');
    expect(store.getActive()!.meta!.documentId).toBe('document-2');
    expect(store.getActive()!.getText()).toBe('retained after disable');
    expect(store.getActive()!.dirty).toBe(true); expect(drafts.has('document-1')).toBe(false); expect(drafts.has('document-2')).toBe(true);
    expect(call.mock.calls.filter(([method]) => method === 'document_close')).toHaveLength(0);
  });

  it('does not finish a recovery flush at an older revision when typing continues during the write', async () => {
    const first = deferred<unknown>(); let checkpointCalls = 0;
    const { store, edit } = fixture({ document_checkpoint: params => ++checkpointCalls === 1 ? first.promise : { checkpointId: params.documentId, editorRevision: params.editorRevision } });
    await store.openFile('one'); edit('one', 'version 1'); const flushing = store.flushDrafts('a'); await tick();
    edit('one', 'version 2'); first.resolve({ checkpointId: 'doc-a-one', editorRevision: 1 }); await flushing;
    expect(store.getActive()!.checkpointVersion).toBe(2); expect(checkpointCalls).toBe(2);
  });

  it('records dormant project sessions without opening documents until explicit editor activation', async () => {
    const { store, call } = fixture();
    store.setProject('b', 3, { schemaVersion: 1, revision: 2, tabs: [{ fileId: 'restored', pinned: true, selection: { anchor: 1, head: 3 }, scrollTop: 120 }], activeFileId: 'restored', expandedEntryIds: ['dir'], searchDraft: 'needle' });
    await tick(); expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(0);
    await store.restoreProjectSession('b');
    expect(store.getActive()).toMatchObject({ projectId: 'b', fileId: 'restored', selection: { anchor: 1, head: 3 }, scrollTop: 120 });
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(1);
  });

  it('opens the shorter CRLF disk file after restart with a selection saved at the end of a longer unsaved draft', async () => {
    const disk = '第一行\r\n第二行\r\n第三行\r\n';
    const draft = `${disk}未保存：跨项目保留`;
    const cursor = EditorState.create({ doc: draft }).doc.length;
    const { store } = fixture({ document_open: (params, projectId) => opened(projectId!, String(params.fileId), disk) });
    store.setProject('b', 4, { schemaVersion: 1, revision: 3, tabs: [{ fileId: 'crlf', pinned: true, selection: { anchor: cursor, head: cursor }, scrollTop: 0 }], activeFileId: 'crlf', expandedEntryIds: [], searchDraft: '' });
    await store.restoreProjectSession('b');
    const buffer = store.getActive()!;
    const state = EditorState.create({ doc: buffer.getText(), selection: buffer.selection });
    expect(buffer.meta!.encoding).toBe('utf8bom');
    expect(state.doc.toString()).toBe('第一行\n第二行\n第三行\n');
    expect(state.selection.main.head).toBe(state.doc.length);
    expect(buffer.dirty).toBe(false);
  });

  it('clamps recovered CRLF selections before creating an editor and writing the new checkpoint', async () => {
    const text = '恢复一行\r\n中文 🧭\r\n';
    const { store, call } = fixture({ recovery_read: () => ({ checkpointId: 'old', projectId: 'a', fileId: 'one', editorRevision: 7, baseDiskRevision: revision('disk-0'), text, selection: { anchor: -5, head: text.length } }) });
    await store.restoreDraft('old', 'a');
    const buffer = store.getActive()!;
    const state = EditorState.create({ doc: buffer.getText(), selection: buffer.selection });
    expect(state.selection.main.anchor).toBe(0);
    expect(state.selection.main.head).toBe(state.doc.length);
    expect(call.mock.calls.find(([method]) => method === 'document_checkpoint')?.[1]?.selection).toEqual({ anchor: 0, head: state.doc.length });
  });

  it('clamps the saved selection when an external reload shortens the disk document', async () => {
    const { store } = fixture({ document_reload: () => opened('a', 'one', '一\r\n') });
    await store.openFile('one'); store.position('a', 'one', { anchor: 5, head: 5 });
    await store.reload('one', false, 'a');
    const buffer = store.getActive()!;
    const state = EditorState.create({ doc: buffer.getText(), selection: buffer.selection });
    expect(state.selection.main.head).toBe(2);
  });

  it('clamps retained recovery selections after document handles are rebound', async () => {
    let draft: Record<string, unknown> = {};
    const { store, edit } = fixture({
      document_checkpoint: params => { draft = { ...params, checkpointId: params.documentId, projectId: 'a', fileId: 'one' }; return { checkpointId: params.documentId, editorRevision: params.editorRevision }; },
      recovery_read: () => ({ ...draft, text: '一\r\n', selection: { anchor: 90, head: 90 } }),
    });
    await store.openFile('one'); edit('one', 'a retained draft'); await store.flushDrafts('a');
    store.hostClosedProject('a', 'retainCheckpoint'); await store.restoreProjectSession('a');
    const buffer = store.getActive()!;
    const state = EditorState.create({ doc: buffer.getText(), selection: buffer.selection });
    expect(state.selection.main.head).toBe(2); expect(buffer.dirty).toBe(true);
  });

  it('cancels sleeping project session timers and can flush exit or removal without using its stale scope', async () => {
    const sleeping = new Set<string>();
    const { store, call } = fixture({ session_update: (_params, projectId) => {
      if (sleeping.has(projectId!)) throw Object.assign(new Error('项目 epoch 已失效'), { code: 'STALE_SCOPE' });
      return {};
    } });
    await store.openFile('one'); await store.flushDrafts('a');
    store.setSearchDraft('a', 'pending session update');
    store.hostClosedProject('a'); sleeping.add('a'); call.mockClear();
    store.setProject('b', 1); await store.openFile('other');
    await vi.advanceTimersByTimeAsync(1000);
    await expect(store.flushDrafts()).resolves.toBeUndefined();
    await expect(store.flushDrafts('a')).resolves.toBeUndefined();
    expect(call.mock.calls.filter(([method, , projectId]) => method === 'session_update' && projectId === 'a')).toHaveLength(0);
    expect(call.mock.calls.some(([method, , projectId]) => method === 'session_update' && projectId === 'b')).toBe(true);
    expect(store.getSnapshot().error).toBeNull();
  });

  it('reattaches a sleeping restored session, retains a draft across duplicate close notifications, and saves using the new handle', async () => {
    let sleeping = false, documentNumber = 0, currentDocument = '';
    const drafts = new Map<string, Record<string, unknown>>();
    const { store, call, edit } = fixture({
      document_open: (params, projectId) => {
        if (sleeping) throw Object.assign(new Error('旧项目 scope'), { code: 'STALE_SCOPE' });
        const result = opened(projectId!, String(params.fileId));
        if (result.mode === 'editor') result.meta.documentId = currentDocument = `awake-${++documentNumber}`;
        return result;
      },
      document_checkpoint: params => { drafts.set(String(params.documentId), { ...params, checkpointId: params.documentId, projectId: 'a', fileId: 'one' }); return { checkpointId: params.documentId, editorRevision: params.editorRevision }; },
      recovery_read: params => drafts.get(String(params.checkpointId)),
      recovery_resolve: params => { drafts.delete(String(params.checkpointId)); return {}; },
      session_update: () => { if (sleeping) throw Object.assign(new Error('旧项目 scope'), { code: 'STALE_SCOPE' }); return {}; },
      document_save: params => {
        if (params.documentId !== currentDocument) throw new Error('旧文档句柄');
        return { savedEditorRevision: params.editorRevision, diskRevision: revision('saved-after-wake'), recoveryCheckpointId: null };
      },
    });
    const session = { schemaVersion: 1 as const, revision: 1, tabs: [{ fileId: 'one', pinned: true, selection: { anchor: 0, head: 0 }, scrollTop: 0 }], activeFileId: 'one', expandedEntryIds: [], searchDraft: '' };
    store.setProject('a', 1, session); await store.restoreProjectSession('a');
    edit('one', '休眠前未保存'); await store.flushDrafts('a');
    store.hostClosedProject('a'); store.hostClosedProject('a'); sleeping = true;
    await expect(store.flushDrafts()).resolves.toBeUndefined();
    expect(store.getActive()).toMatchObject({ recoveryPending: true, checkpointId: 'awake-1' });
    sleeping = false; store.setProject('a', 2, session); await store.restoreProjectSession('a');
    expect(store.getSnapshot().projects.get('a')?.epoch).toBe(2);
    expect(store.getActive()!.meta!.documentId).toBe('awake-2');
    expect(store.getActive()!.getText()).toBe('休眠前未保存');
    edit('one', '唤醒后继续编辑'); expect(await store.saveActive()).toBe(true);
    await store.flushDrafts();
    expect(call.mock.calls.find(([method]) => method === 'document_save')?.[1]).toMatchObject({ documentId: 'awake-2', text: '唤醒后继续编辑' });
    expect(drafts.has('awake-1')).toBe(false);
  });

  it('reattaches editor plugin activation even when the project session has already restored', async () => {
    const { store, call } = fixture();
    store.setProject('a', 1, { schemaVersion: 1, revision: 1, tabs: [{ fileId: 'one', pinned: true, selection: { anchor: 2, head: 2 }, scrollTop: 20 }], activeFileId: 'one', expandedEntryIds: [], searchDraft: '' });
    await store.restoreProjectSession('a'); await store.flushDrafts('a');
    store.hostClosedProject('a'); call.mockClear();
    await store.restoreProjectSession('a'); await store.flushDrafts('a');
    expect(store.getActive()).toMatchObject({ selection: { anchor: 2, head: 2 }, scrollTop: 20 });
    expect(store.getActive()!.evicted).not.toBe(true);
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(1);
    expect(call.mock.calls.some(([method]) => method === 'session_update')).toBe(true);
  });

  it('drops a queued session write when its project detaches before the earlier write finishes', async () => {
    const pending = deferred<unknown>();
    const { store, call } = fixture({ session_update: () => pending.promise });
    const first = store.flushSessions('a'); await tick();
    const queued = store.flushSessions('a'); store.hostClosedProject('a');
    pending.resolve({}); await Promise.all([first, queued]);
    expect(call.mock.calls.filter(([method]) => method === 'session_update')).toHaveLength(1);
  });

  it('ignores the mounted workbench auto-open after host sleep until explicit editor activation reattaches it', async () => {
    let sleeping = false;
    const { store, call } = fixture({ document_open: (params, projectId) => {
      if (sleeping && projectId === 'a') throw Object.assign(new Error('项目上下文已过期'), { code: 'STALE_SCOPE' });
      return opened(projectId!, String(params.fileId));
    } });
    await store.openFile('one'); await store.flushDrafts('a');
    store.hostClosedProject('a'); sleeping = true; call.mockClear();
    // EditorWorkbench may still be mounted while the host awaits project-list refresh.
    expect(await store.openFile('one', { projectId: 'a' })).toBeUndefined();
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(0);
    expect(store.getSnapshot().error).toBeNull();
    store.setProject('b', 1);
    expect(store.getSnapshot().error).toBeNull();
    sleeping = false; await store.restoreProjectSession('a');
    expect(store.getBuffer('a', 'one')!.evicted).not.toBe(true);
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(1);
  });

  it('stops an unconfirmed close when the buffer changes before sending document_close', async () => {
    const { store, edit, call } = fixture();
    await store.openFile('one');
    const closing = store.close('one', 'saved');
    edit('one', 'new input');
    expect(await closing).toBe(false);
    expect(call.mock.calls.some(([method]) => method === 'document_close')).toBe(false);
    expect(store.getActive()?.getText()).toBe('new input');
    expect(store.getActive()?.dirty).toBe(true);
  });

  it.each([false, true])('keeps and checkpoints a final edit after the host closed the old document (disk changed: %s)', async changed => {
    const ack = deferred<unknown>();
    let handles = 0;
    const { store, edit, call } = fixture({
      document_open: () => {
        const result = opened('a', 'one');
        if (result.mode === 'editor') {
          result.meta.documentId = `doc-${++handles}`;
          if (handles > 1 && changed) result.meta.baseDiskRevision = revision('external');
        }
        return result;
      },
      document_close: () => ack.promise,
    });
    const original = await store.openFile('one', { preview: true });
    const closing = store.close('one', 'saved');
    await tick();
    expect(original?.closing).toBe(true);
    expect(await store.close('one', 'saved')).toBe(false);
    edit('one', '最终输入');
    expect(await store.saveActive()).toBe(false);
    ack.resolve({ closed: true });
    expect(await closing).toBe(false);
    expect(store.getActive()).toBe(original);
    expect(store.getActive()?.getText()).toBe('最终输入');
    expect(store.getActive()).toMatchObject({ closing: false, dirty: true, preview: false, conflict: changed, checkpointVersion: 1, meta: { documentId: 'doc-2', baseDiskRevision: { token: 'disk-0' } } });
    expect(call.mock.calls.filter(([method]) => method === 'document_close')).toHaveLength(1);
    expect(call.mock.calls.find(([method]) => method === 'document_checkpoint')?.[1]).toMatchObject({ documentId: 'doc-2', text: '最终输入' });
    expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
    if (!changed) {
      expect(await store.saveActive()).toBe(true);
      expect(call.mock.calls.find(([method]) => method === 'document_save')?.[1]).toMatchObject({ documentId: 'doc-2', text: '最终输入' });
    }
  });

  it('closes clean tabs in a batch, pauses at each dirty tab, and cancellation preserves remaining tabs', async () => {
    const { store, edit } = fixture(); await store.openFile('clean'); await store.openFile('dirty-1'); edit('dirty-1', 'one'); await store.openFile('dirty-2'); edit('dirty-2', 'two');
    store.requestCloseMany(['clean', 'dirty-1', 'dirty-2'], 'a'); await tick();
    expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['dirty-1', 'dirty-2']);
    expect(store.getSnapshot().pendingClose?.fileId).toBe('dirty-1');
    await store.close('dirty-1', 'discard', 'a'); await tick();
    expect(store.getSnapshot().pendingClose?.fileId).toBe('dirty-2');
    store.cancelClose(); expect(store.getSnapshot().pendingClose).toBe(null); expect(store.getActive()!.getText()).toBe('two');
  });

  it('uses CodeMirror text identity to clear dirty state when undo reaches the saved content', async () => {
    const { store, call } = fixture(); await store.openFile('one'); const buffer = store.getActive()!;
    let state = EditorState.create({ doc: 'hello', extensions: [history()] });
    buffer.contentIdentity = state.doc; buffer.savedContentIdentity = state.doc;
    buffer.contentEquals = (left, right) => left instanceof Text && right instanceof Text && left.eq(right);
    const dispatch = (transaction: Transaction) => { state = transaction.state; const text = state.doc; store.edited('a', 'one', () => text.toString(), { anchor: state.selection.main.anchor, head: state.selection.main.head }, text); };
    dispatch(state.update({ changes: { from: 5, insert: '\n未保存' } })); expect(buffer.dirty).toBe(true);
    expect(undo({ state, dispatch })).toBe(true); await tick();
    expect(buffer.getText()).toBe('hello'); expect(buffer.dirty).toBe(false);
    expect(call.mock.calls.filter(([method]) => method === 'document_mark_dirty').at(-1)?.[1]).toMatchObject({ dirty: false, editorRevision: 2 });
    expect(call.mock.calls.some(([method]) => method === 'document_save')).toBe(false);
  });
});


describe('G01 real editor operation loading', () => {
  const session = (ids: string[]) => ({ schemaVersion: 1 as const, revision: 1, tabs: ids.map(fileId => ({ fileId, pinned: true, selection: { anchor: 1, head: 1 }, scrollTop: 10 })), activeFileId: ids.at(-1) ?? null, expandedEntryIds: [], searchDraft: '' });

  it('persists one collapsed tree while keeping other projects and pending tabs intact', async () => {
    const { store, call } = fixture({});
    store.setExpanded('a', 'dir', true);
    store.setProject('b', 2, { ...session(['one']), expandedEntryIds: ['dir', 'nested'], searchDraft: 'needle' });
    store.collapseFolders('b');
    await store.flushSessions('b');
    const writes = call.mock.calls.filter(([method, , id]) => method === 'session_update' && id === 'b');
    expect(writes).toHaveLength(1);
    expect(writes[0][1]).toMatchObject({ expandedEntryIds: [], tabs: session(['one']).tabs, activeFileId: 'one', searchDraft: 'needle' });
    expect(store.getSnapshot().projects.get('a')?.expanded.has('dir')).toBe(true);
  });

  it('G01 cold open publishes actual pending before bytes, deduplicates and clears on success', async () => {
    const read = deferred<OpenDocument>();
    const { store, call } = fixture({ document_open: () => read.promise });
    const states: (string | undefined)[] = [];
    const unsubscribe = store.subscribe(() => states.push(store.getProjectLoadState('a')));
    const pending = store.openFile('one');
    expect(store.getProjectLoadState('a')).toBe('opening');
    expect(store.getActive()).toBeUndefined();
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual([]);
    const duplicate = store.openFile('one');
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(1);
    read.resolve(opened('a', 'one', 'real bytes'));
    await Promise.all([pending, duplicate]);
    expect(store.getProjectLoadState('a')).toBeUndefined();
    expect(store.getActive()?.getText()).toBe('real bytes');
    expect(states).toContain('opening');
    expect(states.at(-1)).toBeUndefined();
    expect(call.mock.calls.some(([method]) => method === 'document_save' || method === 'document_checkpoint')).toBe(false);
    unsubscribe();
  });

  it.each(['plain rejection', 'file access rejection', 'synchronous transport throw'])('G01 failed cold open clears pending: %s', async kind => {
    const read = deferred<OpenDocument>();
    const { store, call } = fixture({ document_open: () => read.promise });
    const failure = Object.assign(new Error('controlled read failure'), { code: 'NOT_FOUND', ...(kind === 'file access rejection' ? { details: { file: { projectId: 'a', fileId: 'one', displayPath: 'one.ts' } } } : {}) });
    if (kind === 'synchronous transport throw') call.mockImplementationOnce(() => { throw failure; });
    const pending = store.openFile('one');
    if (kind !== 'synchronous transport throw') {
      expect(store.getProjectLoadState('a')).toBe('opening');
      read.reject(failure);
    }
    await pending;
    expect(store.getProjectLoadState('a')).toBeUndefined();
    if (kind === 'file access rejection') expect(store.getActive()).toMatchObject({ mode: 'unavailable', accessError: { code: 'NOT_FOUND' }, loading: false });
    else expect(store.getSnapshot().error).toBe('controlled read failure');
  });

  it('G01 concurrent reads keep pending after first settles and preserve ready active content', async () => {
    const one = deferred<OpenDocument>(), two = deferred<OpenDocument>();
    const { store } = fixture({ document_open: params => params.fileId === 'one' ? one.promise : two.promise });
    const first = store.openFile('one'), second = store.openFile('two');
    one.resolve(opened('a', 'one', 'keep ready content')); await first;
    const active = store.getActive();
    expect(active?.getText()).toBe('keep ready content');
    expect(active?.evicted).not.toBe(true);
    expect(store.getProjectLoadState('a')).toBe('opening');
    expect(store.getActive()).toBe(active);
    two.resolve(opened('a', 'two', 'second bytes')); await second;
    expect(store.getProjectLoadState('a')).toBeUndefined();
    expect(store.getActive()?.fileId).toBe('two');
  });

  it('keeps the latest preview when an earlier cold read finishes last', async () => {
    const one = deferred<OpenDocument>(), two = deferred<OpenDocument>();
    const { store, call } = fixture({ document_open: params => params.fileId === 'one' ? one.promise : two.promise });
    const first = store.openFile('one', { preview: true });
    const second = store.openFile('two', { preview: true });
    two.resolve(opened('a', 'two')); await second;
    one.resolve(opened('a', 'one')); await first;
    expect(store.getActive()?.fileId).toBe('two');
    expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['two']);
    expect(store.getBuffer('a', 'one')).toBeUndefined();
    expect(call.mock.calls.filter(([method]) => method === 'document_close').map(([, params]) => params?.documentId)).toEqual(['doc-a-one']);
  });

  it('keeps an earlier pinned read in its own tab without activating it', async () => {
    const one = deferred<OpenDocument>(), two = deferred<OpenDocument>();
    const { store } = fixture({ document_open: params => params.fileId === 'one' ? one.promise : two.promise });
    const first = store.openFile('one');
    const second = store.openFile('two');
    two.resolve(opened('a', 'two')); await second;
    one.resolve(opened('a', 'one')); await first;
    expect(store.getActive()?.fileId).toBe('two');
    expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['two', 'one']);
    expect(store.getBuffer('a', 'one')?.preview).toBe(false);
  });

  it.each(['open', 'activate'])('preserves a later warm-file %s while a cold read finishes', async action => {
    const read = deferred<OpenDocument>();
    const { store } = fixture({ document_open: (params, projectId) => params.fileId === 'cold' ? read.promise : opened(projectId!, String(params.fileId)) });
    await store.openFile('warm');
    const opening = store.openFile('cold', { preview: true });
    if (action === 'open') await store.openFile('warm');
    else store.activate('warm');
    read.resolve(opened('a', 'cold')); await opening;
    expect(store.getActive()?.fileId).toBe('warm');
    expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['warm']);
  });

  it('lets a foreground open take over a deduplicated background read', async () => {
    const read = deferred<OpenDocument>();
    const { store, call } = fixture({ document_open: () => read.promise });
    const background = store.openFile('one', { activate: false });
    const foreground = store.openFile('one', { preview: true, line: 7, column: 3 });
    read.resolve(opened('a', 'one')); await Promise.all([background, foreground]);
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(1);
    expect(store.getActive()).toMatchObject({ fileId: 'one', preview: true, reveal: { line: 7, column: 3 } });
  });

  it('pins a cold preview when keep is requested before the read completes', async () => {
    const read = deferred<OpenDocument>();
    const { store } = fixture({ document_open: () => read.promise });
    const opening = store.openFile('one', { preview: true });
    store.keep('one');
    read.resolve(opened('a', 'one')); await opening;
    expect(store.getActive()).toMatchObject({ fileId: 'one', preview: false });
  });

  it('keeps a background preview read without replacing or closing the active file', async () => {
    const { store, call } = fixture();
    await store.openFile('current', { preview: true });
    const background = await store.openFile('restored', { activate: false, preview: true });
    expect(background).toMatchObject({ fileId: 'restored', preview: true });
    expect(store.getActive()?.fileId).toBe('current');
    expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['current', 'restored']);
    expect(call.mock.calls.filter(([method]) => method === 'document_close')).toHaveLength(0);
  });

  it.each([false, true])('uses the latest preview and location when a pending file is selected again (%s)', async preview => {
    const one = deferred<OpenDocument>(), two = deferred<OpenDocument>();
    const { store, call } = fixture({ document_open: params => params.fileId === 'one' ? one.promise : two.promise });
    const first = store.openFile('one', { preview: true, line: 2, column: 1 });
    const second = store.openFile('two', { preview: true });
    const latest = store.openFile('one', { preview, line: 9, column: 4 });
    two.resolve(opened('a', 'two')); await second;
    one.resolve(opened('a', 'one')); await Promise.all([first, latest]);
    expect(call.mock.calls.filter(([method, params]) => method === 'document_open' && params?.fileId === 'one')).toHaveLength(1);
    expect(store.getActive()).toMatchObject({ fileId: 'one', preview, reveal: { line: 9, column: 4 } });
    expect(store.getBuffer('a', 'two') !== undefined).toBe(!preview);
  });

  it('keeps a late unavailable-file response from replacing a newer active file', async () => {
    const read = deferred<OpenDocument>();
    const { store } = fixture({ document_open: (params, projectId) => params.fileId === 'missing' ? read.promise : opened(projectId!, String(params.fileId)) });
    const first = store.openFile('missing', { preview: true });
    await store.openFile('current', { preview: true });
    read.reject(Object.assign(new Error('missing'), { code: 'NOT_FOUND', details: { file: { projectId: 'a', fileId: 'missing', displayPath: 'missing.ts' } } }));
    await first;
    expect(store.getActive()?.fileId).toBe('current');
    expect(store.getBuffer('a', 'missing')).toMatchObject({ mode: 'unavailable', accessError: { code: 'NOT_FOUND' } });
  });

  it('replaces a preview without publishing an evicted neighbour or an empty tab strip', async () => {
    const { store } = fixture();
    store.setProject('a', 1, session(['neighbour', 'current']));
    await store.restoreProjectSession('a');
    await store.close('current', 'saved');
    expect(store.getActive()).toMatchObject({ fileId: 'neighbour', evicted: true });
    await store.openFile('first', { preview: true });
    const seen = new Set<string | undefined>();
    const unsubscribe = store.subscribe(() => seen.add(store.getActive()?.fileId));
    await store.openFile('second', { preview: true });
    await store.close('neighbour', 'saved');
    await store.openFile('third', { preview: true });
    unsubscribe();
    expect([...seen]).toEqual(['first', 'second', 'third']);
    expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['third']);
  });

  it('orders reveal requests by user action, including reselection during a pending read', async () => {
    const read = deferred<OpenDocument>();
    const { store } = fixture({ document_open: () => read.promise });
    const project = store.getSnapshot().projects.get('a')!;
    const first = store.openFile('cold', { preview: true });
    const before = project.navigationVersion!;
    const latest = store.openFile('cold', { preview: true });
    expect(project.navigationVersion).toBeGreaterThan(before);
    const requested = project.navigationVersion!;
    read.resolve(opened('a', 'cold')); await Promise.all([first, latest]);
    expect(project.activationVersion).toBe(requested);
    store.activate('cold');
    expect(project.activationVersion).toBeGreaterThan(requested);
  });

  it('rechecks navigation after awaiting the previous preview close', async () => {
    const closing = deferred<unknown>();
    const { store } = fixture({ document_close: params => params.documentId === 'doc-a-previous' ? closing.promise : {} });
    await store.openFile('warm');
    await store.openFile('previous', { preview: true });
    const opening = store.openFile('cold', { preview: true });
    await tick();
    store.activate('warm');
    closing.resolve({}); await opening;
    expect(store.getActive()?.fileId).toBe('warm');
    expect(store.getBuffer('a', 'cold')).toBeUndefined();
  });

  it('reopens a superseded preview if it is selected again while its stale document closes', async () => {
    const firstRead = deferred<OpenDocument>(), closing = deferred<unknown>();
    let reads = 0;
    const { store, call } = fixture({
      document_open: (params, projectId) => params.fileId === 'one' && ++reads === 1 ? firstRead.promise : opened(projectId!, String(params.fileId)),
      document_close: params => params.documentId === 'doc-a-one' ? closing.promise : {},
    });
    const first = store.openFile('one', { preview: true });
    await store.openFile('two', { preview: true });
    firstRead.resolve(opened('a', 'one')); await tick();
    const latest = store.openFile('one', { preview: true, line: 6, column: 2 });
    closing.resolve({}); await Promise.all([first, latest]);
    expect(store.getActive()).toMatchObject({ fileId: 'one', preview: true, reveal: { line: 6, column: 2 } });
    expect(store.getSnapshot().projects.get('a')!.tabs).toEqual(['one']);
    expect(call.mock.calls.filter(([method, params]) => method === 'document_open' && params?.fileId === 'one')).toHaveLength(2);
  });

  it('G01 old-epoch read completion cannot clear new same-file pending', async () => {
    const oldRead = deferred<OpenDocument>(), newRead = deferred<OpenDocument>(); let reads = 0;
    const { store } = fixture({ document_open: () => ++reads === 1 ? oldRead.promise : newRead.promise });
    const oldOpen = store.openFile('one'); store.setProject('a', 2);
    expect(store.getProjectLoadState('a')).toBeUndefined();
    const newOpen = store.openFile('one');
    oldRead.resolve(opened('a', 'one', 'obsolete')); await oldOpen;
    expect(store.getProjectLoadState('a')).toBe('opening');
    expect(store.getBuffer('a', 'one')).toBeUndefined();
    newRead.resolve(opened('a', 'one', 'new epoch')); await newOpen;
    expect(store.getProjectLoadState('a')).toBeUndefined();
    expect(store.getActive()?.getText()).toBe('new epoch');
  });

  it.each([false, true])('G01 A pending never becomes B loading or error (host stopped: %s)', async stop => {
    const read = deferred<OpenDocument>();
    const { store } = fixture({ document_open: (params, projectId) => projectId === 'a' ? read.promise : opened(projectId!, String(params.fileId)) });
    const pending = store.openFile('late');
    if (stop) store.hostClosedProject('a');
    store.setProject('b', 1); await store.openFile('ready');
    expect(store.getProjectLoadState('a')).toBe(stop ? undefined : 'opening');
    expect(store.getProjectLoadState('b')).toBeUndefined();
    store.reportError(new Error('B current error'));
    read.reject(new Error('A late failure')); await pending;
    expect(store.getProjectLoadState('a')).toBeUndefined();
    expect(store.getProjectLoadState('b')).toBeUndefined();
    expect(store.getActive()).toMatchObject({ projectId: 'b', fileId: 'ready' });
    expect(store.getSnapshot().error).toBe('B current error');
  });

  it('G01 publishes the full tab strip before reading the active file and excludes partial session writes', async () => {
    const two = deferred<OpenDocument>();
    const { store, call } = fixture({ document_open: () => two.promise });
    store.setProject('a', 1, session(['one', 'two']));
    expect(store.getProjectLoadState('a')).toBeUndefined();
    const restoring = store.restoreProjectSession('a');
    expect(store.getProjectLoadState('a')).toBe('restoring');
    expect(store.getActive()).toBeUndefined();
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual(['one', 'two']);
    expect(call.mock.calls.filter(([method]) => method === 'document_open').map(([, p]) => p?.fileId)).toEqual(['two']);
    expect(store.getBuffer('a', 'one')).toMatchObject({ evicted: true, scrollTop: 10 });
    expect(store.getProjectLoadState('a')).toBe('restoring');
    expect(store.getActive()).toBeUndefined();
    await store.flushSessions('a');
    expect(call.mock.calls.filter(([method]) => method === 'session_update')).toHaveLength(0);
    two.resolve(opened('a', 'two')); await restoring;
    expect(store.getProjectLoadState('a')).toBeUndefined();
    expect(store.getSnapshot().projects.get('a')?.restored).toBe(true);
    expect(store.getActive()?.fileId).toBe('two');
    await store.flushSessions('a');
    const writes = call.mock.calls.filter(([method]) => method === 'session_update');
    expect(writes).toHaveLength(1);
    expect(writes[0][1]).toMatchObject({ activeFileId: 'two', tabs: session(['one', 'two']).tabs, expandedEntryIds: [], searchDraft: '' });
  });

  it('updates the pending session when the tree renames a folder before the editor is activated', async () => {
    const { store, call } = fixture();
    const saved = session(['one', 'two', 'deleted']);
    const tabs = saved.tabs.map((tab, i) => ({ ...tab, displayPath: ['src\\one.ts', 'src\\two.ts', 'dst\\one.ts'][i] }));
    store.setProject('a', 1, { ...saved, tabs });
    store.renamePath('a', 'src', 'dst', ['deleted'], '\\');
    await store.flushDrafts();
    expect(call.mock.calls.find(([method]) => method === 'session_update')?.[1]).toMatchObject({
      tabs: saved.tabs.slice(0, 2), activeFileId: null,
    });
    await store.restoreProjectSession('a');
    expect(store.getBuffer('a', 'two')?.path).toBe('dst\\two.ts');
    expect(store.getBuffer('a', 'deleted')).toBeUndefined();
  });

  it('can flush for sleep and exit after renaming over an unloaded deleted tab', async () => {
    const { store, call } = fixture();
    const saved = session(['deleted', 'other', 'one']);
    const tabs = saved.tabs.map((tab, i) => ({ ...tab, displayPath: ['target.ts', 'sub/target.ts', 'one.ts'][i] }));
    store.setProject('a', 1, { ...saved, tabs });
    await store.restoreProjectSession('a');
    store.setExpanded('a', 'old-folder', true);
    store.setExpanded('a', 'sub', true);
    expect(store.getBuffer('a', 'deleted')?.evicted).toBe(true);
    store.renamePath('a', 'one.ts', 'target.ts', ['deleted', 'old-folder']);
    await store.flushDrafts('a');
    await store.flushDrafts();
    expect(store.getActive()).toMatchObject({ fileId: 'one', path: 'target.ts' });
    expect(store.getBuffer('a', 'deleted')).toBeUndefined();
    expect(store.getBuffer('a', 'other')?.path).toBe('sub/target.ts');
    const writes = call.mock.calls.filter(([method]) => method === 'session_update');
    expect(writes).toHaveLength(2);
    for (const [, params] of writes) expect(params).toMatchObject({
      tabs: saved.tabs.slice(1), activeFileId: 'one', expandedEntryIds: ['sub'],
    });
  });

  it('restores 40 tabs with one read and defers preview and cursor clamping until activation', async () => {
    const { store, call } = fixture();
    const ids = Array.from({ length: 40 }, (_, i) => `tab-${i}`);
    const tabs = session(ids).tabs.map((tab, i) => ({ ...tab, displayPath: `src/${i}.ts`, pinned: i !== 1, selection: { anchor: 1, head: i + 5 }, scrollTop: i * 100 }));
    store.setProject('a', 1, { ...session(ids), activeFileId: ids[0], tabs });
    await store.restoreProjectSession('a');
    expect(store.getActive()?.fileId).toBe(ids[0]);
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual(ids);
    expect(store.getBuffer('a', ids[1])).toMatchObject({ path: 'src/1.ts', preview: true, evicted: true, selection: { anchor: 1, head: 6 }, scrollTop: 100 });
    expect(call.mock.calls.filter(([method]) => method === 'document_open')).toHaveLength(1);
    await store.flushSessions('a');
    expect(call.mock.calls.find(([method]) => method === 'session_update')?.[1]?.tabs).toEqual(tabs.map(({ displayPath: _, ...rest }) => rest));
    store.activate(ids[1]);
    await tick();
    expect(store.getActive()).toMatchObject({ fileId: ids[1], preview: true, selection: { anchor: 1, head: 5 }, scrollTop: 100 });
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual(ids);
    expect(call.mock.calls.filter(([method]) => method === 'document_open').map(([, p]) => p?.fileId)).toEqual(ids.slice(0, 2));
    await store.openFile(ids[2], { preview: true });
    expect(store.getActive()).toMatchObject({ fileId: ids[2], preview: false });
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual(ids);
    expect(call.mock.calls.some(([method]) => method === 'document_close')).toBe(false);
  });

  it('honors a tab selection while the initially selected session document is still loading', async () => {
    const read = deferred<OpenDocument>();
    const { store } = fixture({ document_open: p => p.fileId === 'two' ? read.promise : opened('a', 'one') });
    store.setProject('a', 1, session(['one', 'two']));
    const restore = store.restoreProjectSession('a');
    store.activate('one'); await tick();
    read.resolve(opened('a', 'two')); await restore;
    expect(store.getActive()?.fileId).toBe('one');
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual(['one', 'two']);
  });

  it('does not resurrect a placeholder closed before its read completes', async () => {
    const read = deferred<OpenDocument>();
    const { store, call } = fixture({ document_open: p => p.fileId === 'one' ? read.promise : opened('a', 'two') });
    store.setProject('a', 1, session(['one', 'two']));
    await store.restoreProjectSession('a');
    store.activate('one');
    expect(await store.close('one', 'saved')).toBe(true);
    read.resolve(opened('a', 'one')); await tick();
    expect(store.getActive()?.fileId).toBe('two');
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual(['two']);
    expect(call.mock.calls.find(([method]) => method === 'document_close')?.[1]).toMatchObject({ documentId: 'doc-a-one' });
  });

  it('can explicitly reopen a cold tab before the abandoned read finishes', async () => {
    const read = deferred<OpenDocument>();
    let reads = 0;
    const { store } = fixture({ document_open: p => p.fileId === 'one' && ++reads === 1 ? read.promise : opened('a', String(p.fileId), 'fresh') });
    store.setProject('a', 1, session(['one', 'two']));
    await store.restoreProjectSession('a');
    store.activate('one');
    await store.close('one', 'saved');
    const reopened = store.openFile('one');
    read.resolve(opened('a', 'one', 'abandoned'));
    await reopened;
    expect(reads).toBe(2);
    expect(store.getActive()?.fileId).toBe('one');
    expect(store.getActive()?.getText()).toBe('fresh');
  });

  it('G01 rejected restore keeps the session tab and attaches its read error for retry', async () => {
    const read = deferred<OpenDocument>();
    const { store } = fixture({ document_open: () => read.promise });
    store.setProject('a', 1, session(['one']));
    const restoring = store.restoreProjectSession('a');
    expect(store.getProjectLoadState('a')).toBe('restoring');
    read.reject(new Error('restore read failed')); await restoring;
    expect(store.getProjectLoadState('a')).toBeUndefined();
    expect(store.getActive()).toMatchObject({ fileId: 'one', evicted: true, accessError: { message: 'restore read failed' } });
    expect(store.getSnapshot().projects.get('a')?.tabs).toEqual(['one']);
  });

  it('G01 obsolete restore finalizer cannot clear fresh restore pending', async () => {
    const oldRead = deferred<OpenDocument>(), newRead = deferred<OpenDocument>(); let reads = 0;
    const { store } = fixture({ document_open: () => ++reads === 1 ? oldRead.promise : newRead.promise });
    store.setProject('a', 1, session(['one']));
    const oldRestore = store.restoreProjectSession('a');
    store.hostClosedProject('a');
    expect(store.getProjectLoadState('a')).toBeUndefined();
    store.setProject('a', 2);
    const newRestore = store.restoreProjectSession('a');
    expect(store.getProjectLoadState('a')).toBe('restoring');
    oldRead.resolve(opened('a', 'one', 'obsolete')); await oldRestore;
    expect(store.getProjectLoadState('a')).toBe('restoring');
    newRead.resolve(opened('a', 'one', 'fresh')); await newRestore;
    expect(store.getProjectLoadState('a')).toBeUndefined();
    expect(store.getActive()?.getText()).toBe('fresh');
  });

  it('G01 genuine empty project does not invent file I/O or retain loading', async () => {
    const { store, call } = fixture();
    store.setProject('a', 1, session([]));
    expect(store.getProjectLoadState('a')).toBeUndefined();
    await store.restoreProjectSession('a');
    expect(store.getProjectLoadState('a')).toBeUndefined();
    expect(store.getActive()).toBeUndefined();
    expect(call.mock.calls.some(([method]) => method === 'document_open')).toBe(false);
  });
});
