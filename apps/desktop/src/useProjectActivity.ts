import { useEffect, useState, useSyncExternalStore } from 'react';
import { call, errorMessage, nativeAvailable, onEvent } from './bridge';
import { subscribePluginChanges } from './features/plugins/service';

export type ProjectResource = { resourceId: string; projectId?: string | null; owner?: { projectId?: string | null }; ownerExtensionId: string; kind: string; state: string; title?: string | null; label?: string | null; pid?: number | null };
export type ProjectActivitySnapshot = { resources: ProjectResource[]; updatedAt: string | null; error: string };
export type ProjectActivitySource = { subscribe(listener: () => void): () => void; getSnapshot(): ProjectActivitySnapshot };
function createActivitySource() {
  const empty: ProjectActivitySnapshot = { resources: [], updatedAt: null, error: '' };
  let snapshot = empty, signature = '[]';
  const listeners = new Set<() => void>();
  const publish = (next: ProjectActivitySnapshot) => { snapshot = next; for (const listener of listeners) listener(); };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    getResources: () => snapshot.resources,
    received(items: ProjectResource[]) {
      const next = items.map(item => ({ ...item, projectId: item.projectId ?? item.owner?.projectId })).filter(item => item.projectId && !['stopped', 'exited', 'disposed'].includes(item.state));
      const key = JSON.stringify(next.map(item => [item.resourceId, item.projectId, item.ownerExtensionId, item.kind, item.state, item.title, item.label, item.pid, item.owner]));
      publish({ resources: key === signature ? snapshot.resources : next, updatedAt: new Date().toISOString(), error: '' });
      signature = key;
    },
    failed(reason: unknown) { const error = errorMessage(reason); if (snapshot.error !== error) publish({ ...snapshot, error }); },
    reset() { signature = '[]'; if (snapshot !== empty) publish(empty); },
  };
}

export function useProjectActivity(hasProjects = true) {
  const [source] = useState(createActivitySource);
  // Navigation observes resource changes. The settings overview also observes read times and errors.
  const resources = useSyncExternalStore(source.subscribe, source.getResources);
  useEffect(() => {
    if (!hasProjects) { source.reset(); return; }
    if (!nativeAvailable()) return;
    let active = true, pending = false;
    const refresh = async () => {
      if (!active || pending || document.hidden) return;
      pending = true;
      try {
        const result = await call<{ items: ProjectResource[] }>('resource_list');
        if (active) source.received(result.items);
      } catch (error) {
        if (active) source.failed(error);
      } finally { pending = false; }
    };
    // Search and Git tasks can start outside the subscribed lifecycle topics.
    let timer: ReturnType<typeof setInterval> | undefined;
    const onVisibility = () => {
      clearInterval(timer);
      if (!document.hidden) { void refresh(); timer = setInterval(refresh, 3000); }
    };
    const unsubscribePlugins = subscribePluginChanges(refresh);
    const listeners = ['horizon.process.v1', 'horizon.launch.v1'].map(topic => onEvent(topic, refresh));
    onVisibility();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribePlugins();
      for (const listener of listeners) void listener.then(close => close()).catch(() => {});
    };
  }, [hasProjects, source]);
  return { resources, source };
}
