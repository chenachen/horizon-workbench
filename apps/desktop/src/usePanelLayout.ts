import { useCallback, useEffect, useState } from 'react';
import { call } from './bridge';
import type { ProjectSession } from './workspace';

export type Panel = 'files' | 'search' | 'git';
type PanelState = { sidebar: boolean; tab: Panel; ai: boolean; terminal: boolean; focus: boolean };
type Drawer = 'sidebar' | 'ai' | null;
const defaults: PanelState = { sidebar: true, tab: 'files', ai: false, terminal: false, focus: false };
const layouts = new Map<string, PanelState>();
const narrowQuery = '(max-width: 960px)';
const aiDrawerQuery = '(max-width: 1240px)';
const panelMode = () => matchMedia(narrowQuery).matches ? 'narrow' : matchMedia(aiDrawerQuery).matches ? 'medium' : 'wide';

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
  const [mode, setMode] = useState(panelMode);
  const [owner, setOwner] = useState({ projectId, mode });
  const [preferred, setPreferred] = useState(() => projectId ? layouts.get(projectId) ?? defaults : defaults);
  // A temporary drawer must never replace a project's side-by-side layout.
  const [drawer, setDrawer] = useState<Drawer>(() => mode === 'narrow' && !preferred.focus && preferred.ai ? 'ai' : null);
  const [focusTab, setFocusTab] = useState<Panel>();
  // Reset before rendering children. Restoring in a layout effect lets the
  // previous project's panel start native reads against the newly selected one.
  if (projectId !== owner.projectId || mode !== owner.mode) {
    const next = projectId ? layouts.get(projectId) ?? defaults : defaults;
    setOwner({ projectId, mode });
    setPreferred(next);
    setFocusTab(undefined);
    setDrawer(mode === 'narrow' && !next.focus && next.ai ? 'ai' : null);
  }
  const overlay = mode === 'narrow' || preferred.focus;
  const aiDrawer = mode === 'medium' && !preferred.focus && preferred.ai;
  const panels = overlay ? {
    ...preferred, sidebar: drawer === 'sidebar', ai: drawer === 'ai',
    tab: preferred.focus && focusTab ? focusTab : preferred.tab,
  } : preferred;

  useEffect(() => {
    const queries = [matchMedia(narrowQuery), matchMedia(aiDrawerQuery)];
    const resize = () => setMode(panelMode());
    queries.forEach(query => query.addEventListener('change', resize));
    resize();
    return () => queries.forEach(query => query.removeEventListener('change', resize));
  }, []);

  const updatePanels = useCallback((patch: Partial<PanelState>) => {
    if (!projectId) return;
    const next = { ...preferred, ...patch };
    if (aiDrawer && (patch.sidebar !== undefined || patch.terminal)) next.ai = false;
    if (patch.focus !== undefined && patch.focus !== preferred.focus) {
      setDrawer(null);
      setFocusTab(undefined);
    } else if (overlay) {
      if (patch.terminal) setDrawer(null);
      if (patch.ai !== undefined) setDrawer(patch.ai ? 'ai' : null);
      if (patch.sidebar !== undefined) setDrawer(patch.sidebar ? 'sidebar' : null);
      next.ai = preferred.ai;
      next.sidebar = preferred.sidebar;
      if (preferred.focus && patch.tab) {
        setFocusTab(patch.tab);
        next.tab = preferred.tab;
      }
    }
    if ((Object.keys(next) as (keyof PanelState)[]).every(key => preferred[key] === next[key])) return;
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
  }, [projectId, preferred, overlay, aiDrawer, reportError]);
  const dismissDrawer = useCallback(() => {
    if (aiDrawer) updatePanels({ ai: false });
    else setDrawer(null);
  }, [aiDrawer, updatePanels]);
  const visibleDrawer: Drawer = overlay ? drawer : aiDrawer ? 'ai' : null;
  return { panels, narrow: mode === 'narrow', drawer: visibleDrawer, dismissDrawer, updatePanels };
}
