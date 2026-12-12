import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';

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
    transformCallback() { return ++id; }, unregisterCallback() {},
    async invoke(command, args) {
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
        case 'appearance_get':
          data = { revision: 1, effective: {
            layoutId: 'horizon.layout.' + window.skin, themeId: 'horizon.theme.' + window.skin,
            mode: 'light', geometryByLayout: {}, colorsByTheme: {}, background: { assetId: null, region: 'editor', fit: 'cover', opacity: 0.12, overlay: 0.85, position: { x: 0.5, y: 0.5 } },
          }, effectiveGeometry: { sidebarWidth: innerWidth <= 640 ? 160 : 240 }, layoutSource: 'global', sources: [], notices: [] };
          break;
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
  const scope = center.getByLabel('操作范围', { exact: true });
  // Match Tauri's JSON payload, where an undefined projectId is omitted.
  const writes = () => page.evaluate(() => window.calls.filter(c => ['extension_enable', 'extension_resume', 'extension_project_override', 'extension_stop_apply'].includes(c.method))
    .map(({ method, params }) => ({ method, params: JSON.parse(JSON.stringify(params)) })));
  const expectNotice = async (within, action, next) => {
    const notice = within.locator('.plugin-scope-notice');
    await button(notice, next).waitFor();
    assert.equal(await center.locator('.plugin-scope-notice').count(), 1);
    // Playwright clicks scroll into view automatically. Check the real viewport before clicking.
    for (const target of [notice, button(within, action)]) {
      assert.ok(await target.evaluate(el => {
        const bounds = el.closest('.plugins-page').getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return box.top >= bounds.top && box.bottom <= bounds.bottom && box.left >= bounds.left && box.right <= bounds.right;
      }), 'scope guidance and original action should both be visible without scrolling');
    }
  };
  const enable = button(terminal, '启用');
  await enable.click();
  await expectNotice(terminal, '启用', '切换到所有项目');
  assert.ok((await scope.boundingBox()).y < 0, 'long list should keep the scope selector offscreen');
  // If the user scrolls the notice away, repeating the action must reveal it again.
  await enable.evaluate(el => el.scrollIntoView({ block: 'end' }));
  await enable.click();
  await expectNotice(terminal, '启用', '切换到所有项目');
  await page.keyboard.press('Escape');
  await center.locator('.plugin-scope-notice').waitFor({ state: 'detached' });
  assert.equal(await enable.evaluate(el => el === document.activeElement), true);
  assert.equal(await scope.inputValue(), 'project');

  await enable.click();
  await center.getByLabel('搜索扩展').fill('终端');
  assert.equal(await center.locator('.plugin-scope-notice').count(), 0);
  await button(terminal, '详情').click();
  const details = center.locator('.plugin-detail');
  await button(details, '启用').click();
  await expectNotice(details, '启用', '切换到所有项目');
  await button(details, '切换到所有项目').click();
  await expectNotice(details, '启用', '返回当前项目');
  await button(details, '返回当前项目').click();
  await button(details, '返回已安装').click();

  // The minimum Mac window at 200% zoom leaves a 320 × 240 CSS viewport.
  await page.setViewportSize({ width: 320, height: 240 });
  await enable.click();
  await expectNotice(terminal, '启用', '切换到所有项目');
  await button(terminal, '切换到所有项目').click();
  await expectNotice(terminal, '启用', '返回当前项目');
  assert.equal(await scope.inputValue(), 'global');
  assert.deepEqual(await writes(), []);
  await enable.click();
  await button(terminal, '停用').waitFor();
  const enabled = { method: 'extension_enable', params: { extensionId: 'horizon.terminal', scope: 'global', expectedRevision: 1, enabled: true } };
  assert.deepEqual(await writes(), [enabled]);

  await page.setViewportSize({ width: 960, height: 480 });
  await scope.selectOption('project');
  await center.getByRole('tab', { name: '发现扩展' }).click();
  const categories = center.getByLabel('扩展分类');
  await button(categories, 'Git').click();
  const gitCard = center.locator('.plugin-card').filter({ has: page.getByText('Git', { exact: true }) });
  await button(gitCard, '恢复').click();
  await expectNotice(gitCard, '恢复', '切换到所有项目');
  await button(categories, '全部').click();
  assert.equal(await center.locator('.plugin-scope-notice').count(), 0);

  await center.getByRole('tab', { name: '运行状态' }).click();
  const git = center.locator('.plugin-runtime article').filter({ has: page.getByText('Git', { exact: true }) });
  await button(git, '恢复').click();
  await expectNotice(git, '恢复', '切换到所有项目');
  await button(git, '切换到所有项目').click();
  await expectNotice(git, '恢复', '返回当前项目');
  assert.deepEqual(await writes(), [enabled]);
  await button(git, '恢复').click();
  await button(git, '恢复').waitFor({ state: 'detached' });
  assert.deepEqual(await writes(), [enabled, {
    method: 'extension_resume', params: { extensionId: 'horizon.git', scope: 'global', expectedRevision: 1 },
  }]);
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
      window.dispatchEvent(new Event('horizon:appearance-changed'));
    }, skin);
    await page.waitForFunction(nav => document.documentElement.dataset.layout === nav, layout.navigation);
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
  browser = await chromium.launch();
  const welcome = await open(false);
  const controls = welcome.locator('button:is([aria-label="切换侧栏"],[aria-label="AI 助手"],[aria-label="切换终端"],[aria-label="项目搜索"]), .statusbar > button:first-child');
  assert.equal(await controls.count(), 6);
  assert.equal(await controls.evaluateAll(buttons => buttons.every(b => b.disabled && b.title.includes('项目'))), true);
  await welcome.keyboard.press('Meta+Shift+p');
  await welcome.getByRole('combobox', { name: '搜索命令' }).waitFor();
  await welcome.close();
  await verifyPages(true);
  await verifyPages(false);
  await verifyPluginScope();
  await verifyLayout();
  assert.deepEqual(errors, []);
  console.log('Workbench navigation passed: welcome, Mac/Windows shortcuts, Git review, plugin scope, focus, drawers, eight layouts, zoomed terminal and settings.');
} finally {
  await browser?.close();
  await rm(output, { recursive: true, force: true });
}
