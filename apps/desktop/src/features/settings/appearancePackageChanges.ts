import type { PluginManifest } from '../../../../../packages/plugins/src/types';

export function appearancePackageChanges(manifests: readonly PluginManifest[]) {
  const byId = new Map(manifests.map(manifest => [manifest.id, manifest]));
  const relevant = new Set<string>();
  function include(id: string) {
    if (relevant.has(id)) return;
    relevant.add(id);
    for (const dependency of Object.keys(byId.get(id)?.requires ?? {})) include(dependency);
  }
  for (const manifest of manifests) {
    if (manifest.contributes.layouts?.length || manifest.contributes.themes?.length) include(manifest.id);
  }
  return (event: { projectId?: string | null; extensionId?: string; catalogChanged?: boolean }) => {
    if (event.projectId) return false;
    const id = event.extensionId;
    return event.catalogChanged || !id || !byId.has(id) || relevant.has(id);
  };
}
