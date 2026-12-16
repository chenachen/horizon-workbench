import { useEffect, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, ImagePlus, SkipForward, Trash2 } from 'lucide-react';
import type { BackgroundAppearance, BackgroundAsset, BackgroundRotation } from '../../../../../packages/appearance/src';
import { call, errorMessage } from '../../bridge';
import { backgroundObjectUrl, nextWallpaper, selectWallpaper, toggleWallpaper } from './background';
import { useAppearance } from './AppearanceProvider';

function Thumbnail({ asset }: { asset: BackgroundAsset }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let active = true, url = '';
    void call<{ dataUrl: string }>('appearance_background_read', { previewToken: asset.previewToken, thumbnail: true })
      .then(result => {
        if (active) { url = backgroundObjectUrl(result.dataUrl); setUrl(url); }
      }).catch(() => { if (active) setUrl(''); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [asset.previewToken]);
  return url ? <img src={url} alt="" /> : <span>{url === '' ? '图片缺失' : '载入中…'}</span>;
}

function WallpaperInterval({ minutes, disabled, onChange }: {
  minutes: number;
  disabled: boolean;
  onChange(minutes: number): void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? String(minutes);
  const value = Number(text);
  const valid = /^\d+$/.test(text) && value >= 1 && value <= 1440;
  return <>
    <label>间隔
      <input type="number" inputMode="numeric" min={1} max={1440} step={1} aria-label="壁纸切换间隔"
        disabled={disabled} value={text} aria-invalid={!valid} title="请输入 1–1440 的整数，单位为分钟"
        onChange={event => setDraft(event.target.value)}
        onBlur={() => {
          if (valid && value !== minutes) onChange(value);
          setDraft(null);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            if (valid) event.currentTarget.blur();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            setDraft(null);
          }
        }} />
      分钟
    </label>
    {!valid && <p role="alert">请输入 1 到 1440 之间的整数。</p>}
  </>;
}

const pageSize = 8;
type Mode = BackgroundRotation['mode'] | 'manual';
export function WallpaperGallery({ background, revision, busy, onChange, onImport, onRemove }: {
  background: BackgroundAppearance;
  revision: number;
  busy: boolean;
  onChange(background: BackgroundAppearance): void;
  onImport(): void;
  onRemove(asset: BackgroundAsset): void;
}) {
  const { wallpaperId, showWallpaper } = useAppearance();
  const [assets, setAssets] = useState<BackgroundAsset[]>([]);
  const [error, setError] = useState('');
  const [page, setPage] = useState(0);
  const [removing, setRemoving] = useState<BackgroundAsset>();
  const { assetId, rotation } = background;
  const current = assetId && (wallpaperId ?? assetId);
  const mode = rotation?.mode ?? 'manual';
  const pages = Math.ceil(assets.length / pageSize);
  const start = Math.min(page, Math.max(0, pages - 1)) * pageSize;
  const allIds = assets.map(asset => asset.id);
  const ids = rotation?.assetIds ?? allIds;
  useEffect(() => {
    let active = true;
    void call<{ items: BackgroundAsset[] }>('appearance_background_list').then(result => {
      if (!active) return;
      setAssets(result.items);
      setError('');
    }).catch(reason => { if (active) setError(errorMessage(reason)); });
    return () => { active = false; };
  }, [revision]);
  const selectedIndex = current ? allIds.indexOf(current) : -1;
  useEffect(() => {
    if (selectedIndex >= 0) setPage(Math.floor(selectedIndex / pageSize));
  }, [selectedIndex]);

  const choose = (id: string) => {
    setRemoving(undefined);
    showWallpaper(id);
    onChange(selectWallpaper(background, id));
  };
  const changeMode = (mode: Mode) => {
    const id = current && ids.includes(current) ? current : ids[0];
    if (!id) return;
    onChange({ ...background, assetId: id, rotation: mode === 'manual' ? undefined : {
      mode, intervalMinutes: rotation?.intervalMinutes ?? 15, assetIds: ids,
    } });
  };
  const toggle = (id: string) => {
    if (!rotation) return;
    const next = toggleWallpaper(rotation, id);
    if (!next.assetIds.length) return;
    const pinned = assetId && next.assetIds.includes(assetId) ? assetId : next.assetIds[0];
    if (current && !next.assetIds.includes(current)) showWallpaper(pinned);
    onChange({ ...background, assetId: pinned, rotation: next });
  };
  const next = () => {
    const id = nextWallpaper(ids, current ?? '', mode === 'shuffle' || mode === 'startup');
    if (id) choose(id);
  };
  return <section className="wallpaper-library" aria-label="壁纸库">
    <div className="wallpaper-heading">
      <div><strong>我的壁纸 <small>{assets.length} 张</small></strong>
        <p>可多选 PNG、JPEG、WebP，每张最多 20 MiB</p></div>
      <div>
        {ids.length > 1 && <button disabled={busy} onClick={next}><SkipForward size={14} />下一张</button>}
        <button className="tonal" disabled={busy} onClick={onImport}><ImagePlus size={15} />添加图片</button>
      </div>
    </div>
    {error && <p role="alert">{error}</p>}
    {!!assets.length && <>
      <div className="wallpaper-grid">
        {assets.slice(start, start + pageSize).map((asset, index) => {
          const number = start + index + 1;
          const active = current === asset.id;
          const included = ids.includes(asset.id);
          return <div className="wallpaper-tile" key={asset.id}>
            <button className="wallpaper-thumb" disabled={busy} aria-label={`使用壁纸 ${number}`} aria-pressed={active} onClick={() => choose(asset.id)}>
              <Thumbnail asset={asset} />
              {active && <span className="wallpaper-current"><Check size={13} />当前</span>}
            </button>
            <div className="wallpaper-caption">
              {rotation && assets.length > 1 ? <label><input type="checkbox" checked={included} disabled={busy || (included && ids.length === 1)}
                aria-label={`壁纸 ${number} 参与切换`} onChange={() => toggle(asset.id)} />{included ? `第 ${ids.indexOf(asset.id) + 1} 张` : '未加入'}</label>
                : <small>{asset.width} × {asset.height}</small>}
              <button disabled={busy} aria-label={`移除壁纸 ${number}`} title="从壁纸库移除" onClick={() => setRemoving(asset)}><Trash2 size={13} /></button>
            </div>
          </div>;
        })}
      </div>
      {pages > 1 && <div className="wallpaper-pager">
        <button aria-label="上一页壁纸" disabled={!start} onClick={() => setPage(start / pageSize - 1)}><ChevronLeft size={14} /></button>
        {start / pageSize + 1} / {pages}
        <button aria-label="下一页壁纸" disabled={start + pageSize >= assets.length} onClick={() => setPage(start / pageSize + 1)}><ChevronRight size={14} /></button>
      </div>}
      {removing && <div className="wallpaper-confirm" role="group" aria-label="确认移除壁纸">
        <span>从壁纸库移除第 {allIds.indexOf(removing.id) + 1} 张图片？原始文件会保留。</span>
        <button onClick={() => setRemoving(undefined)}>取消</button>
        <button className="danger" disabled={busy} onClick={() => { onRemove(removing); setRemoving(undefined); }}>确认移除</button>
      </div>}
      <div className="wallpaper-playback">
        <label>切换方式<select aria-label="壁纸切换方式" value={mode} disabled={busy}
          onChange={event => changeMode(event.target.value as Mode)}>
          <option value="manual">手动选择</option>
          <option value="startup">每次启动时随机</option>
          <option value="sequence">定时顺序轮换</option>
          <option value="shuffle">定时随机轮换</option>
        </select></label>
        {rotation && mode !== 'startup' && <WallpaperInterval minutes={rotation.intervalMinutes} disabled={busy}
          onChange={intervalMinutes => onChange({ ...background, rotation: { ...rotation, intervalMinutes } })} />}
      </div>
      <p>{assets.length === 1 ? (rotation ? '添加第二张图片后，将按所选方式切换。' : '只有一张图片时也可以预先设置切换方式。') :
        rotation ? `已选 ${ids.length} 张，勾选图片可调整参与切换的范围。${ids.length === 1 ? '再勾选一张即可切换。' : ''}` :
        '点击缩略图切换壁纸，也可以选择自动切换。'}</p>
    </>}
  </section>;
}
