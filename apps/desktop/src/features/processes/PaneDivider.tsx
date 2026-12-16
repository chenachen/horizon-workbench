import { useRef } from "react";

export function PaneDivider() {
  const drag = useRef<{ x: number; left: number; total: number } | null>(null);
  function sizes(handle: HTMLElement) {
    const left = handle.parentElement!;
    const right = left.nextElementSibling as HTMLElement;
    return { left: left.offsetWidth, total: left.offsetWidth + right.offsetWidth };
  }
  function resize(handle: HTMLElement, width: number, total: number) {
    const left = handle.parentElement!;
    const right = left.nextElementSibling as HTMLElement;
    const panes = [...left.parentElement!.querySelectorAll<HTMLElement>(".terminal-pane:not([hidden])")];
    const min = Math.min(100, total / 2);
    const clamped = Math.max(min, Math.min(width, total - min));
    const weights = panes.map(p => p.offsetWidth);
    panes.forEach((p, i) => {
      p.style.flexGrow = String(p === left ? clamped : p === right ? total - clamped : weights[i]);
    });
  }
  return <div className="terminal-divider" tabIndex={0} role="separator"
    aria-label="调整终端分屏宽度" aria-orientation="vertical"
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { x: e.clientX, ...sizes(e.currentTarget) };
    }}
    onPointerMove={e => {
      const initial = drag.current;
      if (initial) resize(e.currentTarget, initial.left + e.clientX - initial.x, initial.total);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onDoubleClick={e => {
      const { total } = sizes(e.currentTarget);
      resize(e.currentTarget, total / 2, total);
    }}
    onKeyDown={e => {
      if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
      e.preventDefault();
      const { left, total } = sizes(e.currentTarget);
      resize(e.currentTarget, left + (e.key === "ArrowRight" ? 12 : -12), total);
    }} />;
}
