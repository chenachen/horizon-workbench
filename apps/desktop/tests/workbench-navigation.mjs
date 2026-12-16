import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { verifyTerminal } from './terminal.mjs';

// Exercise the production shell, including lazy chunks and all layout rules.
// Only the Tauri boundary is replaced. No project, remote or model is used.
const root = fileURLToPath(new URL('../', import.meta.url));
const output = await mkdtemp(join(tmpdir(), 'horizon-workbench-'));
const skins = ['mist', 'paper', 'orbit', 'graphite', 'celadon', 'iris', 'sand', 'aurora'];
const manifests = await Promise.all([
  'editor', 'files', 'search', 'git', 'terminal', ...skins.flatMap(id => ['theme.' + id, 'layout.' + id]),
].map(async name => JSON.parse(await readFile(join(root, '../../packages/plugins/builtins/horizon.' + name, 'manifest.json'), 'utf8'))));

function mockHost({ manifests, active, mac, restrictions }) {
  Object.defineProperty(navigator, 'platform', { value: mac ? 'MacIntel' : 'Win32' });
  Object.defineProperty(navigator, 'userAgent', { value: mac ? 'Macintosh' : 'Windows' });
  window.isTauri = true;
  window.calls = [];
  window.skin = 'mist';
  const wallpapers = new Map();
  let appearanceRevision = 1;
  window.caption = { decorated: true, maximized: false, actions: [] };
  // Keep restricted extensions at the end of the installed list in this fixture.
  if (restrictions) manifests.sort((a, b) => Number(!!restrictions[a.id]) - Number(!!restrictions[b.id]));
  const projects = ['Horizon', 'Dashboard', 'Docs'].map((displayName, index) => ({
    id: 'p' + index, workspaceId: 'w', displayName, rootDisplayPath: '/demo/' + index,
    pinned: false, state: !index && active ? 'active' : 'registered', revision: 1,
  }));
  const file = { fileId: 'f', projectId: 'p0', displayPath: 'index.ts' };
  const session = {
    schemaVersion: 1, revision: 1, activeFileId: 'f', expandedEntryIds: [], searchDraft: '', commitDraft: '',
    layout: { panels: { primarySidebar: { visible: true, activeViewId: 'files' }, auxiliary: { visible: false } }, focusMode: false },
    tabs: [{ fileId: 'f', displayPath: 'index.ts', pinned: true, selection: { anchor: 0, head: 0 }, scrollTop: 0 }],
  };
  let id = 0;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    transformCallback() { return ++id; }, unregisterCallback() {},
    async invoke(command, args) {
      if (command.startsWith('plugin:window|')) {
        const action = command.split('|')[1];
        if (action === 'is_decorated') return window.caption.decorated;
        if (action === 'is_maximized') return window.caption.maximized;
        if (action === 'set_decorations') window.caption.decorated = args.value;
        if (action === 'toggle_maximize') {
          window.caption.maximized = !window.caption.maximized;
          window.dispatchEvent(new Event('resize'));
        }
        window.caption.actions.push(action);
        return;
      }
      if (command.startsWith('plugin:')) return ++id;
      const { method, params, scope, requestId } = args.call;
      window.calls.push({ method, params });
      let data = {};
      switch (method) {
        case 'app_bootstrap':
          data = { projects, activeWorkspaceId: 'w', activeProjectId: active ? 'p0' : undefined,
            workspaces: [{ id: 'w', name: '测试', projectIds: projects.map(p => p.id), revision: 1 }] };
          break;
        case 'project_activate': data = { project: projects[0], projectEpoch: 1, session }; break;
        case 'session_get': data = session; break;
        case 'settings_get': data = { revision: 1, global: {}, effective: {}, overrides: {}, sources: {} }; break;
        case 'appearance_patch':
          if (params.expectedRevision !== appearanceRevision) throw new Error('stale appearance');
          window.wallpaper = params.changes[0].value;
          appearanceRevision++;
          // Return the same snapshot as a subsequent read.
        case 'appearance_get':
          data = { revision: appearanceRevision, effective: {
            layoutId: 'horizon.layout.' + window.skin, themeId: 'horizon.theme.' + window.skin,
            mode: window.wallpaper ? 'dark' : 'light', geometryByLayout: {}, colorsByTheme: {}, background: {
              assetId: null, region: 'editor', fit: 'cover', opacity: 0.12, overlay: 0.85, position: { x: 0.5, y: 0.5 }, ...window.wallpaper,
            },
          }, effectiveGeometry: { sidebarWidth: innerWidth <= 640 ? 160 : 240 }, layoutSource: 'global', sources: [], notices: [] };
          break;
        case 'appearance_preset_list': data = { items: [] }; break;
        case 'appearance_background_list': data = { items: [...wallpapers.values()] }; break;
        case 'appearance_background_pick': data = { selectionTokens: params.multiple ? (window.wallpaperPick ?? ['teal', 'coral', 'indigo', 'teal']) : [] }; break;
        case 'appearance_background_import': {
          const id = params.selectionToken;
          data = { id, previewToken: id, revision: 1, width: 1920, height: 1080 };
          wallpapers.set(id, data);
          appearanceRevision++;
          break;
        }
        case 'appearance_background_remove':
          if (params.expectedAppearanceRevision !== appearanceRevision) throw new Error('stale remove');
          wallpapers.delete(params.assetId);
          appearanceRevision++;
          break;
        case 'appearance_background_read': {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = params.previewToken;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          data = { dataUrl: canvas.toDataURL() };
          break;
        }
        case 'extension_list':
          data = { items: manifests.map(manifest => ({
            id: manifest.id, manifest, revision: 1, installedVersion: '0.1.0', installState: 'installed',
            enabledGlobal: true, projectOverride: 'inherit', effectiveEnabled: true, runState: 'active',
            activationId: params.projectId ? manifest.id + '-' + params.projectId : null,
            ownedResourceCount: 0, dependents: [], uiReclaim: 'retainedModule',
            ...restrictions?.[manifest.id],
          })) };
          break;
        case 'extension_enable': case 'extension_resume':
          if (restrictions) delete restrictions[params.extensionId];
          break;
        case 'service_subscribe': data = { subscriptionId: 's' + ++id, snapshots: [] }; break;
        case 'process_list':
          data = { items: [{ processInstanceId: 'process', terminalSessionId: 'session', owner: { projectId: 'p0' },
            title: 'zsh', state: 'running', pid: 12345, revision: 1, cwd: '/demo/very/long/project/path/that/wraps/onto/several/lines' }] };
          break;
        case 'terminal_attach_view': data = { viewSubscriptionId: 'view' }; break;
        case 'resource_list': case 'recovery_list': data = { items: [] }; break;
        case 'directory_list': data = { entries: [{ entryId: 'f', name: 'index.ts', kind: 'file', file }], nextCursor: null }; break;
        case 'document_open':
          data = { mode: 'editor', text: 'let x = 1;', simplified: false, meta: {
            documentId: 'd', file, editorRevision: 0, baseDiskRevision: { byteLength: '10', token: 'r', contentHash: 'abc' },
            encoding: 'utf8', eol: 'lf', state: 'clean', readOnly: false,
          } };
          break;
        case 'document_close': data = { closed: true }; break;
        case 'git_status':
          data = { repoId: 'p0', repoToken: 't', head: { state: 'branch', name: 'demo', oid: 'abcd' },
            generation: 1, upstream: null, truncated: false, files: [{ file, kind: 'ordinary', index: 'M', worktree: '.' }] };
          break;
        case 'git_branches': data = { repoToken: 't', items: [], remotes: [] }; break;
        case 'git_diff': data = { repoToken: 't', diffId: 'diff', patch: '@@ -1 +1 @@\n-old\n+new\n', added: 1, removed: 1, nextCursor: null }; break;
      }
      if (command === 'horizon_start') {
        const taskId = 'task' + ++id, result = data;
        data = { taskId, requestId, state: 'queued', cancelMode: 'stop' };
        setTimeout(() => args.channel.onmessage({ seq: 1, taskId, requestId, scope, payload: { type: 'terminal', state: 'succeeded', result } }), 0);
      }
      return { ok: true, data, requestId };
    },
  };
}

const errors = [];
let browser;
async function open(active, mac = true, restrictions) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => { errors.push(error.message); console.error(error); });
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()); });
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== 'http://localhost') return route.abort();
    return route.fulfill({ path: join(output, pathname === '/' ? 'index.html' : pathname) });
  });
  await page.addInitScript(mockHost, { manifests, active, mac, restrictions });
  await page.goto('http://localhost/');
  await page.locator(active ? '.cm-content' : '.welcome').first().waitFor();
  return page;
}

async function verifyPages(mac) {
  const page = await open(true, mac);
  const key = mac ? 'Meta' : 'Control';
  const editor = page.locator('.editor-content-host');
  const expectNoWrite = async () => assert.deepEqual(await page.evaluate(() => window.calls
    .filter(c => ['document_close', 'document_save'].includes(c.method))), []);
  for (const [button, target] of [['.nav-overview', '.overview'], ['.plugin-entry', '.plugins-page'], ['.git-file-name', '.review-content-host:not([hidden])']]) {
    if (button === '.git-file-name') await page.locator('.sidebar-tabs').getByText('Git').click();
    await page.locator(button).first().click();
    await page.locator(target).waitFor();
    await editor.waitFor({ state: 'hidden' });
    await page.keyboard.press(key + '+w');
    await editor.waitFor();
    await expectNoWrite();
  }
  await page.locator('.cm-content').first().click();
  await page.keyboard.insertText('draft');
  await page.waitForFunction(() => window.calls.some(c => c.method === 'document_mark_dirty'));
  await page.locator('.nav-overview').click();
  await page.locator('.overview').waitFor();
  await page.keyboard.press(key + '+s');
  await page.keyboard.press(key + (mac ? '+Alt+s' : '+Shift+s'));
  await page.keyboard.press('Escape');
  await editor.waitFor();
  assert.match(await editor.innerText(), /draft/);
  await expectNoWrite();
  await page.close();
}

async function verifyPluginScope() {
  const page = await open(true, true, {
    'horizon.terminal': { enabledGlobal: false, effectiveEnabled: false, activationId: null, runState: 'stopped' },
    'horizon.git': { pausedGlobal: true, effectivePaused: true, activationId: null, runState: 'paused' },
  });
  await page.setViewportSize({ width: 960, height: 480 });
  await page.locator('.plugin-entry').first().click();
  const center = page.locator('.plugin-center');
  const button = (within, name) => within.getByRole('button', { name, exact: true });
  const terminal = center.locator('.plugin-card').filter({ has: page.getByText('终端', { exact: true }) });
  await page.evaluate(() => {
    window.wallpaper = { region: 'workbench', assetId: 'white', opacity: 0.4, overlay: 0.4 };
    window.dispatchEvent(new Event('horizon:appearance-changed'));
  });
  await page.waitForFunction(() => document.documentElement.dataset.background === 'workbench');
  assert.equal(await page.locator('.window-controls').count(), 0, 'keep macOS window controls');
  const writes = () => page.evaluate(() => window.calls.filter(c => ['extension_enable', 'extension_resume', 'extension_stop_apply'].includes(c.method))
    .map(({ method, params }) => ({ method, params: JSON.parse(JSON.stringify(params)) })));
  // The menu is portaled above the wallpaper. It must remain fully visible and clickable.
  const menu = page.getByRole('menu', { name: '终端 启用范围' });
  const openMenu = async (within, expected) => {
    const trigger = button(within, '管理 终端');
    await trigger.scrollIntoViewIfNeeded();
    // The menu intentionally dismisses on scroll, including Playwright's auto-scroll.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await trigger.click();
    await menu.waitFor();
    assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), expected);
    assert.ok(await menu.evaluate(el => [...el.children].every(item => {
      const box = item.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth
        && item.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })));
  };
  const choices = ['启用', '启用（工作区）'];
  await openMenu(terminal, choices);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  assert.equal(await button(terminal, '管理 终端').evaluate(el => el === document.activeElement), true);
  await center.getByLabel('搜索扩展').fill('终端');
  await button(terminal, '终端').click();
  const details = center.locator('.plugin-detail');
  await openMenu(details, choices);
  await page.keyboard.press('Escape');
  await button(details, '返回已安装').click();
  await page.setViewportSize({ width: 320, height: 240 });
  await openMenu(terminal, choices);
  assert.deepEqual(await writes(), []);
  await menu.getByText('启用（工作区）').click();
  await button(terminal, '启用').waitFor({ state: 'detached' });
  const enabled = { method: 'extension_enable', params: { extensionId: 'horizon.terminal', scope: 'workspace', workspaceId: 'w', expectedRevision: 1, enabled: true } };
  assert.deepEqual(await writes(), [enabled]);
  await openMenu(terminal, ['禁用', '禁用（工作区）']);
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 960, height: 480 });
  await center.getByRole('tab', { name: '发现扩展' }).click();
  await button(center.getByLabel('扩展分类'), 'Git').click();
  await center.locator('.plugin-card').filter({ has: page.getByText('Git', { exact: true }) }).locator('.plugin-manage').waitFor();
  await center.getByRole('tab', { name: '运行状态' }).click();
  const git = center.locator('.plugin-runtime article').filter({ has: page.getByText('Git', { exact: true }) });
  const scope = center.getByLabel('运行状态操作范围');
  assert.equal(await scope.inputValue(), 'workspace');
  await scope.selectOption('user');
  assert.deepEqual(await writes(), [enabled]);
  await button(git, '恢复（用户）').click();
  await button(git, '恢复（用户）').waitFor({ state: 'detached' });
  assert.deepEqual(await writes(), [enabled, {
    method: 'extension_resume', params: { extensionId: 'horizon.git', scope: 'user', expectedRevision: 1 },
  }]);
  await page.close();
}

async function verifyWallpaperGallery() {
  const page = await open(true, false);
  const settings = page.locator('.settings-modal');
  const openGallery = async () => {
    await page.locator('.topbar [aria-label="设置"]').click();
    await settings.getByRole('button', { name: '背景图片', exact: true }).click();
  };
  await openGallery();
  const gallery = page.getByRole('region', { name: '壁纸库' });
  const mode = gallery.getByLabel('壁纸切换方式');
  const interval = gallery.getByRole('spinbutton', { name: '壁纸切换间隔' });
  await page.clock.install();
  await page.evaluate(() => { window.wallpaperPick = ['teal']; });
  await gallery.getByText('添加图片').click();
  await mode.selectOption('sequence');
  await page.waitForFunction(() => window.wallpaper?.rotation?.mode === 'sequence');
  assert.deepEqual(await page.evaluate(() => window.wallpaper.rotation.assetIds), ['teal']);
  assert.equal(await gallery.getByRole('checkbox').count(), 0);
  assert.equal(await gallery.getByText('下一张').count(), 0);
  for (const invalid of ['', '0', '1.5', '1441']) {
    await interval.fill(invalid);
    assert.equal(await interval.getAttribute('aria-invalid'), 'true');
    await interval.blur();
    assert.equal(await interval.inputValue(), '15');
  }
  await interval.fill('1440');
  await interval.press('Tab');
  await page.waitForFunction(() => window.wallpaper?.rotation?.intervalMinutes === 1440);
  await interval.fill('7');
  await interval.press('Enter');
  await page.waitForFunction(() => window.wallpaper?.rotation?.intervalMinutes === 7);
  await page.locator('.settings-footer').getByText('完成', { exact: true }).click();
  await openGallery();
  await interval.waitFor();
  assert.equal(await mode.inputValue(), 'sequence');
  assert.equal(await interval.inputValue(), '7');
  await interval.fill('12');
  await interval.press('Escape');
  assert.equal(await interval.inputValue(), '7');
  await page.evaluate(() => { delete window.wallpaperPick; });
  await gallery.getByText('添加图片').click();
  await gallery.getByLabel('使用壁纸 3').waitFor();
  await gallery.locator('img').nth(2).waitFor();
  assert.equal(await gallery.locator('img').count(), 3);
  const selected = n => gallery.locator('[aria-label="使用壁纸 ' + n + '"][aria-pressed=true]').waitFor();
  await selected(1);
  await gallery.getByLabel('使用壁纸 2').click();
  await selected(2);
  await page.getByLabel('背景显示区域').selectOption('workbench');
  await page.waitForFunction(() => window.wallpaper?.region === 'workbench');
  await page.locator('.window-controls').waitFor();
  assert.deepEqual(await page.evaluate(() => window.wallpaper.rotation),
    { mode: 'sequence', intervalMinutes: 7, assetIds: ['teal', 'coral', 'indigo'] });
  const sevenMinutes = 7 * 60_000;
  const writes = () => page.evaluate(() => window.calls.filter(c => c.method === 'appearance_patch').length);
  const saved = await writes();
  const toggles = () => page.evaluate(() => window.caption.actions.filter(action => action === 'set_decorations').length);
  const initial = await toggles();
  await page.clock.fastForward(6 * 60_000);
  await selected(2);
  await page.clock.fastForward(60_000);
  await selected(3);
  await page.clock.fastForward(sevenMinutes);
  await selected(1);
  assert.equal(await writes(), saved, 'runtime slides must not write preferences');
  assert.equal(await toggles(), initial, 'keep the integrated caption between slides');
  await gallery.getByLabel('壁纸 2 参与切换').uncheck();
  await gallery.getByLabel('壁纸切换方式').selectOption('shuffle');
  await page.waitForFunction(() => window.wallpaper?.rotation?.mode === 'shuffle');
  await page.clock.fastForward(sevenMinutes);
  await selected(3);
  await gallery.getByLabel('壁纸切换方式').selectOption('startup');
  assert.equal(await interval.count(), 0);
  await page.clock.fastForward(sevenMinutes * 2);
  await selected(3);
  await settings.getByText('关闭背景', { exact: true }).click();
  await page.waitForFunction(() => window.wallpaper?.assetId === null && window.caption.decorated);
  await gallery.getByLabel('移除壁纸 1').click();
  await gallery.getByText('确认移除').click();
  await gallery.getByLabel('使用壁纸 3').waitFor({ state: 'detached' });
  await page.locator('.settings-footer').getByText('完成', { exact: true }).click();
  await openGallery();
  await gallery.getByLabel('使用壁纸 2').click();
  await selected(2);
  assert.equal(await gallery.locator('img').count(), 2);
  // Start a fresh shell with a saved random-on-start rotation. A resize or
  // refreshing the appearance must not re-roll the initial choice.
  await page.addInitScript(() => {
    window.wallpaper = { region: 'workbench', assetId: 'black', opacity: 0.4, overlay: 0.4,
      rotation: { mode: 'startup', intervalMinutes: 15, assetIds: ['black', 'white'] } };
    Math.random = () => 0.75;
  });
  await page.reload();
  await page.locator('.window-controls').waitFor();
  await page.evaluate(() => { Math.random = () => 0; window.dispatchEvent(new Event('horizon:appearance-changed')); });
  await page.waitForFunction(() => window.calls.filter(c => c.method === 'appearance_get').length > 1);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === 'appearance_background_read' &&
    !c.params.thumbnail).map(c => c.params.previewToken)), ['white']);
  assert.equal(await writes(), 0);
  await page.close();
}

async function verifyWallpaper() {
  const page = await open(true, false);
  const controls = page.locator('.window-controls');
  const setWallpaper = async (region, assetId = 'white') => {
    const previous = await page.evaluate(({ region, assetId }) => {
      const image = document.documentElement.style.getPropertyValue('--background-image');
      window.wallpaper = region ? { region, assetId, opacity: 0.4, overlay: 0.4 } : null;
      window.dispatchEvent(new Event('horizon:appearance-changed'));
      return image;
    }, { region, assetId });
    await page.waitForFunction(({ region, previous }) => {
      const root = document.documentElement;
      return root.dataset.background === (region || 'none') && root.style.getPropertyValue('--background-image') !== previous;
    }, { region, previous });
    await controls.waitFor({ state: region === 'workbench' ? 'visible' : 'hidden' });
    assert.equal(await page.evaluate(() => window.caption.decorated), region !== 'workbench');
  };

  // Measure actual composited pixels, including an opaque canvas added by an
  // unknown extension. Computed background-color alone misses these regressions.
  await page.evaluate(() => {
    const content = document.querySelector('.cm-content');
    content.style.minWidth = '2000px';
    content.style.minHeight = '1600px';
    const canvas = document.createElement('canvas');
    canvas.id = 'opaque-extension';
    canvas.style.cssText = 'position:absolute; right:50px; bottom:60px; width:100px; height:50px; z-index:31';
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#303030';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    document.querySelector('.editor-region').append(canvas);
  });
  const samples = async () => {
    await page.evaluate(async () => {
      const image = new Image();
      image.src = document.documentElement.style.getPropertyValue('--background-image').slice(5, -2);
      await image.decode();
    });
    const png = await page.screenshot({ animations: 'disabled' });
    return page.evaluate(async data => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + data;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const selectors = ['.topbar-space', '.sidebar-tabs', '.file-tree-row.selected', '.document-tabs', '.document-tab.active', '.cm-scroller', '#opaque-extension', '.statusbar'];
      const { x, y, right, bottom, width, height } = document.querySelector('.cm-scroller').getBoundingClientRect();
      const areas = selectors.map(selector => [selector, document.querySelector(selector).getBoundingClientRect()]);
      areas.push(['vertical scrollbar', { x: right - 4, y, width: 4, height }], ['horizontal scrollbar', { x, y: bottom - 4, width, height: 4 }]);
      return Object.fromEntries(areas.map(([selector, { x, y, width, height }]) => {
        const pixels = ctx.getImageData(x, y, width, height).data;
        let sum = 0;
        for (let i = 0; i < pixels.length; i += 4) sum += pixels[i];
        return [selector, sum / (pixels.length / 4)];
      }));
    }, png.toString('base64'));
  };
  await setWallpaper('workbench', 'black');
  const dark = await samples();
  await setWallpaper('workbench');
  const bright = await samples();
  for (const selector of Object.keys(dark)) assert.ok(bright[selector] - dark[selector] > 20, selector + ' obscures wallpaper');
  assert.match(await page.locator('.cm-scroller').first().evaluate(el => getComputedStyle(el).scrollbarColor), /transparent|rgba\(0, 0, 0, 0\)/);

  await controls.getByLabel('最小化').click();
  await controls.getByLabel('最大化').click();
  await controls.getByLabel('还原窗口').click();
  await controls.getByLabel('关闭窗口').click();
  assert.deepEqual(await page.evaluate(() => window.caption.actions.slice(-4)), ['minimize', 'toggle_maximize', 'toggle_maximize', 'close']);
  // Focus mode leaves one more button to fit beside the caption at 200% zoom.
  await page.locator('.editor-focus').first().click();
  await page.locator('.focus-exit').waitFor();
  for (const width of [1101, 801, 640, 427, 320]) {
    await page.setViewportSize({ width, height: 480 });
    const blocked = await page.locator('.topbar button').evaluateAll(buttons => buttons.filter(button => {
      const r = button.getBoundingClientRect();
      return r.right > innerWidth || r.width < 24 || !button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }).map(button => button.getAttribute('aria-label')));
    assert.deepEqual(blocked, [], 'Windows title bar at ' + width);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('.focus-exit').click();
  for (const [region, asset] of [['sidebar', 'black'], ['editor', 'white'], [null, null]]) {
    await setWallpaper(region, asset);
    const layers = await page.evaluate(() => ['.horizon-app', '.primary-sidebar', '.editor-region']
      .filter(selector => getComputedStyle(document.querySelector(selector), '::after').backgroundImage !== 'none'));
    assert.deepEqual(layers, region === 'sidebar' ? ['.primary-sidebar'] : region === 'editor' ? ['.editor-region'] : []);
  }
  await page.close();
}

async function verifyLayout() {
  const page = await open(true);
  const toggleSide = page.locator('.topbar [aria-label="切换侧栏"]');
  const toggleAI = page.locator('.topbar [aria-label="AI 助手"]');
  const side = page.locator('.primary-sidebar');
  const ai = page.locator('.auxiliary-panel');
  const resize = width => page.setViewportSize({ width, height: 480 });
  const check = async (left, right) => {
    await side.waitFor({ state: left ? 'visible' : 'hidden' });
    await ai.waitFor({ state: right ? 'visible' : 'hidden' });
    assert.equal(await toggleSide.getAttribute('aria-expanded'), String(left));
    assert.equal(await toggleAI.getAttribute('aria-expanded'), String(right));
  };
  await check(true, false);
  for (const width of [640, 959, 960]) {
    await resize(width);
    await check(false, false);
    await toggleSide.click();
    await check(true, false);
    await toggleAI.click();
    await check(false, true);
    await page.keyboard.press('Escape');
    await check(false, false);
    assert.equal(await toggleAI.evaluate(el => el === document.activeElement), true);
    await toggleAI.click();
    await toggleSide.click();
    await check(true, false);
    await page.keyboard.press('Escape');
    await check(false, false);
    assert.equal(await toggleSide.evaluate(el => el === document.activeElement), true);
  }
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.method === 'session_update' && c.params.layout).length), 0);
  // Escape dismisses only the inner action. An obscured editor cannot steal Ctrl+Tab.
  await page.keyboard.press('Meta+b');
  await check(true, false);
  await page.getByRole('button', { name: '新建文件', exact: true }).click();
  const editing = page.locator('.tree-edit input');
  await editing.waitFor();
  await page.keyboard.press('Escape');
  await editing.waitFor({ state: 'hidden' });
  await check(true, false);
  assert.equal(await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Tab', ctrlKey: true, cancelable: true,
  }))), true);
  await page.keyboard.press('Meta+Shift+f');
  const search = page.locator('.project-search input').first();
  await search.fill('keep this draft');
  await toggleAI.click();
  await check(false, true);
  await toggleSide.click();
  await check(true, false);
  assert.equal(await search.inputValue(), 'keep this draft');
  await page.locator('.sidebar-tabs').getByText('文件').click();
  await page.locator('.file-tree-scroll').getByText('index.ts').click();
  await check(false, false);
  await resize(961);
  await check(true, false);
  await toggleAI.click();
  await check(true, true);
  await resize(640);
  await check(false, true);
  await page.locator('.drawer-backdrop').click({ position: { x: 15, y: 50 } });
  await check(false, false);
  await resize(1280);
  await check(true, true);
  await page.locator('.editor-focus').click();
  await check(false, false);
  await toggleAI.click();
  await check(false, true);
  await toggleSide.click();
  await check(true, false);
  await page.keyboard.press('Escape');
  await check(false, false);
  await page.locator('.focus-exit').click();
  await check(true, true);
  await toggleAI.click();
  await resize(640);
  await check(false, false);
  for (const skin of skins) {
    const layout = manifests.find(m => m.id === 'horizon.layout.' + skin).contributes.layouts[0];
    await page.evaluate(name => {
      window.skin = name;
      window.wallpaper = { region: 'workbench', assetId: 'gray', opacity: 0.4, overlay: 0.4 };
      window.dispatchEvent(new Event('horizon:appearance-changed'));
    }, skin);
    await page.waitForFunction(nav => document.documentElement.dataset.layout === nav &&
      document.documentElement.dataset.background === 'workbench', layout.navigation);
    await toggleSide.click();
    await check(true, false);
    const toolbar = page.locator('.file-explorer-toolbar');
    await toolbar.waitFor();
    const clipped = await toolbar.evaluate(el => {
      const box = el.closest('.primary-sidebar').getBoundingClientRect();
      return Array.from(el.querySelectorAll('button')).filter(button => {
        const r = button.getBoundingClientRect();
        return r.width < 24 || r.height < 24 || r.right > box.right || r.left < box.left || r.bottom > box.bottom;
      }).map(button => button.title || button.innerText);
    });
    assert.deepEqual(clipped, [], skin);
    // macOS allows a 640 x 480 window at up to 200% page zoom. Test the
    // resulting CSS viewport, including native title bar controls and drawers.
    for (const [width, height] of [[427, 320], [366, 274], [320, 240]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const blocked = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('.topbar > button, .file-explorer-toolbar button')];
        return buttons.filter(button => {
          const r = button.getBoundingClientRect();
          const center = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          return r.left < 0 || r.right > innerWidth || r.width < 24 || r.height < 24 || !button.contains(center);
        }).map(button => button.getAttribute('aria-label') || button.title || button.innerText);
      });
      assert.deepEqual(blocked, [], skin + ' at ' + width + ' x ' + height);
      assert.ok((await page.locator('.file-tree-scroll').boundingBox()).height >= 24, skin + ' needs a scrollable file list');
    }
    await page.keyboard.press('Escape');
    const terminal = page.locator('.topbar .terminal-entry');
    await terminal.click();
    await page.locator('.process-xterm .xterm').waitFor();
    const heights = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const panel = rect('.bottom-panel'), status = rect('.statusbar');
      const shell = rect('.process-xterm');
      return { panel: panel.height, status: status.bottom, editor: rect('.cm-scroller').height,
        overlap: panel.bottom - status.top, shellHeight: shell.height, clipped: shell.bottom - panel.bottom };
    });
    assert.ok(heights.panel >= 64 && heights.status <= 240 && heights.editor >= 16 && heights.overlap <= 0.5 &&
      heights.shellHeight >= 28 && heights.clipped <= 0.5,
      skin + ' at 200% with terminal open ' + JSON.stringify(heights));
    await page.getByRole('button', { name: '最大化终端面板' }).click();
    assert.ok((await page.locator('.bottom-panel').boundingBox()).height > heights.panel, skin + ' maximized terminal');
    await page.getByRole('button', { name: '还原终端面板' }).click();
    assert.equal((await page.locator('.bottom-panel').boundingBox()).height, heights.panel);
    await page.getByRole('button', { name: '隐藏终端面板' }).click();
    await page.locator('.bottom-panel').waitFor({ state: 'hidden' });
    if (skin === 'sand') {
      await page.locator('.topbar [aria-label="设置"]').click();
      const content = page.locator('.settings-modal .settings-content');
      await content.waitFor();
      assert.ok((await content.boundingBox()).height >= 64, 'settings need room to scroll at 200%');
      await page.locator('.settings-footer').getByText('完成', { exact: true }).click();
      await content.waitFor({ state: 'hidden' });
    }
    await resize(640);
    await check(false, false);
    if (skin === 'sand') {
      const nav = page.locator('.project-navigation');
      assert.equal((await nav.boundingBox()).width, 64);
      assert.match(await nav.innerText(), /Dashboard[\s\S]*Docs/);
      await resize(1280);
      await check(true, false);
      assert.equal((await nav.boundingBox()).width, 180);
      await resize(640);
      await check(false, false);
    }
  }
  await page.close();
}

try {
  await build({ root, logLevel: 'error', build: { outDir: output, sourcemap: false } });
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, ignoreDefaultArgs: ['--hide-scrollbars'] });
  const welcome = await open(false);
  const controls = welcome.locator('button:is([aria-label="切换侧栏"],[aria-label="AI 助手"],[aria-label="切换终端"],[aria-label="项目搜索"]), .statusbar > button:first-child');
  assert.equal(await controls.count(), 6);
  assert.equal(await controls.evaluateAll(buttons => buttons.every(b => b.disabled && b.title.includes('项目'))), true);
  await welcome.keyboard.press('Meta+Shift+p');
  await welcome.getByRole('combobox', { name: '搜索命令' }).waitFor();
  await welcome.close();
  await verifyTerminal(open);
  await verifyWallpaper();
  await verifyWallpaperGallery();
  await verifyPages(true);
  await verifyPages(false);
  await verifyPluginScope();
  await verifyLayout();
  assert.deepEqual(errors, []);
  console.log('Workbench navigation passed: welcome, Mac/Windows shortcuts, Git review, plugin scope, wallpaper, Windows caption, focus, drawers, eight layouts, zoomed terminal and settings.');
} finally {
  await browser?.close();
  await rm(output, { recursive: true, force: true });
}
