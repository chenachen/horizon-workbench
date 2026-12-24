import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { call, onEvent, start, nativeAvailable } from '../../bridge';
import { pluginRuntime } from '../../../../../packages/plugins/src/runtime';
import type { ExtensionState, PluginLifecycle, UiSlotId } from '../../../../../packages/plugins/src/types';
export { pluginRuntime };
const refreshes = new Map<string, Promise<void>>();
type Scope = string | undefined;
export type PluginChange = { projectId?: string | null; extensionId?: string; catalogChanged?: boolean };
type ChangeListener = (event: PluginChange, refreshScope: (projectId?: string) => Promise<void>) => void;
const changeListeners = new Set<ChangeListener>();
const scopes = new Map<Scope, { users: number; listUsers: number; observed: boolean }>();
let connection: Promise<() => void> | undefined;

const pendingRefresh = new Set<string>();
let lastError = '';
let migrationNotice = '';
export const usePluginMigration = () => useSyncExternalStore(listener => { errorListeners.add(listener); return () => errorListeners.delete(listener); }, () => migrationNotice);
const errorListeners = new Set<() => void>();
const report = (error: unknown) => { lastError = error instanceof Error ? error.message : String(error); errorListeners.forEach(listener => listener()); };
pluginRuntime.onActivationError((state, projectId, error) => {
  report(error);
  if (nativeAvailable()) void call('extension_report_error', { extensionId: state.id, activationId: state.activationId, message: error instanceof Error ? error.message : String(error) }, projectId).catch(() => {}).finally(() => { void refreshPlugins(projectId).catch(() => {}); });
});
export const usePluginError = () => useSyncExternalStore(listener => { errorListeners.add(listener); return () => errorListeners.delete(listener); }, () => lastError);
export async function refreshPlugins(projectId?: string, fresh = false): Promise<void> {
  if (!nativeAvailable()) return;
  const key = projectId ?? '@app';
  let promise = refreshes.get(key);
  if (promise && fresh) {
    // An in-flight list may predate project wake. Finish its UI disposal, then
    // await the follow-up snapshot requested by finally instead of the old one.
    pendingRefresh.add(key);
    await promise.catch(() => {});
    return refreshes.get(key) ?? refreshPlugins(projectId);
  }
  if (!promise) {
    promise = call<{ items: ExtensionState[]; migration?: { conflicts: unknown[] } }>('extension_list', { projectId }).then(async ({ items, migration }) => {
      const notice = migration?.conflicts.length ? '同一工作区内有项目的插件设置不一致，已改用用户默认值。旧配置已备份到 registry-v1.backup.json。' : '';
      if (notice !== migrationNotice) { migrationNotice = notice; errorListeners.forEach(listener => listener()); }
      if (items.some(item => item.manifest?.runtime.kind === 'quickjs')) {
        const { registerWorkerPackage } = await import('./workerHost');
        for (const item of items) if (item.manifest) registerWorkerPackage(item.manifest);
      }
      await pluginRuntime.syncNative(items, projectId);
      if (pluginRuntime.needsLifecycleUpdates(projectId) && !scopes.has(projectId)) {
        scopes.set(projectId, { users: 0, listUsers: 0, observed: false });
        await listenForChanges();
      }
      if (lastError) { lastError = ''; errorListeners.forEach(listener => listener()); }
    }).catch(error => { report(error); throw error; }).finally(() => {
      refreshes.delete(key);
      if (pendingRefresh.delete(key)) void refreshPlugins(projectId).catch(() => {});
      else releaseUnusedScope(projectId);
    });
    refreshes.set(key, promise);
  }
  return promise;
}

function handleChange(event: PluginChange) {
  const reads = new Map<Scope, Promise<void>>();
  const refreshScope = (projectId?: string) => {
    let read = reads.get(projectId);
    if (!read) { read = refreshPlugins(projectId, true); reads.set(projectId, read); }
    return read;
  };
  for (const [projectId, scope] of scopes) {
    // The plugin center displays the shared package revision and aggregate
    // instance list. Other scopes need only their own lifecycle transitions.
    if (!event.projectId || projectId === event.projectId || scope.listUsers > 0) {
      void refreshScope(projectId).catch(() => {});
    }
  }
  for (const listen of changeListeners) listen(event, refreshScope);
}

function listenForChanges() {
  if (!connection) {
    const opening = onEvent<PluginChange>('horizon.extension.v1', event => {
      if (connection === opening) handleChange(event);
    });
    connection = opening;
    void opening.catch(() => { if (connection === opening) connection = undefined; });
  }
  return connection;
}

function closeUnusedListener() {
  if (scopes.size || changeListeners.size || !connection) return;
  const closing = connection;
  connection = undefined;
  void closing.then(close => close()).catch(report);
}

function releaseUnusedScope(projectId?: string) {
  const scope = scopes.get(projectId);
  if (!scope || scope.users || refreshes.has(projectId ?? '@app') || pluginRuntime.needsLifecycleUpdates(projectId)) return;
  scopes.delete(projectId);
  if (scope.observed && projectId !== undefined) pluginRuntime.forgetSnapshot(projectId);
  closeUnusedListener();
}

function retainScope(projectId: Scope, listUser = false, observed = false) {
  const scope = scopes.get(projectId) ?? { users: 0, listUsers: 0, observed: false };
  scopes.set(projectId, scope);
  scope.observed ||= observed;
  scope.users++;
  if (listUser) scope.listUsers++;
  return () => {
    scope.users--;
    if (listUser) scope.listUsers--;
    releaseUnusedScope(projectId);
  };
}

export function subscribePluginChanges(listener: ChangeListener) {
  if (!nativeAvailable()) return () => {};
  changeListeners.add(listener);
  void listenForChanges().catch(report);
  return () => { changeListeners.delete(listener); closeUnusedListener(); };
}

export async function initializePlugins(projectId?: string, listUser = projectId === undefined): Promise<() => void> {
  if (!nativeAvailable()) return () => {};
  const release = retainScope(projectId, listUser, true);
  try {
    await listenForChanges();
    await refreshPlugins(projectId);
    return release;
  } catch (error) { release(); throw error; }
}
// Views mounted together can validate their leases with one native snapshot.
// Stop sharing before the read starts: a later wake may supersede that read.
const activationChecks = new Map<Scope, Promise<void>>();
function checkActivation(projectId?: string) {
  let pending = activationChecks.get(projectId);
  if (!pending) {
    pending = Promise.resolve().then(() => {
      activationChecks.delete(projectId);
      return refreshPlugins(projectId, true);
    });
    activationChecks.set(projectId, pending);
  }
  return pending;
}
export async function activatePlugin(id: string, projectId?: string, event: 'view' | 'command' | { kind: 'language'; id: string } = 'view') {
  if (!nativeAvailable()) return;
  // A view may unmount while native activation is still in flight.
  const release = retainScope(projectId);
  try {
    await listenForChanges();
    await checkActivation(projectId);
    const state = pluginRuntime.getSnapshot(projectId).find(s => s.id === id);
    if (state?.runState === 'active' || state?.runState === 'activating' || !state?.effectiveEnabled || state.effectivePaused) return;
    const commandId = state?.manifest?.contributes.commands?.[0]?.id ?? `${id}.open`;
    const reason = typeof event === 'object' ? event : { kind: event, id: event === 'command' ? commandId : `${id}.view` };
    const handle = await start<ExtensionState>('extension_activate', { extensionId: id, reason }, undefined, projectId);
    await handle.result; await refreshPlugins(projectId, true);
  } finally { release(); }
}
export function usePluginScope(projectId?: string, enabled = true, listUser = false) {
  useEffect(() => {
    if (!enabled) return;
    let close: (() => void) | undefined, gone = false;
    void initializePlugins(projectId, listUser).then(dispose => { if (gone) dispose(); else close = dispose; }).catch(report);
    return () => { gone = true; close?.(); };
  }, [projectId, enabled, listUser]);
}
export function usePlugins(projectId?: string) {
  usePluginScope(projectId, true, true);
  return useSyncExternalStore(pluginRuntime.subscribe, useCallback(() => pluginRuntime.getSnapshot(projectId), [projectId]));
}
export function usePluginEnabled(id: string, projectId?: string) {
  return useSyncExternalStore(pluginRuntime.subscribe, useCallback(() => pluginRuntime.isEnabled(id, projectId), [id, projectId]));
}
export function useSlot(slot: UiSlotId) { return useSyncExternalStore(pluginRuntime.subscribe, useCallback(() => pluginRuntime.getSlotSnapshot(slot), [slot])); }
export function registerPluginLifecycle(id: string, hooks: PluginLifecycle) { return pluginRuntime.registerLifecycle(id, hooks); }

export async function refreshAllPlugins(projectId?: string) {
  await Promise.all([...new Set([...scopes.keys(), projectId])].map(project => refreshPlugins(project, true)));
}
