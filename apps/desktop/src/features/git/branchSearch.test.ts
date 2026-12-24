import { describe, expect, it } from 'vitest';
import { indexBranches, searchBranches } from './branchSearch';
import type { GitBranch } from './types';

const local = (name: string, current = false, upstream?: string): GitBranch =>
  ({ name, current, upstream, remote: false, oid: 'a' });
const remote = (name: string): GitBranch => ({ name, current: false, remote: true, oid: 'b' });

describe('branch picker', () => {
  it('pins HEAD, then prioritizes exact names and prefixes without changing the original list', () => {
    const items = [local('feat-extra'), local('my-feature', true), local('feat'), remote('origin/feat')];
    const rows = indexBranches({ remotes: ['origin'], items });
    expect(rows[0].branch.name).toBe('my-feature');
    expect(rows[0].action).toBeUndefined();
    expect(searchBranches(rows, '  FEAT ').map(r => r.branch.name)).toEqual(['feat', 'feat-extra', 'my-feature', 'origin/feat']);
    expect(searchBranches(rows, '   ')).toBe(rows);
    expect(items[0].name).toBe('feat-extra');
  });

  it('never overwrites a local name and distinguishes identically named refs', () => {
    const rows = indexBranches({ remotes: ['origin'], items: [
      local('origin/work'), remote('origin/work'), local('work', false, 'backup/work'),
      remote('origin/release'), local('release', false, 'origin/release'),
    ] });
    expect(rows[0].key).not.toBe(rows[1].key);
    expect(rows[0].action).toEqual({ branch: 'origin/work' });
    expect(rows[1].action).toBeUndefined();
    expect(rows[3].action).toEqual({ branch: 'release' });
  });

  it('requires a unique remote before offering to create a tracking branch', () => {
    const items = [remote('team/dev/feature/work')];
    expect(indexBranches({ remotes: ['team', 'team/dev'], items })[0].action).toBeUndefined();
    expect(indexBranches({ remotes: [], items })[0].action).toBeUndefined();
    expect(indexBranches({ remotes: ['team/dev'], items })[0].action)
      .toEqual({ branch: 'feature/work', trackRemote: 'team/dev' });
  });
});
