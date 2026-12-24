import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

type Props = {
  id?: string;
  className: string;
  label: string;
  trigger: HTMLElement;
  point?: { x: number; y: number };
  onClose: (restoreFocus: boolean) => void;
  children: ReactNode;
};

// Sidebars clip their contents and can form a stacking context below the wallpaper.
// Measure the actual menu in the viewport, including the user's font and layout.
export function ActionMenu({ id, className, label, trigger, point, onClose, children }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const menu = ref.current!;
    const anchor = trigger.getBoundingClientRect();
    const { width, height } = menu.getBoundingClientRect();
    const below = point?.y ?? anchor.bottom + 5;
    const above = (point?.y ?? anchor.top - 5) - height;
    const clamp = (value: number, max: number) => Math.max(8, Math.min(value, max - 8));
    menu.style.left = clamp(point?.x ?? anchor.right - width, innerWidth - width) + 'px';
    const fitsAbove = above >= 8 && below + height > innerHeight - 8;
    menu.style.top = clamp(fitsAbove ? above : below, innerHeight - height) + 'px';
    const initial = menu.querySelector<HTMLButtonElement>('button[aria-checked=true]:enabled')
      ?? menu.querySelector<HTMLButtonElement>('button:enabled');
    initial?.focus({ preventScroll: true });

    const outside = (event: Event) => {
      const node = event.target as Node;
      if (!menu.contains(node) && !trigger.contains(node)) close.current(false);
    };
    const dismiss = () => close.current(false);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [trigger, point]);

  return createPortal(<div ref={ref} id={id} className={`action-menu ${className}`} role="menu" aria-label={label}
    onKeyDown={event => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }}>{children}</div>, document.body);
}
