import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorStore } from '../../../../../packages/editor/src/store';
import { builtinById } from '../../../../../packages/plugins/src/builtins';
import type { ExtensionState } from '../../../../../packages/plugins/src/types';
import type { EditorTransport, OpenDocument } from '../../../../../packages/editor/src/types';

const bridge = vi.hoisted(() => ({ call: vi.fn(), start: vi.fn(), onEvent: vi.fn() }));
vi.mock('../../bridge', () => ({ ...bridge, nativeAvailable: () => true }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const active = (activationId: string): ExtensionState => ({
  id: 'horizon.editor', revision: 1, installedVersion: '0.1.0', installState: 'installed',
  pausedUser: false, pausedWorkspace: false, effectivePaused: false, enabledUser: true,
  workspaceOverride: 'inherit', effectiveEnabled: true, runState: 'active', activationId,
  dependents: [], ownedResourceCount: 0, uiReclaim: 'retainedModule', manifest: builtinById.get('horizon.editor'),
});
const revision = { token: 'fixture-revision', contentHash: 'fixture-hash', byteLength: '104857601', modifiedAt: '2026-11-01T00:00:00Z' };
function opened(fileId: string, cursor: string): OpenDocument {
  const file = { projectId: 'A', fileId, displayPath: `${fileId}.txt` };
  return fileId === 'large' ? { mode: 'chunked', file, revision, cursor } : {
    mode: 'editor', meta: { documentId: `document-${fileId}`, file, editorRevision: 0, baseDiskRevision: revision, encoding: 'utf8', eol: 'lf', state: 'clean', readOnly: false }, text: 'owned fixture text', simplified: false,
  };
}
const turn = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
let service: typeof import('./service');
let store: EditorStore | undefined;

beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks();
  bridge.onEvent.mockResolvedValue(() => {});
  service = await import('./service');
});
afterEach(async () => { store?.hostClosedProject(); store = undefined; await service.pluginRuntime.dispose(); });

describe('native activation refresh ordering', () => {
  it('refreshes both workspace members after a policy change while keeping another workspace active', async () => {
    const disposed: string[] = [];
    let workspaceDisabled = false;
    bridge.call.mockImplementation(async (method: string, params: { projectId?: string }) => {
      if (method !== 'extension_list') return {};
      const disabled = workspaceDisabled && params.projectId !== 'B';
      return { items: [{ ...active(`lease-${params.projectId}`), workspaceId: params.projectId === 'B' ? 'other' : 'shared', workspaceOverride: disabled ? 'disabled' : 'inherit', effectiveEnabled: !disabled, runState: disabled ? 'stopped' : 'active', activationId: disabled ? undefined : `lease-${params.projectId}` }] };
    });
    service.registerPluginLifecycle('horizon.editor', { dispose: ({ projectId }) => { disposed.push(projectId!); } });
    await Promise.all(['A1', 'A2', 'B'].map(project => service.refreshPlugins(project)));
    workspaceDisabled = true;
    await service.refreshAllPlugins('A1');
    expect(disposed.sort()).toEqual(['A1', 'A2']);
    expect(service.pluginRuntime.isEnabled('horizon.editor', 'A1')).toBe(false);
    expect(service.pluginRuntime.isEnabled('horizon.editor', 'A2')).toBe(false);
    expect(service.pluginRuntime.getSnapshot('B')[0].activationId).toBe('lease-B');
  });

  it('drains a stale refresh and old disposal before waking the editor with a fresh activation', async () => {
    let native = active('old-activation');
    let listCount = 0;
    let documentCount = 0;
    const oldList = deferred<{ items: ExtensionState[] }>();
    const disposing = deferred<void>();
    const release = deferred<void>();
    bridge.call.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'extension_list') {
        listCount++;
        return listCount === 2 ? oldList.promise : { items: [{ ...native }] };
      }
      if (method === 'document_open') { documentCount++; return opened(String(params.fileId), native.activationId === 'new-activation' ? 'new-cursor' : 'old-cursor'); }
      return {};
    });
    bridge.start.mockImplementation(async () => { native = active('new-activation'); return { result: Promise.resolve(native) }; });
    store = new EditorStore({ call: bridge.call } as EditorTransport);
    store.setProject('A', 1);
    service.registerPluginLifecycle('horizon.editor', {
      activate: async context => {
        if (context.activationId === 'old-activation') context.own(async () => { disposing.resolve(); await release.promise; });
        if (context.projectId && !context.signal.aborted) await store!.restoreProjectSession(context.projectId);
      },
      dispose: ({ projectId }) => store!.hostClosedProject(projectId),
    });
    await service.refreshPlugins('A');
    await store.openFile('other'); await store.openFile('large');
    const olderRefresh = service.refreshPlugins('A');
    store.hostClosedProject('A'); store.setProject('A', 2);
    const priorTicket = store.captureRestoreTicket('A', 2)!;
    let activationSettled = false;
    const waking = service.activatePlugin('horizon.editor', 'A', 'view').finally(() => { activationSettled = true; });
    const sleeping: ExtensionState = { ...native, runState: 'sleeping', activationId: undefined };
    try {
      await turn();
      expect(activationSettled).toBe(false);
      expect(bridge.start).not.toHaveBeenCalled();
      native = sleeping; oldList.resolve({ items: [sleeping] });
      await disposing.promise;
      expect(activationSettled).toBe(false);
      expect(bridge.start).not.toHaveBeenCalled();
      expect(listCount).toBe(2);
      release.resolve();
      await olderRefresh; await waking;
      expect(listCount).toBe(4);
      expect(bridge.start).toHaveBeenCalledTimes(1);
      expect(store.captureRestoreTicket('A', 2)).not.toEqual(priorTicket);
      await store.restoreProjectSession('A', priorTicket);
      expect(store.getActive()).toMatchObject({ fileId: 'large', mode: 'chunked', cursor: 'new-cursor' });
      expect(store.getActive()?.evicted).not.toBe(true);
      const beforeClick = documentCount;
      expect(await store.openFile('other')).toMatchObject({ fileId: 'other', mode: 'editor' });
      expect(await store.openFile('quick-open-file')).toMatchObject({ fileId: 'quick-open-file', mode: 'editor' });
      expect(documentCount - beforeClick).toBe(2);
      expect(service.pluginRuntime.getSnapshot('A')[0].activationId).toBe('new-activation');
      expect(service.pluginRuntime.getDiagnostics().pluginInstances).toBe(1);
    } finally {
      oldList.resolve({ items: [sleeping] }); release.resolve();
      await Promise.allSettled([olderRefresh, waking]);
    }
  });

  it('keeps an already-current activation without starting a second instance', async () => {
    const state = active('same-activation');
    bridge.call.mockResolvedValue({ items: [state] });
    await service.refreshPlugins('A');
    await service.activatePlugin('horizon.editor', 'A', 'view');
    expect(bridge.call).toHaveBeenCalledTimes(2);
    expect(bridge.start).not.toHaveBeenCalled();
    expect(service.pluginRuntime.getDiagnostics().pluginInstances).toBe(1);
  });

  it('checks views mounted together once per project, without reusing an earlier lease check', async () => {
    bridge.call.mockImplementation(async (_method, { projectId }) => ({
      items: [active('editor-' + projectId), { ...active('git-' + projectId), id: 'horizon.git', manifest: builtinById.get('horizon.git') }],
    }));
    await Promise.all([
      service.activatePlugin('horizon.editor', 'A'),
      service.activatePlugin('horizon.git', 'A'),
      service.activatePlugin('horizon.git', 'B'),
    ]);
    expect(bridge.call.mock.calls.map(([, params]) => params.projectId).sort()).toEqual(['A', 'B']);
    await service.activatePlugin('horizon.git', 'A');
    expect(bridge.call).toHaveBeenCalledTimes(3);
    expect(bridge.start).not.toHaveBeenCalled();
  });

  it('respects a newly paused native policy instead of reviving the cached active instance', async () => {
    let state = active('before-pause');
    bridge.call.mockImplementation(async () => ({ items: [state] }));
    await service.refreshPlugins('A');
    state = { ...state, pausedUser: true, effectivePaused: true, runState: 'paused', activationId: undefined };
    await service.activatePlugin('horizon.editor', 'A', 'view');
    expect(bridge.start).not.toHaveBeenCalled();
    expect(service.pluginRuntime.getSnapshot('A')[0]).toMatchObject({ effectivePaused: true, runState: 'paused' });
    expect(service.pluginRuntime.getDiagnostics().pluginInstances).toBe(0);
  });
});

describe('plugin change routing', () => {
  const drain = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  function events() {
    const listeners = new Set<(event: { projectId?: string; extensionId?: string }) => void>();
    bridge.onEvent.mockImplementation(async (_topic, callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    });
    return { listeners, emit: (projectId?: string) => listeners.forEach(fn => fn({ projectId, extensionId: 'horizon.editor' })) };
  }
  const calls = () => bridge.call.mock.calls.map(([, params]) => params.projectId ?? '@app').sort();
  it('refreshes the affected project and any visible aggregate once, shedding inactive projects', async () => {
    const { listeners, emit } = events();
    const stopped = { ...active('unused'), runState: 'stopped', activationId: undefined };
    bridge.call.mockResolvedValue({ items: [stopped] });
    const stopCatalog = service.subscribePluginChanges((event, read) => { if (!event.projectId) void read(); });
    let dispose = await service.initializePlugins();
    for (let i = 1; i <= 10; i++) {
      dispose();
      dispose = await service.initializePlugins('project' + i);
      if (i > 1) expect(service.pluginRuntime.getSnapshot('project' + (i - 1))).toHaveLength(0);
    }
    expect(listeners.size).toBe(1);
    bridge.call.mockClear();
    emit('project10'); await drain();
    expect(calls()).toEqual(['project10']);
    const closeGlobal = await service.initializePlugins(undefined, true);
    bridge.call.mockClear();
    emit('project10'); await drain();
    expect(calls()).toEqual(['@app', 'project10']);
    bridge.call.mockClear();
    emit(); await drain();
    expect(calls()).toEqual(['@app', 'project10']);
    closeGlobal(); dispose(); stopCatalog(); await drain();
    expect(listeners.size).toBe(0);
  });
  it('keeps the visible project list revision fresh without refreshing app-level feature gates', async () => {
    const { emit } = events();
    bridge.call.mockResolvedValue({ items: [] });
    const closeShell = await service.initializePlugins(undefined, false);
    const closeCenter = await service.initializePlugins('A', true);
    bridge.call.mockClear();
    emit('B'); await drain();
    expect(calls()).toEqual(['A']);
    closeShell(); closeCenter();
  });
  it('reconciles a background lease on global revoke even with no view left, then releases its scope', async () => {
    const { listeners, emit } = events();
    let state = active('lease-a');
    const released = vi.fn();
    service.registerPluginLifecycle('horizon.editor', { activate: context => { context.own(released); } });
    bridge.call.mockImplementation(async () => ({ items: [state] }));
    const close = await service.initializePlugins('A');
    close();
    expect(listeners.size).toBe(1);
    bridge.call.mockClear();
    emit('B'); await drain(); expect(calls()).toEqual([]);
    state = { ...state, effectiveEnabled: false, runState: 'stopped', activationId: undefined };
    emit(); await drain();
    expect(calls()).toEqual(['A']);
    expect(released).toHaveBeenCalledTimes(1);
    expect(service.pluginRuntime.getSnapshot('A')).toHaveLength(0);
    expect(listeners.size).toBe(0);
  });
  it('retains a project while native stop is pending without a mounted or active UI instance', async () => {
    const { listeners, emit } = events();
    let state = { ...active('native-lease'), runState: 'pausing' as ExtensionState['runState'] };
    bridge.call.mockImplementation(async () => ({ items: [state] }));
    const close = await service.initializePlugins('A');
    close();
    expect(service.pluginRuntime.getDiagnostics().pluginInstances).toBe(0);
    expect(listeners.size).toBe(1);
    state = { ...state, runState: 'stopped', activationId: undefined };
    emit('A'); await drain();
    expect(service.pluginRuntime.getSnapshot('A')).toHaveLength(0);
    expect(listeners.size).toBe(0);
  });
  it('routes changes while native activation is pending after a project switch', async () => {
    const { emit } = events();
    let state: ExtensionState = { ...active('unused'), runState: 'stopped', activationId: undefined };
    const activation = deferred<ExtensionState>();
    bridge.call.mockImplementation(async () => ({ items: [state] }));
    bridge.start.mockResolvedValue({ result: activation.promise });
    const close = await service.initializePlugins('A');
    const pending = service.activatePlugin('horizon.editor', 'A');
    await drain();
    expect(bridge.start).toHaveBeenCalledTimes(1);
    close(); bridge.call.mockClear();
    emit('A'); await drain();
    expect(calls()).toEqual(['A']);
    state = active('lease-a');
    activation.resolve(state); await pending;
    expect(service.pluginRuntime.getSnapshot('A')[0].activationId).toBe('lease-a');
    state = { ...state, effectivePaused: true, runState: 'paused', activationId: undefined };
    emit('A'); await drain();
    expect(service.pluginRuntime.getDiagnostics().pluginInstances).toBe(0);
  });
});
