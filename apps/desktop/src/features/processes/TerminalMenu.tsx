import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

export type MenuPosition = { x: number; top: number; bottom: number; alignLeft?: boolean; anchor?: HTMLElement };

export function atButton(button: HTMLElement): MenuPosition {
  const { right, top, bottom } = button.getBoundingClientRect();
  return { x: right, top, bottom, anchor: button };
}

export function TerminalMenu({ label, position, children, dismiss }: {
  label: string;
  position: MenuPosition;
  children: ReactNode;
  dismiss: (refocus: boolean) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const close = useRef(dismiss);
  close.current = dismiss;
  useLayoutEffect(() => {
    const element = menu.current!;
    const { x, top, bottom, alignLeft } = position;
    const left = alignLeft ? x : x - element.offsetWidth;
    const below = bottom + 4;
    const y = below + element.offsetHeight < innerHeight - 6 ? below : top - element.offsetHeight - 4;
    element.style.left = Math.max(6, Math.min(left, innerWidth - element.offsetWidth - 6)) + "px";
    element.style.top = Math.max(6, y) + "px";
    const initial = element.querySelector<HTMLElement>("[data-initial], button:enabled");
    initial?.focus();
    if (initial instanceof HTMLInputElement) initial.select();
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!element.contains(target) && !position.anchor?.contains(target)) close.current(false);
    };
    const onResize = () => close.current(false);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("resize", onResize);
    };
  }, [position]);

  return createPortal(
    <div className="terminal-menu" role="menu" aria-label={label} ref={menu}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          dismiss(true);
        }
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const items = [...e.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input")];
        const index = items.indexOf(document.activeElement as HTMLElement);
        items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }}>
      {children}
    </div>,
    document.body,
  );
}
