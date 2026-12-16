import { getCurrentWindow } from '@tauri-apps/api/window';
import { Copy, Minus, Square, X } from 'lucide-react';
import { useEffect, useState } from 'react';

// Windows paints its caption outside the webview. Only replace it while the
// wallpaper covers the whole workbench, including the draggable toolbar.
export function WindowControls({ integrated, onError }: { integrated: boolean; onError(error: unknown): void }) {
  const [win] = useState(getCurrentWindow);
  const [visible, setVisible] = useState(false);
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let active = true;
    void win.isDecorated().then(async decorated => {
      if (!active) return;
      if (!decorated) setVisible(true);
      if (decorated === integrated) await win.setDecorations(!integrated);
      if (active) setVisible(integrated);
    }).catch(onError);
    return () => { active = false; };
  }, [win, integrated, onError]);

  useEffect(() => () => {
    // A shell error must not leave the user without a close button.
    void win.setDecorations(true).catch(onError);
  }, [win, onError]);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    const update = () => void win.isMaximized().then(value => { if (active) setMaximized(value); }).catch(onError);
    update();
    window.addEventListener('resize', update);
    return () => { active = false; window.removeEventListener('resize', update); };
  }, [visible, win, onError]);

  if (!visible) return null;
  const maximizeLabel = maximized ? '还原窗口' : '最大化';
  return <div className="window-controls" role="group" aria-label="窗口控制">
    <button aria-label="最小化" title="最小化" onClick={() => void win.minimize().catch(onError)}><Minus size={14} /></button>
    <button aria-label={maximizeLabel} title={maximizeLabel} onClick={() => void win.toggleMaximize().catch(onError)}>
      {maximized ? <Copy size={13} /> : <Square size={12} />}
    </button>
    <button aria-label="关闭窗口" title="关闭窗口" className="window-close" onClick={() => void win.close().catch(onError)}><X size={15} /></button>
  </div>;
}
