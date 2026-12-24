import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyFileNavigation(open) {
  await verifyPreviewNavigation(open);
  await verifyDirectorySearch(open);
  const page = await open(true, false, undefined, { editorTabs: ['index.ts'], dark: true, vue: true });
  try {
    await page.evaluate(() => {
      const files = window.extraFiles = {};
      const item = (fileId, displayPath, kind = 'file') => {
        const file = files[fileId] = { projectId: 'p0', fileId, displayPath };
        return { entryId: 'entry-' + fileId, name: displayPath.split(/[\\/]/).pop(), kind, file };
      };
      const dirs = {
        root: [item('other', 'other', 'directory'), item('src', 'src', 'directory'), item('f', 'index.ts')],
        'entry-src': [item('js', 'src\\js', 'directory'), item('child', 'src\\child', 'directory'), item('sibling', 'src\\App.vue'), item('hidden', 'src\\.git')],
        'entry-js': [...Array.from({ length: 270 }, (_, i) => item('a' + i, 'src\\js\\a' + i + '.js')),
          item('deep', 'src\\js\\session-cleanup.js'), item('next', 'src\\js\\utils.js')],
        'entry-child': [item('nested', 'src\\child\\hello.vue')],
        'entry-other': [item('slow', 'other/main.ts')],
      };
      window.listDirectory = async ({ directoryId, limit, cursor }) => {
        if (directoryId === 'entry-other' && window.holdOther) await new Promise(resolve => { window.releaseOther = resolve; });
        const entries = dirs[directoryId ?? 'root'];
        const start = Number(cursor ?? 0), end = start + limit;
        return { entries: entries.slice(start, end), nextCursor: end < entries.length ? String(end) : null };
      };
    });
    const sidebar = page.locator('.file-tree-scroll');
    const selected = name => sidebar.locator('[aria-selected=true]').filter({ hasText: name });
    const crumb = name => page.locator('.editor-breadcrumb').getByRole('button', { name, exact: true });
    const picker = page.locator('.breadcrumb-picker');
    const option = name => picker.getByRole('treeitem', { name, exact: true });
    const quick = async fileId => {
      await page.evaluate(id => { window.quickResults = [{ file: window.extraFiles[id], score: 1 }]; }, fileId);
      await page.keyboard.press('Control+p');
      await page.locator('.quick-open-results [role=option]').first().waitFor();
      await page.keyboard.press('Enter');
      await page.locator('.quick-open').waitFor({ state: 'hidden' });
    };
    const reads = () => page.evaluate(() => window.calls.filter(c => c.method === 'directory_list').map(c => c.params.directoryId));
    await page.getByRole('button', { name: '刷新文件树' }).click();
    await sidebar.getByText('src', { exact: true }).waitFor();
    await sidebar.locator('.folder-kind-source[data-open=false]').waitFor();
    await crumb('index.ts').locator('.file-kind-typescript').waitFor();
    const before = await reads();
    await quick('deep');
    const filename = 'session-cleanup.js';
    await selected(filename).waitFor();
    await crumb('src').locator('.folder-kind-source[data-open=false]').waitFor();
    await crumb('js').locator('.folder-kind-scripts').waitFor();
    await crumb(filename).locator('.file-kind-javascript').waitFor();
    assert.deepEqual((await reads()).slice(before.length), ['entry-src', 'entry-js', 'entry-js']);
    assert.ok(await selected(filename).evaluate(el => {
      const box = el.getBoundingClientRect(), list = el.closest('[role=tree]').getBoundingClientRect();
      return box.top >= list.top && box.bottom <= list.bottom;
    }), 'the selected row is inside the viewport, not just overscan');
    await page.locator('.cm-content:focus').waitFor();
    const top = await sidebar.evaluate(el => el.scrollTop);
    const cached = await reads();
    await crumb(filename).click();
    await option(filename).waitFor();
    await option(filename).locator('.file-kind-javascript').waitFor();
    assert.equal(await option(filename).getAttribute('aria-current'), 'page');
    assert.equal(await option(filename).getAttribute('aria-selected'), 'true');
    assert.ok(await picker.getByRole('treeitem').count() < 30);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await selected('utils.js').waitFor();
    assert.equal(await sidebar.evaluate(el => el.scrollTop), top);
    assert.deepEqual(await reads(), cached, 'same folder navigation uses cached pages');
    await page.locator('.cm-content:focus').waitFor();
    await page.locator('#tab-deep').click();
    await selected(filename).waitFor();
    await page.getByRole('button', { name: '全部折叠' }).click();
    const src = sidebar.getByText('src', { exact: true });
    await src.waitFor();
    await crumb('src').click();
    await option('child').waitFor();
    await crumb('src').locator('.folder-kind-source[data-open=true]').waitFor();
    await option('App.vue').locator('.file-kind-vue').waitFor();
    await option('child').locator('.folder-kind-default[data-open=false]').waitFor();
    assert.equal(await option('.git').count(), 0);
    assert.equal(await option('js').getAttribute('aria-selected'), 'true');
    await option('child').click();
    await option('hello.vue').waitFor();
    await option('child').locator('.folder-kind-default[data-open=true]').waitFor();
    assert.equal(await src.locator('..').getAttribute('aria-expanded'), 'false', 'browsing the popup leaves sidebar collapsed');
    if (process.env.HORIZON_TAB_SCREENSHOTS) await page.screenshot({ path: join(process.env.HORIZON_TAB_SCREENSHOTS, 'breadcrumb-tree.png') });
    await page.keyboard.press('ArrowLeft');
    await option('hello.vue').waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    assert.ok(await crumb('src').evaluate(el => document.activeElement === el));
    await quick('deep');
    await selected(filename).waitFor();
    await crumb('src').click();
    await option('child').click();
    await option('hello.vue').click();
    await selected('hello.vue').waitFor();
    await crumb('hello.vue').locator('.file-kind-vue').waitFor();
    await page.getByRole('button', { name: '全部折叠' }).click();
    await page.evaluate(() => { window.holdOther = true; });
    await quick('slow');
    await page.waitForFunction(() => !!window.releaseOther);
    await page.locator('#tab-deep').click();
    await selected(filename).waitFor();
    await page.evaluate(() => { window.holdOther = false; window.releaseOther(); });
    await sidebar.evaluate(el => { el.scrollTop = 0; });
    const other = sidebar.locator('[title="other"]');
    await other.waitFor();
    await other.locator('[aria-label="加载中"]').waitFor({ state: 'detached' });
    assert.equal(await other.getAttribute('aria-expanded'), 'false', 'late response cannot re-expand previous path');
    await page.locator('.sidebar-tabs [aria-label="搜索"]').click();
    await quick('slow');
    await crumb('main.ts').waitFor();
    await page.locator('.project-search').waitFor();
    await crumb('other').click();
    await option('main.ts').waitFor();
    await page.locator('.cm-content').first().click();
    await picker.waitFor({ state: 'detached' });
    await page.locator('.sidebar-tabs').getByText('文件', { exact: true }).click();
    await selected('main.ts').waitFor();
    await page.evaluate(() => {
      const list = window.listDirectory;
      let fail = true;
      window.listDirectory = async params => {
        if (fail && params.directoryId === 'entry-child') {
          fail = false;
          throw new Error('读取目录失败');
        }
        return list(params);
      };
    });
    await page.locator('#tab-nested').click();
    await sidebar.getByRole('button', { name: '重试' }).click();
    await selected('hello.vue').waitFor();
    await page.setViewportSize({ width: 560, height: 320 });
    await page.locator('#tab-deep').click();
    await page.locator('.editor-file-toolbar').evaluate(node => { node.style.width = '265px'; });
    await crumb(filename).click();
    await option(filename).waitFor();
    const box = await picker.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 560 && box.y + box.height <= 320);
    const popupScroll = await picker.evaluate(node => node.scrollTop);
    await picker.hover();
    await page.mouse.wheel(0, -350);
    await page.waitForFunction(previous => document.querySelector('.breadcrumb-picker')?.scrollTop < previous, popupScroll);
    await page.keyboard.press('Home');
    await option('a0.js').waitFor();
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'detached' });
    console.log('File navigation passed: quick open, cached and paged paths, focus, independent breadcrumbs, sidebar restoration and stale requests.');
  } finally {
    await page.close();
  }
}

async function verifyPreviewNavigation(open) {
  const page = await open(true, false, undefined, { editorTabs: ['var.js', 'SampleCard.vue', 'other.ts'] });
  try {
    await page.evaluate(() => {
      const files = window.extraFiles = {};
      function item(fileId, displayPath, kind = 'file') {
        const file = files[fileId] = { projectId: 'p0', fileId, displayPath };
        return { entryId: fileId, file, kind, name: displayPath.split('/').at(-1) };
      }
      const entries = [item('folder', 'docs', 'directory'), item('first', 'README.md'), item('next', 'vite.config.ts'),
        ...Array.from({ length: 95 }, (_, i) => item('row' + i, i + '.ts')),
        item('f', 'var.js'), item('f1', 'SampleCard.vue'), item('f2', 'other.ts')];
      window.listDirectory = async ({ directoryId }) => ({
        entries: directoryId ? [item('child', 'docs/child.txt')] : entries, nextCursor: null,
      });
    });
    const tree = page.locator('.file-tree-scroll');
    const row = path => tree.locator('.file-tree-row[title="' + path + '"]');
    const active = id => page.locator('#tab-' + id + '[aria-selected=true]').waitFor();
    const pause = id => page.evaluate(id => {
      window.pauseDocument = { id, ready: new Promise(resolve => { window.resumeDocument = resolve; }) };
    }, id);
    const release = async id => {
      await page.evaluate(() => window.resumeDocument());
      await active(id);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    };
    await page.getByRole('button', { name: '刷新文件树' }).click();
    await row('README.md').click();
    await active('first');
    await row('vite.config.ts').click();
    await active('next');
    assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === 'document_open').map(c => c.params.fileId)),
      ['f', 'first', 'next'], 'replacing the preview never loads the adjacent restored tab');
    assert.equal(await page.locator('#tab-first').count(), 0);
    assert.equal(await tree.evaluate(el => el.scrollTop), 0);

    // A document can finish opening between pointerdown and click. Do not move the row under the pointer.
    await pause('f1');
    await page.locator('#tab-f1').click();
    await row('docs').hover();
    await page.mouse.down();
    await release('f1');
    await page.mouse.up();
    await row('docs/child.txt').waitFor();
    assert.equal(await tree.evaluate(el => el.scrollTop), 0);

    await pause('f2');
    await page.locator('#tab-f2').click();
    await row('docs').click();
    await release('f2');
    assert.equal(await row('docs').getAttribute('aria-expanded'), 'false');
    assert.equal(await tree.evaluate(el => el.scrollTop), 0);
    await page.locator('#tab-f2').click();
    await tree.locator('.file-tree-row.selected[title="other.ts"]').waitFor();
    assert.ok(await tree.evaluate(el => el.scrollTop > 0), 'a new explicit activation still reveals the same file');

    await pause('row92');
    await row('92.ts').click();
    await tree.evaluate(el => { el.scrollTop = 0; });
    await row('docs').waitFor();
    await release('row92');
    assert.equal(await tree.evaluate(el => el.scrollTop), 0, 'manual scrolling supersedes a pending reveal');
  } finally {
    await page.close();
  }
}

async function verifyDirectorySearch(open) {
  const page = await open(true, false);
  try {
    const path = '组件 [a,b]';
    await page.evaluate(path => {
      const folder = { entryId: 'selected', name: path, kind: 'directory', file: { projectId: 'p0', fileId: 'selected', displayPath: path } };
      const other = { entryId: 'other', name: 'other', kind: 'directory', file: { projectId: 'p0', fileId: 'other', displayPath: 'other' } };
      const file = { entryId: 'child', name: 'test.ts', kind: 'file', file: { projectId: 'p0', fileId: 'child', displayPath: path + '/test.ts' } };
      window.listDirectory = async ({ directoryId }) => ({ entries: directoryId ? [file] : [folder, other], nextCursor: null });
      Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { window.copied = text; } } });
    }, path);
    await page.getByRole('button', { name: '刷新文件树' }).click();
    const folder = page.locator('.file-tree-row').filter({ hasText: path });
    const menu = name => page.getByRole('menuitem', { name, exact: true });
    const query = page.getByLabel('搜索文本');
    const scope = page.locator('.search-directory');
    const searches = () => page.evaluate(() => window.calls.filter(c => c.method === 'search_start').map(c => c.params));
    await folder.click({ button: 'right' });
    await menu('复制绝对路径').click();
    assert.equal(await page.evaluate(() => window.copied), '/demo/0/' + path);
    await folder.hover();
    await folder.locator('.tree-more').click();
    await menu('在此目录中搜索').click();
    await scope.getByText(path, { exact: true }).waitFor();
    assert.ok(await query.evaluate(el => document.activeElement === el));
    assert.equal((await searches()).length, 0);
    await query.fill('needle');
    await page.waitForFunction(() => !!window.emitSearch);
    const first = (await searches()).at(-1);
    assert.equal(first.directoryId, 'selected');
    assert.deepEqual(first.includeGlobs, []);
    await page.evaluate(() => {
      window.previousSearch = window.emitSearch;
      window.previousSearch({ type: 'data', kind: 'search.matches', data: { items: [{
        file: { projectId: 'p0', fileId: 'child', displayPath: 'test.ts' },
        line: 0, lineText: 'needle', ranges: [{ unit: 'utf16', from: 0, to: 6 }],
      }] } });
    });
    await page.locator('.search-match').waitFor();
    await page.getByRole('button', { name: '清除目录限制' }).click();
    await page.waitForFunction(() => window.previousSearch !== window.emitSearch);
    assert.equal((await searches()).at(-1).directoryId, undefined);
    assert.equal(await query.inputValue(), 'needle');
    assert.equal(await scope.count(), 0);
    assert.equal(await page.locator('.search-match').count(), 0);
    await page.evaluate(() => {
      window.previousSearch({ type: 'terminal', state: 'cancelled' });
      window.emitSearch({ type: 'terminal', state: 'succeeded', result: { truncated: false } });
    });
    await page.locator('.search-empty-state').waitFor();
    await page.locator('.sidebar-tabs').getByText('文件', { exact: true }).click();
    await folder.click();
    await page.locator('.file-tree-row').filter({ hasText: 'test.ts' }).click({ button: 'right' });
    await menu('搜索所在目录').click();
    await scope.getByText(path, { exact: true }).waitFor();
    assert.deepEqual(await query.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, 6]);
    assert.deepEqual((await searches()).map(p => [p.query, p.directoryId]), [
      ['needle', 'selected'], ['needle', undefined], ['needle', 'selected'],
    ]);
    await page.evaluate(() => window.emitSearch({ type: 'terminal', state: 'succeeded', result: { truncated: false } }));
    await page.getByRole('button', { name: '清除范围限制' }).waitFor();
    await page.locator('.search-form summary').click();
    await page.getByLabel('包含路径').fill('*.ts');
    await page.locator('.sidebar-tabs').getByText('文件', { exact: true }).click();
    await page.locator('.file-tree-row').filter({ hasText: 'other' }).click({ button: 'right' });
    await menu('在此目录中搜索').click();
    await scope.getByText('other', { exact: true }).waitFor();
    const updated = (await searches()).at(-1);
    assert.equal(updated.directoryId, 'other');
    assert.deepEqual(updated.includeGlobs, ['*.ts']);
    assert.equal(await page.locator('.search-empty-state').count(), 0);
    await page.keyboard.press('Control+Shift+f');
    await scope.waitFor({ state: 'detached' });
    assert.equal((await searches()).at(-1).directoryId, undefined);
    assert.deepEqual((await searches()).at(-1).includeGlobs, ['*.ts']);
    assert.equal(await query.inputValue(), 'needle');
    console.log('Explorer directory search passed: scope, focus, repeated query and project search.');
  } finally {
    await page.close();
  }
}
