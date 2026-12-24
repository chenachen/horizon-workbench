import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundAppearance } from '../../../../../packages/appearance/src';
import { nextWallpaper, paintWallpaper, selectWallpaper, toggleWallpaper, wallpaperTransform } from './background';

const background: BackgroundAppearance = {
  assetId: 'a', region: 'workbench', fit: 'contain', opacity: 0.4, overlay: 0.4,
  position: { x: 0.3, y: 0.7 },
};

describe('wallpaper library', () => {
  it('positions the actual frame independently of spare canvas pixels', () => {
    const frame = { width: 800, height: 400 };
    expect(wallpaperTransform(600, 600, frame, 'cover', 0.5, 0.5)).toBe('translate(-300px, 0px) scale(1.5)');
    expect(wallpaperTransform(600, 600, frame, 'contain', 0.5, 1)).toBe('translate(0px, 300px) scale(0.75)');
    expect(wallpaperTransform(320, 640, { width: 200, height: 600 }, 'cover', 0, 1)).toBe('translate(0px, -320px) scale(1.6)');
  });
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
    const rotation = { mode: 'sequence' as const, intervalSeconds: 900, assetIds: ['a', 'b'] };
    const next = selectWallpaper({ ...background, rotation }, 'c');
    expect(next.rotation?.assetIds).toEqual(['a', 'b', 'c']);
    expect(selectWallpaper(next, 'c')).toEqual(next);
    expect(selectWallpaper(next, null)).toEqual({ ...background, assetId: null });
    expect(toggleWallpaper(toggleWallpaper(rotation, 'a'), 'a').assetIds).toEqual(['b', 'a']);
    expect(rotation.assetIds).toEqual(['a', 'b']);
  });
});

describe('wallpaper frame lifetime', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fixture() {
    const ctx = { drawImage: vi.fn() };
    const canvas = { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
    const frame = { displayWidth: 2560, displayHeight: 1440, close: vi.fn() };
    const data = new ArrayBuffer(1024);
    const decode = vi.fn(async () => ({ image: frame }));
    const close = vi.fn();
    const blob = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => data, blob })));
    vi.stubGlobal('ImageDecoder', class {
      static isTypeSupported = async (type: string) => type === 'image/png';
      constructor(options: ImageDecoderInit) {
        expect(options.data).toBe(data);
        expect(options.transfer?.[0]).toBe(data);
      }
      decode = decode;
      close = close;
    });
    return { canvas, ctx, frame, close, decode, blob, controller: new AbortController() };
  }

  it('transfers the PNG, closes both resources immediately and retains only the dimensions', async () => {
    const { canvas, ctx, frame, close, blob, controller } = fixture();
    const size = await paintWallpaper(canvas, 'slide', controller.signal);
    expect(size).toEqual({ width: 2560, height: 1440 });
    expect(ctx.drawImage).toHaveBeenCalledWith(frame, 0, 0);
    expect(blob).not.toHaveBeenCalled();
    controller.abort();
    expect(frame.close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('reuses a write-only surface without downsampling or retaining the previous slide', async () => {
    const { canvas, ctx, frame, controller } = fixture();
    const get = vi.spyOn(canvas, 'getContext');
    await paintWallpaper(canvas, 'wide', controller.signal, true);
    expect(get).toHaveBeenCalledWith('2d', { desynchronized: true });
    expect([canvas.width, canvas.height]).toEqual([2560, 1440]);
    frame.displayWidth = 800;
    frame.displayHeight = 1200;
    expect(await paintWallpaper(canvas, 'portrait', controller.signal, true)).toEqual({ width: 800, height: 1200 });
    expect([canvas.width, canvas.height]).toEqual([2560, 1440]);
    expect(ctx).toHaveProperty('globalCompositeOperation', 'copy');
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
  });

  it('discards late frames after cancellation without replacing the visible canvas', async () => {
    const { canvas, ctx, frame, close, decode, controller } = fixture();
    decode.mockImplementationOnce(async () => {
      controller.abort();
      expect(close).toHaveBeenCalledTimes(1);
      return { image: frame };
    });
    await expect(paintWallpaper(canvas, 'late', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(frame.close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the decoder on decode failure and releases frames if drawing fails', async () => {
    const { canvas, ctx, frame, close, decode, controller } = fixture();
    decode.mockRejectedValueOnce(new Error('invalid PNG'));
    await expect(paintWallpaper(canvas, 'bad', controller.signal)).rejects.toThrow('invalid PNG');
    expect(close).toHaveBeenCalledTimes(1);
    ctx.drawImage.mockImplementationOnce(() => { throw new Error('draw failed'); });
    await expect(paintWallpaper(canvas, 'lost', controller.signal)).rejects.toThrow('draw failed');
    expect(close).toHaveBeenCalledTimes(2);
    expect(frame.close).toHaveBeenCalledTimes(1);
  });

  it('decodes and detaches the local URL without a blob on WebViews without ImageDecoder', async () => {
    const { canvas, controller } = fixture();
    vi.stubGlobal('ImageDecoder', undefined);
    const release = vi.fn();
    vi.stubGlobal('Image', class {
      naturalWidth = 300;
      naturalHeight = 200;
      src = '';
      decode = async () => { expect(this.src).toBe('local-slide'); };
      removeAttribute = release;
    });
    expect(await paintWallpaper(canvas, 'local-slide', controller.signal)).toEqual({ width: 300, height: 200 });
    expect(fetch).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith('src');
  });
});
