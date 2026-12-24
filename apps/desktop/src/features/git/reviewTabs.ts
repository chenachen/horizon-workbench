import { useCallback, useMemo, useState } from 'react';
import type { DiffSelection, GitSnapshot } from './types';

export type Review = { projectId: string; selection: DiffSelection; snapshot: GitSnapshot; pinned?: boolean };
type ReviewTab = { id: string; selection: DiffSelection; preview: boolean };
type TabState = { tabs: ReviewTab[]; active?: string };
const empty: TabState = { tabs: [] };

export function reviewLabel(selection: DiffSelection) {
  if (selection.base === 'commitToParent') return selection.commitOid?.slice(0, 8) ?? '历史';
  return selection.base === 'headToIndex' ? '已暂存' : '未暂存';
}

// A file can have a working copy, an index change and multiple commit comparisons at once.
export function reviewKey(projectId: string, repoId: string, selection: DiffSelection) {
  return JSON.stringify([projectId, repoId, selection.file.fileId, selection.base,
    selection.commitOid, selection.parentOid, selection.originalPath]);
}

export function openReview(state: TabState, { projectId, selection, snapshot, pinned }: Review): TabState {
  const id = 'diff-' + encodeURIComponent(reviewKey(projectId, snapshot.repoId, selection));
  const existing = state.tabs.findIndex(tab => tab.id === id);
  const slot = existing >= 0 ? existing : state.tabs.findIndex(tab => tab.preview);
  const tabs = state.tabs.slice();
  tabs[slot < 0 ? tabs.length : slot] = { id, selection, preview: !pinned && (existing < 0 || tabs[existing].preview) };
  return { tabs, active: id };
}

export function closeReviews(state: TabState, ids: string[]): TabState {
  const tabs = state.tabs.filter(tab => !ids.includes(tab.id));
  if (tabs.length === state.tabs.length) return state;
  const active = state.active && ids.includes(state.active)
    ? tabs[Math.min(state.tabs.findIndex(tab => tab.id === state.active), tabs.length - 1)]?.id
    : state.active;
  return { tabs, active };
}

export function useReviewTabs(projectId?: string) {
  const [projects, setProjects] = useState<Record<string, TabState>>({});
  const change = useCallback((id: string, update: (state: TabState) => TabState) => {
    setProjects(all => {
      const before = all[id] ?? empty;
      const after = update(before);
      return after === before ? all : { ...all, [id]: after };
    });
  }, []);
  const open = useCallback((review: Review) => change(review.projectId, state => openReview(state, review)), [change]);
  const hide = useCallback((id: string) => change(id, state => state.active ? { ...state, active: undefined } : state), [change]);
  const state = projectId ? projects[projectId] ?? empty : empty;
  const controls = useMemo(() => {
    const apply = (update: (state: TabState) => TabState) => { if (projectId) change(projectId, update); };
    return {
      tabs: state.tabs,
      current: state.tabs.find(tab => tab.id === state.active),
      activate: (id: string) => apply(s => ({ ...s, active: id })),
      keep: (id: string) => apply(s => ({ ...s, tabs: s.tabs.map(t => t.id === id ? { ...t, preview: false } : t) })),
      close: (ids: string[]) => apply(s => closeReviews(s, ids)),
      move: (id: string, direction: number) => apply(s => {
        const index = s.tabs.findIndex(t => t.id === id);
        if (index < 0 || !s.tabs[index + direction]) return s;
        const tabs = s.tabs.slice();
        tabs.splice(index + direction, 0, ...tabs.splice(index, 1));
        return { ...s, tabs };
      }),
    };
  }, [change, projectId, state]);
  return { open, hide, controls };
}
export type ReviewTabs = ReturnType<typeof useReviewTabs>['controls'];
