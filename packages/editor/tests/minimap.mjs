import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyMinimap(page) {
  const map = page.getByRole('slider', { name: '代码缩略图' });
  const scroller = page.locator('.cm-scroller');
  const thumb = map.locator('.cm-minimap-viewport');
  const toggle = enabled => page.evaluate(value => window.syntaxHarness.enabled('horizon.minimap', value), enabled);
  const snapshot = () => page.evaluate(() => window.syntaxHarness.bufferSnapshot());
  const waitPosition = (low, high) => page.waitForFunction(([low, high]) => {
    const node = document.querySelector('.cm-minimap');
    if (!node?.hasAttribute('aria-valuenow')) return false;
    const value = Number(node.getAttribute('aria-valuenow'));
    return value >= low && value <= high;
  }, [low, high], { timeout: 5000 });
  const waitColor = rgb => page.waitForFunction(rgb => {
    const canvas = document.querySelector('.cm-minimap canvas');
    if (!canvas) return false;
    const { width, height } = canvas;
    const data = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    for (let i = width * Math.floor(height / 2) * 4; i < data.length; i += 4) {
      if (data[i] === rgb[0] && data[i + 1] === rgb[1] && data[i + 2] === rgb[2] && data[i + 3] === 255) return true;
    }
    return false;
  }, rgb, { timeout: 5000 });

  assert.equal(await map.count(), 0);
  await page.evaluate(async () => {
    const harness = window.syntaxHarness;
    harness.seed('navigation.ts', Array.from({ length: 32 }, (_, i) => [
      '// Read a bounded section of the document',
      'export function section' + i + '(lines: string[], offset: number) {',
      '  const end = Math.min(lines.length, offset + 12);',
      '  if (offset >= end) return "Empty";',
      '  return lines.slice(offset, end).join(" ");',
      '}', '', '',
    ].join('\n')).join('\n'));
    harness.seed('large.txt', 'plain text', true);
    const short = Array.from({ length: 70 }, (_, i) => 'const line' + (i + 1) + ' = ' + (i + 1) + ';');
    short[0] = 'function example() {';
    short[28] = '}';
    short[30] = '// ' + 'long line '.repeat(30);
    harness.seed('short.ts', short.join('\n'));
    await harness.open('navigation.ts');
  });
  await page.locator('.cm-content').focus();
  await page.keyboard.type('// edited');
  await page.evaluate(() => window.syntaxHarness.select(5, 9));
  const before = await snapshot();
  assert.ok(before.dirty);
  const originalWidth = await page.locator('.cm-content').evaluate(el => el.clientWidth);
  await toggle(true);
  await waitPosition(0, 0);
  await waitColor([217, 179, 95]); // customized dark keywords, including off-screen rows
  assert.ok(await page.evaluate(() => window.syntaxHarness.inspect().activations.some(item =>
    item.extensionId === 'horizon.minimap' && item.reason.id === 'horizon.minimap.view')));
  const editorHeight = await scroller.evaluate(el => el.clientHeight);
  assert.ok(editorHeight > 240 && editorHeight < 256 * 2);
  assert.equal((await map.boundingBox()).height, editorHeight, 'the default map uses the available editor height');
  await page.evaluate(() => window.syntaxHarness.configureMap({ maxHeight: '240 px' }));
  await page.waitForFunction(() => document.querySelector('.cm-minimap')?.clientHeight === 240);
  const bounds = await map.boundingBox();
  assert.equal(bounds.width, 120);
  assert.equal(await thumb.evaluate(el => getComputedStyle(el).opacity), '0');
  const x = bounds.x + bounds.width / 2;
  await page.mouse.move(x, bounds.y + bounds.height * .72);
  await page.mouse.down();
  await waitPosition(30, 35); // 72% through the first 120 lines, not the whole file
  const afterJump = await scroller.evaluate(el => el.scrollTop);
  await page.mouse.move(x, bounds.y + bounds.height * .72 + 1);
  await page.mouse.up();
  assert.ok(Math.abs(await scroller.evaluate(el => el.scrollTop) - afterJump) < 80, 'a small move after a click stays near the clicked line');
  assert.equal(await thumb.evaluate(el => getComputedStyle(el).opacity), '1');
  assert.ok(Math.abs((await map.boundingBox()).y - bounds.y) < 1);
  assert.equal(await page.locator('.cm-content').evaluate(el => el.contains(document.activeElement)), true);
  const handle = await thumb.boundingBox();
  await page.mouse.move(x, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(x - 200, bounds.y - 10, { steps: 5 });
  await page.mouse.up();
  await waitPosition(0, 0);
  await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await waitPosition(100, 100);
  assert.deepEqual(await snapshot(), before, 'navigation preserves selection and dirty contents');
  await map.press('Home');
  await waitPosition(0, 0);
  if (process.env.HORIZON_MINIMAP_SCREENSHOTS) {
    await page.locator('.code-surface').screenshot({ path: join(process.env.HORIZON_MINIMAP_SCREENSHOTS, 'minimap-dark.png') });
  }
  await page.evaluate(() => window.syntaxHarness.mode('light'));
  await waitColor([162, 28, 68]);
  await page.evaluate(() => window.syntaxHarness.configureMap(
    { size: '适应高度', maxHeight: '360 px', width: '80 px' },
    { maxHeight: '160 px', alwaysShowSlider: true }));
  await page.waitForFunction(() => document.querySelector('.cm-minimap')?.clientHeight === 160);
  assert.equal((await map.boundingBox()).width, 80);
  assert.equal(await thumb.evaluate(el => getComputedStyle(el).opacity), '1');
  await page.mouse.click(bounds.x + 70, bounds.y + 160 * .72);
  await waitPosition(69, 78); // fit mode maps the whole document
  await page.evaluate(() => window.syntaxHarness.configureMap({ size: '适应高度', maxHeight: '360 px' }));
  await page.waitForFunction(() => document.querySelector('.cm-minimap')?.clientHeight === 360);
  await waitPosition(69, 78);
  await map.press('Home');
  await waitPosition(0, 0);
  await page.evaluate(() => window.syntaxHarness.open('short.ts'));
  await page.waitForFunction(() => document.querySelector('.cm-minimap')?.clientHeight === 140);
  await page.locator('.cm-foldGutter span:visible').first().click({ timeout: 5000 });
  await page.locator('.cm-foldPlaceholder').waitFor();
  const short = await map.boundingBox();
  await page.mouse.click(short.x + 12, short.y + 116);
  await page.waitForFunction(() => [...document.querySelectorAll('.cm-line')].some(line => {
    const box = line.getBoundingClientRect(), frame = line.closest('.cm-scroller').getBoundingClientRect();
    return line.textContent.includes('line59') && box.top >= frame.top && box.bottom <= frame.bottom;
  }));
  await map.press('Home');
  await waitPosition(0, 0);
  await scroller.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  assert.ok(await scroller.evaluate(el => el.scrollLeft > 0));
  assert.ok(Math.abs((await map.boundingBox()).x - short.x) < 1, 'horizontal scroll keeps the map at the right edge');
  await scroller.evaluate(el => { el.scrollLeft = 0; });
  await page.locator('.cm-foldPlaceholder').click();
  await page.locator('.cm-content').press('Enter');
  await page.waitForFunction(() => document.querySelector('.cm-minimap')?.clientHeight === 142);
  await page.evaluate(() => window.syntaxHarness.configureMap({ size: '填满高度', maxHeight: '编辑区高度' }));
  await page.waitForFunction(() => document.querySelector('.cm-minimap')?.clientHeight === document.querySelector('.cm-scroller').clientHeight);
  await page.evaluate(() => window.syntaxHarness.configureMap({}));
  await page.waitForFunction(() => document.querySelector('.cm-minimap')?.clientHeight === 142);
  await page.evaluate(() => window.syntaxHarness.open('large.txt'));
  await map.waitFor({ state: 'detached' });
  await page.evaluate(() => window.syntaxHarness.open('second.ts'));
  await map.waitFor();
  assert.ok((await map.locator('canvas').boundingBox()).height < 20, 'short files stay compact');
  await toggle(false);
  await map.waitFor({ state: 'detached' });
  await page.evaluate(() => window.syntaxHarness.open('navigation.ts'));
  await page.waitForFunction(() => document.querySelector('.cm-content').innerText.includes('edited'));
  assert.equal(await map.count(), 0, 'restored tab respects deactivation');
  assert.equal(await page.locator('.cm-content').evaluate(el => el.clientWidth), originalWidth);
  assert.deepEqual(await snapshot(), before);
  assert.equal(await page.evaluate(() => window.syntaxHarness.undo()), true);
  assert.equal((await snapshot()).dirty, false);
}
