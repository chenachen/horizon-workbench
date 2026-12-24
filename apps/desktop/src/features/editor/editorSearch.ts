import { StateEffect } from '@codemirror/state';
import { type EditorView, keymap, type Panel, runScopeHandlers } from '@codemirror/view';
import {
  closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel, replaceAll, replaceNext,
  search, searchPanelOpen, SearchQuery, selectMatches, setSearchQuery,
} from '@codemirror/search';
import {
  ArrowDown, ArrowUp, CaseSensitive, ChevronRight, createElement, type IconNode, ListChecks,
  Regex, Replace, ReplaceAll, WholeWord, X,
} from 'lucide';
import './editorSearch.css';

const showReplace = StateEffect.define<null>();

export const editorSearch = [
  search({ createPanel: createFindPanel }),
  keymap.of([{
    key: 'Ctrl-h', mac: 'Mod-Alt-f', scope: 'editor search-panel',
    run(view) {
      if (view.state.readOnly) return false;
      if (!searchPanelOpen(view.state)) openSearchPanel(view);
      view.dispatch({ effects: showReplace.of(null) });
      return true;
    },
  }]),
];

function group(className: string, ...children: HTMLElement[]) {
  const div = document.createElement('div');
  div.className = className;
  div.append(...children);
  return div;
}

function field(name: string, label: string) {
  const input = document.createElement('input');
  input.name = name;
  input.placeholder = label;
  input.setAttribute('aria-label', label);
  input.spellcheck = false;
  input.autocomplete = 'off';
  return input;
}

function button(name: string, label: string, icon: IconNode, run: () => void) {
  const el = document.createElement('button');
  el.type = 'button';
  el.name = name;
  el.title = label;
  el.setAttribute('aria-label', label);
  el.append(createElement(icon));
  el.onmousedown = event => event.preventDefault(); // Keep the caret in the active field.
  el.onclick = run;
  return el;
}

function createFindPanel(view: EditorView): Panel {
  let query = getSearchQuery(view.state);
  const find = field('search', '查找');
  find.setAttribute('main-field', 'true');
  const replacement = field('replace', '替换');
  const status = document.createElement('output');
  const previous = button('prev', '上一个', ArrowUp, () => findPrevious(view));
  const next = button('next', '下一个', ArrowDown, () => findNext(view));
  const select = button('select', '全选匹配项', ListChecks, () => {
    if (selectMatches(view)) view.focus();
  });
  const close = button('close', '关闭', X, () => closeSearchPanel(view));
  const replaceOne = button('replace', '替换', Replace, () => replaceNext(view));
  const replaceEvery = button('replaceAll', '全部替换', ReplaceAll, () => replaceAll(view));
  const toggle = button('toggle', '展开替换', ChevronRight, () => expand(replacement.hidden));
  const options = [
    ['caseSensitive', '区分大小写', CaseSensitive],
    ['wholeWord', '全词匹配', WholeWord],
    ['regexp', '使用正则表达式', Regex],
  ] as const;
  const switches = options.map(([key, label, icon]) =>
    button(key, label, icon, () => commit({ [key]: !query[key] })));
  const replaceActions = group('cm-find-actions', replaceOne, replaceEvery);
  const body = group('cm-find-body',
    group('cm-find-field', find, ...switches),
    group('cm-find-actions', status, previous, next, select, close),
    replacement, replaceActions,
  );
  const dom = group('cm-search', toggle, body);

  function expand(open: boolean) {
    toggle.hidden = view.state.readOnly;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = open ? '收起替换' : '展开替换';
    toggle.setAttribute('aria-label', toggle.title);
    replacement.hidden = replaceActions.hidden = !open;
    if (open) replacement.select();
    else if (dom.isConnected) find.focus();
  }

  function commit(change: Partial<SearchQuery>) {
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ ...query, ...change })) });
  }
  find.oninput = () => commit({ search: find.value });
  replacement.oninput = () => commit({ replace: replacement.value });
  dom.onkeydown = event => {
    if (event.isComposing) return;
    if (runScopeHandlers(view, event, 'search-panel')) event.preventDefault();
    else if (event.key === 'Enter' && (event.target === find || event.target === replacement)) {
      event.preventDefault();
      if (!query.valid) return;
      if (event.target === replacement) replaceNext(view);
      else (event.shiftKey ? findPrevious : findNext)(view);
    }
  };

  function syncFields() {
    if (find.value !== query.search) find.value = query.search;
    if (replacement.value !== query.replace) replacement.value = query.replace;
    switches.forEach((el, index) => el.setAttribute('aria-pressed', String(query[options[index][0]])));
    find.setAttribute('aria-invalid', String(!!query.search && !query.valid));
  }

  // CodeMirror's selectMatches supports up to 1000 ranges. Reuse their positions
  // when navigating so moving the selection doesn't scan the document again.
  const matches: { from: number; to: number }[] = [];
  const limit = 1000;
  let timer: number | undefined;
  function matchLabel() {
    if (!query.search) return '';
    if (!query.valid) return '正则无效';
    if (!matches.length) return '无结果';
    if (matches.length > limit) return `${limit}+`;
    const { from, to } = view.state.selection.main;
    const index = matches.findIndex(m => m.from === from && m.to === to);
    return index < 0 ? `共 ${matches.length} 项` : `${index + 1} / ${matches.length}`;
  }
  function showCount(pending = false) {
    status.textContent = pending ? '' : matchLabel();
    const disabled = !pending && !matches.length;
    for (const el of [previous, next, replaceOne, replaceEvery]) el.disabled = disabled;
    select.disabled = disabled || matches.length > limit;
    select.title = matches.length > limit ? `最多可全选 ${limit} 项` : '全选匹配项';
  }
  function countMatches() {
    clearTimeout(timer);
    matches.length = 0;
    showCount(query.valid);
    if (!query.valid) return;
    timer = window.setTimeout(() => {
      const cursor = query.getCursor(view.state);
      while (matches.length <= limit) {
        const result = cursor.next();
        if (result.done) break;
        const { from, to } = result.value;
        matches.push({ from, to });
      }
      showCount();
    }, 80);
  }
  expand(false);
  syncFields();
  countMatches();
  return {
    dom, top: true,
    mount() { find.select(); },
    update(update) {
      const before = query;
      query = getSearchQuery(update.state);
      if (query !== before) syncFields();
      if (update.state.readOnly !== update.startState.readOnly) expand(false);
      if (update.transactions.some(tr => tr.effects.some(effect => effect.is(showReplace)))) expand(true);
      if (update.docChanged || before.search !== query.search || options.some(([key]) => before[key] !== query[key])) {
        countMatches();
      } else if (update.selectionSet && matches.length) status.textContent = matchLabel();
    },
    destroy() { clearTimeout(timer); },
  };
}
