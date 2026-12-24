import assert from 'node:assert/strict';

export async function verifyEditorMenu(open) {
  const workbench = await open(true, false);
  await workbench.locator('.document-tabs [role=tab]').first().click({ button: 'right' });
  await workbench.getByRole('menuitem', { name: '关闭', exact: true }).click();
  const welcome = workbench.locator('.editor-welcome');
  await workbench.evaluate(() => {
    document.addEventListener('contextmenu', event => { window.menuPrevented = event.defaultPrevented; }, { once: true });
  });
  await welcome.click({ button: 'right', position: { x: 20, y: 20 } });
  assert.equal(await workbench.evaluate(() => window.menuPrevented), true, 'Empty editor should suppress the WebView page menu');
  assert.equal(await workbench.getByRole('menu').count(), 0);
  await workbench.close();

  const page = await open(true, false);
  const content = page.locator('.cm-content').first();
  const menu = page.getByRole('menu', { name: '编辑器操作' });
  const item = name => menu.getByRole('menuitem', { name, exact: true });
  const line = page.locator('.cm-line').first();
  const right = async (offset = 12) => {
    const box = await line.boundingBox();
    await page.mouse.click(box.x + offset, box.y + box.height / 2, { button: 'right' });
    await menu.waitFor();
  };
  // Exercise the actual CodeMirror handlers without reading or replacing the user's clipboard.
  await page.evaluate(() => {
    window.menuClipboard = { text: '', reads: 0 };
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text) {
        if (window.menuClipboard.fail) throw new Error('模拟剪贴板写入失败');
        window.menuClipboard.text = text;
      },
      async readText() {
        window.menuClipboard.reads++;
        if (window.menuClipboard.delay) return new Promise(resolve => { window.finishPaste = resolve; });
        return window.menuClipboard.text;
      },
    } });
    document.addEventListener('contextmenu', event => { window.menuPrevented = event.defaultPrevented; });
  });
  await content.click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await right();
  assert.ok(await page.evaluate(() => window.menuPrevented));
  assert.equal(await page.evaluate(() => window.menuClipboard.reads), 0);
  assert.ok(await item('撤销').isDisabled());
  assert.ok(await item('重做').isDisabled());
  assert.equal(await item('跳转到定义').count(), 0);
  assert.equal(await item('切换注释').count(), 0);
  await item('剪切').click();
  await page.waitForFunction(() => window.menuClipboard.text === 'let x = 1;');
  assert.equal(await line.textContent(), '');
  await right();
  await item('撤销').click();
  assert.equal(await line.textContent(), 'let x = 1;');
  await right();
  await item('重做').click();
  assert.equal(await line.textContent(), '');
  await right();
  await item('粘贴').click();
  await page.waitForFunction(() => document.querySelector('.cm-line').textContent === 'let x = 1;');
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+ArrowRight');
  await right(65);
  await item('复制当前行').click();
  assert.equal(await page.evaluate(() => window.menuClipboard.text), 'let x = 1;');
  await right();
  await item('全选').click();
  await right();
  await item('复制').click();
  await right();
  await item('查找与替换').click();
  const find = page.locator('.cm-search input').first();
  assert.equal(await find.inputValue(), 'let x = 1;');
  assert.equal(await find.getAttribute('aria-label'), '查找');
  assert.equal(await page.locator('.cm-search button[name=replaceAll]').isVisible(), false);
  await find.click({ button: 'right' });
  assert.equal(await menu.count(), 0);
  assert.equal(await page.evaluate(() => window.menuPrevented), false);
  await page.keyboard.press('Escape');
  await content.press('Shift+F10');
  await menu.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('role')), 'menuitem');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.menuClipboard.text), 'index.ts');
  await right();
  await item('在资源管理器中显示').click();
  await page.waitForFunction(() => window.calls.some(c => c.method === 'file_reveal' && c.params.fileId === 'f'));
  await page.setViewportSize({ width: 800, height: 310 });
  // The menu dismisses on resize. Let the webview deliver that event before right-clicking.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const box = await content.boundingBox();
  await page.mouse.click(box.x + box.width - 8, box.y + box.height - 8, { button: 'right' });
  const bounds = await menu.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 800 && bounds.y + bounds.height <= 310);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  assert.ok(await content.evaluate(el => el === document.activeElement));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => { window.menuClipboard.fail = true; window.menuClipboard.delay = true; });
  await right();
  await item('粘贴').click();
  await page.waitForFunction(() => !!window.finishPaste);
  await page.keyboard.press('End');
  await page.evaluate(() => window.finishPaste('stale'));
  assert.equal(await line.textContent(), 'let x = 1;');
  await content.press('Control+a');
  await right();
  await item('剪切').click();
  await page.getByText('模拟剪贴板写入失败', { exact: false }).first().waitFor();
  assert.equal(await line.textContent(), 'let x = 1;');
  await page.close();

  const readOnly = await open(true, true, undefined, { readOnly: true });
  const actions = readOnly.getByRole('menu', { name: '编辑器操作' });
  await readOnly.locator('.cm-line').first().click({ button: 'right' });
  await actions.waitFor();
  assert.doesNotMatch(await actions.innerText(), /剪切|粘贴|撤销|重做|替换|注释/);
  assert.match(await actions.innerText(), /⌘C/);
  await actions.getByRole('menuitem', { name: '全选' }).click();
  await readOnly.locator('.cm-line').first().click({ button: 'right' });
  await actions.getByRole('menuitem', { name: '复制', exact: true }).waitFor();
  await readOnly.locator('.cm-line').first().click();
  await actions.waitFor({ state: 'detached' });
  await readOnly.close();
  console.log('Editor menu passed: selection, clipboard, history, keyboard, viewport and read-only actions.');
}
