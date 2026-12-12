import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { call } from './bridge';
import type { ProjectSession } from './workspace';

export type Panel = 'files' | 'search' | 'git';
type PanelState = { sidebar: boolean; tab: Panel; ai: boolean; terminal: boolean; focus: boolean };
type Drawer = 'sidebar' | 'ai' | null;
const defaults: PanelState = { sidebar: true, tab: 'files', ai: false, terminal: false, focus: false };
const layouts = new Map<string, PanelState>();
const narrowQuery = '(max-width: 960px)';

export function restorePanelLayout(id: string, layout: ProjectSession['layout']) {
  if (layouts.has(id)) return;
  const sidebar = layout?.panels?.primarySidebar;
  const tab = sidebar?.activeViewId;
  layouts.set(id, {
    sidebar: sidebar?.visible ?? true,
    tab: tab === 'search' || tab === 'git' ? tab : 'files',
    ai: layout?.panels?.auxiliary?.visible ?? false,
    terminal: layout?.panels?.bottom?.visible ?? false,
    focus: layout?.focusMode ?? false,
  });
}

export function usePanelLayout(projectId: string | undefined, reportError: (reason: unknown) => void) {
  const [narrow, setNarrow] = useState(() => matchMedia(narrowQuery).matches);
  const [preferred, setPreferred] = useState(defaults);
  // A temporary drawer must never replace a project's side-by-side layout.
  const [drawer, setDrawer] = useState<Drawer>(null);
  const [focusTab, setFocusTab] = useState<Panel>();
  const overlay = narrow || preferred.focus;
  const panels = overlay ? {
    ...preferred, sidebar: drawer === 'sidebar', ai: drawer === 'ai',
    tab: preferred.focus && focusTab ? focusTab : preferred.tab,
  } : preferred;

  useEffect(() => {
    const media = matchMedia(narrowQuery);
    const resize = () => setNarrow(media.matches);
    media.addEventListener('change', resize);
    resize();
    return () => media.removeEventListener('change', resize);
  }, []);
  useLayoutEffect(() => {
    const next = projectId ? layouts.get(projectId) ?? defaults : defaults;
    setPreferred(next);
    setFocusTab(undefined);
    setDrawer(narrow && !next.focus && next.ai ? 'ai' : null);
  }, [projectId, narrow]);

  const dismissDrawer = useCallback(() => setDrawer(null), []);
  const updatePanels = useCallback((patch: Partial<PanelState>) => {
    if (!projectId) return;
    const next = { ...preferred, ...patch };
    if (patch.focus !== undefined && patch.focus !== preferred.focus) {
      setDrawer(null);
      setFocusTab(undefined);
    } else if (overlay) {
      if (patch.ai !== undefined) setDrawer(patch.ai ? 'ai' : null);
      if (patch.sidebar !== undefined) setDrawer(patch.sidebar ? 'sidebar' : null);
      next.sidebar = preferred.sidebar;
      next.ai = preferred.ai;
      if (preferred.focus && patch.tab) {
        setFocusTab(patch.tab);
        next.tab = preferred.tab;
      }
    }
    if ((Object.keys(patch) as (keyof PanelState)[]).every(key => preferred[key] === next[key])) return;
    setPreferred(next);
    layouts.set(projectId, next);
    void call('session_update', { layout: {
      panels: {
        primarySidebar: { visible: next.sidebar, activeViewId: next.tab },
        auxiliary: { visible: next.ai, activeViewId: 'agent' },
        bottom: { visible: next.terminal, activeViewId: 'terminal' },
      },
      focusMode: next.focus, focusRestore: null,
    } }, projectId).catch(reportError);
  }, [projectId, preferred, overlay, reportError]);
  return { panels, drawer: overlay ? drawer : null, dismissDrawer, updatePanels };
}
