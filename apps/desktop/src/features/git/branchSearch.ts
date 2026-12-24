import type { GitBranch, GitBranches } from './types';
import { splitRemoteBranch } from './remoteTarget';

export type SwitchTarget = { branch: string; trackRemote?: string };
type Row = { branch: GitBranch; key: string; search: string; hint: string; action?: SwitchTarget };

export function indexBranches(list: GitBranches): Row[] {
  const locals = new Map(list.items.filter(b => !b.remote).map(b => [b.name, b]));
  const rows: Row[] = [];
  for (const branch of list.items) {
    const { remote, name, current, upstream } = branch;
    const row: Row = {
      branch, key: (remote ? 'remote:' : 'local:') + name, search: name.toLowerCase(),
      hint: remote ? '远端分支' : (current ? '当前分支' : '本地分支') + (upstream ? ' · 跟踪 ' + upstream : ''),
    };
    if (!remote && !current) row.action = { branch: name };
    if (remote) {
      const target = splitRemoteBranch(name, list.remotes);
      if (target) {
        const local = locals.get(target.branch);
        if (!local) {
          row.action = { branch: target.branch, trackRemote: target.remote };
          row.hint = '远端分支 · 将新建 ' + target.branch;
        } else if (local.upstream === name) {
          row.hint = local.current ? '当前分支的上游' : '已由本地 ' + local.name + ' 跟踪';
          if (!local.current) row.action = { branch: local.name };
        } else row.hint = '已有同名本地分支，未跟踪此远端';
      } else row.hint = '无法唯一确定所属远端';
    }
    if (current) rows.unshift(row);
    else rows.push(row);
  }
  return rows;
}

export function searchBranches(rows: Row[], filter: string): Row[] {
  const query = filter.trim().toLowerCase();
  if (!query) return rows;
  const exact: Row[] = [], prefix: Row[] = [], other: Row[] = [];
  for (const row of rows) {
    const position = row.search.indexOf(query);
    if (position < 0) continue;
    if (row.search === query) exact.push(row);
    else if (position === 0) prefix.push(row);
    else other.push(row);
  }
  return exact.concat(prefix, other);
}
