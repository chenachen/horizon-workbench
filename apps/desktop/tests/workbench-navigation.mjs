import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { verifyButtonStyles } from './button-styles.mjs';
import { verifyDiffEditor } from './git-diff-editor.mjs';
import { verifyEditorMenu } from './editor-menu.mjs';
import { verifyEditorSearch } from './editor-search.mjs';
import { verifyEditorTabs } from './editor-tabs.mjs';
import { verifyFileNavigation } from './file-navigation.mjs';
import { verifyLaunchLogs, verifyTerminal } from './terminal.mjs';
import { verifyUnsavedSettings } from './unsaved-settings.mjs';

// Exercise the production shell, including lazy chunks and all layout rules.
// Only the Tauri boundary is replaced. No project, remote or model is used.
const root = fileURLToPath(new URL('../', import.meta.url));
const output = await mkdtemp(join(tmpdir(), 'horizon-workbench-'));
const skins = ['mist', 'paper', 'orbit', 'graphite', 'celadon', 'iris', 'sand', 'aurora'];
const manifests = await Promise.all([
  'editor', 'files', 'search', 'git', 'terminal', 'agent', ...skins.flatMap(id => ['theme.' + id, 'layout.' + id]),
].map(async name => JSON.parse(await readFile(join(root, '../../packages/plugins/builtins/horizon.' + name, 'manifest.json'), 'utf8'))));

function mockHost({ manifests, diffFixture, active, mac, restrictions, readOnly, editorTabs, dark, recent, projectNames = ['Horizon', 'Dashboard', 'Docs'] }) {
  Object.defineProperty(navigator, 'platform', { value: mac ? 'MacIntel' : 'Win32' });
  Object.defineProperty(navigator, 'userAgent', { value: mac ? 'Macintosh' : 'Windows' });
  window.isTauri = true;
  window.calls = [];
  if (diffFixture) window.globalSettings = diffFixture.settings;
  window.skin = 'mist';
  const wallpapers = new Map();
  let appearanceRevision = 1;
  const minimapConfig = { revision: 1, user: {}, workspace: {} };
  window.caption = { decorated: true, maximized: false, actions: [] };
  // Keep restricted extensions at the end of the installed list in this fixture.
  if (restrictions) manifests.sort((a, b) => Number(!!restrictions[a.id]) - Number(!!restrictions[b.id]));
  const projects = projectNames.map((displayName, index) => ({
    id: 'p' + index, workspaceId: 'w', displayName, rootDisplayPath: '/demo/' + index,
    lastOpenedAt: recent ? new Date(1700000000000 - index * 1000).toISOString() : undefined,
    pinned: false, state: !index && active ? 'active' : 'registered', revision: 1,
  }));
  const files = (editorTabs ?? ['index.ts']).map((displayPath, i) => ({
    fileId: i ? 'f' + i : 'f', projectId: 'p0', displayPath,
  }));
  const file = files[0];
  const reviewFile = { ...file, displayPath: ['packages', 'desktop', 'src', 'features', 'git', 'index.ts'].join(mac ? '/' : '\\') };
  const session = {
    schemaVersion: 1, revision: 1, activeFileId: 'f', expandedEntryIds: [], searchDraft: '', commitDraft: '',
    layout: { panels: { primarySidebar: { visible: true, activeViewId: 'files' }, auxiliary: { visible: false } }, focusMode: false },
    tabs: files.map(({ fileId, displayPath }) => ({ fileId, displayPath, pinned: true, selection: { anchor: 0, head: 0 }, scrollTop: 0 })),
  };
  let id = 0;
  const callbacks = new Map();
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.wallpaperLoads = [];
  window.__TAURI_INTERNALS__ = {
    convertFileSrc(token, scheme) {
      if (scheme !== 'horizon-wallpaper') throw new Error('Unexpected image scheme');
      const thumb = token.startsWith('thumb-');
      if (!thumb) window.wallpaperLoads.push(token);
      const canvas = document.createElement('canvas');
      if (token === 'white') canvas.height = 120;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = thumb ? token.slice(6) : token;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL();
    },
    metadata: { currentWindow: { label: 'main' } },
    transformCallback(callback) { callbacks.set(++id, callback); return id; },
    unregisterCallback(key) { callbacks.delete(key); },
    async invoke(command, args) {
      if (command.startsWith('plugin:window|')) {
        const action = command.split('|')[1];
        if (action === 'is_decorated') return window.caption.decorated;
        if (action === 'is_maximized') return window.caption.maximized;
        if (action === 'set_decorations' && window.caption.decorated !== args.value) {
          window.caption.decorated = args.value;
          window.dispatchEvent(new Event('resize'));
        }
        if (action === 'toggle_maximize') {
          window.caption.maximized = !window.caption.maximized;
          window.dispatchEvent(new Event('resize'));
        }
        window.caption.actions.push(action);
        return;
      }
      if (command === 'plugin:event|listen' && args.event === 'horizon:closeRequested') {
        window.requestClose = () => callbacks.get(args.handler)({ payload: {} });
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
        case 'project_activate':
          if (window.pauseActivation) await window.pauseActivation;
          data = { project: projects.find(p => p.id === params.projectId), projectEpoch: 1,
            session: params.projectId === 'p0' ? session : { ...session, tabs: [], activeFileId: null } };
          break;
        case 'project_close_plan':
          data = window.nextClosePlan ?? { planId: 'close', dirtyDocuments: ['d'], documents: [{ documentId: 'd', file, editorRevision: 1, state: 'dirty' }], resources: [] };
          break;
        case 'session_get': data = session; break;
        case 'settings_get': data = { revision: window.settingsRevision ?? 1, global: { ...window.globalSettings }, effective: { ...window.globalSettings }, overrides: {}, sources: {} }; break;
        case 'settings_patch':
          if (params.scope === 'global') {
            window.globalSettings = { ...window.globalSettings, ...params.set };
            for (const key of params.unset ?? []) delete window.globalSettings[key];
          }
          window.settingsRevision = (window.settingsRevision ?? 1) + 1;
          break;
        case 'appearance_patch':
          if (params.expectedRevision !== appearanceRevision) throw new Error('stale appearance');
          window.wallpaper = params.changes[0].value;
          appearanceRevision++;
          // Return the same snapshot as a subsequent read.
        case 'appearance_get':
          data = { revision: appearanceRevision, effective: {
            layoutId: 'horizon.layout.' + window.skin, themeId: 'horizon.theme.' + window.skin,
            mode: dark || window.wallpaper ? 'dark' : 'light', geometryByLayout: {}, colorsByTheme: {}, background: {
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
        case 'extension_list':
          data = { items: manifests.map(manifest => ({
            id: manifest.id, manifest, revision: 1, installedVersion: '0.1.0', installState: 'installed',
            enabledUser: true, workspaceOverride: 'inherit', effectiveEnabled: true, runState: 'active',
            activationId: params.projectId ? manifest.id + '-' + params.projectId : null,
            ownedResourceCount: 0, dependents: [], uiReclaim: 'retainedModule',
            ...(manifest.id === 'horizon.minimap' && { revision: minimapConfig.revision, workspaceId: 'w' }),
            ...restrictions?.[manifest.id],
          })) };
          break;
        case 'extension_enable': case 'extension_resume':
          if (restrictions) delete restrictions[params.extensionId];
          break;
        case 'extension_config_get':
          data = { ...minimapConfig, schema: manifests.find(item => item.id === params.extensionId)?.contributes.settings };
          break;
        case 'extension_config_set':
          if (params.extensionId !== 'horizon.minimap' || params.expectedRevision !== minimapConfig.revision) throw new Error('stale minimap settings');
          if (params.value == null) delete minimapConfig[params.scope][params.key];
          else minimapConfig[params.scope][params.key] = params.value;
          minimapConfig.revision++;
          break;
        case 'service_subscribe':
          if (params.topics.includes('horizon.settings.v1')) window.emitSettings = change => args.channel.onmessage(change);
          if (params.topics.includes('horizon.document.v1') && params.topics.includes('horizon.files.v1')) {
            window.notifyEditor = (entityId, fileChange) => args.channel.onmessage({ scope, entityId, fileChange, change: 'invalidate' });
          }
          data = { subscriptionId: 's' + ++id, snapshots: [] };
          break;
        case 'process_list':
          data = { items: [{ processInstanceId: 'process', terminalSessionId: 'session', owner: { projectId: 'p0' },
            title: 'zsh', state: 'running', pid: 12345, revision: 1, cwd: '/demo/very/long/project/path/that/wraps/onto/several/lines' }] };
          break;
        case 'terminal_attach_view': data = { viewSubscriptionId: 'view' }; break;
        case 'launch_profile_list': case 'launch_list': case 'credential_list':
        case 'agent_connections_list': case 'agent_sessions_list':
        case 'recovery_list': data = { items: [] }; break;
        case 'resource_list': data = { items: window.projectResources ?? [] }; break;
        case 'path_query': data = { items: window.quickResults ?? [], generation: params.generation, truncated: false }; break;
        case 'directory_list':
          data = window.listDirectory ? await window.listDirectory(params)
            : { entries: [{ entryId: 'f', name: 'index.ts', kind: 'file', file }, ...(window.treeExtras ?? [])], nextCursor: null };
          break;
        case 'file_stat': data = { revision: { token: 'r' } }; break;
        case 'document_open':
          if (window.pauseDocument?.id === params.fileId) await window.pauseDocument.ready;
          data = { mode: 'editor', text: diffFixture?.text ?? 'let x = 1;', simplified: false, meta: {
            documentId: editorTabs ? 'd-' + params.fileId : 'd', file: files.find(f => f.fileId === params.fileId) ?? window.extraFiles?.[params.fileId] ?? file,
            editorRevision: 0, baseDiskRevision: { byteLength: '10', token: 'r', contentHash: 'abc' },
            encoding: 'utf8', eol: 'lf', state: 'clean', readOnly,
          } };
          break;
        case 'document_close': data = { closed: true }; break;
        case 'document_save': data = { savedEditorRevision: params.editorRevision, diskRevision: params.expectedDiskRevision }; break;
        case 'extension_read_grammar': data = diffFixture?.grammar; break;
        case 'git_status':
          data = { repoId: 'p0', repoToken: 't', head: { state: 'branch', name: 'demo', oid: 'abcd' },
            generation: 1, upstream: null, truncated: false, files: window.gitChanges ?? [{ file: reviewFile, kind: 'ordinary', index: 'M', worktree: '.' }] };
          break;
        case 'git_branches': data = { repoToken: 't', items: [], remotes: [] }; break;
        case 'git_diff': data = { repoToken: 't', diffId: 'diff', patch: diffFixture?.patch ?? '@@ -1 +1 @@\n-old\n+new\n', added: 1, removed: 1, nextCursor: null }; break;
      }
      if (command === 'horizon_start') {
        const taskId = 'task' + ++id, result = data;
        data = { taskId, requestId, state: 'queued', cancelMode: 'stop' };
        if (method === 'search_start') {
          let seq = 0;
          window.emitSearch = payload => args.channel.onmessage({ seq: ++seq, taskId, requestId, scope, payload });
        } else setTimeout(() => args.channel.onmessage({ seq: 1, taskId, requestId, scope, payload: { type: 'terminal', state: 'succeeded', result } }), 0);
      }
      return { ok: true, data, requestId };
    },
  };
}

const errors = [];
let browser;
async function open(active, mac = true, restrictions, { readOnly = false, launcher = false, diffFixture, editorTabs, dark = false, projectNames, recent = false, vue = false } = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => { errors.push(error.message); console.error(error); });
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()); });
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== 'http://localhost') return route.abort();
    return route.fulfill({ path: join(output, pathname === '/' ? 'index.html' : pathname) });
  });
  const installed = launcher ? [...manifests, JSON.parse(await readFile(join(root, '../../packages/plugins/builtins/horizon.launch/manifest.json'), 'utf8'))] : [...manifests];
  if (vue) installed.push(JSON.parse(await readFile(join(root, '../../packages/plugins/builtins/horizon.language.vue/manifest.json'), 'utf8')));
  if (restrictions?.['horizon.minimap']) {
    installed.push(JSON.parse(await readFile(join(root, '../../packages/plugins/builtins/horizon.minimap/manifest.json'), 'utf8')));
  }
  if (diffFixture) {
    const directory = join(root, '../../packages/plugins/builtins/horizon.language.javascript');
    diffFixture.grammar = JSON.parse(await readFile(join(directory, 'syntaxes/typescript.tmLanguage.json'), 'utf8'));
    installed.push(JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')));
  }
  await page.addInitScript(mockHost, { manifests: installed, diffFixture, active, mac, restrictions, readOnly, editorTabs, dark, projectNames, recent });
  await page.goto('http://localhost/');
  await page.locator(active ? '.cm-content' : '.welcome').first().waitFor();
  return page;
}

async function verifySmallWindowPages() {
  const projectNames = ['a-very-long-project-name-that-must-not-overlap-the-open-icon', 'Web', 'Tools', 'Docs', 'Server'];
  const page = await open(false, false, undefined, { projectNames, recent: true });
  try {
    await page.setViewportSize({ width: 640, height: 480 });
    const visible = async selector => {
      const element = page.locator(selector).first();
      await element.waitFor();
      assert.ok(await element.evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), selector + ' should be reachable without scrolling');
    };
    await visible('.recent-projects button:last-child');
    await visible('.welcome .all-projects');
    assert.ok(await page.locator('.recent-copy strong').first().evaluate(el =>
      el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'));
    await page.locator('.welcome-actions .primary-button').click();
    await visible('.project-setup-modal .form-actions button:last-child');
    await page.keyboard.press('Escape');
    await page.locator('.welcome .all-projects').click();
    await visible('.project-card:nth-child(2) .project-card-open');
    await page.locator('.overview-toolbar input').fill('no-such-project');
    await page.locator('.overview-empty').waitFor();
    assert.equal(await page.locator('.overview-recent').count(), 0);
    await page.locator('.plugin-entry').first().click();
    await visible('.plugin-card .plugin-manage');
    await page.getByRole('tab', { name: '发现扩展' }).click();
    await visible('.plugin-card .plugin-title-link');
  } finally {
    await page.close();
  }
}

async function verifyDiffHeader(page, mac) {
  const surface = page.locator('.git-diff-surface');
  const bar = surface.locator('.git-diff-header');
  const filename = bar.locator('.git-diff-filename');
  await bar.locator('.git-diff-counts').waitFor();
  assert.equal(await filename.textContent(), 'index.ts');
  assert.equal(await filename.getAttribute('title'), ['packages', 'desktop', 'src', 'features', 'git', 'index.ts'].join(mac ? '/' : '\\'));
  assert.equal(await bar.locator('.git-diff-counts').textContent(), '+1−1');
  assert.equal(await surface.getByRole('button', { name: '关闭差异' }).count(), 1);
  for (const width of [920, 560, 360]) {
    await surface.evaluate((node, width) => { node.style.width = width + 'px'; }, width);
    await bar.getByText(width >= 800 ? 'HEAD' : '已暂存', { exact: true }).waitFor();
    if (width >= 800) await bar.getByText('暂存区', { exact: true }).waitFor();
    const layout = await surface.evaluate(node => {
      const header = node.querySelector('.git-diff-header');
      const viewport = node.querySelector('.git-diff-viewport');
      return {
        offset: viewport.getBoundingClientRect().top - node.getBoundingClientRect().top,
        overflow: header.scrollWidth - header.clientWidth,
        actions: [...header.querySelectorAll('button')].filter(el => el.clientWidth > 0).map(el => el.getAttribute('aria-label')),
      };
    });
    assert.equal(layout.offset, 40);
    assert.equal(layout.overflow, 0);
    assert.deepEqual(layout.actions, ['折叠未更改区域', '切换行内或并排差异', '取消暂存', '打开文件', '关闭差异']);
  }
  await surface.evaluate(node => node.style.removeProperty('width'));
}

async function verifyChangeTree() {
  const page = await open(true, false);
  await page.evaluate(() => {
    const item = (fileId, displayPath, index = '.', worktree = 'M') => ({
      file: { projectId: 'p0', fileId, displayPath }, kind: 'ordinary', index, worktree,
    });
    window.gitChanges = [
      item('one', 'packages\\alpha\\src\\index.ts', 'M'),
      item('two', 'packages/beta/src/index.ts'),
      item('root', 'README.md'),
      ...Array.from({ length: 155 }, (_, i) => item('f' + i, 'src/f' + i + '.ts')),
    ];
  });
  await page.locator('.sidebar-tabs').getByText('Git').click();
  await page.getByRole('button', { name: '刷新 Git 状态', exact: true }).click();
  const groups = page.locator('.git-file-group');
  const staged = groups.first(), disk = groups.last();
  const folder = disk.getByRole('button', { name: 'packages/alpha/src', exact: true });
  await folder.waitFor();
  await folder.locator('.folder-kind-source[data-open=true]').waitFor();
  assert.equal(await folder.locator('.git-folder-label').textContent(), 'alpha/src');
  assert.equal(await disk.locator('.git-file-label').first().innerText(), 'index.ts');
  const stageFolder = disk.getByRole('button', { name: '暂存目录 packages/alpha/src', exact: true });
  await folder.hover();
  await stageFolder.waitFor();
  assert.equal(await folder.evaluate(button => button.parentElement.scrollWidth <= button.parentElement.clientWidth), true);
  await page.mouse.move(0, 0);
  await stageFolder.waitFor({ state: 'hidden' });
  await folder.press('Tab');
  assert.equal(await page.locator(':focus').getAttribute('aria-label'), '放弃目录 packages/alpha/src 的未暂存更改');
  await page.keyboard.press('Tab');
  assert.equal(await stageFolder.evaluate(button => button === document.activeElement), true);
  await folder.click();
  assert.equal(await folder.getAttribute('aria-expanded'), 'false');
  await folder.locator('.folder-kind-source[data-open=false]').waitFor();
  assert.equal(await staged.locator('.git-file-name').count(), 1);
  await disk.locator('.git-file-name').first().click();
  await page.locator('.git-diff-line').first().waitFor();
  assert.equal(await disk.locator('[aria-current=true]').getAttribute('title'), 'packages/beta/src/index.ts');
  const request = () => page.evaluate(() => window.calls.filter(c => c.method === 'git_diff').at(-1)?.params);
  assert.equal((await request()).fileId, 'two');
  await staged.locator('.git-file-name').click();
  await page.waitForFunction(() => window.calls.filter(c => c.method === 'git_diff').at(-1)?.params.base === 'headToIndex');
  assert.equal((await request()).fileId, 'one');
  assert.equal(await disk.locator('[aria-current=true]').count(), 0);
  await folder.click();
  await disk.locator('.git-load-more').click();
  assert.equal(await disk.locator('.git-file-name').count(), 158);
  await page.getByRole('button', { name: '以列表显示更改' }).click();
  assert.equal(await page.locator('.git-change-folder').count(), 0);
  assert.equal(await disk.locator('.git-file-label small').first().innerText(), 'packages/alpha/src');
  await page.locator('.sidebar-tabs').getByText('文件', { exact: true }).click();
  await page.locator('.sidebar-tabs').getByText('Git').click();
  await page.getByRole('button', { name: '以树形显示更改' }).click();
  await page.locator('.git-change-folder').first().waitFor();
  await page.close();
}

async function verifyProjectSwitch() {
  const page = await open(true, false);
  const drain = () => page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return window.calls.splice(0);
  });
  const boot = await drain();
  assert.equal(boot.filter(c => c.method === 'appearance_get').length, 1);
  assert.deepEqual(boot.filter(c => c.method === 'settings_get').map(c => c.params.projectId ?? null), [null, 'p0']);
  await page.locator('.sidebar-tabs').getByText('Git').click();
  await page.locator('.git-file-name').first().waitFor();
  assert.equal((await drain()).filter(c => c.method === 'extension_list').length, 1);

  await page.locator('.topbar .terminal-entry').click();
  await page.locator('.process-xterm .xterm').waitFor();
  await page.getByRole('button', { name: '隐藏终端面板' }).click();
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click();
  await page.waitForFunction(() => window.calls.some(c => c.method === 'agent_sessions_list'));
  await page.getByRole('button', { name: '隐藏 AI 面板' }).click();
  assert.equal((await drain()).filter(c => c.method === 'extension_list').length, 2);

  // Switch back and forth after both plugin scopes are warm. No inherited
  // sidebar or hidden auxiliary panel may issue reads in the new project.
  for (const index of [1, 0, 1]) {
    await page.locator('.project-button').nth(index).click();
    const method = index === 1 ? 'directory_list' : 'git_status';
    await page.waitForFunction(method => window.calls.some(c => c.method === method), method);
    const calls = await drain();
    const unwanted = ['agent_connections_list', 'agent_sessions_list', 'agent_preferences_get', 'process_list',
      'terminal_profiles', 'terminal_attach_view', index === 1 ? 'git_status' : 'directory_list'];
    assert.deepEqual(calls.filter(c => unwanted.includes(c.method)), []);
    assert.equal(calls.filter(c => c.method === method).length, 1);
  }
  await page.evaluate(() => {
    window.settingsRevision = 2;
    for (let i = 0; i < 5; i++) window.emitSettings({ entityId: 'global', entityRevision: 2 });
  });
  await page.waitForFunction(() => window.calls.filter(c => c.method === 'settings_get').length >= 2);
  assert.deepEqual((await drain()).filter(c => c.method === 'settings_get').map(c => c.params.projectId ?? null), [null, 'p1']);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('horizon:settings-changed', { detail: { refreshedProject: null } })));
  assert.equal((await drain()).filter(c => c.method === 'settings_get').length, 0);
  await page.close();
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
    if (button === '.git-file-name') await verifyDiffHeader(page, mac);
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

async function verifyMinimapEntry() {
  const text = await readFile(join(root, 'src/features/editor/minimap.ts'), 'utf8');
  const page = await open(true, false, {
    'horizon.minimap': { enabledUser: false, effectiveEnabled: false, activationId: null, runState: 'stopped' },
  }, { dark: true, editorTabs: ['src/features/editor/minimap.ts'], diffFixture: { text } });
  try {
    const map = page.locator('.cm-minimap');
    assert.equal(await map.count(), 0);
    await page.locator('.plugin-entry').first().click();
    const center = page.locator('.plugin-center');
    await center.getByRole('tab', { name: '发现扩展' }).click();
    await center.getByRole('button', { name: '阅读', exact: true }).click();
    await center.getByLabel('搜索扩展').fill('minimap');
    const card = center.locator('.plugin-card').filter({ hasText: '代码缩略图' });
    await card.getByRole('button', { name: '启用', exact: true }).click();
    await card.locator('.plugin-manage').waitFor();
    await center.getByRole('button', { name: '返回工作台' }).click();
    await map.waitFor();
    await page.locator('.cm-content [class*="cm-tm-fg-"]').first().waitFor();
    const scroller = page.locator('.cm-scroller');
    const box = await map.boundingBox();
    const right = await scroller.evaluate(el => el.getBoundingClientRect().left + el.clientWidth);
    assert.ok(Math.abs(box.x + box.width - right) < 1, 'map ends at the scrollbar');
    const naturalHeight = text.split('\n').length * 2;
    assert.equal(box.height, Math.min(naturalHeight, await scroller.evaluate(el => el.clientHeight)));
    await page.setViewportSize({ width: 1280, height: 480 });
    const reducedHeight = await scroller.evaluate(el => el.clientHeight);
    assert.ok(reducedHeight < box.height);
    assert.equal((await map.boundingBox()).height, reducedHeight);
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal((await map.boundingBox()).height, box.height);
    await page.mouse.click(box.x + 20, box.y + 150);
    await page.waitForFunction(() => document.querySelector('.cm-scroller').scrollTop > 0);
    if (process.env.HORIZON_MINIMAP_SCREENSHOTS) {
      await page.waitForFunction(() => {
        const canvas = document.querySelector('.cm-minimap canvas');
        const { width, height } = canvas;
        const data = canvas.getContext('2d').getImageData(0, height - 30, width, 30).data;
        const colors = new Set();
        for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255) colors.add(data[i]);
        return colors.size >= 3;
      });
      await page.screenshot({ path: join(process.env.HORIZON_MINIMAP_SCREENSHOTS, 'minimap-workbench.png') });
    }
    await page.locator('.plugin-entry').first().click();
    await center.getByRole('button', { name: '代码缩略图（Minimap）', exact: true }).click();
    await center.getByRole('button', { name: '插件设置', exact: true }).click();
    const settings = center.locator('.plugin-config');
    assert.equal(await settings.getByLabel('显示方式', { exact: true }).inputValue(), '按比例滚动');
    assert.equal(await settings.getByLabel('最大高度', { exact: true }).inputValue(), '编辑区高度');
    if (process.env.HORIZON_MINIMAP_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.HORIZON_MINIMAP_SCREENSHOTS, 'minimap-settings.png') });
    }
    await settings.getByLabel('设置范围').selectOption('workspace');
    await settings.getByLabel('最大高度', { exact: true }).selectOption('160 px');
    await settings.getByRole('button', { name: '保存 最大高度' }).click();
    await settings.getByText('当前工作区覆盖').waitFor();
    await center.getByRole('button', { name: '返回工作台' }).click();
    await page.waitForFunction(() => document.querySelector('.cm-minimap')?.clientHeight === 160);
    await page.setViewportSize({ width: 640, height: 480 });
    await page.waitForFunction(() => document.querySelector('.cm-minimap').clientWidth < 120);
    assert.equal((await map.boundingBox()).height, 160);
  } finally { await page.close(); }
}

async function verifyPluginScope() {
  const page = await open(true, true, {
    'horizon.terminal': { enabledUser: false, effectiveEnabled: false, activationId: null, runState: 'stopped' },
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

async function verifyEditorShellChanges() {
  const page = await open(true, false);
  try {
    await page.locator('.nav-search').click();
    const query = page.getByLabel('搜索文本');
    await query.focus();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await cdp.send('Input.insertText', { text: '中' });
    await cdp.detach();
    await page.waitForFunction(() => window.calls.some(c => c.method === 'search_start'));
    assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === 'search_start').map(c => c.params.query)), ['中']);

    await page.setViewportSize({ width: 1100, height: 800 });
    await page.getByRole('button', { name: 'AI 助手', exact: true }).click();
    await page.locator('.drawer-backdrop').waitFor();
    assert.ok(await page.locator('.editor-region').evaluate(el => el.inert));
    await page.keyboard.press('Escape');
    await page.locator('.auxiliary-panel').waitFor({ state: 'hidden' });

    await page.locator('.project-button').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: '休眠项目' }).click();
    await page.getByLabel('放弃本次未保存编辑').check();
    await page.evaluate(() => {
      window.nextClosePlan = { planId: 'changed', dirtyDocuments: ['extra'], resources: [],
        documents: [{ documentId: 'extra', editorRevision: 1, state: 'dirty', file: { projectId: 'p0', fileId: 'extra', displayPath: 'extra.ts' } }] };
    });
    await page.getByRole('button', { name: '休眠项目', exact: true }).click();
    await page.locator('.stop-documents').getByText('extra.ts').waitFor();
    assert.equal(await page.evaluate(() => window.calls.some(c => c.method === 'project_close_apply')), false);
  } finally { await page.close(); }
}

async function verifySearchStream() {
  const page = await open(true, false);
  await page.locator('.nav-search').click();
  const query = page.getByLabel('搜索文本');
  await query.fill('hit');
  await page.waitForFunction(() => !!window.emitSearch);
  const results = page.locator('.search-summary');
  await page.evaluate(() => {
    window.hits = (line, from = 0) => ({
      file: { projectId: 'p0', fileId: 'f', displayPath: 'index.ts' }, line, lineText: 'hit hit',
      ranges: [{ unit: 'utf16', from, to: from + 3 }],
    });
    window.emitHits = items => window.emitSearch({ type: 'data', kind: 'search.matches', data: { items } });
    window.emitHits([window.hits(0)]);
  });
  await results.filter({ hasText: '1 处匹配' }).waitFor();
  await page.evaluate(() => window.emitHits([window.hits(0, 4)]));
  await results.filter({ hasText: '2 处匹配' }).waitFor();
  await page.evaluate(() => {
    for (let n = 0; n < 99; n++) window.emitHits(Array.from({ length: 100 }, (_, i) => window.hits(n * 100 + i + 1)));
    window.emitSearch({ type: 'terminal', state: 'succeeded', result: { truncated: false } });
  });
  await results.filter({ hasText: '9902 处匹配 · 1 个文件' }).waitFor();
  const rows = page.locator('.search-match');
  assert.ok(await rows.count() > 0 && await rows.count() < 100);
  await page.locator('.search-collapse').click();
  await rows.first().waitFor({ state: 'detached' });
  await page.locator('.search-collapse').click();
  await rows.first().waitFor();
  await query.clear();
  await rows.first().waitFor({ state: 'detached' });
  await page.close();
}

async function verifyWallpaperGallery() {
  const page = await open(true, false);
  const settings = page.locator('.settings-modal');
  const openGallery = async () => {
    await page.locator('.topbar [aria-label="设置"]').click();
    await settings.getByRole('button', { name: '背景图片', exact: true }).click();
  };
  await page.evaluate(() => {
    window.treeExtras = ['.env', '.git'].map(name => ({
      entryId: name, name, kind: name === '.git' ? 'directory' : 'file', file: { projectId: 'p0', fileId: name, displayPath: name }
    }));
  });
  await page.getByRole('button', { name: '刷新文件树' }).click();
  const envFile = page.locator('.file-tree-row[title=".env"]');
  const gitDir = page.locator('.file-tree-row[title=".git"]');
  await envFile.waitFor();
  assert.equal(await gitDir.count(), 0);
  await page.locator('.topbar [aria-label="设置"]').click();
  await settings.getByRole('button', { name: '布局与尺寸', exact: true }).click();
  await settings.getByLabel('界面字号').selectOption('14');
  await page.waitForFunction(() => window.calls.some(c => c.method === 'settings_patch'));
  assert.equal(await page.evaluate(() => window.calls.slice(window.calls.findLastIndex(c => c.method === 'settings_patch'))
    .filter(c => c.method === 'settings_get' && !c.params.projectId).length), 1, 'refresh the saved scope once');
  const treeRow = page.locator('.file-tree-row').first();
  const padding = settings.getByLabel('目录树上下内边距');
  const density = settings.getByLabel('界面密度');
  const expectTreeSize = async (font, space, height) => {
    await page.waitForFunction(h => document.querySelector('.file-tree-row')?.getBoundingClientRect().height === h, height);
    assert.deepEqual(await treeRow.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.fontSize, style.paddingTop, style.paddingBottom];
    }), [font + 'px', space + 'px', space + 'px']);
    assert.ok((await treeRow.locator('.tree-more').boundingBox()).height <= height);
  };
  await expectTreeSize(14, 2, 23);
  await padding.selectOption('0');
  await expectTreeSize(14, 0, 19);
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--h-row')), '34px');
  await density.selectOption('spacious');
  await page.waitForFunction(() => document.documentElement.dataset.density === 'spacious');
  await expectTreeSize(14, 0, 19);
  await settings.getByLabel('界面字号').selectOption('20');
  await expectTreeSize(20, 0, 25);
  await padding.locator('..').getByText('恢复默认').click();
  await expectTreeSize(20, 4, 33);
  await density.selectOption('compact');
  await expectTreeSize(20, 1, 27);
  await density.selectOption('theme');
  await expectTreeSize(20, 2, 29);
  await settings.getByLabel('界面字号').selectOption('13');
  await expectTreeSize(13, 2, 22);
  await settings.getByRole('button', { name: '编辑器', exact: true }).click();
  const visibility = settings.getByLabel('目录树文件显示');
  assert.equal(await visibility.inputValue(), 'auto');
  for (const mode of [true, false, 'auto']) {
    await visibility.selectOption(String(mode));
    await page.waitForFunction(value => window.globalSettings['files.showHidden'] === value, mode);
    await gitDir.waitFor({ state: mode === true ? 'attached' : 'detached' });
    await envFile.waitFor({ state: mode === false ? 'detached' : 'attached' });
  }
  await visibility.locator('..').getByText('恢复默认').click();
  await page.waitForFunction(() => !('files.showHidden' in window.globalSettings));
  await settings.getByRole('button', { name: '外观', exact: true }).click();
  await settings.getByRole('button', { name: '背景图片', exact: true }).click();
  const gallery = page.getByRole('region', { name: '壁纸库' });
  const mode = gallery.getByLabel('壁纸切换方式');
  const interval = gallery.getByRole('spinbutton', { name: '壁纸切换间隔' });
  await page.clock.install();
  await page.evaluate(() => { window.wallpaperPick = ['teal']; });
  await gallery.getByText('添加图片').click();
  await mode.selectOption('sequence');
  await page.waitForFunction(() => window.wallpaper?.rotation?.mode === 'sequence');
  assert.equal(await page.evaluate(() => window.calls.slice(window.calls.findLastIndex(c => c.method === 'appearance_patch'))
    .filter(c => c.method === 'appearance_get').length), 0, 'use the snapshot returned by the wallpaper write');
  assert.deepEqual(await page.evaluate(() => window.wallpaper.rotation.assetIds), ['teal']);
  assert.equal(await gallery.getByRole('checkbox').count(), 0);
  assert.equal(await gallery.getByText('下一张').count(), 0);
  assert.equal(await interval.locator('..').innerText().then(text => text.replace(/\s/g, '')), '间隔秒');
  for (const invalid of ['', '0', '1.5', '86401']) {
    await interval.fill(invalid);
    assert.equal(await interval.getAttribute('aria-invalid'), 'true');
    await interval.blur();
    assert.equal(await interval.inputValue(), '900');
  }
  await interval.fill('86400');
  await interval.press('Tab');
  await page.waitForFunction(() => window.wallpaper?.rotation?.intervalSeconds === 86400);
  await interval.fill('1');
  await interval.press('Enter');
  await page.waitForFunction(() => window.wallpaper?.rotation?.intervalSeconds === 1);
  await interval.fill('12');
  await interval.press('Enter');
  await page.waitForFunction(() => window.wallpaper?.rotation?.intervalSeconds === 12);
  await page.locator('.settings-footer').getByText('完成', { exact: true }).click();
  await openGallery();
  await interval.waitFor();
  assert.equal(await mode.inputValue(), 'sequence');
  assert.equal(await interval.inputValue(), '12');
  await interval.fill('30');
  await interval.press('Escape');
  assert.equal(await interval.inputValue(), '12');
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
    { mode: 'sequence', intervalSeconds: 12, assetIds: ['teal', 'coral', 'indigo'] });
  const twelveSeconds = 12_000;
  const writes = () => page.evaluate(() => window.calls.filter(c => c.method === 'appearance_patch').length);
  const saved = await writes();
  const toggles = () => page.evaluate(() => window.caption.actions.filter(action => action === 'set_decorations').length);
  const initial = await toggles();
  const surface = await page.locator('.horizon-wallpaper > canvas').elementHandle();
  const setHidden = async hidden => page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  const beforeHidden = await page.evaluate(() => window.wallpaperLoads.length);
  await setHidden(true);
  await page.clock.fastForward(3 * twelveSeconds);
  assert.equal(await page.evaluate(() => window.wallpaperLoads.length), beforeHidden, 'hidden windows suspend wallpaper I/O');
  await setHidden(false);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
  await page.clock.fastForward(11_000);
  await selected(2);
  await page.clock.fastForward(1_000);
  await selected(3);
  await page.clock.fastForward(twelveSeconds);
  await selected(1);
  assert.ok(await surface.evaluate(el => el === document.querySelector('.horizon-wallpaper > canvas')), 'reuse one canvas across frames');
  assert.equal(await writes(), saved, 'runtime slides must not write preferences');
  assert.equal(await toggles(), initial, 'keep the integrated caption between slides');
  await gallery.getByLabel('壁纸 2 参与切换').uncheck();
  await gallery.getByLabel('壁纸切换方式').selectOption('shuffle');
  await page.waitForFunction(() => window.wallpaper?.rotation?.mode === 'shuffle');
  await page.clock.fastForward(twelveSeconds);
  await selected(3);
  const beforeSwitch = await page.evaluate(() => window.wallpaperLoads.length);
  const pixel = canvas => Array.from(canvas.getContext('2d').getImageData(0, 0, 1, 1).data);
  const previousPixel = await surface.evaluate(pixel);
  await gallery.getByLabel('壁纸切换方式').selectOption('startup');
  assert.equal(await interval.count(), 0);
  await page.waitForFunction(old => !old.isConnected, surface);
  const still = await page.locator('.horizon-wallpaper > canvas').elementHandle();
  assert.deepEqual(await still.evaluate(pixel), previousPixel, 'the current slide survives a change of drawing surface');
  assert.equal(await still.evaluate(c => c.getContext('2d').getContextAttributes().willReadFrequently), true);
  assert.equal(await surface.evaluate(c => c.width + c.height), 0, 'discard the previous backing store');
  assert.equal(await page.evaluate(() => window.wallpaperLoads.length), beforeSwitch);
  await page.clock.fastForward(twelveSeconds * 2);
  await selected(3);
  await settings.getByText('关闭背景', { exact: true }).click();
  await page.waitForFunction(() => window.wallpaper?.assetId === null && window.caption.decorated);
  assert.ok(await still.evaluate(el => !el.isConnected && el.width === 0 && el.height === 0), 'release pixels on disable');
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
      rotation: { mode: 'startup', intervalSeconds: 900, assetIds: ['black', 'white'] } };
    Math.random = () => 0.75;
  });
  await page.reload();
  await page.locator('.window-controls').waitFor();
  await page.evaluate(() => { Math.random = () => 0; window.dispatchEvent(new Event('horizon:appearance-changed')); });
  await page.waitForFunction(() => window.calls.filter(c => c.method === 'appearance_get').length > 1);
  assert.deepEqual(await page.evaluate(() => window.wallpaperLoads), ['white']);
  assert.equal(await page.evaluate(() => window.calls.some(c => c.method === 'appearance_background_read')), false);
  assert.equal(await writes(), 0);
  await page.close();
}

async function verifyWallpaperAdjustments() {
  const page = await open(true, false);
  await page.evaluate(() => {
    window.wallpaper = { region: 'workbench', assetId: 'teal', opacity: 0.4, overlay: 0.4 };
    window.dispatchEvent(new Event('horizon:appearance-changed'));
  });
  const controls = page.locator('.window-controls');
  await controls.waitFor();
  const settings = page.locator('.settings-modal');
  const openSettings = async () => {
    await page.locator('.topbar [aria-label="设置"]').click();
    await settings.getByRole('button', { name: '背景图片', exact: true }).click();
  };
  const done = settings.locator('.settings-footer').getByText('完成', { exact: true });
  const opacity = settings.getByRole('slider', { name: '图片可见度' });
  const overlay = settings.getByRole('slider', { name: '表面遮罩' });
  const saved = (opacity, overlay) => page.waitForFunction(([a, b]) =>
    window.wallpaper.opacity === a && window.wallpaper.overlay === b, [opacity, overlay]);
  const captionChanges = () => page.evaluate(() => window.caption.actions.filter(x => x === 'set_decorations').length);
  const layer = page.locator('.horizon-wallpaper');
  const alpha = () => layer.evaluate(el => Number(getComputedStyle(el).opacity));
  await openSettings();
  await overlay.scrollIntoViewIfNeeded();
  const before = await captionChanges();
  const box = await opacity.boundingBox();
  assert.equal(await alpha(), 0.24);
  for (const [slider, direction] of [[opacity, 1], [overlay, -1]]) {
    const { x, y, width, height } = await slider.boundingBox();
    await page.mouse.move(x + width * 0.4, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(direction > 0 ? x + width + 5 : x - 5, y + height / 2, { steps: 12 });
    await page.mouse.up();
  }
  await saved(1, 0);
  assert.equal(await alpha(), 1);
  await opacity.press('Home');
  await saved(0, 0);
  assert.equal(await alpha(), 0);
  await opacity.press('ArrowRight');
  // A resize can read the previous saved value before the 300ms write.
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await saved(0.01, 0);
  assert.equal(await alpha(), 0.01);
  await settings.getByLabel('图片可见度数值').fill('100');
  await settings.getByLabel('表面遮罩数值').fill('100');
  await saved(1, 1);
  assert.equal(await alpha(), 0);
  assert.deepEqual(await opacity.boundingBox(), box);
  assert.equal(await captionChanges(), before, 'dragging through transparent endpoints keeps the caption');
  assert.deepEqual(await page.evaluate(() => window.wallpaperLoads), ['teal']);
  await done.click();
  await controls.waitFor({ state: 'hidden' });
  await layer.waitFor({ state: 'detached' });

  await openSettings();
  await overlay.press('Home');
  await saved(1, 0);
  await layer.waitFor();
  assert.equal(await alpha(), 1);
  assert.equal(await captionChanges(), before + 1, 'revealing a hidden image keeps the native caption until done');
  await overlay.press('ArrowRight');
  await done.click();
  await controls.waitFor();
  await saved(1, 0.01);
  assert.equal(await alpha(), 0.99);
  await page.close();
}

async function verifyWallpaper() {
  const page = await open(true, false);
  const controls = page.locator('.window-controls');
  const setWallpaper = async (region, assetId = 'white') => {
    await page.evaluate(({ region, assetId }) => {
      window.wallpaper = region ? { region, assetId, opacity: 0.4, overlay: 0.4 } : null;
      window.dispatchEvent(new Event('horizon:appearance-changed'));
    }, { region, assetId });
    await page.waitForFunction(({ region, assetId }) => {
      if (document.documentElement.dataset.background !== (region || 'none')) return false;
      const canvas = document.querySelector('.horizon-wallpaper > canvas');
      if (!region) return !canvas;
      if (!canvas || !canvas.width || !canvas.height) return false;
      const [red,,,alpha] = canvas.getContext('2d').getImageData(0, 0, 1, 1).data;
      return red === (assetId === 'white' ? 255 : 0) && alpha === 255;
    }, { region, assetId });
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
  assert.deepEqual(await page.locator('.horizon-wallpaper > canvas').evaluate(canvas =>
    [canvas.width, canvas.height, canvas.getContext('2d').getImageData(0, 140, 1, 1).data[3]]),
  [300, 150, 0], 'a shorter image clears uncovered pixels without reallocating the canvas');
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
      .filter(selector => document.querySelector(selector + ' > .horizon-wallpaper > canvas')));
    assert.deepEqual(layers, region === 'sidebar' ? ['.primary-sidebar'] : region === 'editor' ? ['.editor-region'] : []);
  }
  await page.close();
}

async function verifyEditorCaret() {
  const page = await open(true, false);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    window.globalSettings = { 'ui.reduceMotion': 'on' };
    window.settingsRevision = 2;
    window.emitSettings({ entityId: 'global', entityRevision: 2 });
    window.wallpaper = { region: 'workbench', assetId: 'indigo', opacity: 0.6, overlay: 0.4 };
    window.dispatchEvent(new Event('horizon:appearance-changed'));
  });
  await page.locator('html[data-reduced-motion=true][data-background=workbench]').waitFor();
  const content = page.locator('.code-surface-host .cm-content');
  const layer = page.locator('.code-surface-host .cm-cursorLayer');
  await content.click();
  await page.keyboard.press('End');
  await page.keyboard.type('a');
  await layer.locator('.cm-cursor-primary').waitFor();
  for (const opacity of ['1', '0', '1']) {
    await page.waitForFunction(value => getComputedStyle(document.querySelector('.code-surface-host .cm-cursorLayer')).opacity === value, opacity);
  }
  await page.locator('.topbar .terminal-entry').focus();
  await layer.locator('.cm-cursor-primary').waitFor({ state: 'hidden' });
  assert.equal(await layer.evaluate(el => el.getAnimations().length), 0);
  await page.close();

  for (const readOnly of [true, false]) {
    const system = await open(true, false, undefined, { readOnly });
    await system.emulateMedia({ reducedMotion: 'reduce' });
    await system.locator('html[data-reduced-motion=true]').waitFor();
    await system.locator('.code-surface-host .cm-content').focus();
    const cursor = system.locator('.code-surface-host .cm-focused .cm-cursorLayer');
    assert.equal(await cursor.evaluate(el => el.getAnimations().length), readOnly ? 0 : 1);
    await system.close();
  }
}

async function verifyProjectLabels() {
  const projectNames = ['5', 'Horizon', '中', 'a', 'e\u0301'];
  const page = await open(true, false, undefined, { projectNames });
  const buttons = page.locator('.project-button');
  await page.evaluate(() => {
    window.projectResources = [{ resourceId: 'terminal', projectId: 'p0', kind: 'terminal', state: 'running' }];
    window.dispatchEvent(new Event('focus'));
  });
  await buttons.first().locator('.project-activity').waitFor();
  for (const skin of skins) {
    const { navigation } = manifests.find(m => m.id === 'horizon.layout.' + skin).contributes.layouts[0];
    await page.evaluate(name => {
      window.skin = name;
      window.dispatchEvent(new Event('horizon:appearance-changed'));
    }, skin);
    await page.waitForFunction(nav => document.documentElement.dataset.layout === nav, navigation);
    if (navigation === 'drawer') await page.locator('.drawer-toggle').click();
    const avatars = buttons.locator('.project-avatar');
    const names = buttons.locator('.project-name:visible');
    if (navigation === 'compact') {
      assert.deepEqual(await avatars.allInnerTexts(), ['5', 'H', '中', 'A', 'E']);
      assert.equal(await names.count(), 0);
    } else if (navigation === 'rail' || navigation === 'expressive') {
      assert.deepEqual(await avatars.allInnerTexts(), ['5', 'H', '中', 'a', 'e\u0301'], navigation);
      assert.deepEqual(await names.allInnerTexts(), ['Horizon'], navigation);
    } else {
      assert.equal(await avatars.locator('.lucide-folder:visible').count(), projectNames.length, navigation);
      assert.deepEqual(await names.allInnerTexts(), projectNames, navigation);
    }
    assert.equal(await buttons.first().locator('.project-activity').isVisible(), true, navigation);

    if (navigation === 'expressive' || navigation === 'dock') {
      const name = navigation === 'expressive' ? '中' : 'a';
      const next = page.getByRole('button', { name: '切换到项目 ' + name, exact: true });
      const { height } = await next.boundingBox();
      await page.evaluate(() => { window.pauseActivation = new Promise(resolve => { window.resumeActivation = resolve; }); });
      await next.click();
      await next.locator('.spinner').waitFor();
      assert.equal((await next.boundingBox()).height, height, navigation);
      await page.evaluate(() => window.resumeActivation());
      await next.locator('.spinner').waitFor({ state: 'hidden' });
      assert.equal(await next.getAttribute('aria-current'), 'page');
      assert.equal(await next.innerText(), name);
      if (navigation === 'dock') assert.equal(await next.locator('.lucide-folder').isVisible(), true);
    }
  }
  await page.close();
}

async function verifyEditorFileEvents() {
  const page = await open(true, false, undefined, { editorTabs: ['index.ts', 'other.ts'] });
  await page.locator('#tab-f1').click();
  await page.waitForFunction(() => window.notifyEditor && document.querySelector('#tab-f1[aria-selected=true]'));
  const reads = await page.evaluate(async () => {
    const start = window.calls.length;
    const stats = () => window.calls.slice(start).filter(c => c.method === 'file_stat').map(c => c.params.fileId);
    window.notifyEditor('p0', { kind: 'directory', directoryId: null });
    window.notifyEditor('p0', { kind: 'content' });
    const unrelated = stats();
    window.notifyEditor('f1', { kind: 'directory', directoryId: null });
    const targeted = stats();
    window.notifyEditor('p0');
    await new Promise(resolve => setTimeout(resolve, 0));
    return { unrelated, targeted, all: stats() };
  });
  assert.deepEqual(reads, { unrelated: [], targeted: ['f1'], all: ['f1', 'f', 'f1'] });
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
  const terminal = page.locator('.topbar .terminal-entry');
  const layoutWrites = () => page.evaluate(() => window.calls.filter(c => c.method === 'session_update' && c.params.layout).length);
  const before = await layoutWrites();
  await terminal.click();
  await check(true, false);
  await page.locator('.terminal-panel').waitFor();
  assert.equal(await layoutWrites(), before + 1);
  await terminal.click();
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
  const searchCommand = welcome.getByRole('combobox', { name: '搜索命令' });
  await searchCommand.waitFor();
  await welcome.setViewportSize({ width: 320, height: 240 });
  assert.ok(await searchCommand.evaluate(input => document.activeElement === input));
  const commandOptions = welcome.locator('.command-results');
  assert.ok((await commandOptions.boundingBox()).height >= 50);
  assert.equal(await commandOptions.getByRole('option').first().getAttribute('aria-disabled'), 'false');
  await welcome.close();
  await verifySmallWindowPages();
  await verifyButtonStyles(open);
  await verifyMinimapEntry();
  await verifyEditorCaret();
  await verifyProjectLabels();
  await verifyUnsavedSettings(open);
  await verifyEditorTabs(open);
  await verifyEditorFileEvents();
  await verifyFileNavigation(open);
  await verifyEditorMenu(open);
  await verifyEditorSearch(open);
  await verifyLaunchLogs(open);
  await verifyTerminal(open);
  await verifyWallpaper();
  await verifyWallpaperAdjustments();
  await verifyWallpaperGallery();
  await verifyEditorShellChanges();
  await verifySearchStream();
  await verifyPages(true);
  await verifyPages(false);
  await verifyChangeTree();
  await verifyDiffEditor(open);
  await verifyProjectSwitch();
  await verifyPluginScope();
  await verifyLayout();
  assert.deepEqual(errors, []);
  console.log('Workbench navigation passed: welcome, Mac/Windows shortcuts, Git review, plugin scope, wallpaper, Windows caption, focus, drawers, eight layouts, zoomed terminal and settings.');
} finally {
  await browser?.close();
  await rm(output, { recursive: true, force: true });
}
