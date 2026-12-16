import type { BackgroundAppearance, BackgroundRotation } from '../../../../../packages/appearance/src';

export function nextWallpaper(ids: string[], current: string, shuffle: boolean, random = Math.random): string {
  if (ids.length < 2) return ids[0] ?? current;
  if (!shuffle) return ids[(ids.indexOf(current) + 1) % ids.length];
  const others = ids.filter(id => id !== current);
  return others[Math.floor(random() * others.length)];
}

export function selectWallpaper(background: BackgroundAppearance, id: string | null): BackgroundAppearance {
  const { rotation, ...base } = background;
  if (!id || !rotation) return { ...base, assetId: id };
  const assetIds = rotation.assetIds.includes(id) ? rotation.assetIds : [...rotation.assetIds, id];
  return { ...base, assetId: id, rotation: { ...rotation, assetIds } };
}

export function toggleWallpaper(rotation: BackgroundRotation, id: string): BackgroundRotation {
  const ids = rotation.assetIds;
  return { ...rotation, assetIds: ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id] };
}

export function backgroundObjectUrl(dataUrl: string): string {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) throw new Error('背景资产格式无效');
  const binary = atob(dataUrl.slice(prefix.length));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
}
