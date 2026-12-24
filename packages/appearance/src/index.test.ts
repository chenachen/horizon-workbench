import { describe, expect, it } from 'vitest';
import { applyAppearance, contrastRatio, normalizeColor, visibleBackgroundRegion, wallpaperOpacity, type AppearanceSnapshot, type BackgroundAppearance } from './index';
import { builtinThemeSurfaces } from './palettes';
import { builtinLayouts, builtinThemes } from '../../plugins/src/builtins';

describe('appearance', () => {
  it('normalizes only supported opaque colors', () => {
    expect(normalizeColor('#aBc')).toBe('#aabbcc');
    expect(normalizeColor('rgb(0, 128, 255)')).toBe('#0080ff');
    expect(normalizeColor('rgb(256, 0, 0)')).toBeNull();
    expect(normalizeColor('url(file:///private/image)')).toBeNull();
    expect(contrastRatio('#000000', '#ffffff')).toBe(21);
  });
  it.each(builtinThemes)('$id keeps secondary text legible across workbench surfaces', theme => {
    for (const mode of ['light', 'dark'] as const) {
      const { muted, background, surface } = theme[mode];
      const { low, high } = builtinThemeSurfaces[theme.id][mode];
      for (const [layer, color] of Object.entries({ background, surface, low, high })) {
        expect(contrastRatio(muted, color), `${mode} muted on ${layer}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it('needs a loaded and visible image before switching a region to wallpaper mode', () => {
    const background: BackgroundAppearance = { assetId: 'image', region: 'workbench', opacity: 0.4, overlay: 0.4, fit: 'cover', position: { x: 0.5, y: 0.5 } };
    expect(visibleBackgroundRegion(background)).toBe('none');
    expect(visibleBackgroundRegion({ ...background, assetId: null }, true)).toBe('none');
    expect(visibleBackgroundRegion({ ...background, opacity: 0 }, true)).toBe('none');
    expect(visibleBackgroundRegion({ ...background, overlay: 1 }, true)).toBe('none');
    expect(visibleBackgroundRegion({ ...background, opacity: 0 }, true, true)).toBe('workbench');
    expect(visibleBackgroundRegion({ ...background, overlay: 1 }, true, true)).toBe('workbench');
    expect(visibleBackgroundRegion(background, false, true)).toBe('none');
    expect(wallpaperOpacity(background)).toBe(0.24);
    expect(wallpaperOpacity({ ...background, opacity: 1, overlay: 0 })).toBe(1);
    for (const region of ['editor', 'sidebar', 'workbench'] as const) {
      expect(visibleBackgroundRegion({ ...background, region }, true)).toBe(region);
    }
  });
  it('applies themes independently of layout and preserves preferred geometry', () => {
    const variables = new Map<string, string>();
    const root = { dataset: {}, style: { setProperty: (key: string, value: string) => variables.set(key, value), removeProperty: (key: string) => variables.delete(key), colorScheme: '' } } as unknown as HTMLElement;
    const layout = builtinLayouts[0], theme = builtinThemes[2];
    const snapshot: AppearanceSnapshot = { revision: 1, effective: { layoutId: layout.id, themeId: theme.id, mode: 'system', geometryByLayout: { [layout.id]: { sidebarWidth: 480 } }, colorsByTheme: { [theme.id]: { dark: { accent: '#123456' } } }, background: { assetId: null, region: 'editor', fit: 'cover', opacity: 0.12, overlay: 0.85, position: { x: 0.5, y: 0.5 } } }, effectiveGeometry: { sidebarWidth: 240 }, layoutSource: 'global', sources: [], notices: [] };
    applyAppearance(root, snapshot, layout, theme, true);
    expect(root.dataset.layout).toBe(layout.navigation);
    expect(root.dataset.theme).toBe('orbit');
    expect(root.dataset.mode).toBe('dark');
    expect(variables.get('--accent')).toBe('#123456');
    expect(variables.get('--sidebar-width')).toBe('240px');
    expect(snapshot.effective.geometryByLayout[layout.id].sidebarWidth).toBe(480);
    expect(root.dataset.background).toBe('none');
    snapshot.effective.background = { ...snapshot.effective.background, assetId: 'local', opacity: 0.4, overlay: 0.4 };
    applyAppearance(root, snapshot, layout, theme, true, 'editor');
    expect(root.dataset.background).toBe('editor');
    expect(variables.get('--background-blend')).toBe('screen');
    snapshot.effective.colorsByTheme[theme.id].dark = { background: '#fff', text: '#111' };
    applyAppearance(root, snapshot, layout, theme, true, 'editor');
    expect(variables.get('--background-blend')).toBe('multiply');
  });
});
