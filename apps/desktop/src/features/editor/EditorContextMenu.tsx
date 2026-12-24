import { useCallback, useLayoutEffect, useRef, useState, type HTMLAttributes, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { redo, redoDepth, selectAll, toggleComment, undo, undoDepth } from '@codemirror/commands';
import { gotoLine, openSearchPanel, selectNextOccurrence } from '@codemirror/search';
import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { EditorBuffer } from '../../../../../packages/editor/src/types';
import { call } from '../../bridge';
import { platform } from '../../platform';
import { canGoToDefinition } from './languageService';
import { editorStore } from './store';

type Target = {
  buffer: EditorBuffer;
  view: EditorView;
  state: EditorState;
  position: number;
  x: number;
  y: number;
  keyboard: boolean;
};
type Definition = (view: EditorView, position: number) => Promise<void>;
type Item = { label: string; shortcut?: string; disabled?: boolean; run: () => unknown };
const mac = platform === 'macos';
const mod = mac ? '⌘' : 'Ctrl+';

function stillCurrent({ view, buffer, state }: Target) {
  return view.dom.isConnected && editorStore.getActive() === buffer && buffer.mode === 'editor' && !buffer.evicted
    && view.state.doc === state.doc && view.state.selection.eq(state.selection)
    && view.state.readOnly === state.readOnly && !view.composing && !buffer.composing;
}

// Route the text through CodeMirror's clipboard handlers. They understand line copies,
// multiple cursors, paste distribution, undo history and the editor's change listeners.
async function clipboard(target: Target, action: 'copy' | 'cut' | 'paste') {
  const { view, state } = target;
  if (state.readOnly && action !== 'copy') return;
  const data = new DataTransfer();
  const send = (type: string) => view.contentDOM.dispatchEvent(new ClipboardEvent(type, {
    clipboardData: data, bubbles: true, cancelable: true,
  }));
  if (action === 'paste') {
    const text = await navigator.clipboard.readText();
    if (!text || !view.hasFocus || !stillCurrent(target)) return;
    data.setData('text/plain', text);
    send('paste');
    return;
  }
  send('copy');
  // A non-editable view may have no browser selection, even when CodeMirror has one.
  const ranges = state.selection.ranges.filter(range => !range.empty);
  const text = data.types.includes('text/plain') ? data.getData('text/plain')
    : ranges.length ? ranges.map(range => state.sliceDoc(range.from, range.to)).join(state.lineBreak)
    : state.doc.lineAt(state.selection.main.head).text;
  await navigator.clipboard.writeText(text);
  // A denied write or a changed selection must never delete text.
  if (action === 'cut' && view.hasFocus && stillCurrent(target)) send('cut');
}

function menuItems(target: Target, definition: Definition): Item[][] {
  const { buffer, state, view, position } = target;
  const selected = state.selection.ranges.some(range => !range.empty);
  const edit: Item[] = [];
  const navigation: Item[] = [];
  if (canGoToDefinition(view) && state.wordAt(position)) {
    navigation.push({ label: '跳转到定义', shortcut: 'F12', run: () => definition(view, position) });
  }
  const copy: Item[] = [{ label: selected ? '复制' : '复制当前行', shortcut: mod + 'C', run: () => clipboard(target, 'copy') }];
  if (!state.readOnly) {
    copy.unshift({ label: selected ? '剪切' : '剪切当前行', shortcut: mod + 'X', run: () => clipboard(target, 'cut') });
    copy.push({ label: '粘贴', shortcut: mod + 'V', run: () => clipboard(target, 'paste') });
    edit.push(
      { label: '撤销', shortcut: mod + 'Z', disabled: !undoDepth(state), run: () => undo(view) },
      { label: '重做', shortcut: mac ? '⇧⌘Z' : 'Ctrl+Y', disabled: !redoDepth(state), run: () => redo(view) },
    );
    if (state.languageDataAt('commentTokens', state.selection.main.from).length) {
      edit.push({ label: '切换注释', shortcut: mod + '/', run: () => toggleComment(view) });
    }
  }
  const search: Item[] = [];
  if (selected) search.push({ label: '选中下一个匹配项', shortcut: mod + 'D', run: () => selectNextOccurrence(view) });
  search.push(
    { label: '全选', shortcut: mod + 'A', run: () => selectAll(view) },
    { label: state.readOnly ? '查找' : '查找与替换', shortcut: mod + 'F', run: () => openSearchPanel(view) },
    { label: '转到行…', shortcut: mac ? '⌥⌘G' : 'Ctrl+Alt+G', run: () => gotoLine(view) },
  );
  const file: Item[] = [{ label: '复制相对路径', run: () => navigator.clipboard.writeText(buffer.path) }];
  if (mac || platform === 'windows') {
    file.push({ label: mac ? '在 Finder 中显示' : '在资源管理器中显示',
      run: () => call('file_reveal', { fileId: buffer.fileId }, buffer.projectId) });
  }
  return [navigation, copy, edit, search, file].filter(group => group.length);
}

function Menu({ target, definition, close }: { target: Target; definition: Definition; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current!;
    const { x, y, view } = target;
    const place = (point: number, size: number, limit: number) => {
      const max = limit - size - 6;
      return Math.max(6, point <= max ? point : point - size >= 6 ? point - size : max);
    };
    menu.style.left = place(x, menu.offsetWidth, innerWidth) + 'px';
    menu.style.top = place(y, menu.offsetHeight, innerHeight) + 'px';
    const items = [...menu.querySelectorAll<HTMLButtonElement>('button:enabled')];
    if (target.keyboard) items[0]?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (!menu.contains(event.target as Node)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        close();
        view.focus();
      } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const last = items.length - 1;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
          : event.key === 'ArrowDown' ? (index + 1) % items.length : index <= 0 ? last : index - 1;
        items[next]?.focus();
      } else if (!menu.contains(event.target as Node)) close();
    };
    document.addEventListener('keydown', key, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  }, [target, close]);
  const choose = async (item: Item) => {
    close();
    if (!stillCurrent(target)) return;
    target.view.focus();
    try { await item.run(); } catch (error) { editorStore.reportError(error); }
  };
  return createPortal(<div ref={ref} role="menu" aria-label="编辑器操作" className="code-context-menu"
    onContextMenu={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}>
    {menuItems(target, definition).map(group => <div role="group" key={group[0].label}>
      {group.map(item => <button type="button" role="menuitem" key={item.label} tabIndex={-1}
        disabled={item.disabled} onClick={() => void choose(item)}>
        <span>{item.label}</span>{item.shortcut && <kbd aria-hidden="true">{item.shortcut}</kbd>}
      </button>)}
    </div>)}
  </div>, document.body);
}

export function useEditorContextMenu(viewRef: RefObject<EditorView | null>, current: RefObject<EditorBuffer | undefined>,
  buffer: EditorBuffer | undefined, definition: Definition) {
  const [target, setTarget] = useState<Target | null>(null);
  const close = useCallback(() => setTarget(null), []);
  useLayoutEffect(() => {
    if (target && (target.buffer !== buffer || !stillCurrent(target))) close();
  });
  const open = (point?: { x: number; y: number }) => {
    const view = viewRef.current;
    if (!view || !buffer || current.current !== buffer || view.composing || buffer.composing) return;
    view.focus();
    const selection = view.state.selection;
    const position = point ? view.posAtCoords(point, false) : selection.main.head;
    if (point && !selection.ranges.some(range => range.from <= position && position <= range.to)) {
      view.dispatch({ selection: { anchor: position } });
    }
    const target = { buffer, view, state: view.state, position, keyboard: !point };
    if (point) setTarget({ ...target, ...point });
    else {
      const caret = view.coordsAtPos(position) ?? view.contentDOM.getBoundingClientRect();
      setTarget({ ...target, x: caret.left, y: caret.bottom });
    }
  };
  const handlers: HTMLAttributes<HTMLDivElement> = {
    onMouseDownCapture(event) {
      if ((event.button === 2 || (mac && event.ctrlKey && event.button === 0)) && viewRef.current?.scrollDOM.contains(event.target as Node)) {
        event.preventDefault(); // Don't let the WebView collapse the selection before contextmenu.
        event.stopPropagation();
      }
    },
    onContextMenu(event) {
      if (!viewRef.current?.scrollDOM.contains(event.target as Node)) return;
      event.preventDefault();
      open(event.button === 2 || (mac && event.ctrlKey) ? { x: event.clientX, y: event.clientY } : undefined);
    },
    onKeyDownCapture(event) {
      if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && viewRef.current?.contentDOM.contains(event.target as Node)) {
        event.preventDefault();
        event.stopPropagation();
        open();
      }
    },
  };
  return { handlers, menu: target && target.buffer === buffer && <Menu target={target} definition={definition} close={close} /> };
}
