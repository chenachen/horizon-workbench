import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { wallpaperOpacity, type BackgroundAppearance } from '../../../../../packages/appearance/src';
import { wallpaperUrl } from '../../bridge';
import { nextWallpaper, paintWallpaper, wallpaperContext, wallpaperTransform } from './background';

// Runtime slides never write the appearance store. A resize, plugin refresh,
// or an unrelated settings change must not restart the slideshow.
export function useWallpaper(background: BackgroundAppearance | undefined, previewing: boolean, onError?: (error: unknown) => void) {
  const [layer] = useState(() => {
    const layer = document.createElement('div');
    layer.className = 'horizon-wallpaper';
    layer.setAttribute('aria-hidden', 'true');
    return layer;
  });
  const frameSize = useRef({ width: 0, height: 0 });
  const placeFrame = useRef<(() => void) | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [currentId, setCurrentId] = useState<string>();
  const [target, show] = useState<string | null>(null);
  const previousPin = useRef<string | null>(undefined);
  const loading = useRef(false);
  const report = useRef(onError);
  report.current = onError;
  const pinned = background?.assetId;
  const opacity = background ? wallpaperOpacity(background) : 0;
  const enabled = !!pinned && opacity > 0;
  // Keep the decoded frame and window caption stable at either transparent
  // endpoint. Rotation and loading still pause until the image is visible.
  const mounted = enabled || (previewing && !!pinned && !!currentId);
  const mode = background?.rotation?.mode;
  const seconds = background?.rotation?.intervalSeconds;
  const list = background?.rotation?.assetIds.join(',') ?? pinned;
  const ids = useMemo(() => list ? list.split(',') : [], [list]);
  const rotating = !!seconds && ids.length > 1 && (mode === 'sequence' || mode === 'shuffle');
  const canvas = useMemo(() => document.createElement('canvas'), [rotating]);

  useLayoutEffect(() => {
    const previous = layer.querySelector('canvas');
    if (previous === canvas) return;
    // Keep the current slide (including a random startup pick) without
    // another decode or a blank frame while changing rotation settings.
    if (previous && frameSize.current.width && mounted) {
      canvas.width = previous.width;
      canvas.height = previous.height;
      try {
        wallpaperContext(canvas, rotating).drawImage(previous, 0, 0);
      } catch {
        // A lost surface cannot be copied. Fall back to the normal load
        // path, including its alternate assets and error reporting.
        frameSize.current = { width: 0, height: 0 };
        setCurrentId(undefined);
      }
    }
    layer.replaceChildren(canvas);
    if (previous) previous.width = previous.height = 0;
  }, [canvas, layer, mounted, rotating]);

  useLayoutEffect(() => {
    layer.style.opacity = String(opacity);
  }, [layer, opacity]);

  useLayoutEffect(() => {
    if (!mounted) {
      canvas.width = canvas.height = 0;
      frameSize.current = { width: 0, height: 0 };
      setCurrentId(undefined);
      return;
    }
    if (!host) return;
    host.appendChild(layer);
    let onScreen = false;
    const update = () => setVisible(onScreen && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0;
      update();
    });
    observer.observe(host);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      layer.remove();
      setVisible(false);
    };
  }, [host, layer, canvas, mounted]);

  const fit = background?.fit;
  const x = background?.position.x, y = background?.position.y;
  useLayoutEffect(() => {
    if (!mounted || !fit || x === undefined || y === undefined) return;
    let width = layer.clientWidth, height = layer.clientHeight;
    const place = () => {
      if (width && height && frameSize.current.width) {
        canvas.style.transform = wallpaperTransform(width, height, frameSize.current, fit, x, y);
      }
    };
    placeFrame.current = place;
    const observer = new ResizeObserver(([entry]) => {
      ({ width, height } = entry.contentRect);
      place();
    });
    observer.observe(layer);
    place();
    return () => { observer.disconnect(); placeFrame.current = null; };
  }, [mounted, layer, canvas, fit, x, y]);

  useEffect(() => {
    if (pinned === undefined) return;
    if (previousPin.current === undefined && mode === 'startup') {
      show(ids[Math.floor(Math.random() * ids.length)]);
    } else if (pinned !== previousPin.current) {
      show(pinned);
    } else {
      show(current => current && ids.includes(current) ? current : pinned);
    }
    previousPin.current = pinned;
  }, [pinned, mode, ids]);

  useEffect(() => {
    if (!visible || !enabled || !rotating || !seconds) return;
    const timer = window.setInterval(() => {
      if (!loading.current && !document.hidden) show(current => nextWallpaper(ids, current ?? pinned, mode === 'shuffle'));
    }, seconds * 1_000);
    return () => window.clearInterval(timer);
  }, [visible, enabled, rotating, pinned, mode, seconds, ids]);

  useEffect(() => {
    if (!enabled || !visible || !target || !ids.includes(target) || currentId === target) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      let failure: unknown;
      for (const assetId of [target, ...ids.filter(id => id !== target)]) {
        if (signal.aborted) return;
        if (assetId === currentId) continue;
        try {
          const size = await paintWallpaper(canvas, wallpaperUrl(assetId), signal, rotating);
          if (signal.aborted) return;
          if (frameSize.current.width !== size.width || frameSize.current.height !== size.height) {
            frameSize.current = size;
            placeFrame.current?.();
          }
          setCurrentId(assetId);
          if (assetId !== target) show(assetId);
          return;
        } catch (error) {
          if (signal.aborted) return;
          failure = error;
        }
      }
      if (failure) report.current?.(failure);
    };
    loading.current = true;
    void load().finally(() => { if (!signal.aborted) loading.current = false; });
    return () => { controller.abort(); loading.current = false; };
  }, [canvas, enabled, visible, target, ids, currentId, rotating]);

  return { setHost, ready: mounted && !!currentId, currentId: enabled && currentId ? currentId : target ?? undefined, show };
}
