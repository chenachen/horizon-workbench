import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Settings } from 'lucide-react';
import type { ExtensionState } from '../../../../../packages/plugins/src/types';

export type PluginScope = 'user' | 'workspace';
export interface PluginPolicyActions {
  onPolicy(scope: PluginScope, enabled: boolean): void;
}

export function PluginActions({ state, busy, workspaceName, onPolicy }: PluginPolicyActions & {
  state: ExtensionState; busy: boolean; workspaceName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const name = state.manifest?.name ?? state.id;
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const choose = (action: () => void) => { close(); action(); };

  useLayoutEffect(() => {
    if (!open || !trigger.current || !menu.current) return;
    const anchor = trigger.current.getBoundingClientRect();
    const rect = menu.current.getBoundingClientRect();
    setPosition({
      left: Math.max(8, Math.min(anchor.right - rect.width, window.innerWidth - rect.width - 8)),
      top: anchor.bottom + rect.height + 4 <= window.innerHeight - 8 ? anchor.bottom + 4 : Math.max(8, anchor.top - rect.height - 4),
    });
    menu.current.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false);
    };
    const reposition = () => setOpen(false);
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open]);

  return <div className={`plugin-policy-actions${state.effectiveEnabled ? '' : ' plugin-enable-split'}`}>
    {!state.effectiveEnabled && <button className="plugin-enable-main" disabled={busy}
      title="启用此扩展" onClick={() => onPolicy('user', true)}>启用</button>}
    <button ref={trigger} className="plugin-manage" disabled={busy} aria-label={`管理 ${name}`}
      title={state.effectiveEnabled ? '管理扩展' : '选择启用范围'} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      onClick={() => setOpen(!open)} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); } }}>
      {state.effectiveEnabled ? <Settings size={16} /> : <ChevronDown size={13} />}
    </button>
    {open && createPortal(<div ref={menu} id={menuId} className="plugin-policy-options" style={position} role="menu" aria-label={`${name} 启用范围`}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
        if (event.key === 'Tab') { setOpen(false); return; }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next]?.focus(); event.preventDefault();
      }}>
      <button role="menuitem" disabled={busy} onClick={() => choose(() => onPolicy('user', !state.effectiveEnabled))}>{state.effectiveEnabled ? '禁用' : '启用'}</button>
      {workspaceName && <button role="menuitem" disabled={busy} onClick={() => choose(() => onPolicy('workspace', !state.effectiveEnabled))}>{state.effectiveEnabled ? '禁用（工作区）' : '启用（工作区）'}</button>}
    </div>, document.body)}
  </div>;
}
