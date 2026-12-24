import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { call, onEvent, nativeAvailable, subscribe } from '../../bridge';
import { applyAppearance, normalizeColor, visibleBackgroundRegion, wallpaperOpacity, type AppearanceSnapshot, type AppearanceTarget, type BackgroundAppearance, type GeometryKey, type LayoutDefinition, type ThemeDefinition } from '../../../../../packages/appearance/src';
import { platform } from '../../platform';
import { builtinLayouts, builtinPackages, builtinThemes } from '../../../../../packages/plugins/src/builtins';
import type { ExtensionState } from '../../../../../packages/plugins/src/types';
import { pluginRuntime, refreshPlugins, subscribePluginChanges } from '../plugins/service';
import { appearancePackageChanges } from './appearancePackageChanges';
import { useWallpaper } from './useWallpaper';

interface AppearanceContextValue {
  snapshot: AppearanceSnapshot | null;
  workbenchBackground: boolean;
  wallpaperHost(region: BackgroundAppearance['region']): ((host: HTMLElement | null) => void) | undefined;
  previewWallpaper(background: BackgroundAppearance | null): void;
  showWallpaper(id: string): void;
  layouts: LayoutDefinition[];
  themes: ThemeDefinition[];
  extensions: ExtensionState[];
  refresh(): Promise<void>;
  setGeometry(key: GeometryKey, value: number): Promise<void>;
  preview(snapshot: AppearanceSnapshot): void;
  composing: React.MutableRefObject<boolean>;
}
const WallpaperIdContext = createContext<string | undefined>(undefined);
export const useWallpaperId = () => useContext(WallpaperIdContext);
const AppearanceContext = createContext<AppearanceContextValue | null>(null);
const builtinAppearanceChange = appearancePackageChanges(builtinPackages);
export const appearanceTarget = (): AppearanceTarget => ({ kind: 'global' });
export const windowGeometry = () => ({ width: window.innerWidth, height: window.innerHeight, scale: window.devicePixelRatio });
const readAppearance = () => call<AppearanceSnapshot>('appearance_get', { target: appearanceTarget(), windowGeometry: windowGeometry() });
export function AppearanceProvider({ onError, children }: { onError?: (error: unknown) => void; children: ReactNode }) {
  const { settings } = useSettings();
  useEffect(() => {
    if (!nativeAvailable()) return;
    // HostState sends settings changes on the service channel, including
    // preset changes with no corresponding browser event.
    const subscription = subscribe<SettingsChange>(['horizon.settings.v1'], change => {
      settingsScopes.forEach(scope => scope.invalidate(change));
    }).catch(() => undefined);
    return () => { void subscription.then(sub => sub?.close()).catch(() => {}); };
  }, []);
  const [snapshot, setSnapshot] = useState<AppearanceSnapshot | null>(null);
  const [extensions, setExtensions] = useState<ExtensionState[]>([]);
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const [systemReducedMotion, setSystemReducedMotion] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  const composing = useRef(false);
  const generation = useRef(0);
  const geometryQueue = useRef<Promise<void>>(Promise.resolve());
  const errorRef = useRef(onError); errorRef.current = onError;
  const refresh = useCallback(async () => {
    if (!nativeAvailable()) return;
    const current = ++generation.current;
    const next = await readAppearance();
    if (current !== generation.current) return;
    setSnapshot(next);
  }, []);
  const preview = useCallback((next: AppearanceSnapshot) => {
    ++generation.current;
    setSnapshot(previous => previous && previous.revision > next.revision ? previous : next);
  }, []);
  const setGeometry = useCallback((key: GeometryKey, value: number) => {
    const pending = geometryQueue.current.then(async () => {
      try {
        const current = await readAppearance();
        const saved = await call<AppearanceSnapshot>('appearance_patch', { target: appearanceTarget(), expectedRevision: current.revision, changes: [{ field: { kind: 'geometry', layoutId: current.effective.layoutId, key }, operation: 'set', value }] });
        preview(saved);
      } catch (error) {
        // Restore the authoritative geometry without replacing the write error.
        await refresh().catch(() => undefined);
        throw error;
      }
    });
    geometryQueue.current = pending.catch(() => undefined);
    return pending;
  }, [refresh, preview]);
  useEffect(() => {
    let catalogueRequest = 0;
    let affectsAppearance = builtinAppearanceChange;
    const refreshPackages = async (read: () => Promise<void>) => {
      const catalogue = ++catalogueRequest, appearance = ++generation.current;
      const [next] = await Promise.all([readAppearance(), read()]);
      if (catalogue !== catalogueRequest) return;
      const items = pluginRuntime.getSnapshot();
      affectsAppearance = appearancePackageChanges(items.flatMap(item => item.manifest ?? []));
      setExtensions([...items]);
      if (appearance === generation.current) setSnapshot(next);
    };
    const reportError = (error: unknown) => errorRef.current?.(error);
    const unsubscribe = nativeAvailable() ? subscribePluginChanges((event, refreshScope) => {
      if (affectsAppearance(event)) void refreshPackages(refreshScope).catch(reportError);
    }) : undefined;
    if (nativeAvailable()) void refreshPackages(() => refreshPlugins(undefined, true)).catch(reportError);
    let timer: ReturnType<typeof setTimeout>;
    const resized = () => { clearTimeout(timer); timer = setTimeout(() => void refresh().catch(error => errorRef.current?.(error)), 100); };
    window.addEventListener('resize', resized);
    const changed = () => void refresh().catch(error => errorRef.current?.(error));
    window.addEventListener('horizon:appearance-changed', changed);
    const listener = nativeAvailable() ? onEvent('appearance.changed', changed) : undefined;
    return () => { ++generation.current; ++catalogueRequest; unsubscribe?.(); clearTimeout(timer); window.removeEventListener('resize', resized); window.removeEventListener('horizon:appearance-changed', changed); if (listener) void listener.then(stop => stop()); };
  }, [refresh]);
  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)');
    const motionQuery = matchMedia('(prefers-reduced-motion: reduce)');
    const changed = () => setSystemDark(query.matches);
    const motionChanged = () => setSystemReducedMotion(motionQuery.matches);
    query.addEventListener('change', changed);
    motionQuery.addEventListener('change', motionChanged);
    const start = () => { composing.current = true; };
    const end = () => { composing.current = false; };
    document.addEventListener('compositionstart', start); document.addEventListener('compositionend', end);
    return () => { query.removeEventListener('change', changed); motionQuery.removeEventListener('change', motionChanged); document.removeEventListener('compositionstart', start); document.removeEventListener('compositionend', end); };
  }, []);
  const [wallpaperPreview, setWallpaperPreview] = useState<{ background: BackgroundAppearance; deferCaption: boolean } | null>(null);
  const previewWallpaper = useCallback((background: BackgroundAppearance | null) => {
    // If the image was hidden when editing began, revealing it must not
    // resize the native window under the pointer either.
    setWallpaperPreview(previous => background && {
      background,
      deferCaption: previous?.background.region === background.region && previous.background.assetId === background.assetId
        ? previous.deferCaption : wallpaperOpacity(background) === 0,
    });
  }, []);
  const background = wallpaperPreview?.background ?? snapshot?.effective.background;
  const { setHost, ready: wallpaperReady, currentId: wallpaperId, show: showWallpaper } = useWallpaper(background, !!wallpaperPreview, onError);
  const wallpaperHost = useCallback((region: BackgroundAppearance['region']) => region === background?.region ? setHost : undefined,
    [background?.region, setHost]);
  const wallpaperRegion = background ? visibleBackgroundRegion(background, wallpaperReady, !!wallpaperPreview) : 'none';
  const layouts = useMemo(() => {
    const installed = extensions.flatMap(item => item.installState === 'installed' ? item.manifest?.contributes.layouts ?? [] : []);
    const items = installed.length ? installed : builtinLayouts;
    const order = new Map(builtinLayouts.map((item, index) => [item.id, index]));
    return [...items].sort((a, b) => (order.get(a.id) ?? 1000) - (order.get(b.id) ?? 1000));
  }, [extensions]);
  const themes = useMemo(() => {
    const installed = extensions.flatMap(item => item.installState === 'installed' ? item.manifest?.contributes.themes ?? [] : []);
    const items = installed.length ? installed : builtinThemes;
    const order = new Map(builtinThemes.map((item, index) => [item.id, index]));
    return [...items].sort((a, b) => (order.get(a.id) ?? 1000) - (order.get(b.id) ?? 1000));
  }, [extensions]);
  const layout = layouts.find(item => item.id === snapshot?.effective.layoutId) ?? builtinLayouts[0];
  const theme = themes.find(item => item.id === snapshot?.effective.themeId) ?? builtinThemes[0];
  const mode = snapshot?.effective.mode === 'system' ? (systemDark ? 'dark' : 'light') : snapshot?.effective.mode ?? 'light';
  const colors = { ...theme[mode], ...snapshot?.effective.colorsByTheme[theme.id]?.[mode] };
  const nativeBackground = snapshot && normalizeColor(colors.background);
  const nativeText = snapshot && normalizeColor(colors.text);
  useEffect(() => {
    if (platform !== 'windows' || !nativeAvailable() || !nativeBackground || !nativeText) return;
    void call('window_theme_sync', { background: nativeBackground, text: nativeText }).catch(error => errorRef.current?.(error));
  }, [nativeBackground, nativeText]);
  useLayoutEffect(() => {
    if (snapshot) {
      applyAppearance(document.documentElement, snapshot, layout, theme, systemDark, wallpaperRegion);
      document.documentElement.style.setProperty('--ui-font-size', `${settings?.effective['ui.fontSize'] ?? 13}px`);
      document.documentElement.style.setProperty('--code-font-size', `${settings?.effective['editor.fontSize'] ?? 14}px`);
      const font = String(settings?.effective['editor.fontFamily'] ?? 'Menlo');
      document.documentElement.style.setProperty('--code-font-family', font === 'system' ? 'SFMono-Regular, Menlo, monospace' : `"${font.replace(/["\\]/g, '')}", SFMono-Regular, monospace`);
      const density = settings?.effective['ui.density'];
      if (density && density !== 'theme') {
        document.documentElement.dataset.density = String(density);
        document.documentElement.style.setProperty('--h-row', density === 'compact' ? '28px' : density === 'spacious' ? '38px' : '34px');
      }
      const treeDensity = document.documentElement.dataset.density;
      const autoPadding = treeDensity === 'compact' ? 1 : treeDensity === 'spacious' ? 4 : 2;
      const treePadding = settings?.effective['files.treeRowPadding'];
      document.documentElement.style.setProperty('--h-tree-padding', `${typeof treePadding === 'number' ? treePadding : autoPadding}px`);
      const reducedMotion = settings?.effective['ui.reduceMotion'] ?? 'system';
      document.documentElement.dataset.reducedMotion = String(reducedMotion === 'system' ? systemReducedMotion : reducedMotion === 'on');
    }
  }, [snapshot, layout, theme, systemDark, wallpaperRegion, settings, systemReducedMotion]);
  const workbenchBackground = wallpaperRegion === 'workbench' && !wallpaperPreview?.deferCaption;
  const value = useMemo(() => ({ snapshot, workbenchBackground, wallpaperHost, previewWallpaper, showWallpaper, layouts, themes, extensions, refresh, setGeometry, preview, composing }),
    [snapshot, workbenchBackground, wallpaperHost, previewWallpaper, showWallpaper, layouts, themes, extensions, refresh, setGeometry, preview]);
  return <AppearanceContext.Provider value={value}>
    <WallpaperIdContext.Provider value={wallpaperId}>{children}</WallpaperIdContext.Provider>
  </AppearanceContext.Provider>;
}
export function useAppearance() {
  const value = useContext(AppearanceContext);
  if (!value) throw new Error('SettingsPanel requires AppearanceProvider');
  return value;
}

export interface SettingsSnapshot { revision: number; global: Record<string, unknown>; overrides: Record<string, unknown>; effective: Record<string, unknown>; sources: Record<string, string> }
// The shell, editor and overlays consume the same snapshot. Keep only one
// initial read per scope and release the snapshot with the last observer.
type SettingsChange = { entityId: string; entityRevision: number };
const settingsScopes = new Map<string | undefined, ReturnType<typeof createSettingsScope>>();
function createSettingsScope(projectId?: string) {
  let snapshot: SettingsSnapshot | null = null;
  let generation = 0;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const refresh = async (): Promise<SettingsSnapshot | null> => {
    clearTimeout(pending);
    if (!nativeAvailable()) return null;
    const current = ++generation;
    const result = await call<SettingsSnapshot>('settings_get', projectId ? { projectId } : {});
    if (current !== generation) return null;
    snapshot = result;
    listeners.forEach(notify => notify());
    return result;
  };
  const changed = (event?: Event) => {
    if (event instanceof CustomEvent && event.detail?.refreshedProject !== undefined) {
      const source = event.detail.refreshedProject ?? undefined;
      if (source === projectId || (snapshot && settingsScopes.get(source)?.read()?.revision === snapshot.revision)) return;
    }
    void refresh().catch(() => {});
  };
  window.addEventListener('horizon:settings-changed', changed);
  changed();
  return {
    listeners, refresh, read: () => snapshot,
    invalidate(change: SettingsChange) {
      // The saving view also refreshes after the write. Let it consume this
      // invalidation, otherwise refresh once for a burst of host changes.
      const revisioned = change.entityId === 'global' || change.entityId === projectId;
      if (revisioned && snapshot && snapshot.revision >= change.entityRevision) return;
      clearTimeout(pending);
      pending = setTimeout(changed, 32);
    },
    close() {
      ++generation;
      clearTimeout(pending);
      window.removeEventListener('horizon:settings-changed', changed);
    },
  };
}
export function useSettings(projectId?: string) {
  const subscribe = useCallback((notify: () => void) => {
    const scope = settingsScopes.get(projectId) ?? createSettingsScope(projectId);
    settingsScopes.set(projectId, scope);
    scope.listeners.add(notify);
    return () => {
      scope.listeners.delete(notify);
      if (!scope.listeners.size) {
        scope.close();
        settingsScopes.delete(projectId);
      }
    };
  }, [projectId]);
  const settings = useSyncExternalStore(subscribe, () => settingsScopes.get(projectId)?.read() ?? null);
  const refresh = useCallback(() => settingsScopes.get(projectId)?.refresh() ?? Promise.resolve(null), [projectId]);
  return { settings, refresh };
}
