import assert from 'node:assert/strict';
import { join } from 'node:path';

async function verifyTabActions(page, tab, content, path) {
  const trigger = page.getByRole('button', { name: '文件标签操作' });
  const menu = page.getByRole('menu', { name: '文件标签操作' });
  const region = page.locator('.editor-region');
  for (const height of [28, 40, 64]) {
    await region.evaluate((el, px) => el.style.setProperty('--tab-height', px + 'px'), height);
    const row = await page.locator('.document-tabs-row').boundingBox();
    const more = await trigger.boundingBox();
    const focus = await page.locator('.editor-focus').boundingBox();
    assert.equal(row.height, height);
    for (const button of [more, focus]) {
      assert.equal(button.y + button.height / 2, row.y + height / 2);
      assert.ok(button.y >= row.y && button.y + button.height <= row.y + height);
    }
    assert.ok(more.x + more.width < focus.x);
  }
  await region.evaluate(el => el.style.removeProperty('--tab-height'));

  await trigger.click();
  await page.locator('.editor-breadcrumb').click();
  assert.equal(await menu.isVisible(), false, 'non-focusable space dismisses the menu');

  await trigger.click();
  await menu.waitFor();
  await content.click();
  assert.equal(await menu.isVisible(), false, 'clicking the editor dismisses the menu');
  assert.ok(await content.evaluate(el => el.contains(document.activeElement)));

  await trigger.click();
  const heading = menu.locator('strong');
  assert.equal(await heading.textContent(), 'index.js');
  assert.equal(await heading.getAttribute('title'), path);
  await heading.click();
  assert.equal(await menu.isVisible(), true);
  await trigger.click();
  assert.equal(await menu.isVisible(), false, 'clicking the trigger again keeps the menu closed');

  await trigger.press('Enter');
  await menu.waitFor();
  assert.equal(await menu.getByRole('menuitem', { name: '已固定' }).isDisabled(), true);
  assert.equal(await menu.locator(':focus').textContent(), '向右移动');
  await page.keyboard.press('ArrowDown');
  assert.equal(await menu.locator(':focus').textContent(), '关闭');
  await page.keyboard.press('Escape');
  assert.equal(await menu.isVisible(), false);
  assert.ok(await trigger.evaluate(el => document.activeElement === el));

  await tab('f1').click({ button: 'right' });
  assert.equal(await heading.textContent(), 'App.vue');
  await tab('f3').click();
  assert.equal(await menu.isVisible(), false);
  assert.equal(await tab('f3').getAttribute('aria-selected'), 'true');
  await tab('f1').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '向左移动' }).click();
  assert.equal(await menu.isVisible(), false);
  assert.equal(await page.locator('.document-tabs [role=tab]').first().getAttribute('id'), 'tab-f1');
  await tab('f1').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '向右移动' }).click();
  await tab('f').click();

  await page.setViewportSize({ width: 620, height: 260 });
  await trigger.click();
  const bounds = await menu.boundingBox();
  const editor = await region.boundingBox();
  assert.ok(bounds.y + bounds.height <= editor.y + editor.height);
  assert.equal(await menu.evaluate(el => el.scrollHeight > el.clientHeight), true);
  await menu.getByRole('menuitem', { name: '取消' }).click();
  assert.equal(await menu.isVisible(), false);
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function verifyPreviewStyle(open, dark) {
  const page = await open(true, false, undefined, { editorTabs: ['var.js'], dark });
  try {
    await page.evaluate(() => {
      const file = { projectId: 'p0', fileId: 'vite', displayPath: 'vite.config.ts' };
      const long = { ...file, fileId: 'long', displayPath: 'a-very-long-configuration-file-name-that-needs-truncation.ts' };
      window.extraFiles = { vite: file, long };
      window.treeExtras = [file, long].map(file => ({ entryId: file.fileId, name: file.displayPath, kind: 'file', file }));
    });
    await page.getByRole('button', { name: '刷新文件树' }).click();
    const tab = page.locator('#tab-vite');
    const name = tab.locator('.tab-filename');
    const fontStyle = locator => locator.evaluate(el => getComputedStyle(el).fontStyle);
    await page.locator('.file-tree-row[title="vite.config.ts"]').click();
    await name.waitFor();
    assert.equal(await tab.textContent(), 'vite.config.ts');
    assert.equal(await fontStyle(name), 'italic');
    assert.equal(await name.evaluate(el => getComputedStyle(el).fontSynthesisStyle), 'auto');
    assert.match(await tab.getAttribute('title'), /双击固定/);
    assert.equal(await fontStyle(page.locator('#tab-f .tab-filename')), 'normal');
    // An italic computed style alone can still render upright with synthesis disabled.
    const italic = await name.screenshot();
    const upright = await name.screenshot({ style: '#tab-vite .tab-filename { font-style:normal !important }' });
    assert.ok(!italic.equals(upright), 'the preview must actually render differently');
    if (process.env.HORIZON_TAB_SCREENSHOTS) {
      await page.locator('.document-tabs-row').screenshot({ path: join(process.env.HORIZON_TAB_SCREENSHOTS, dark ? 'preview-dark.png' : 'preview-light.png') });
    }
    await page.locator('#tab-f').click();
    assert.equal(await fontStyle(name), 'italic', 'inactive previews retain the italic style');
    if (dark) await tab.dblclick();
    else {
      await tab.click({ button: 'right' });
      await page.getByRole('menuitem', { name: '固定标签', exact: true }).click();
      assert.equal(await page.locator('#tab-f').getAttribute('aria-selected'), 'true');
    }
    assert.equal(await fontStyle(name), 'normal');
    assert.equal(await tab.getAttribute('aria-description'), '已固定');

    await page.locator('.file-tree-row[title^="a-very-long-"]').click();
    const longName = page.locator('#tab-long .tab-filename');
    await longName.waitFor();
    await page.setViewportSize({ width: 620, height: 520 });
    await page.locator('.editor-region').evaluate(el => el.style.setProperty('--tab-height', '28px'));
    await page.locator('#tab-long').scrollIntoViewIfNeeded();
    assert.ok(await longName.evaluate(el => {
      const bounds = el.getBoundingClientRect(), tab = el.parentElement.getBoundingClientRect();
      return el.scrollWidth > el.clientWidth && bounds.height <= tab.height && bounds.right <= tab.right;
    }));
    await page.locator('.cm-content').first().click();
    await page.keyboard.insertText('x');
    await page.locator('.document-tab.active .dirty-dot').waitFor();
    assert.equal(await fontStyle(longName), 'normal');
    assert.equal(await tab.count(), 1, 'the fixed tab survived a later preview');
  } finally {
    await page.close();
  }
}

export async function verifyEditorTabs(open) {
  const editorTabs = ['packages\\demo-ui\\index.js', 'src\\App.vue', 'src\\settings.ts', 'src\\editor.css', 'package.json'];
  for (const dark of [true, false]) {
    await verifyPreviewStyle(open, dark);
    const page = await open(true, false, undefined, { editorTabs, dark });
    const tabs = page.locator('.document-tabs');
    const tab = id => tabs.locator('#tab-' + id);
    const active = () => tabs.locator('[aria-selected=true]').getAttribute('id');
    const content = page.locator('.cm-content').first();
    const dialog = page.locator('.document-close-dialog');
    const capture = async name => {
      if (!process.env.HORIZON_TAB_SCREENSHOTS) return;
      const { x, y, width, height } = await page.locator('.document-tabs-row').boundingBox();
      await page.screenshot({ path: join(process.env.HORIZON_TAB_SCREENSHOTS, name + '.png'),
        clip: { x, y, width, height: height + 106 }, animations: 'disabled' });
    };
    try {
      assert.equal(await tabs.getByRole('tab').count(), 5);
      assert.deepEqual(await page.locator('.editor-breadcrumb span').allTextContents(), ['packages', 'demo-ui', 'index.js']);
      assert.deepEqual(await page.locator('.editor-breadcrumb button').evaluateAll(buttons => buttons.map(button => {
        const icon = button.querySelector('svg');
        return [icon.getBoundingClientRect().width, icon.getAttribute('aria-hidden')];
      })), [[14, 'true'], [14, 'true'], [14, 'true']]);
      await verifyTabActions(page, tab, content, editorTabs[0]);
      await tab('f').hover();
      const style = await tab('f').evaluate(el => {
        const css = getComputedStyle(el);
        return [css.borderTopWidth, css.borderRadius, css.backgroundColor];
      });
      assert.deepEqual(style, ['0px', '0px', 'rgba(0, 0, 0, 0)']);
      await capture(dark ? 'active-dark' : 'active-light');
      await tab('f3').click();
      await tabs.locator('#tab-f3[aria-selected=true]').waitFor();
      await page.mouse.move(0, 0);
      const shape = await tabs.locator('.document-tab.active').evaluate(el => {
        const style = getComputedStyle(el);
        return {
          radius: parseFloat(style.borderTopLeftRadius),
          shadow: style.boxShadow,
          joined: style.backgroundColor === getComputedStyle(document.querySelector('.editor-workbench')).backgroundColor,
          corners: ['::before', '::after'].map(side => {
            const curve = getComputedStyle(el, side);
            return parseFloat(curve.width) > 0 && curve.pointerEvents === 'none' && curve.bottom === '0px';
          }),
        };
      });
      assert.ok(shape.radius >= 6 && shape.joined);
      assert.equal(shape.shadow, 'none');
      assert.deepEqual(shape.corners, [true, true]);
      await capture(dark ? 'selected-dark' : 'selected-light');
      await tab('f').click();
      await tabs.locator('#tab-f[aria-selected=true]').waitFor();
      if (dark) {
        await page.setViewportSize({ width: 620, height: 520 });
        await page.locator('.editor-region').evaluate(el => el.style.setProperty('--tab-height', '28px'));
        await tab('f').hover();
        await capture('compact');
        assert.equal((await tabs.boundingBox()).height, 28);
        assert.equal(await tabs.evaluate(el => el.scrollWidth > el.clientWidth), true);
        await page.mouse.wheel(0, 140);
        await page.waitForFunction(() => document.querySelector('.document-tabs').scrollLeft > 0);
        assert.equal(await active(), 'tab-f');
        await page.mouse.wheel(0, -140);
        await page.waitForFunction(() => document.querySelector('.document-tabs').scrollLeft === 0);
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.locator('.editor-region').evaluate(el => el.style.removeProperty('--tab-height'));
      }
      const widthBefore = (await tab('f').boundingBox()).width;
      await content.click();
      await page.keyboard.press('End');
      await page.keyboard.insertText(' // edit');
      await tabs.locator('.dirty-dot').waitFor();
      assert.equal((await tab('f').boundingBox()).width, widthBefore);
      await tab('f2').hover();
      await capture(dark ? 'dark' : 'light');
      await tab('f2').locator('.tab-filename').click({ button: 'middle' });
      await tab('f2').waitFor({ state: 'detached' });
      assert.equal(await active(), 'tab-f');
      assert.equal(await content.evaluate(el => el.contains(document.activeElement)), true);
      assert.equal(await page.evaluate(() => window.calls.some(c => c.method === 'document_open' && c.params.fileId === 'f2')), false);

      // A modified background tab must prompt without switching away from the active document.
      await tab('f1').click();
      await tabs.locator('#tab-f1[aria-selected=true]').waitFor();
      await tab('f').click({ button: 'middle', position: { x: 16, y: 12 } });
      await dialog.waitFor();
      assert.equal(await dialog.locator('code').textContent(), editorTabs[0]);
      assert.equal(await dialog.locator('h2').textContent(), '保存对 index.js 的修改？');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      assert.equal(await active(), 'tab-f1');
      assert.equal(await tabs.locator('.dirty-dot').count(), 1);
      await tabs.locator('.tab-close:has(.dirty-dot)').click({ button: 'middle' });
      await dialog.getByRole('button', { name: dark ? '保存并关闭' : '放弃本次编辑' }).click();
      await tab('f').waitFor({ state: 'detached' });
      assert.equal(await active(), 'tab-f1');
      const calls = await page.evaluate(() => window.calls.filter(c => c.params?.documentId === 'd-f'));
      assert.equal(calls.filter(c => c.method === 'document_close').length, 1);
      assert.equal(calls.find(c => c.method === 'document_close').params.decision, dark ? 'saved' : 'discard');
      assert.equal(calls.some(c => c.method === 'document_save' && c.params.text.includes('// edit')), dark);

      await tab('f1').click({ button: 'middle' });
      await tab('f1').waitFor({ state: 'detached' });
      await tabs.locator('#tab-f3[aria-selected=true]').waitFor();
      await tabs.getByRole('button', { name: '关闭 package.json' }).click();
      await tab('f4').waitFor({ state: 'detached' });
      await tab('f3').click({ button: 'middle' });
      await page.locator('.editor-welcome').waitFor();
    } finally {
      await page.close();
    }
  }
  console.log('Editor tabs passed: alignment, menu dismissal, compact menu, middle-click, background focus, cancel, save, discard and last tab.');
}
