import { useEffect, useMemo, useRef, useState } from 'react';
import type { BackgroundAppearance } from '../../../../../packages/appearance/src';
import { call } from '../../bridge';
import { backgroundObjectUrl, nextWallpaper } from './background';

// Runtime slides never write the appearance store. A resize, plugin refresh,
// or an unrelated settings change must not restart the slideshow.
export function useWallpaper(background: BackgroundAppearance | undefined, onError?: (error: unknown) => void) {
  const [image, setImage] = useState<{ assetId: string; url: string } | null>(null);
  const [target, show] = useState<string | null>(null);
  const previousPin = useRef<string | null>(undefined);
  const report = useRef(onError);
  report.current = onError;
  const pinned = background?.assetId;
  const mode = background?.rotation?.mode;
  const minutes = background?.rotation?.intervalMinutes;
  const list = background?.rotation?.assetIds.join(',') ?? pinned;
  const ids = useMemo(() => list ? list.split(',') : [], [list]);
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
    if (!pinned || !minutes || ids.length < 2 || (mode !== 'sequence' && mode !== 'shuffle')) return;
    const timer = window.setInterval(() => {
      show(current => nextWallpaper(ids, current ?? pinned, mode === 'shuffle'));
    }, minutes * 60_000);
    return () => window.clearInterval(timer);
  }, [pinned, mode, minutes, ids]);

  useEffect(() => {
    if (!pinned) { setImage(null); return; }
    if (!target || !ids.includes(target) || image?.assetId === target) return;
    let cancelled = false;
    const load = async () => {
      let failure: unknown;
      // Keep the last decoded image visible while fetching a replacement.
      for (const assetId of [target, ...ids.filter(id => id !== target)]) {
        if (cancelled) return;
        if (assetId === image?.assetId) continue;
        let url = '';
        try {
          const result = await call<{ dataUrl: string }>('appearance_background_read', { previewToken: assetId });
          if (cancelled) return;
          url = backgroundObjectUrl(result.dataUrl);
          const decoded = new Image();
          decoded.src = url;
          await decoded.decode();
          if (cancelled) { URL.revokeObjectURL(url); return; }
          setImage({ assetId, url });
          if (assetId !== target) show(assetId);
          return;
        } catch (error) {
          if (url) URL.revokeObjectURL(url);
          failure = error;
        }
      }
      if (!cancelled && failure) report.current?.(failure);
    };
    void load();
    return () => { cancelled = true; };
  }, [target, pinned, ids, image]);
  useEffect(() => () => { if (image) URL.revokeObjectURL(image.url); }, [image]);
  return { url: pinned ? image?.url : undefined, currentId: pinned ? image?.assetId : undefined, show };
}
