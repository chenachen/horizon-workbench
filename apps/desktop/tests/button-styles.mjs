import assert from 'node:assert/strict';

async function checkJoin(group) {
  const shape = await group.evaluate(node => {
    const [left, right] = node.querySelectorAll(':scope > button');
    const a = left.getBoundingClientRect(), b = right.getBoundingClientRect();
    const l = getComputedStyle(left), r = getComputedStyle(right);
    return {
      offsets: [b.left - a.right, b.top - a.top, b.bottom - a.bottom],
      inner: [l.borderTopRightRadius, l.borderBottomRightRadius, r.borderTopLeftRadius, r.borderBottomLeftRadius],
      outer: [l.borderTopLeftRadius, l.borderBottomLeftRadius, r.borderTopRightRadius, r.borderBottomRightRadius],
    };
  });
  assert.deepEqual(shape.offsets, [0, 0, 0], String(group));
  assert.deepEqual(shape.inner, Array(4).fill('0px'), String(group));
  assert.deepEqual(shape.outer, Array(4).fill(shape.outer[0]), String(group));
  assert.ok(parseFloat(shape.outer[0]) > 0);
}

// Resolve color-mix() and light-dark() in the browser before comparing the two opaque colors.
async function checkText(button) {
  const result = await button.evaluate(node => {
    const style = getComputedStyle(node);
    const ctx = document.createElement('canvas').getContext('2d');
    function luminance(color) {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, n => n / 255)
        .map(n => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const fg = luminance(style.color), bg = luminance(style.backgroundColor);
    return { ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05), opacity: style.opacity, background: style.backgroundColor };
  });
  assert.equal(result.opacity, '1', String(button));
  assert.ok(result.ratio >= 4.5, `${button} contrast ${result.ratio}`);
  return result.background;
}

async function checkMenu(menu) {
  await menu.waitFor();
  const result = await menu.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const items = [...element.querySelectorAll('button')];
    return {
      visible: rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth,
      aligned: new Set(items.map(item => item.querySelector('svg').getBoundingClientRect().left)).size === 1,
      blocked: items.filter(item => {
        const r = item.getBoundingClientRect();
        return !item.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }).map(item => item.innerText),
    };
  });
  assert.deepEqual(result, { visible: true, aligned: true, blocked: [] });
}

async function verifySmallSidebar(open) {
  const page = await open(true, false);
  try {
    await page.evaluate(() => {
      window.wallpaper = { region: 'sidebar', assetId: 'indigo', opacity: 0.5, overlay: 0.4 };
      window.dispatchEvent(new Event('horizon:appearance-changed'));
    });
    await page.waitForFunction(() => document.documentElement.dataset.background === 'sidebar');
    const row = page.locator('.file-tree-row').first();
    await row.click({ button: 'right' });
    const tree = page.locator('.tree-context-menu');
    await checkMenu(tree);
    assert.ok((await tree.boundingBox()).width < 180, 'short file actions should size to their labels');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement.matches('.file-tree-row'));
    assert.ok(await row.evaluate(el => el === document.activeElement));

    await page.locator('.sidebar-tabs').getByText('Git').click();
    const trigger = page.getByRole('button', { name: '选择提交方式' });
    const options = page.getByRole('menu', { name: '提交方式' });
    await trigger.waitFor();
    await page.setViewportSize({ width: 640, height: 480 });
    await page.locator('.topbar [aria-label="切换侧栏"]').click();
    await trigger.press('ArrowDown');
    await checkMenu(options);
    const initialWidth = (await options.boundingBox()).width;
    assert.ok(initialWidth <= 150, 'commit options should not inherit the full submit button width');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await options.count(), 0);
    assert.ok(await trigger.evaluate(el => el === document.activeElement));
    assert.match(await page.locator('.git-commit-actions [type=submit]').innerText(), /提交并推送/);
    await trigger.click();
    assert.equal(await options.getByRole('menuitemradio', { checked: true }).innerText(), '提交并推送');
    assert.equal((await options.boundingBox()).width, initialWidth, 'moving the checkmark must not resize the menu');
    await page.keyboard.press('Escape');
    assert.ok(await trigger.isVisible(), 'Escape should only dismiss the menu');
    await trigger.click();
    await page.locator('#git-commit-message').click();
    assert.equal(await options.count(), 0);
    assert.ok(await page.evaluate(() => !window.calls.some(call => call.method === 'git_mutate')));

    await page.locator('.sidebar-tabs [aria-label="搜索"]').click();
    await page.locator('.search-form summary').click();
    const search = page.locator('.project-search');
    await search.hover();
    await page.mouse.wheel(0, 400);
    await page.waitForFunction(() => {
      const button = document.querySelector('.search-actions button');
      const r = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    });
  } finally {
    await page.close();
  }
}

export async function verifyButtonStyles(open) {
  await verifySmallSidebar(open);
  for (const dark of [false, true]) {
    const page = await open(true, false, { 'horizon.search': { enabledGlobal: false, effectiveEnabled: false } }, { dark });
    try {
      await page.locator('.sidebar-tabs').getByText('Git').click();
      const group = page.locator('.git-commit-actions');
      const commit = group.locator('button[type=submit]');
      await checkJoin(group);
      await page.evaluate(() => {
        window.skin = 'graphite';
        window.dispatchEvent(new Event('horizon:appearance-changed'));
      });
      await page.waitForFunction(() => document.documentElement.dataset.layout === 'compact');
      await checkJoin(group);
      assert.ok(await commit.isDisabled());
      const background = await checkText(commit);
      const menu = group.getByRole('button', { name: '选择提交方式' });
      assert.equal(await checkText(menu), background);
      await commit.hover();
      assert.equal(await checkText(commit), background);
      await menu.hover();
      await checkText(menu);
      await menu.click();
      const options = page.getByRole('menu', { name: '提交方式' });
      await checkMenu(options);
      assert.equal(await options.getByRole('menuitemradio', { checked: true }).innerText(), '提交');
      await options.getByRole('menuitemradio', { name: '提交并推送' }).click();
      await page.locator('#git-commit-message').fill('test');
      assert.ok(await commit.isEnabled());
      await commit.hover();
      await checkText(commit);

      await page.locator('.topbar button[aria-label="切换终端"]').click();
      await checkJoin(page.locator('.terminal-toolbar .split-button'));
      await page.locator('.project-button').first().hover();
      await page.locator('.project-more').first().click();
      await page.getByRole('menuitem', { name: '休眠项目' }).click();
      await page.getByText('放弃本次未保存编辑').click();
      const danger = page.locator('dialog .danger-button');
      await checkText(danger);
      await danger.hover();
      await checkText(danger);
      await page.keyboard.press('Escape');

      await page.locator('.plugin-entry').first().click();
      const enable = page.locator('.plugin-enable-split').first();
      await checkJoin(enable);
      await enable.locator('.plugin-enable-main').hover();
      await checkText(enable.locator('.plugin-enable-main'));
      if (dark) {
        await page.evaluate(() => {
          window.wallpaper = { region: 'workbench', assetId: 'gray', opacity: 0.4, overlay: 0.4 };
          window.dispatchEvent(new Event('horizon:appearance-changed'));
        });
        const caption = page.locator('.window-controls');
        await caption.waitFor();
        assert.deepEqual(await caption.locator('button').evaluateAll(buttons =>
          buttons.map(button => getComputedStyle(button).borderRadius)), ['0px', '0px', '0px']);
      }
    } finally {
      await page.close();
    }
  }
}
