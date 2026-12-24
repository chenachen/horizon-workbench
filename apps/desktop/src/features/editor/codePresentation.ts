import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
import { indentUnit } from '@codemirror/language';
import type { EditorPreferences } from '../../../../../packages/editor/src/types';
import { editorSearch } from './editorSearch';

export function editorPreferencesFrom(effective: Record<string, unknown>): EditorPreferences {
  return {
    autoSave: effective['editor.autoSave'] as EditorPreferences['autoSave'] ?? 'off',
    autoSaveDelay: Number(effective['editor.autoSaveDelay'] ?? 1000),
    wordWrap: effective['editor.wordWrap'] as EditorPreferences['wordWrap'] ?? 'off',
    tabSize: Number(effective['editor.tabSize'] ?? 2),
    insertSpaces: effective['editor.insertSpaces'] !== false,
    lineNumbers: effective['editor.lineNumbers'] !== false,
    fontFamily: String(effective['editor.fontFamily'] ?? 'Menlo'),
  };
}

const searchLabels = EditorState.phrases.of({
  close: '关闭',
  'Go to line': '跳转到行', go: '跳转', 'current match': '当前匹配', 'on line': '所在行',
  'replaced match on line $': '已替换第 $ 行的匹配项', 'replaced $ matches': '已替换 $ 处匹配项',
});

export const theme = [searchLabels, editorSearch, EditorView.theme({
  '&': { height: '100%', color: 'var(--h-ink)', backgroundColor: 'var(--h-surface)', fontSize: 'var(--code-font-size, var(--h-font, 14px))' },
  '.cm-scroller': { overflow: 'auto', lineHeight: '1.8' },
  '.cm-content': { padding: '12px 0', caretColor: 'var(--h-accent)' },
  '.cm-gutters': { color: 'var(--h-muted)', backgroundColor: 'var(--h-surface)', border: 'none', paddingRight: '6px', fontSize: '10px' },
  '.cm-lineNumbers .cm-gutterElement': { paddingLeft: '18px', minWidth: '32px' },
  // drawSelection paints behind the text, so line backgrounds must let it show through.
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--h-accent) 10%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--h-low)' },
  '&.cm-focused .cm-selectionBackground,.cm-selectionBackground': { backgroundColor: 'var(--h-tonal) !important' },
  '.cm-cursor': { borderLeftColor: 'var(--h-accent)' },
  '.cm-panels': { backgroundColor: 'var(--h-low)', color: 'var(--h-ink)', borderColor: 'var(--h-line)' },
  '.cm-textfield': { backgroundColor: 'var(--h-surface)', color: 'var(--h-ink)', border: '1px solid var(--h-line)', borderRadius: '4px' },
  '.cm-button': { color: 'var(--h-ink)', background: 'var(--h-high)', border: '1px solid var(--h-line)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--h-high)', borderColor: 'var(--h-line)', color: 'var(--h-muted)' },
})];
export function preferenceExtensions(prefs: EditorPreferences, formatNumber?: (line: number) => string): Extension[] {
  const tabSize = Math.max(1, Math.min(8, prefs.tabSize ?? 2));
  const font = prefs.fontFamily && !['system', 'Menlo'].includes(prefs.fontFamily)
    ? `"${prefs.fontFamily.replace(/["\\]/g, '')}", SFMono-Regular, Menlo, Consolas, monospace`
    : 'SFMono-Regular, Menlo, Consolas, monospace';
  return [
    prefs.lineNumbers !== false ? lineNumbers({ formatNumber }) : [],
    prefs.wordWrap === 'on' ? EditorView.lineWrapping : [],
    EditorState.tabSize.of(tabSize),
    indentUnit.of(prefs.insertSpaces === false ? '\t' : ' '.repeat(tabSize)),
    EditorView.theme({ '.cm-scroller': { fontFamily: font } }),
  ];
}

export function editabilityExtensions(readOnly: boolean): Extension[] {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
    readOnly ? EditorView.contentAttributes.of({ tabindex: '0' }) : []];
}
