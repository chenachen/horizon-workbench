import assert from 'node:assert/strict';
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
    export const useEditor = () => ({ projects: new Map([['project', { activeFileId: window.tree.active }]]) });
    export const editorStore = { getBuffer: () => window.tree.buffer, setExpanded() {} };
  `,
};
const bundle = await build({
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'file-tree-host', setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ importer, path }) => {
      if (/[\\/]FileExplorer\.tsx$/.test(importer) && Object.hasOwn(fixtures, path)) return { path, namespace: 'fixture' };
    });
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: fixtures[path] }));
  } }],
  stdin: { resolveDir: fileURLToPath(new URL('../../../', import.meta.url)), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import { FileExplorer } from './apps/desktop/src/features/editor/FileExplorer';
    const root = createRoot(document.querySelector('main'));
    const entry = (name, prefix = '', kind = 'file') => ({
      entryId: name, name, kind, file: { projectId: 'project', fileId: name, displayPath: prefix + name }
    });
    const h = window.tree = {
      entry, calls: [], version: 1,
      dirs: {
        root: [entry('src', '', 'directory'), ...Array.from({ length: 399 }, (_, i) => entry('item' + (i + 100) + '.txt'))],
        src: [entry('name.txt', 'src/'), entry('Card.vue', 'src/')],
      },
      mount(epoch) {
        flushSync(() => root.render(<FileExplorer projectId="project" projectEpoch={epoch} onOpenFile={id => { h.active = id; }} />));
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
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<style>:root{--h-row:34px}.file-tree-scroll{height:270px;overflow:auto}.file-tree-row{left:0;right:0}</style><main></main>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const row = path => page.locator('[role="treeitem"][title="' + path + '"]');
  const tree = page.getByRole('tree');
  const calls = () => page.evaluate(() => window.tree.calls.splice(0));
  const more = page.locator('.tree-more-page');
  await more.waitFor();
  await page.evaluate(() => { window.tree.stale = true; });
  await more.click();
  await more.waitFor({ state: 'detached' });
  assert.deepEqual((await calls()).map(c => c.params.limit), [200, 200, 400], 'recover from an expired cursor without losing the requested page');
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
  assert.equal(await tree.evaluate(el => el.scrollTop), top + 34, 'preserve viewport when a row is inserted above it');
  assert.deepEqual((await calls()).map(c => c.params.limit), [400, 200], 'coalesce directory changes, keeping a selection pushed onto another page');
  await tree.evaluate(el => { el.scrollTop = 0; });
  await row('src').click();
  const name = row('src/name.txt');
  await name.waitFor();
  await row('src/Card.vue').locator('svg.file-kind-vue').waitFor();
  assert.equal(await name.locator('.file-kind-default').count(), 1);
  await calls();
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
  await name.press('F2');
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
