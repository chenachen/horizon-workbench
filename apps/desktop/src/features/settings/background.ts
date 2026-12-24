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

// A low-latency surface avoids repeated uploads during a slideshow, but
// retains extra GPU buffers for a stationary image. Context attributes are
// fixed on first use, so switch canvases only when changing between modes.
export function wallpaperContext(canvas: HTMLCanvasElement, rotating: boolean) {
  const ctx = canvas.getContext('2d', rotating ? { desynchronized: true } : { willReadFrequently: true });
  if (!ctx) throw new Error('无法创建壁纸画布');
  return ctx;
}

function drawWallpaper(canvas: HTMLCanvasElement, frame: VideoFrame | HTMLImageElement, rotating: boolean) {
  const width = 'displayWidth' in frame ? frame.displayWidth : frame.naturalWidth;
  const height = 'displayHeight' in frame ? frame.displayHeight : frame.naturalHeight;
  const ctx = wallpaperContext(canvas, rotating);
  // Resizing discards the backing store. Grow only, even when alternating
  // portrait and landscape frames. 'copy' also clears any uncovered area.
  if (canvas.width < width) canvas.width = width;
  if (canvas.height < height) canvas.height = height;
  ctx.globalCompositeOperation = 'copy';
  ctx.drawImage(frame, 0, 0);
  return { width, height };
}

// Transfer ownership of the PNG to the decoder so closing it can release the
// bytes without waiting for GC of a browser Blob or renderer stream chunks.
export async function paintWallpaper(canvas: HTMLCanvasElement, url: string, signal: AbortSignal, rotating = false) {
  const type = 'image/png';
  if (typeof ImageDecoder !== 'undefined' && await ImageDecoder.isTypeSupported(type)) {
    signal.throwIfAborted();
    const response = await fetch(url, { signal, credentials: 'omit' });
    if (!response.ok) throw new Error('壁纸文件缺失，请重新选择');
    const data = await response.arrayBuffer();
    signal.throwIfAborted();
    const decoder = new ImageDecoder({ type, data, transfer: [data] });
    const close = () => decoder.close();
    signal.addEventListener('abort', close, { once: true });
    try {
      const { image } = await decoder.decode();
      try {
        signal.throwIfAborted();
        return drawWallpaper(canvas, image, rotating);
      } finally {
        image.close();
      }
    } finally {
      signal.removeEventListener('abort', close);
      if (!signal.aborted) close();
    }
  }

  // WebViews without WebCodecs can decode the same local URL directly.
  signal.throwIfAborted();
  const image = new Image();
  image.crossOrigin = 'anonymous';
  const release = () => image.removeAttribute('src');
  signal.addEventListener('abort', release, { once: true });
  try {
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    return drawWallpaper(canvas, image, rotating);
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
}

export function wallpaperTransform(width: number, height: number, image: { width: number; height: number },
  fit: BackgroundAppearance['fit'], x: number, y: number) {
  const scale = (fit === 'cover' ? Math.max : Math.min)(width / image.width, height / image.height);
  return `translate(${(width - image.width * scale) * x}px, ${(height - image.height * scale) * y}px) scale(${scale})`;
}
