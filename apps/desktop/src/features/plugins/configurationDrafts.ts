export type ConfigurationScope = 'user' | 'workspace';
type Draft = Readonly<Record<string, unknown>>;
interface ConfigurationDrafts { scope: ConfigurationScope; user: Draft; workspace: Draft }

const emptyUser: ConfigurationDrafts = { scope: 'user', user: {}, workspace: {} };
const emptyWorkspace: ConfigurationDrafts = { scope: 'workspace', user: {}, workspace: {} };
// Keep unsaved form values through page unmounts, only for this app window.
const drafts = new Map<string, ConfigurationDrafts>();
const listeners = new Set<() => void>();
const contextKey = (extensionId: string, workspaceId?: string) => JSON.stringify([extensionId, workspaceId ?? null]);

function get(extensionId: string, workspaceId?: string): ConfigurationDrafts {
  return drafts.get(contextKey(extensionId, workspaceId)) ?? (workspaceId ? emptyWorkspace : emptyUser);
}
function update(extensionId: string, workspaceId: string | undefined, next: ConfigurationDrafts) {
  drafts.set(contextKey(extensionId, workspaceId), next);
  for (const listener of listeners) listener();
}

export const configurationDrafts = {
  get,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  setScope(extensionId: string, workspaceId: string | undefined, scope: ConfigurationScope) {
    update(extensionId, workspaceId, { ...get(extensionId, workspaceId), scope });
  },
  setValue(extensionId: string, workspaceId: string | undefined, scope: ConfigurationScope, key: string, value: unknown) {
    const current = get(extensionId, workspaceId);
    update(extensionId, workspaceId, { ...current, [scope]: { ...current[scope], [key]: value } });
  },
  saved(extensionId: string, workspaceId: string | undefined, scope: ConfigurationScope, key: string, savedDraft: unknown) {
    const current = get(extensionId, workspaceId);
    // An edit made while this save was in flight is still unsaved.
    if (!(key in current[scope]) || !Object.is(current[scope][key], savedDraft)) return;
    const next = { ...current[scope] };
    delete next[key];
    update(extensionId, workspaceId, { ...current, [scope]: next });
  },
  discard(extensionId: string, workspaceId: string | undefined, scope: ConfigurationScope) {
    update(extensionId, workspaceId, { ...get(extensionId, workspaceId), [scope]: {} });
  },
};
