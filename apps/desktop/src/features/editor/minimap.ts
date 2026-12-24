import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import manifest from '../../../../../packages/plugins/builtins/horizon.minimap/manifest.json';
import { call } from '../../bridge';
import { textmateOverview, tokenForeground } from './textmate';
import './minimap.css';

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const rowHeight = 2;
type Options = { size: string; maxHeight: number; width: number; alwaysShowSlider: boolean };

// The map uses logical lines. CodeMirror's height map accounts for wrapping and folds.
function lineAtHeight(view: EditorView, height: number) {
  const y = height * view.scaleY - view.documentPadding.top;
  const block = view.lineBlockAtHeight(y);
  const { doc } = view.state;
  const start = doc.lineAt(block.from).number - 1;
  const end = doc.lineAt(block.to).number;
  return start + (end - start) * clamp((y - block.top) / block.height);
}

function heightAtLine(view: EditorView, line: number) {
  const { doc } = view.state;
  const block = view.lineBlockAt(doc.line(Math.min(doc.lines, Math.floor(line) + 1)).from);
  const start = doc.lineAt(block.from).number - 1;
  const end = doc.lineAt(block.to).number;
  return (view.documentPadding.top + block.top + block.height * (line - start) / (end - start)) / view.scaleY;
}

function measure(view: EditorView, height: number, proportional: boolean) {
  const { scrollTop, clientHeight, scrollHeight } = view.scrollDOM;
  const lines = view.state.doc.lines;
  const first = scrollTop <= 0 ? 0 : lineAtHeight(view, scrollTop);
  const last = scrollTop + clientHeight >= scrollHeight - 1 ? lines : lineAtHeight(view, scrollTop + clientHeight);
  const visible = last - first;
  const travel = lines - visible;
  const progress = travel > 0 ? clamp(first / travel) : 0;
  // Slide a window over long documents. Leave room to drag even when a fold
  // makes the editor viewport span more logical lines than the map would show.
  const count = proportional ? Math.min(lines, Math.max(Math.floor(height / rowHeight), Math.ceil(visible * 2))) : lines;
  const offset = Math.round((lines - count) * progress);
  const size = Math.min(height, Math.max(14, height * visible / count));
  return { height, top: progress * (height - size), progress, size, travel, first, count, offset };
}

function paint(view: EditorView, canvas: HTMLCanvasElement, offset: number, count: number) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const { doc, tabSize } = view.state;
  const syntax = textmateOverview(view);
  const palette = syntax?.colors;
  const ink = getComputedStyle(canvas).color;
  const { width, height } = canvas;
  const rows = Math.min(count, height);
  const column = width / 96;
  const maxThickness = Math.round(2 * window.devicePixelRatio);
  ctx.clearRect(0, 0, width, height);
  // Bound work by the canvas, even for a document with millions of lines.
  for (let row = 0; row < rows; row++) {
    const number = offset + 1 + Math.round(row * (count - 1) / Math.max(1, rows - 1));
    const text = doc.line(number).text;
    const tokens = syntax?.tokensFor(number);
    const y = Math.round(row * height / rows);
    const next = Math.round((row + 1) * height / rows);
    const thickness = Math.max(1, Math.min(Math.floor((next - y) * .72), maxThickness));
    let col = 0, token = 0;
    for (let index = 0; index < text.length && col < 96;) {
      const char = text.charCodeAt(index);
      if (char <= 32) {
        col += char === 9 ? tabSize - col % tabSize : 1;
        index++;
        continue;
      }
      while (tokens && token + 2 < tokens.length && tokens[token + 2] <= index) token += 2;
      const limit = tokens?.[token + 2] ?? text.length;
      const start = col;
      while (index < limit && col < 96 && text.charCodeAt(index) > 32) {
        col += text.charCodeAt(index++) >= 0x2e80 ? 2 : 1;
      }
      ctx.fillStyle = tokens && palette ? palette[tokenForeground(tokens[token + 1])] ?? ink : ink;
      ctx.fillRect(start * column, y, (col - start) * column, thickness);
    }
  }
}

class Minimap {
  readonly dom = document.createElement('div');
  private canvas = document.createElement('canvas');
  private thumb = document.createElement('div');
  private resize = new ResizeObserver(() => this.schedule());
  private frame = 0;
  private prefetch?: number;
  private dirty = true;
  private painted?: { offset: number; count: number; ready: number };
  private drag?: { pointer: number; y: number; progress: number };

  constructor(private view: EditorView, private options: Options) {
    this.dom.className = 'cm-minimap';
    this.dom.classList.toggle('show-viewport', options.alwaysShowSlider);
    this.dom.style.width = options.width + 'px';
    this.setHeight();
    this.dom.setAttribute('role', 'slider');
    this.dom.setAttribute('aria-orientation', 'vertical');
    this.dom.setAttribute('aria-label', '代码缩略图');
    this.dom.title = '点击跳转，拖动浏览';
    this.dom.tabIndex = 0;
    this.thumb.className = 'cm-minimap-viewport';
    this.dom.append(this.canvas, this.thumb);
    view.scrollDOM.appendChild(this.dom);
    this.dom.onpointerdown = event => this.pointerDown(event);
    this.dom.onpointermove = event => this.pointerMove(event);
    this.dom.onlostpointercapture = () => { this.drag = undefined; this.dom.classList.remove('dragging'); };
    this.dom.oncontextmenu = event => { event.preventDefault(); event.stopPropagation(); };
    this.dom.onkeydown = event => this.keyDown(event);
    view.scrollDOM.addEventListener('scroll', this.schedule);
    this.resize.observe(this.dom);
    this.schedule();
  }

  update(update: ViewUpdate) {
    if (update.startState.doc.lines !== update.state.doc.lines) this.setHeight();
    if (update.docChanged || update.transactions.some(tr => tr.reconfigured)) this.dirty = true;
    if (this.dirty || update.geometryChanged || update.viewportChanged || update.transactions.some(tr => tr.effects.length)) this.schedule();
  }

  private setHeight() {
    const { size, maxHeight } = this.options;
    const height = size === '填满高度' ? maxHeight : Math.min(maxHeight, this.view.state.doc.lines * rowHeight);
    this.dom.style.height = Number.isFinite(height) ? `min(100%, ${height}px)` : '100%';
  }

  private measure() { return measure(this.view, this.dom.clientHeight, this.options.size === '按比例滚动'); }

  private schedule = () => {
    if (!this.frame) this.frame = requestAnimationFrame(() => this.render());
  };

  private render() {
    this.frame = 0;
    const { view, dom, canvas, thumb } = this;
    if (!dom.clientWidth || !dom.clientHeight) return;
    const { top, size, height, first, offset, count } = this.measure();
    const dpr = Math.min(window.devicePixelRatio, 2);
    const width = Math.round(dom.clientWidth * dpr);
    const pixels = Math.round(height * dpr);
    const syntax = textmateOverview(view);
    const ready = Math.min(offset + count, syntax?.readyThrough ?? 0);
    if (canvas.width !== width || canvas.height !== pixels) {
      canvas.width = width;
      canvas.height = pixels;
      this.dirty = true;
    }
    if (this.dirty || this.painted?.offset !== offset || this.painted.count !== count || this.painted.ready !== ready) {
      paint(view, canvas, offset, count);
      this.painted = { offset, count, ready };
      this.dirty = false;
      clearTimeout(this.prefetch);
      if (syntax && ready < offset + count) this.prefetch = window.setTimeout(this.prefetchColors, 100);
    }
    thumb.style.height = size + 'px';
    thumb.style.transform = 'translateY(' + top + 'px)';
    const { scrollTop, scrollHeight, clientHeight } = view.scrollDOM;
    dom.setAttribute('aria-valuenow', String(Math.round(100 * clamp(scrollTop / Math.max(1, scrollHeight - clientHeight)))));
    dom.setAttribute('aria-valuetext', `第 ${Math.floor(first) + 1} 行，共 ${view.state.doc.lines} 行`);
  }

  private prefetchColors = () => {
    const syntax = textmateOverview(this.view);
    if (!syntax || !this.painted || !this.dom.clientHeight) return;
    if (syntax.prefetchOverview(this.painted.offset + this.painted.count)) this.prefetch = window.setTimeout(this.prefetchColors, 16);
    else this.schedule();
  };

  private pointerDown(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const { view, dom } = this;
    const { top, size, height, offset, count, progress } = this.measure();
    const y = (event.clientY - dom.getBoundingClientRect().top) / view.scaleY;
    const inside = y >= top && y <= top + size;
    dom.setPointerCapture(event.pointerId);
    dom.classList.add('dragging');
    if (!inside) {
      const line = offset + clamp(y / height) * count;
      view.scrollDOM.scrollTop = heightAtLine(view, line) - view.scrollDOM.clientHeight / 2;
    }
    // A click can shift the map's window. Drag from the resulting scroll position
    // so a small pointer movement doesn't jump to a different part of the file.
    this.drag = { pointer: event.pointerId, y, progress: inside ? progress : this.measure().progress };
  }

  private pointerMove(event: PointerEvent) {
    if (this.drag?.pointer !== event.pointerId) return;
    const { view } = this;
    const { height, size, travel } = this.measure();
    if (size >= height) return;
    const y = (event.clientY - this.dom.getBoundingClientRect().top) / view.scaleY;
    const pos = clamp(this.drag.progress + (y - this.drag.y) / (height - size));
    view.scrollDOM.scrollTop = pos === 0 ? 0 : pos === 1 ? view.scrollDOM.scrollHeight : heightAtLine(view, pos * travel);
  }

  private keyDown(event: KeyboardEvent) {
    const { scrollDOM, defaultLineHeight } = this.view;
    const delta: Record<string, number> = {
      ArrowUp: -defaultLineHeight, ArrowDown: defaultLineHeight, PageUp: -scrollDOM.clientHeight,
      PageDown: scrollDOM.clientHeight, Home: -scrollDOM.scrollHeight, End: scrollDOM.scrollHeight,
    };
    if (!Object.hasOwn(delta, event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    scrollDOM.scrollTop += delta[event.key];
  }

  destroy() {
    this.view.scrollDOM.removeEventListener('scroll', this.schedule);
    this.resize.disconnect();
    cancelAnimationFrame(this.frame);
    clearTimeout(this.prefetch);
    this.dom.remove();
  }
}

export async function loadMinimap(workspaceId?: string) {
  type Values = Record<string, unknown>;
  const { user, workspace } = await call<{ user: Values; workspace: Values | null }>(
    'extension_config_get', { extensionId: manifest.id, workspaceId });
  const values = Object.fromEntries(manifest.contributes.settings.map(field => {
    const value = workspace?.[field.key] ?? user[field.key];
    const valid = field.options ? field.options.includes(String(value)) : typeof value === 'boolean';
    return [field.key, valid ? value : field.default];
  }));
  const options: Options = {
    size: String(values.size),
    maxHeight: parseInt(String(values.maxHeight), 10) || Infinity,
    width: parseInt(String(values.width), 10),
    alwaysShowSlider: values.alwaysShowSlider === true,
  };
  return ViewPlugin.define(view => new Minimap(view, options), {
    provide: plugin => EditorView.scrollMargins.of(view => {
      const map = view.plugin(plugin);
      return map && { right: map.dom.offsetWidth * view.scaleX };
    }),
  });
}
