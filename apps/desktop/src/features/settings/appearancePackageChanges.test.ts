import { describe, expect, it } from 'vitest';
import { builtinById, builtinPackages } from '../../../../../packages/plugins/src/builtins';
import { appearancePackageChanges } from './appearancePackageChanges';

describe('global appearance package changes', () => {
  const mist = builtinById.get('horizon.layout.mist')!;
  const git = builtinById.get('horizon.git')!;
  const affectsBuiltins = appearancePackageChanges(builtinPackages);

  it('ignores changes limited to one project and unrelated global runtime changes', () => {
    expect(affectsBuiltins({ projectId: 'A', extensionId: mist.id })).toBe(false);
    expect(affectsBuiltins({ projectId: 'A' })).toBe(false);
    expect(affectsBuiltins({ extensionId: git.id })).toBe(false);
    expect(affectsBuiltins({ extensionId: 'horizon.terminal' })).toBe(false);
  });

  it('refreshes globally changed layouts and themes, including installs, updates, and removals', () => {
    expect(affectsBuiltins({ extensionId: mist.id })).toBe(true);
    expect(affectsBuiltins({ extensionId: 'horizon.theme.paper' })).toBe(true);
    expect(affectsBuiltins({ extensionId: 'local.theme.new' })).toBe(true);
    const previouslyCodeOnly = { ...git, id: 'local.layout.new' };
    const affects = appearancePackageChanges([...builtinPackages, previouslyCodeOnly]);
    expect(affects({ extensionId: previouslyCodeOnly.id, catalogChanged: true })).toBe(true);
    expect(affects({})).toBe(true);
  });

  it('follows an installed appearance package’s transitive requirements', () => {
    const helper = { ...git, id: 'local.helper', requires: { [git.id]: '^0.1.0' } };
    const customLayout = { ...mist, id: 'local.layout', requires: { [helper.id]: '^0.1.0' } };
    const affects = appearancePackageChanges([...builtinPackages, helper, customLayout]);
    expect(affects({ extensionId: git.id })).toBe(true);
    expect(affects({ projectId: 'A', extensionId: git.id })).toBe(false);
  });
});
