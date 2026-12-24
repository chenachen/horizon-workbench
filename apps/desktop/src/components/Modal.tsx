import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

export function Modal({ title, children, onClose, wide = false, className = '', closeDisabled = false }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean; className?: string; closeDisabled?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose); onCloseRef.current = closeDisabled ? () => {} : onClose;
  const titleId = useId();
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    const cancel = (event: Event) => { event.preventDefault(); onCloseRef.current(); };
    dialog.addEventListener('cancel', cancel);
    return () => { dialog.removeEventListener('cancel', cancel); dialog.close(); previous?.focus(); };
  }, []);
  return <dialog ref={ref} aria-labelledby={titleId} className={`modal ${wide ? 'modal-wide' : ''} ${className}`} onKeyDown={event => {
    if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
      event.preventDefault(); event.stopPropagation(); onCloseRef.current();
    }
  }}>
    <header className="modal-header"><h2 id={titleId}>{title}</h2><button className="icon-button" aria-label="关闭弹窗" disabled={closeDisabled} onClick={onClose}><X size={18} /></button></header>
    <div className="modal-body">{children}</div>
  </dialog>;
}

export function Loading({ label = '正在加载…', variant }: { label?: string; variant?: 'editor' | 'tree' }) {
  if (variant) return <div className={`loading-skeleton loading-skeleton-${variant}`} role="status"><span className="sr-only">{label}</span><div aria-hidden="true">{Array.from({ length: variant === 'editor' ? 12 : 8 }, (_, index) => <span key={index} className={`loading-skeleton-bar ${['long', 'medium', 'short'][index % 3]}`} />)}</div></div>;
  return <div className="loading-state" role="status"><span className="spinner" aria-hidden="true" />{label}</div>;
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty-state"><h3>{title}</h3>{children ? <p>{children}</p> : null}{action}</div>;
}
