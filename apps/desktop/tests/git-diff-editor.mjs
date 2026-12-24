import assert from 'node:assert/strict';

// Line 5 is unchanged text, but only the old revision has an open block comment.
export async function verifyDiffEditor(open) {
  const path = 'packages/demo/typings/auto-imports.d.ts';
  const common = "  const item: typeof import('demo')['item']";
  const lines = ['/* eslint-disable */', 'export {}', 'declare global {', '  //', common, '  //', '}',
    ...Array.from({ length: 90 }, (_, i) => '// line ' + i)];
  const patch = makePatch(lines, new Map([[3, '  /*'], [5, '  */']]));
  const page = await openFile(open, path, lines, patch);
  await page.evaluate(displayPath => {
    window.gitChanges = [
      { file: { projectId: 'p0', fileId: 'f', displayPath }, kind: 'ordinary', index: 'M', worktree: 'M' },
      { file: { projectId: 'p0', fileId: 'other', displayPath: 'other/auto-imports.d.ts' }, kind: 'ordinary', index: '.', worktree: 'M' },
    ];
  }, path);

  const editor = page.locator('.editor-content-host');
  const diff = page.locator('.git-diff-surface');
  const reviews = page.locator('.document-tab[data-review]');
  const pane = side => diff.locator('[data-side=' + side + ']');
  const presentation = async root => {
    const line = root.locator('.cm-line').filter({ hasText: common });
    await line.locator('[class*="cm-tm-fg-"]').first().waitFor();
    return line.evaluate(el => {
      const s = getComputedStyle(el);
      return {
        font: s.fontFamily, size: s.fontSize, height: s.lineHeight, tabSize: s.tabSize,
        tokens: [...el.querySelectorAll('span')].map(span => {
          const t = getComputedStyle(span);
          return [span.textContent, t.color, t.fontStyle, t.fontSize, t.padding, t.userSelect];
        }),
      };
    });
  };
  const normal = await presentation(editor);
  assert.ok(normal.tokens.length > 5);
  assert.equal(normal.tabSize, '2');
  await editor.locator('.cm-line').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' // draft');
  await page.waitForFunction(() => window.calls.some(c => c.method === 'document_mark_dirty'));
  await page.locator('.sidebar-tabs').getByText('Git').click();
  const disk = page.locator('.git-file-group').last();
  const openDisk = disk.locator('.git-file-name[title="' + path + '"]');
  const staged = page.locator('.git-file-group').first().locator('.git-file-name');
  await openDisk.click();
  await diff.locator('.git-diff-documents.split').waitFor();
  assert.equal(await reviews.count(), 1);
  assert.equal(await page.locator('.document-tab.preview-tab[data-review]').count(), 1);
  assert.equal(await diff.locator('.editor-breadcrumb').getAttribute('title'), path);
  await diff.locator('.editor-breadcrumb .file-kind-declaration').waitFor();
  assert.equal(await diff.locator('.editor-breadcrumb button').count(), 0, 'history paths stay read-only');
  assert.deepEqual(await presentation(pane('new')), normal);
  assert.equal((await presentation(pane('old'))).tokens.length, 1);
  assert.equal(await diff.locator('[contenteditable=true]').count(), 0);
  await pane('new').locator('.cm-content').focus();
  await page.keyboard.press('x');
  await page.keyboard.press('Control+s');
  await page.keyboard.press('Control+f');
  await diff.locator('.cm-search input').first().waitFor();
  await page.keyboard.press('Escape');
  await pane('old').evaluate(el => { el.scrollTop = 500; });
  await page.waitForFunction(() => document.querySelector('[data-side=new]').scrollTop === 500);
  await pane('new').evaluate(el => { el.scrollTop = 0; });
  await page.waitForFunction(() => document.querySelector('[data-side=old]').scrollTop === 0);
  await diff.getByLabel('切换行内或并排差异').click();
  assert.deepEqual(await presentation(pane('inline')), normal);
  await diff.getByLabel('折叠未更改区域').click();
  await diff.locator('.git-diff-fold button').click();
  await diff.locator('.git-diff-fold').waitFor({ state: 'detached' });
  await staged.click();
  assert.equal(await reviews.count(), 1);
  assert.equal(await reviews.getAttribute('data-review'), '已暂存');
  await reviews.getByRole('tab').dblclick();
  await openDisk.dblclick();
  assert.equal(await reviews.count(), 2);
  assert.equal(await page.locator('.document-tab.preview-tab[data-review]').count(), 0);
  await disk.locator('.git-file-name[title^="other/"]').click();
  assert.equal(await reviews.count(), 3);
  await page.keyboard.press('Control+w');
  assert.equal(await reviews.count(), 2);
  await page.keyboard.press('Control+Tab');
  await editor.waitFor();
  assert.match(await editor.innerText(), /draft/);
  await page.keyboard.press('Control+Shift+Tab');
  await diff.getByLabel('打开文件', { exact: true }).click();
  await editor.waitFor();
  assert.equal(await reviews.count(), 2);
  assert.match(await editor.innerText(), /draft/);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => ['document_close', 'document_save'].includes(c.method))), []);
  await page.keyboard.press('Control+w');
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.match(await editor.innerText(), /draft/);
  await page.keyboard.press('Control+w');
  await dialog.getByRole('button', { name: '放弃本次编辑', exact: true }).click();
  await diff.waitFor();
  assert.equal(await reviews.locator('[aria-selected=true]').count(), 1);
  await page.close();
  await verifyDeepChange(open);
  console.log('Diff editor passed: syntax, tabs, selection, navigation, folding, scroll, search and unsaved edits.');
}

function makePatch(lines, replaced) {
  const body = lines.map((line, i) => replaced.has(i) ? '-' + replaced.get(i) + '\n+' + line : ' ' + line);
  return `@@ -1,${lines.length} +1,${lines.length} @@\n${body.join('\n')}\n`;
}

async function openFile(open, path, lines, patch) {
  const page = await open(true, false, undefined, { dark: true, editorTabs: [path], diffFixture: {
    text: lines.join('\n'), patch,
    settings: { 'editor.fontSize': 12, 'editor.fontFamily': 'Menlo', 'editor.tabSize': 2, 'git.diffView': 'split' },
  } });
  await page.setViewportSize({ width: 1690, height: 824 });
  return page;
}

async function verifyDeepChange(open) {
  const lines = Array.from({ length: 8500 }, (_, i) => `const x${i} = ${i};`);
  const patch = makePatch(lines, new Map([[7900, 'let x7900 = false;'], [8300, 'let x8300 = false;']]));
  const page = await openFile(open, 'index.ts', lines, patch);
  await page.evaluate(() => {
    window.gitChanges = ['index.ts', 'other.ts'].map(fileId => ({
      file: { projectId: 'p0', fileId, displayPath: fileId }, kind: 'ordinary', index: 'M', worktree: '.',
    }));
  });
  await page.locator('.sidebar-tabs').getByText('Git').click();
  const openDiff = name => page.locator('.git-file-name[title="' + name + '"]').click();
  await openDiff('index.ts');
  const rowTop = async (side, index = 0) => {
    const row = page.locator('[data-side=' + side + '] [data-change-index="' + index + '"]').first();
    await row.waitFor();
    const { y } = await row.boundingBox();
    assert.ok(y > 135 && y < 750);
    return y;
  };
  const top = await rowTop('new');
  assert.equal(await rowTop('old'), top);
  assert.ok(await page.locator('.git-diff-pane .cm-line').count() < 500, 'virtual viewport');
  // Reopening renders the cached patch before the surface has measured its width.
  await page.getByLabel('关闭差异', { exact: true }).click();
  await page.locator('.git-diff-surface').waitFor({ state: 'detached' });
  await openDiff('index.ts');
  await page.locator('.git-diff-documents.split').waitFor();
  assert.equal(await rowTop('new'), top, 'cached review opens at the first change');
  assert.equal(await rowTop('old'), top);

  await page.getByLabel('下一处变更').click();
  await rowTop('new', 1);
  await openDiff('other.ts');
  await rowTop('new');
  await openDiff('index.ts');
  assert.equal(await page.locator('.git-diff-change-number').textContent(), '1 / 2');
  assert.equal(await rowTop('new'), top, 'returning to a file starts at its first change');
  await page.getByLabel('切换行内或并排差异').click();
  assert.ok(Math.abs(await rowTop('inline') - top) < 25, 'the same change remains in view');
  const content = page.locator('.git-file-diff .cm-content');
  await content.focus();
  await page.keyboard.press('Control+a');
  // Exercise CodeMirror's copy handler without touching the system clipboard.
  const copy = await content.evaluate(el => {
    const clipboardData = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }));
    return clipboardData.getData('text/plain');
  });
  assert.ok(copy.startsWith(lines[0]) && copy.endsWith(lines.at(-1)), 'copy includes offscreen rows');
  await page.close();
}
