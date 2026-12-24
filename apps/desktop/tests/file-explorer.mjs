import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Use the real virtualized component, with an in-memory directory service.
const fixtures = {
  '../../bridge': `
    export const call = (...args) => window.tree.request(...args);
    export const subscribe = async (_, listener) => {
      window.tree.notify = listener;
      return { close: async () => { if (window.tree.notify === listener) window.tree.notify = null; } };
    };
  `,
  '../../components/Modal': 'export const Loading = () => null;',
  './OutlinePanel': 'export const OutlinePanel = () => null;',
  './store': `
    export const editorStore = {
      getSnapshot: () => ({ projects: new Map([['project', { activeFileId: window.tree.active }]]) }),
      subscribe(listener) { window.tree.notifyEditor = listener; return () => { window.tree.notifyEditor = null; }; },
      getBuffer: () => window.tree.buffer, setExpanded() {}, collapseFolders() { window.tree.collapsed++; },
    };
  `,
};
const bundle = await build({
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'file-tree-host', setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ importer, path }) => {
      if (/[\\/](?:FileExplorer\.tsx|directoryNavigation\.ts)$/.test(importer) && Object.hasOwn(fixtures, path)) return { path, namespace: 'fixture' };
    });
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: fixtures[path] }));
  } }],
  stdin: { resolveDir: fileURLToPath(new URL('../../../', import.meta.url)), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import { FileExplorer } from './apps/desktop/src/features/editor/FileExplorer';
    const root = createRoot(document.querySelector('main'));
    const entry = (name, prefix = '', kind = 'file') => ({
      entryId: name, name, kind, file: { projectId: 'project', fileId: name, get displayPath() { h.pathReads++; return prefix + name; } }
    });
    const h = window.tree = {
      entry, calls: [], collapsed: 0, version: 1, pathReads: 0,
      dirs: {
        root: [entry('src', '', 'directory'), ...Array.from({ length: 399 }, (_, i) => entry('item' + (i + 100) + '.txt'))],
        src: [entry('name.txt', 'src/'), entry('Card.vue', 'src/'), entry('.env', 'src/'), entry('.github', 'src/', 'directory'),
          entry('.gitignore', 'src/'), entry('.git', 'src/', 'directory'), entry('Thumbs.db', 'src/')],
        '.github': [entry('workflow.yml', 'src/.github/')],
      },
      mount(epoch, showHidden = 'auto', rootDisplayPath) {
        flushSync(() => root.render(<FileExplorer projectId="project" projectEpoch={epoch} rootDisplayPath={rootDisplayPath} showHidden={showHidden} onOpenFile={id => { h.active = id; }} />));
      },
      change(fileChange) { h.notify({ scope: { projectId: 'project' }, fileChange }); },
      async request(method, params) {
        h.calls.push({ method, params });
        if (method === 'directory_list') {
          if (params.cursor && h.stale) { h.stale = false; throw { code: 'STALE_CURSOR' }; }
          const items = h.dirs[params.directoryId ?? 'root'];
          const start = Number(params.cursor ?? 0), end = start + params.limit;
          const entries = items.slice(start, end);
          if (h.hold) await new Promise(resolve => { h.resume = resolve; });
          return { entries, nextCursor: end < items.length ? String(end) : null };
        }
        if (method === 'file_stat') return { displayPath: 'src/name.txt', revision: { token: h.version }, confirmationDigest: 'digest-' + h.version };
        if (method === 'file_trash') {
          if (params.expectedRevision.token !== h.version) throw { code: 'FILE_CHANGED' };
          h.dirs.src = h.dirs.src.filter(entry => entry.entryId !== params.entryId);
          return {};
        }
        throw new Error('Unexpected tree request ' + method);
      }
    };
    h.mount(1);
  ` },
});
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<!doctype html><style>:root{--h-row:34px}.file-explorer .file-tree-scroll{height:270px;flex:none;padding:0}</style><main></main>');
  for (const path of ['../src/styles.css', '../src/controls.css', '../src/features/editor/editor.css']) {
    await page.addStyleTag({ content: await readFile(new URL(path, import.meta.url), 'utf8') });
  }
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const row = path => page.locator('[role="treeitem"][title="' + path + '"]');
  const tree = page.getByRole('tree');
  const calls = () => page.evaluate(() => window.tree.calls.splice(0));
  const more = page.locator('.tree-more-page');
  await more.waitFor();
  assert.equal((await row('src').boundingBox()).height, 22, 'tree rows should be compact independently of other lists');
  await tree.evaluate(el => { el.scrollTop = 22 * 80; });
  await row('item179.txt').waitFor();
  const setTreeSize = (font, padding) => page.evaluate(([font, padding]) => {
    document.documentElement.style.setProperty('--ui-font-size', font + 'px');
    document.documentElement.style.setProperty('--h-tree-padding', padding + 'px');
  }, [font, padding]);
  for (const [font, padding, height] of [[11, 0, 18], [20, 0, 25], [20, 12, 49], [13, 2, 22]]) {
    await setTreeSize(font, padding);
    await page.waitForFunction(h => document.querySelector('.file-tree-scroll').scrollTop === h * 80, height);
    const first = await row('item179.txt').boundingBox();
    const next = await row('item180.txt').boundingBox();
    assert.equal(next.y - first.y, height);
    assert.equal(first.height, height);
    assert.deepEqual(await row('item179.txt').evaluate(el => {
      const style = getComputedStyle(el);
      return [style.fontSize, style.paddingTop, style.paddingBottom];
    }), [font + 'px', padding + 'px', padding + 'px']);
  }
  await tree.evaluate(el => { el.scrollTop = 0; });
  await page.evaluate(() => { window.tree.stale = true; });
  await more.click();
  await more.waitFor({ state: 'detached' });
  assert.deepEqual((await calls()).map(c => c.params.limit), [200, 200, 400], 'recover from an expired cursor without losing the requested page');
  // Playwright scrolls to the last row to click "load more". Return to the
  // first virtual window before measuring small scrolls within that window.
  await tree.evaluate(el => { el.scrollTop = 0; });
  await row('src').waitFor();
  const reads = await tree.evaluate(async el => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await frame();
    const h = window.tree;
    h.pathReads = 0;
    for (let i = 1; i <= 6; i++) {
      h.notifyEditor();
      el.scrollTop = 22 * i;
      await frame();
    }
    await frame();
    return h.pathReads;
  });
  assert.equal(reads, 0, 'scrolling within overscan and unrelated editor events do not rebuild visible rows');
  await page.evaluate(() => { window.tree.active = 'item101.txt'; window.tree.notifyEditor(); });
  await page.locator('[title="item101.txt"][aria-selected="true"]').waitFor();
  await tree.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const last = row('item498.txt');
  await last.click();
  const top = await tree.evaluate(el => el.scrollTop);
  await page.evaluate(() => {
    const h = window.tree;
    h.change({ kind: 'content' });
    h.notify({ scope: { projectId: 'other' } });
    h.change({ kind: 'directory', directoryId: 'src' }); // collapsed
  });
  await page.waitForTimeout(125);
  assert.deepEqual(await calls(), [], 'content, inactive projects and collapsed directories should not cause reads');
  await page.evaluate(() => {
    const h = window.tree;
    h.dirs.root.splice(1, 0, h.entry('added.txt'));
    for (let i = 0; i < 5; i++) h.change({ kind: 'directory', directoryId: null });
  });
  await page.locator('[data-index="400"][aria-selected="true"]').waitFor();
  assert.equal(await last.getAttribute('tabindex'), '0');
  assert.equal(await tree.evaluate(el => el.scrollTop), top + 22, 'preserve viewport when a row is inserted above it');
  assert.deepEqual((await calls()).map(c => c.params.limit), [400, 200], 'coalesce directory changes, keeping a selection pushed onto another page');
  await tree.evaluate(el => { el.scrollTop = 0; });
  await row('src').click();
  const name = row('src/name.txt');
  await name.waitFor();
  await row('src').locator('.folder-kind-source[data-open=true]').waitFor();
  await row('src/Card.vue').locator('svg.file-kind-vue').waitFor();
  assert.equal(await name.locator('.file-kind-text').count(), 1);
  await calls();
  const toolbar = page.locator('.file-explorer-toolbar');
  assert.deepEqual(await toolbar.locator('button').evaluateAll(buttons => buttons.map(b => b.title)), ['新建文件', '新建目录', '刷新文件树', '全部折叠']);
  const checkVisibility = async mode => {
    await page.evaluate(value => window.tree.mount(1, value), mode);
    for (const path of ['src/.env', 'src/.gitignore', 'src/.github']) assert.equal(await row(path).count(), Number(mode !== false), path);
    for (const path of ['src/.git', 'src/Thumbs.db']) assert.equal(await row(path).count(), Number(mode === true), path);
  };
  await checkVisibility('auto');
  await checkVisibility(true);
  await checkVisibility(false);
  await checkVisibility('auto');
  assert.deepEqual(await calls(), [], 'file visibility only filters already loaded entries');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) {
      if (window.tree.rejectCopy) throw new Error('剪贴板被占用');
      window.tree.copied = text;
    } } });
  });
  for (const [root, path, command, expected] of [
    ['D:\\项目 A\\', 'src/name.txt', '复制绝对路径', 'D:\\项目 A\\src\\name.txt'],
    ['D:\\', 'src', '复制绝对路径', 'D:\\src'],
    ['\\\\server\\share', 'src/name.txt', '复制绝对路径', '\\\\server\\share\\src\\name.txt'],
    ['/Users/demo', 'src/name.txt', '复制绝对路径', '/Users/demo/src/name.txt'],
    ['/', 'src', '复制绝对路径', '/src'],
    ['/Users/demo', 'src/name.txt', '复制相对路径', 'src/name.txt'],
    ['/Users/demo', 'src/name.txt', '复制名称', 'name.txt'],
  ]) {
    await page.evaluate(value => window.tree.mount(1, 'auto', value), root);
    await row(path).click({ button: 'right' });
    assert.equal(await page.getByRole('menuitem', { name: /搜索/ }).count(), 0, 'search unavailable without a handler');
    await page.getByRole('menuitem', { name: command }).click();
    assert.equal(await page.evaluate(() => window.tree.copied), expected);
    assert.equal(await page.getByRole('menu').count(), 0);
  }
  await page.evaluate(() => { window.tree.rejectCopy = true; });
  await name.press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制绝对路径' }).press('Enter');
  await page.getByRole('alert').filter({ hasText: '复制失败：剪贴板被占用' }).waitFor();
  await page.getByRole('button', { name: '关闭提示' }).click();
  assert.deepEqual(await calls(), [], 'copy actions do not open or read files');
  await row('src/.github').click();
  const workflow = row('src/.github/workflow.yml');
  await workflow.waitFor();
  await calls();
  const collapse = toolbar.getByRole('button', { name: '全部折叠' });
  await collapse.click();
  await name.waitFor({ state: 'detached' });
  await collapse.press('Space');
  assert.equal(await page.evaluate(() => window.tree.collapsed), 1, 'collapse once per project, skip an already collapsed tree');
  assert.deepEqual(await calls(), [], 'collapse does not reread directories');
  await row('src').click();
  await name.waitFor();
  assert.equal(await row('src/.github').getAttribute('aria-expanded'), 'false');
  assert.equal(await workflow.count(), 0);
  assert.deepEqual((await calls()).map(c => c.params.directoryId), ['src']);
  await page.evaluate(() => {
    const h = window.tree;
    h.hold = true;
    h.change({ kind: 'directory', directoryId: 'src' });
  });
  await page.waitForFunction(() => !!window.tree.resume);
  await page.evaluate(() => {
    const h = window.tree;
    h.dirs.src.push(h.entry('second.txt', 'src/'));
    h.change({ kind: 'directory', directoryId: 'src' });
    h.hold = false;
    h.resume();
  });
  await row('src/second.txt').waitFor();
  assert.deepEqual((await calls()).map(c => c.params.directoryId), ['src', 'src'], 'reconcile edits made during an in-flight read without querying the root');
  await page.evaluate(() => {
    window.tree.escapes = 0;
    window.addEventListener('keydown', e => { if (e.key === 'Escape') window.tree.escapes++; });
  });
  for (const action of ['新建文件', '新建目录']) {
    await page.getByRole('button', { name: action }).click();
    await page.getByRole('textbox').press('Escape');
    await page.getByRole('textbox').waitFor({ state: 'detached' });
  }
  await setTreeSize(20, 0);
  await page.waitForFunction(() => document.querySelector('[data-index="1"]').offsetTop === 25);
  await name.press('F2');
  const rename = name.getByRole('textbox');
  assert.equal(await rename.evaluate(el => getComputedStyle(el).fontSize), '20px');
  const bounds = await name.boundingBox();
  assert.equal(bounds.height, 25);
  for (const control of [rename, name.locator('.tree-more')]) {
    const box = await control.boundingBox();
    assert.ok(box.y >= bounds.y && box.y + box.height <= bounds.y + bounds.height);
  }
  await setTreeSize(13, 2);
  await page.getByRole('textbox').press('Escape');
  await page.getByRole('textbox').waitFor({ state: 'detached' });
  const dialog = page.getByRole('alertdialog');
  const confirm = dialog.getByRole('button', { name: /废纸篓|回收站/ });
  const prompt = async () => {
    await name.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /废纸篓|回收站/ }).click();
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /src\/name\.txt/);
  };
  await prompt();
  assert.deepEqual((await calls()).map(c => c.method), ['file_stat']);
  await page.evaluate(() => { window.tree.version++; });
  await confirm.click();
  await page.getByRole('alert').waitFor();
  assert.match(await page.getByRole('alert').innerText(), /文件已变化/);
  assert.deepEqual(await calls(), [{ method: 'file_trash', params: { entryId: 'name.txt', expectedRevision: { token: 1 }, confirmationDigest: 'digest-1' } }]);
  await prompt();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.tree.escapes), 0, 'Escape should cancel only the local edit or confirmation');
  assert.deepEqual((await calls()).map(c => c.method), ['file_stat'], 'Escape cancels without removing the file');
  await prompt();
  await page.evaluate(() => { window.tree.buffer = { dirty: true }; });
  await confirm.click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual((await calls()).map(c => c.method), ['file_stat'], 'block removal if the buffer became dirty while confirming');
  await page.evaluate(() => { window.tree.buffer = undefined; });
  await prompt();
  await confirm.click();
  await name.waitFor({ state: 'detached' });
  assert.deepEqual((await calls()).map(c => c.method), ['file_stat', 'file_trash', 'directory_list']);
  await page.evaluate(() => {
    const h = window.tree;
    h.dirs.root.shift();
    h.change(); // older host or watcher rescan
  });
  await row('src').waitFor({ state: 'detached' });
  assert.deepEqual((await calls()).map(c => c.params.directoryId), [null, 'src']);
  await page.evaluate(() => window.tree.mount(2));
  await row('added.txt').waitFor();
  assert.deepEqual((await calls()).map(c => c.params.directoryId), [null], 'forget the removed directory when restoring the tree');
  assert.deepEqual(errors, []);
  console.log('File explorer pagination, scoped refresh, scroll anchoring and trash confirmation passed');
} finally {
  await browser.close();
}
