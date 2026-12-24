import type { GitSnapshot } from './types';

export function splitRemoteBranch(name: string, remotes: string[]) {
  const matches = remotes.filter(remote => name.startsWith(remote + '/'));
  if (matches.length !== 1) return null;
  const remote = matches[0];
  const branch = name.slice(remote.length + 1);
  return branch ? { remote, branch } : null;
}

export function resolveRemoteTarget(
  snapshot: Pick<GitSnapshot, 'head' | 'upstream'>,
  remotes: string[],
): { remote: string; branch: string } | null {
  if (snapshot.upstream) return splitRemoteBranch(snapshot.upstream.name, remotes);

  // A new branch has no configured destination. Multiple remotes require a
  // choice in the sync dialog, regardless of the order returned by Git.
  if (remotes.length !== 1) return null;
  const remote = remotes[0];
  const branch = snapshot.head.name;
  return remote && branch ? { remote, branch } : null;
}
