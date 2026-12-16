import { describe, expect, it } from 'vitest';
import type { BackgroundAppearance } from '../../../../../packages/appearance/src';
import { nextWallpaper, selectWallpaper, toggleWallpaper } from './background';

const background: BackgroundAppearance = {
  assetId: 'a', region: 'workbench', fit: 'contain', opacity: 0.4, overlay: 0.4,
  position: { x: 0.3, y: 0.7 },
};

describe('wallpaper library', () => {
  it('retains existing single-image preferences until rotation is enabled', () => {
    expect(selectWallpaper(background, 'b')).toEqual({ ...background, assetId: 'b' });
  });
  it('uses selection order, wraps, and never shuffles back to the current picture', () => {
    const ids = ['c', 'a', 'b'];
    expect(nextWallpaper(ids, 'c', false)).toBe('a');
    expect(nextWallpaper(ids, 'b', false)).toBe('c');
    expect(nextWallpaper(ids, 'a', true, () => 0)).toBe('c');
    expect(nextWallpaper(ids, 'a', true, () => 0.999)).toBe('b');
    expect(nextWallpaper(['a'], 'a', true)).toBe('a');
  });
  it('keeps the rotation unique and clears its references when switched off', () => {
    const rotation = { mode: 'sequence' as const, intervalMinutes: 15, assetIds: ['a', 'b'] };
    const next = selectWallpaper({ ...background, rotation }, 'c');
    expect(next.rotation?.assetIds).toEqual(['a', 'b', 'c']);
    expect(selectWallpaper(next, 'c')).toEqual(next);
    expect(selectWallpaper(next, null)).toEqual({ ...background, assetId: null });
    expect(toggleWallpaper(toggleWallpaper(rotation, 'a'), 'a').assetIds).toEqual(['b', 'a']);
    expect(rotation.assetIds).toEqual(['a', 'b']);
  });
});
