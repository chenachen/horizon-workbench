import { describe, expect, it } from 'vitest';
import { closeReviews, openReview, reviewLabel, type Review } from './reviewTabs';
import type { DiffSelection, GitSnapshot } from './types';

const file = { projectId: 'project', fileId: 'id', displayPath: 'document.ts' };
const snapshot: GitSnapshot = {
  repoId: 'repo', generation: 1, repoToken: '1', head: { state: 'branch' }, upstream: null, files: [], truncated: false,
};
function review(base: DiffSelection['base'], pinned = false, commitOid?: string, parentOid?: string): Review {
  return { projectId: file.projectId, selection: { file, base, commitOid, parentOid }, snapshot, pinned };
}

describe('Git comparison tabs', () => {
  it('reuses one preview and keeps a pinned comparison when reopening with a fresh status', () => {
    const index = openReview({ tabs: [] }, review('headToIndex', true));
    const disk = openReview(index, review('indexToWorktree'));
    const history = openReview(disk, review('commitToParent', false, '123456789'));
    const again = openReview(history, { ...review('headToIndex'), snapshot: { ...snapshot, repoToken: '2' } });
    expect(again.active).toBe(index.active);
    expect(again.tabs.map(t => [reviewLabel(t.selection), t.preview])).toEqual([['已暂存', false], ['12345678', true]]);
  });

  it('separates both revisions, restores the adjacent tab, and keeps inactive tabs in the background', () => {
    const first = openReview({ tabs: [] }, review('commitToParent', true, 'abc', '123'));
    const second = openReview(first, review('commitToParent', true, 'abc', '456'));
    const third = openReview(second, review('commitToParent', true, 'def', '456'));
    expect(third.tabs).toHaveLength(3);
    expect(closeReviews(third, [third.active!])).toEqual(second);
    expect(closeReviews({ tabs: second.tabs }, [second.active!]).active).toBeUndefined();
    expect(closeReviews(second, second.tabs.map(t => t.id))).toEqual({ tabs: [], active: undefined });
  });
});
