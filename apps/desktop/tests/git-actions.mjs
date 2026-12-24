import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Render the actual sidebar and review independently, as DesktopShell does.
// All host calls, including saves, commits and pushes, stay in this fixture.
const fixtures = {
  '../../bridge': `
    export const nativeAvailable = () => true;
    export const call = (...args) => window.harness.request(...args);
    export const start = async (method, params, listener, projectId) => ({ result: call(method, params, projectId, listener), cancel: async () => {} });
    export const subscribe = async () => ({ close: async () => {} });
    export const errorMessage = error => error.message;
  `,
  '../editor/syntax': 'export const syntaxService = { load: async () => [], retain: () => () => {}, subscribe: () => () => {} };',
  '../plugins/service': 'export const usePluginEnabled = id => { if (id === "horizon.language.vue") window.harness.iconRenders++; return true; };',
  '../editor/store': `
    export const editorStore = {
      getSnapshot: () => ({ buffers: new Map([['demo', { fileId: 'demo', projectId: window.harness.current, dirty: window.harness.dirty }]]) }),
      save: async (fileId, projectId) => window.harness.request('save', { fileId }, projectId),
    };
  `,
  '../settings/AppearanceProvider': "export const useSettings = () => ({ settings: { effective: { 'git.diffView': 'inline', 'git.autoRefresh': false, 'git.autoFetch': window.harness.autoFetch !== false } } });",
  '../agent/store': 'export const queueAgentContext = () => {};',
};
const bundle = await build({
  write: false, bundle: true, format: 'iife', platform: 'browser', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' },
  plugins: [{ name: 'git-action-host', setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(fixtures, path) ? { path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: fixtures[path] }));
  } }],
  stdin: { resolveDir: fileURLToPath(new URL('../../../', import.meta.url)), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import { GitPanel } from './apps/desktop/src/features/git/GitPanel';
    import { GitDiffSurface } from './apps/desktop/src/features/git/DiffViewer';
    const root = createRoot(document.querySelector('main'));
    const h = window.harness = {
      calls: [], current: 'alpha', visible: true, review: null, dirty: true, saveFails: false, token: 'reviewed', iconRenders: 0,
      snapshot(projectId) {
        return { repoId: 'repo-' + projectId, repoToken: h.token, head: { state: 'branch', name: h.branchName ?? projectId, oid: 'abc' },
          upstream: h.upstream ?? null, operation: h.operation ?? null, files: h.files ?? [{ file: { projectId, fileId: 'demo', displayPath: 'demo.vue' }, kind: 'ordinary',
            index: h.side === 'disk' ? '.' : 'M', worktree: h.side === 'index' ? '.' : 'M' }], truncated: !!h.truncated };
      },
      async request(method, params, id, listener) {
        h.calls.push({ method, params, id });
        switch (method) {
          case 'session_get': return { commitDraft: '' };
          case 'session_update': return {};
          case 'git_status': return h.snapshot(id);
          case 'git_auto_fetch':
            if (h.holdAuto) await new Promise(resolve => { h.finishAuto = resolve; });
            if (h.autoError) throw { code: h.autoError };
            if (h.nextBehind != null && h.current === id) {
              h.upstream = { ...h.upstream, behind: h.nextBehind };
              h.token += '-remote';
              h.nextBehind = null;
              return { changed: true };
            }
            return { changed: false };
          case 'git_diff_previews': return { items: params.fileIds.map(fileId => ({
            fileId, fileToken: h.files.find(f => f.file.fileId === fileId).fileToken,
            patch: '@@ -1 +1 @@\\n-old\\n+' + fileId + ' preview\\n',
          })) };
          case 'git_branches': return { ...(params.refsOnly ? {} : { repoToken: h.token }), items: h.branches ?? [], remotes: ['backup', 'origin'] };
          case 'git_diff':
            if (h.holdDiff) await new Promise(resolve => { h.finishDiff = resolve; });
            return { repoToken: h.token, diffId: 'd', patch: '@@ -1 +1 @@\\n-old\\n+new\\n', added: 1, removed: 1, nextCursor: null };
          case 'git_discard_plan': {
            const files = params.fileIds.map(fileId => {
              const { file, kind } = h.snapshot(id).files.find(entry => entry.file.fileId === fileId);
              return { file, fileId, operation: kind === 'untracked' ? 'trash' : 'restore' };
            });
            if (h.holdPlan) await new Promise(resolve => { h.finishPlan = resolve; });
            return { repoToken: h.token, planId: 'plan', digest: 'digest', files: h.incomplete ? files.slice(1) : files };
          }
          case 'git_mutate':
            if (h.gitRejection) throw Object.assign(new Error(h.gitRejection), { code: 'GIT_COMMAND_FAILED' });
            if (h.holdFetch && params.operation === 'fetch') {
              h.phase = phase => listener({ payload: { type: 'progress', phase } });
              h.phase('正在连接远端…');
              await new Promise(resolve => { h.finishFetch = resolve; });
            }
            if (h.holdPull && params.operation === 'pull') await new Promise(resolve => { h.finishPull = resolve; });
            if (params.operation === 'switch') {
              h.branchName = params.branch;
              h.upstream = params.trackRemote ? { name: params.trackRemote + '/' + params.branch, ahead: 0, behind: 0 } : null;
            }
            if (params.expectedFileTokens) {
              if (h.pauseBeforeApply) await new Promise(resolve => { h.apply = resolve; });
              if (h.rejectWrite) throw Object.assign(new Error('所选文件已经改变'), { code: 'STALE_VERSION' });
              h.token += '-next';
              h.files = h.files.flatMap(f => {
                if (!params.fileIds.includes(f.file.fileId)) return [f];
                if (params.operation === 'discard') return f.index === '?' ? [] : [{ ...f, worktree: '.', fileToken: h.token }];
                return [{ ...f, fileToken: h.token, index: params.operation === 'stage' ? 'M' : '.', worktree: params.operation === 'stage' ? '.' : 'M' }];
              });
              listener({ payload: { type: 'data', kind: 'filesApplied', data: [] } });
              await new Promise(resolve => { h.finishStatus = resolve; });
              return { snapshot: h.snapshot(id) };
            }
            if (params.operation === 'discard') {
              h.token += '-discarded';
              h.files = h.files.filter(f => f.index === 'M' || f.kind === 'unmerged')
                .map(f => f.kind === 'unmerged' ? f : { ...f, worktree: '.' });
            }
            if (params.operation === 'stage') h.token += '-staged';
            if (h.side) {
              if (params.operation === 'stage') h.side = 'index';
              if (params.operation === 'unstage') { h.side = 'disk'; h.token += '-unstaged'; }
            }
            return { snapshot: h.snapshot(id), commitOid: params.operation === 'commit' ? 'abc123' : undefined };
          case 'save':
            if (h.saveFails) return false;
            h.dirty = false;
            h.token = 'after-save';
            return true;
          default: throw Error(method);
        }
      },
      setSidebarVisible(visible) {
        h.sidebarVisible = visible;
        flushSync(() => h.render());
      },
      render() {
        root.render(<>
          {h.visible ? <GitPanel projectId={h.current} sidebarVisible={h.sidebarVisible}
            onSnapshot={({ projectId, snapshot }) => {
              if (h.review?.projectId === projectId) { h.review = { ...h.review, snapshot }; h.render(); }
            }}
            onOpenDiff={review => { h.review = review; h.render(); }} /> : <div>文件</div>}
          {h.review ? <GitDiffSurface {...h.review} onSelectDiff={selection => { h.review = {...h.review,selection}; h.render(); }} onClose={() => { h.review = null; h.render(); }} /> : null}
        </>);
      },
    };
    h.render();
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 750 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('http://horizon.test/', route => route.fulfill({
    contentType: 'text/html', body: '<main style="display:grid;grid-template-columns:300px 1fr;height:700px"></main>',
  }));
  await page.clock.install();
  await page.goto('http://horizon.test/');
  for (const path of ['../src/controls.css', '../src/features/git/git.css']) {
    await page.addStyleTag({ content: await readFile(new URL(path, import.meta.url), 'utf8') });
  }
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const button = name => page.getByRole('button', { name, exact: true });
  const mutations = () => page.evaluate(() => window.harness.calls.filter(c => c.method === 'git_mutate'));
  const checks = () => page.evaluate(() => window.harness.calls.filter(c => c.method === 'git_auto_fetch'));
  const gitCalls = () => page.evaluate(() => window.harness.calls.map(c => c.method)
    .filter(method => method.startsWith('git_') && method !== 'git_diff_previews'));
  const reset = () => page.evaluate(() => { window.harness.calls = []; });
  const pushMode = async () => {
    await button('选择提交方式').click();
    await page.locator('.git-commit-options').getByText('提交并推送', { exact: true }).click();
  };
  const commit = async () => {
    await page.locator('#git-commit-message').fill('fixture');
    await page.locator('#git-commit-message').press('Control+Enter');
  };

  await pushMode();
  await page.evaluate(() => { window.harness.current = 'beta'; window.harness.render(); });
  await button('管理分支 beta').waitFor();
  assert.equal(await page.locator('.git-commit-actions button[type=submit]').textContent(), '提交1');
  await commit();
  await page.getByText('已提交 abc123，尚未推送。').waitFor();
  assert.deepEqual((await mutations()).map(c => [c.id, c.params.operation]), [['beta', 'commit']]);

  await reset();
  await page.clock.fastForward(301000);
  assert.deepEqual(await gitCalls(), [], 'auto-fetch skips projects without upstream');
  await button('发布分支').click();
  const remote = page.locator('.git-sync select');
  await remote.getByText('origin', { exact: true }).waitFor({ state: 'attached' });
  assert.equal(await remote.inputValue(), '');
  assert.equal(await button('推送 beta').isEnabled(), false);
  assert.deepEqual(await mutations(), []);
  assert.deepEqual(await gitCalls(), ['git_branches'], 'publish preflight feeds the branch picker');
  await remote.selectOption('origin');
  await button('推送 beta').click();
  await page.waitForFunction(() => window.harness.calls.some(c => c.params.operation === 'push'));
  assert.deepEqual((await mutations()).map(({ params }) => [params.operation, params.remote, params.targetRef, params.setUpstream]),
    [['push', 'origin', 'beta', true]]);
  await button('关闭分支与同步').click();

  await reset();
  await pushMode();
  await commit();
  await button('关闭分支与同步').waitFor();
  assert.deepEqual((await mutations()).map(c => c.params.operation), ['commit'], 'ambiguous publish leaves the commit local');
  assert.deepEqual(await gitCalls(), ['git_mutate', 'git_branches'], 'commit-and-push preflight feeds the branch picker');
  await button('关闭分支与同步').click();

  await page.evaluate(() => {
    const h = window.harness;
    h.current = 'layout';
    h.branchName = 'feature/product-perspective-vue3';
    h.upstream = { name: 'origin/feature/product-perspective-vue3', ahead: 2, behind: 1 };
    h.branches = Array.from({ length: 20 }, (_, i) => {
      const name = i === 10 ? h.branchName : `feature/branch-${String(i).padStart(2, '0')}`;
      return { name, oid: i === 10 ? 'abc' : `oid-${i}`, current: i === 10, remote: false, upstream: i === 10 ? h.upstream.name : null };
    });
    h.render();
  });
  await button('管理分支 feature/product-perspective-vue3').waitFor();
  assert.equal(await page.locator('.git-remote-bar').count(), 0, 'remote actions share the single repository header row');
  assert.match(await button('管理分支 feature/product-perspective-vue3').getAttribute('title') ?? '', /origin\/feature\/product-perspective-vue3/);
  const headerMetrics = await page.locator('.git-repository-header').evaluate(header => {
    const rect = header.getBoundingClientRect();
    const controls = Array.from(header.querySelectorAll('button')).map(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, mid: (r.top + r.bottom) / 2, right: r.right };
    });
    return { height: rect.height, scrollWidth: header.scrollWidth, clientWidth: header.clientWidth, right: rect.right, controls };
  });
  assert.ok(headerMetrics.height <= 42, `expected single-row header, got ${headerMetrics.height}px`);
  assert.ok(headerMetrics.scrollWidth <= headerMetrics.clientWidth + 1, 'header must not overflow horizontally');
  assert.equal(headerMetrics.controls.length, 5, 'branch picker, fetch, pull, push and refresh share one row');
  const firstMid = headerMetrics.controls[0].mid;
  assert.ok(headerMetrics.controls.every(c => Math.abs(c.mid - firstMid) <= 2 && c.right <= headerMetrics.right + 1), 'all header controls align on one line');
  assert.equal(await button('拉取 1 个提交').evaluate(el => el.classList.contains('is-pending')), true);
  assert.equal(await button('推送 2 个提交').evaluate(el => el.classList.contains('is-pending')), true);
  await page.locator('main').evaluate(el => { el.style.gridTemplateColumns = '200px 1fr'; });
  const compactHeader = await page.locator('.git-repository-header').evaluate(header => ({
    height: header.getBoundingClientRect().height,
    scrollWidth: header.scrollWidth,
    clientWidth: header.clientWidth,
  }));
  assert.ok(compactHeader.height <= 42 && compactHeader.scrollWidth <= compactHeader.clientWidth + 1, 'compact sidebar keeps header single-line without overflow');
  await page.locator('main').evaluate(el => { el.style.gridTemplateColumns = '300px 1fr'; });

  await button('管理分支 feature/product-perspective-vue3').click();
  await page.locator('.git-branch-row.current').waitFor();
  assert.equal(await page.locator('.git-branch-count').textContent(), '20 个分支');
  assert.equal(await page.locator('.git-branch-list > .git-branch-row').first().evaluate(el => el.classList.contains('current')), true, 'current branch stays pinned at top of bounded list');
  const branchModalMetrics = await page.evaluate(() => {
    const dialog = document.querySelector('dialog.git-modal')?.getBoundingClientRect();
    const list = document.querySelector('.git-branch-list');
    const sync = document.querySelector('.git-sync')?.getBoundingClientRect();
    return {
      dialogBottom: dialog?.bottom ?? 0,
      listClientHeight: list?.clientHeight ?? 0,
      listScrollHeight: list?.scrollHeight ?? 0,
      syncTop: sync?.top ?? Infinity,
    };
  });
  assert.ok(branchModalMetrics.listClientHeight > 0 && branchModalMetrics.listClientHeight <= 240, `expected bounded branch list, got ${branchModalMetrics.listClientHeight}px`);
  assert.ok(branchModalMetrics.listScrollHeight > branchModalMetrics.listClientHeight, 'many branches scroll inside bounded list');
  assert.ok(branchModalMetrics.syncTop < branchModalMetrics.dialogBottom, 'remote sync section stays visible below bounded branch list');
  await page.getByLabel('查找分支').fill('branch-05');
  assert.equal(await page.locator('.git-branch-count').textContent(), '1 / 20');
  assert.equal(await page.locator('.git-branch-row').count(), 1);
  await page.getByLabel('查找分支').fill('no-such-branch');
  await page.locator('.git-branch-empty').filter({ hasText: '未找到匹配的分支' }).waitFor();
  await page.getByLabel('查找分支').fill('');
  await button('关闭分支与同步').click();
  await reset();
  await button('拉取 1 个提交').click();
  await page.getByRole('alert').filter({ hasText: '请先保存或关闭 1 个未保存文件' }).waitFor();
  assert.deepEqual(await mutations(), [], 'unsaved editor text still blocks the pull');
  await page.evaluate(() => {
    const h = window.harness;
    h.current = 'many-branches';
    h.branchName = 'main';
    h.upstream = { name: 'origin/main', ahead: 0, behind: 0 };
    h.files = [
      { file: { projectId: h.current, fileId: 'report', displayPath: '.e2e/report.json' }, kind: 'untracked', index: '?', worktree: '?' },
      { file: { projectId: h.current, fileId: 'demo', displayPath: 'demo.vue' }, kind: 'ordinary', index: 'M', worktree: 'M' },
    ];
    h.dirty = false;
    h.branches = Array.from({ length: 4328 }, (_, i) => ({
      name: i === 0 ? 'main' : (i < 42 ? '' : 'origin/') + 'feature/issue-' + i,
      oid: 'abc', remote: i >= 42, current: !i,
    }));
    h.render();
  });
  await button('管理分支 main').waitFor();
  await page.waitForFunction(() => window.harness.calls.some(c => c.method === 'git_auto_fetch' && c.id === 'many-branches'));
  await reset();
  await page.evaluate(() => { window.harness.holdPull = true; });
  await button('拉取 0 个提交').click();
  await page.getByText('正在拉取最新提交（仅快进）…').waitFor();
  assert.equal(await button('推送 0 个提交').isDisabled(), true);
  await page.evaluate(() => window.harness.finishPull());
  await page.getByText('已检查 origin/main，无需拉取。').waitFor();
  await page.evaluate(() => { window.harness.holdFetch = true; });
  assert.match(await button('获取远端更新').getAttribute('title'), /仅获取 origin\/main/);
  await button('获取远端更新').click();
  await page.getByText('正在连接远端…').waitFor();
  assert.equal(await button('停止').isEnabled(), true);
  await page.evaluate(() => window.harness.phase('Receiving objects:  64% (64/100)'));
  await page.getByText('正在接收对象 64%').waitFor();
  await page.clock.fastForward(2100);
  await page.locator('.git-progress time').filter({ hasText: /[2-9] 秒/ }).waitFor();
  await page.evaluate(() => window.harness.phase('正在刷新 Git 状态…'));
  await page.getByText('正在刷新 Git 状态…').waitFor();
  await page.evaluate(() => { window.harness.holdFetch = false; window.harness.finishFetch(); });
  await page.getByText(/已获取 origin\/main，用时\s*\d+\.\d 秒/).waitFor();
  assert.equal(await page.locator('.git-progress time').count(), 0);
  await button('推送 0 个提交').click();
  assert.deepEqual(await gitCalls(), ['git_mutate', 'git_mutate', 'git_mutate']);
  assert.deepEqual((await mutations()).map(({params:p}) => [p.operation,p.sourceRef,p.upstream,p.strategy]),
    [['pull','main','origin/main','ffOnly'], ['fetch','main','origin/main',undefined], ['push','main','origin/main',undefined]]);
  await page.evaluate(() => window.harness.setSidebarVisible(false));
  await reset();
  await page.clock.fastForward(301000);
  assert.deepEqual(await gitCalls(), [], 'a hidden Git panel does not start a network operation');
  await page.evaluate(() => { window.harness.holdAuto = true; window.harness.nextBehind = 46; });
  await page.evaluate(() => window.harness.setSidebarVisible(true));
  await page.waitForFunction(() => !!window.harness.finishAuto);
  assert.deepEqual(await checks(), [{ method: 'git_auto_fetch', id: 'many-branches',
    params: { repoId: 'repo-many-branches', sourceRef: 'main', upstream: 'origin/main' } }]);
  assert.equal(await button('获取远端更新').getAttribute('aria-busy'), 'true');
  assert.equal(await button('刷新 Git 状态').isEnabled(), true);
  assert.equal(await page.locator('#git-commit-message').isEnabled(), true);
  assert.equal(await page.locator('.git-progress').count(), 0);
  await page.evaluate(() => { const h = window.harness; h.holdAuto = false; h.finishAuto(); });
  await button('拉取 46 个提交').waitFor();
  assert.deepEqual(await gitCalls(), ['git_status', 'git_auto_fetch', 'git_status']);
  await reset();
  await page.clock.fastForward(90000);
  await page.evaluate(() => { const h = window.harness; h.setSidebarVisible(false); h.setSidebarVisible(true); });
  await page.clock.fastForward(88000);
  assert.equal((await checks()).length, 0, 'a recent success survives hiding the sidebar');
  await page.clock.fastForward(3000);
  assert.deepEqual(await gitCalls(), ['git_status', 'git_auto_fetch'], 'an unchanged remote needs no additional status scan');
  assert.deepEqual(await mutations(), [], 'background checks do not enter the manual write flow');
  await reset();
  await button('管理分支 main').click();
  await button('获取').click();
  await page.locator('dialog .git-notice').filter({ hasText: '已获取 origin/main' }).waitFor();
  await page.evaluate(() => { window.harness.holdFetch = true; });
  await button('获取所有分支').click();
  await page.locator('dialog .git-progress time').waitFor();
  assert.equal(await page.locator('.git-progress time').count(), 1, 'a modal fetch has one live timer');
  await page.evaluate(() => { window.harness.holdFetch = false; window.harness.finishFetch(); });
  await page.locator('dialog .git-notice').filter({ hasText: '已获取 origin 的所有分支' }).waitFor();
  assert.deepEqual((await mutations()).map(({params:p}) => [p.operation,p.remote,p.branch]),
    [['fetch','origin','main'], ['fetch','origin',undefined]]);
  await button('关闭分支与同步').click();
  await reset();
  await button('管理分支 main').click();
  const search = page.getByLabel('查找分支');
  await page.getByText('4328 个分支').waitFor();
  assert.equal(await search.evaluate(el => el === document.activeElement), true);
  assert.equal(await button('仅快进拉取').isEnabled(), true);
  assert.equal(await page.locator('.git-branch-blocked').count(), 0);
  assert.equal(await page.locator('.git-sync select').count(), 0);
  assert.equal(await page.evaluate(() => window.harness.calls.find(c => c.method === 'git_branches').params.refsOnly), true);
  await button('更改目标').click();
  assert.equal(await page.locator('.git-sync select').inputValue(), 'origin');
  assert.equal(await page.locator('.git-sync input').inputValue(), 'main');
  await button('收起目标').click();
  await page.locator('.git-branches summary').filter({ hasText: '新建分支' }).click();
  await page.getByLabel('新分支名').fill('feature/with-edits');
  assert.equal(await button('创建分支').isEnabled(), true);
  await page.locator('.git-branches summary').filter({ hasText: '新建分支' }).click();
  assert.ok(await page.locator('.git-branch-row').count() < 20);
  await page.locator('.git-branch-list').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.locator('.git-branch-row').filter({hasText: 'issue-4327'}).waitFor();
  await search.fill('ISSUE-4327');
  assert.equal(await page.locator('.git-branch-list').evaluate(el => el.scrollTop), 0);
  await button('清空分支搜索').click();
  await search.fill('feature/issue-4');
  await search.press('ArrowDown');
  await search.press('ArrowUp');
  assert.match(await page.locator('.git-branch-row[aria-selected=true]').textContent(), /issue-4本地/);
  await search.fill('ISSUE-4327');
  await button('跟踪并切换').waitFor();
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  assert.deepEqual(await mutations(), []);
  await search.press('Enter');
  await button('管理分支 feature/issue-4327').waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  await page.waitForFunction(() => window.harness.calls.some(c => c.method === 'git_auto_fetch'));
  assert.deepEqual(await gitCalls(), ['git_branches', 'git_mutate', 'git_auto_fetch'], 'one check for the newly tracked branch, no reads per keystroke');
  assert.equal((await checks())[0].params.upstream, 'origin/feature/issue-4327');
  assert.deepEqual((await mutations()).map(({params:p}) => [p.operation,p.branch,p.trackRemote]),
    [['switch','feature/issue-4327','origin']]);
  await page.evaluate(() => {
    const h = window.harness;
    h.holdPull = false;
    h.gitRejection = 'error: Your local changes to the following files would be overwritten by merge:\n  demo.vue\nAborting';
  });
  await reset();
  await button('拉取 0 个提交').click();
  await page.getByRole('alert').locator('pre').filter({ hasText: 'demo.vue' }).waitFor();
  assert.deepEqual(await gitCalls(), ['git_mutate', 'git_status'], 'show the Git error and refresh without retrying');
  await page.evaluate(() => {
    const h = window.harness;
    h.gitRejection = null;
    h.operation = 'merge';
    h.current = 'merging';
    h.branchName = 'main';
    h.upstream = { name: 'origin/main', ahead: 0, behind: 1 };
    h.render();
  });
  await button('管理分支 main').click();
  await page.getByText('请先完成当前 Git 操作，再切换分支或拉取。').waitFor();
  assert.equal(await button('仅快进拉取').isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '切换', exact: true }).first().isDisabled(), true);
  await button('关闭分支与同步').click();
  await page.evaluate(() => {
    const h = window.harness;
    h.operation = null;
    h.current = 'beta';
    h.token = 'reviewed';
    h.dirty = true;
    h.files = null;
    h.branchName = null;
    h.upstream = null;
    h.branches = null;
    h.render();
  });
  await button('管理分支 beta').waitFor();

  await reset();
  await page.locator('.git-file-name').last().locator('svg.file-kind-vue').waitFor();
  await page.locator('.git-file-name').last().click();
  const stage = page.locator('.git-stage-action:enabled');
  await stage.waitFor();
  await page.evaluate(() => { window.harness.visible = false; window.harness.render(); });
  await page.getByText('文件', { exact: true }).waitFor();
  await stage.click();
  await button('取消').click();
  assert.deepEqual(await mutations(), []);

  await stage.click();
  await button('仅暂存磁盘内容').click();
  await page.waitForFunction(() => window.harness.review.snapshot.repoToken === 'reviewed-staged');
  assert.deepEqual((await mutations()).map(({ id, params }) => [id, params.operation, params.fileIds, params.allowDirtyDisk, params.expectedRepoToken]),
    [['beta', 'stage', ['demo'], true, 'reviewed']]);
  assert.equal(await page.evaluate(() => window.harness.dirty), true);

  await reset();
  await page.evaluate(() => { window.harness.saveFails = true; });
  await stage.click();
  await button('保存后暂存').click();
  await page.getByRole('alert').filter({ hasText: '仍有文件未保存' }).waitFor();
  assert.deepEqual(await mutations(), []);
  await reset();
  await page.evaluate(() => { window.harness.saveFails = false; });
  await button('保存后暂存').click();
  await page.waitForFunction(() => window.harness.review.snapshot.repoToken === 'after-save-staged');
  assert.deepEqual(await page.evaluate(() => window.harness.calls.filter(c => ['save', 'git_status', 'git_mutate'].includes(c.method)).map(c => c.method)),
    ['save', 'git_status', 'git_mutate']);
  assert.deepEqual((await mutations()).map(({ id, params }) => [id, params.operation, params.fileIds, params.allowDirtyDisk, params.expectedRepoToken]),
    [['beta', 'stage', ['demo'], false, 'after-save']]);
  await page.evaluate(() => { const h = window.harness; h.review = null; h.visible = true; h.side = 'disk'; h.render(); });
  await button('全部暂存').waitFor();
  const icons = () => page.evaluate(() => window.harness.iconRenders);
  const renders = await icons();
  assert.ok(renders > 0);
  await page.locator('#git-commit-message').fill('draft');
  assert.equal(await icons(), renders, 'editing a message does not rerender the file tree');
  await page.locator('.git-file-name').click();
  await stage.waitFor();
  await reset();
  await button('全部暂存').click();
  await button('查看已暂存差异').waitFor();
  assert.deepEqual(await gitCalls(), ['git_mutate'], 'staging needs neither another status nor a clean diff read');
  assert.equal(await button('加入 AI 上下文').isDisabled(), true);
  await page.locator('.git-diff-line').first().waitFor();
  await button('查看已暂存差异').click();
  await stage.waitFor();
  assert.deepEqual(await gitCalls(), ['git_mutate', 'git_diff']);
  await reset();
  await button('全部取消暂存').click();
  await button('查看未暂存差异').waitFor();
  assert.deepEqual(await gitCalls(), ['git_mutate'], 'unstaging preserves the reviewed diff without rereading the file');

  await page.evaluate(() => {
    const h = window.harness;
    h.current = 'discard';
    h.review = null;
    h.dirty = true;
    const item = (fileId, index, worktree, kind = 'ordinary') => ({
      file: { projectId: h.current, fileId, displayPath: fileId + '.vue' }, index, worktree, kind,
    });
    h.files = [
      item('conflict', 'U', 'U', 'unmerged'), item('ignored', '!', '!', 'ignored'),
      item('staged', 'M', '.'), item('demo', 'M', 'M'),
      ...Array.from({ length: 100 }, (_, i) => item('dir/file' + i, '.', 'M')),
      item('new', '?', '?', 'untracked'),
    ];
    h.render();
  });
  await button('管理分支 discard').waitFor();
  const all = button('放弃全部未暂存更改');
  const confirm = button('放弃 102 个文件的更改');
  const planRequests = () => page.evaluate(() => window.harness.calls.filter(c => c.method === 'git_discard_plan'));
  await reset();
  await all.click();
  await page.getByRole('alert').filter({ hasText: 'demo.vue' }).waitFor();
  assert.deepEqual(await gitCalls(), [], 'a dirty editor blocks preparation');
  await page.getByRole('alert').getByText('关闭', { exact: true }).click();
  await page.evaluate(() => { window.harness.dirty = false; });
  await page.locator('.git-file-row').filter({ hasText: 'demo.vue' }).last().hover();
  await button('放弃 demo.vue 的未暂存更改').click();
  await button('放弃清单中的未暂存更改').waitFor();
  assert.deepEqual((await planRequests())[0].params.fileIds, ['demo']);
  await button('取消').click();
  await button('以列表显示更改').click();
  await button('更改下一页').waitFor();
  await reset();
  await all.click();
  await confirm.waitFor();
  const fileIds = ['demo', ...Array.from({ length: 100 }, (_, i) => 'dir/file' + i), 'new'];
  assert.deepEqual(await planRequests(), [{ method: 'git_discard_plan', id: 'discard',
    params: { repoId: 'repo-discard', fileIds, source: 'index' } }], 'includes every page, excludes conflicts and staged-only files');
  assert.equal(await page.locator('.git-discard-files li').count(), fileIds.length);
  await page.getByText('将把 1 个未跟踪文件移到系统回收站。', { exact: true }).waitFor();
  assert.match(await page.locator('.git-discard-files li').last().textContent(), /new.vue.*回收站/);
  assert.equal(await button('取消').evaluate(el => document.activeElement === el), true);
  await button('取消').click();
  assert.deepEqual(await mutations(), []);
  await page.evaluate(() => { window.harness.incomplete = true; });
  await all.click();
  await page.getByRole('alert').filter({ hasText: '清单已变化' }).waitFor();
  assert.equal(await page.locator('.git-discard-files').count(), 0, 'never accept a partial plan');
  await page.getByRole('alert').getByText('关闭', { exact: true }).click();
  await page.evaluate(() => { window.harness.incomplete = false; });
  await all.click();
  await confirm.waitFor();
  await page.evaluate(() => { window.harness.dirty = true; });
  await confirm.click();
  await page.getByRole('alert').filter({ hasText: 'demo.vue' }).waitFor();
  assert.deepEqual(await mutations(), [], 'a file edited during confirmation stays protected');
  await page.getByRole('alert').getByText('关闭', { exact: true }).click();
  await page.evaluate(() => { window.harness.dirty = false; });
  const token = await page.evaluate(() => window.harness.token);
  await all.click();
  await confirm.click();
  await all.waitFor({ state: 'detached' });
  assert.deepEqual(await mutations(), [{ method: 'git_mutate', id: 'discard', params: {
    repoId: 'repo-discard', operation: 'discard', planId: 'plan', planDigest: 'digest', expectedRepoToken: token,
  } }]);
  assert.equal(await page.locator('.git-conflict-file').count(), 1);
  assert.equal(await page.locator('.git-file-row').count(), 2, 'both staged entries remain');

  await page.evaluate(() => {
    const h = window.harness;
    h.files = null; h.truncated = true; h.current = 'large'; h.render();
  });
  await button('管理分支 large').waitFor();
  assert.equal(await all.isDisabled(), true, 'a truncated snapshot cannot generate an all-files plan');
  await page.evaluate(() => { const h = window.harness; h.truncated = false; h.holdPlan = true; h.current = 'before'; h.render(); });
  await button('管理分支 before').waitFor();
  await all.click();
  await page.waitForFunction(() => !!window.harness.finishPlan);
  assert.equal(await all.isDisabled(), true);
  await page.evaluate(() => { const h = window.harness; h.current = 'after'; h.render(); });
  await button('管理分支 after').waitFor();
  await page.evaluate(() => window.harness.finishPlan());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator('.git-discard-files').count(), 0, 'late plans cannot follow a project switch');
  assert.equal(await all.isEnabled(), true);
  await page.evaluate(() => {
    const h = window.harness;
    h.current = 'fast';
    h.token = 'start';
    h.pauseBeforeApply = true;
    h.files = ['demo', 'pending', 'temporary'].map(fileId => ({
      file: { fileId, projectId: h.current, displayPath: fileId + '.vue' }, fileToken: 'token-' + fileId,
      kind: fileId === 'temporary' ? 'untracked' : 'ordinary',
      index: fileId === 'temporary' ? '?' : '.', worktree: fileId === 'temporary' ? '?' : 'M',
    }));
    h.render();
  });
  await button('管理分支 fast').waitFor();
  const row = name => page.locator('.git-file-row').filter({ hasText: name });
  await page.waitForFunction(() => window.harness.calls.some(c => c.method === 'git_diff_previews'));
  assert.deepEqual(await page.evaluate(() => window.harness.calls.filter(c => c.method === 'git_diff_previews').map(c => c.params)), [
    { repoId: 'repo-fast', base: 'indexToWorktree', fileIds: ['demo', 'pending', 'temporary'] },
  ]);
  await page.evaluate(() => { window.harness.holdDiff = true; });
  await row('demo.vue').locator('.git-file-name').click();
  await page.waitForFunction(() => !!window.harness.finishDiff);
  await page.locator('.git-diff-line').filter({ hasText: 'demo preview' }).first().waitFor();
  assert.equal(await page.locator('.git-stage-action').isDisabled(), true);
  assert.equal(await button('加入 AI 上下文').isDisabled(), true);
  await page.evaluate(() => { window.harness.holdDiff = false; window.harness.finishDiff(); });
  await stage.waitFor();
  assert.equal(await page.locator('.git-diff-line').filter({ hasText: 'demo preview' }).count(), 0);
  assert.equal(await page.evaluate(() => window.harness.calls.filter(c => c.method === 'git_diff').at(-1).params.expectedFileToken), 'token-demo');
  await reset();
  const discardTemp = button('放弃 temporary.vue 的未暂存更改');
  await row('temporary.vue').hover();
  await discardTemp.click();
  const confirmOne = button('放弃清单中的未暂存更改');
  await confirmOne.waitFor();
  assert.deepEqual(await gitCalls(), [], 'the status snapshot supplies the review immediately');
  await page.evaluate(() => { window.harness.token = 'unrelated'; });
  await button('刷新 Git 状态').evaluate(el => el.click());
  await page.waitForFunction(() => window.harness.review.snapshot.repoToken === 'unrelated');
  await confirmOne.click();
  await page.waitForFunction(() => !!window.harness.apply);
  assert.equal(await confirmOne.count(), 0, 'close on confirmation before the write completes');
  assert.equal(await row('temporary.vue').count(), 1, 'no removal before success');
  await page.evaluate(() => { const h = window.harness; h.pauseBeforeApply = false; h.apply(); });
  await row('temporary.vue').waitFor({ state: 'detached' });
  assert.deepEqual((await mutations())[0].params, { repoId: 'repo-fast', operation: 'discard',
    fileIds: ['temporary'], expectedFileTokens: ['token-temporary'], expectedRepoToken: 'unrelated' });
  const finishStatus = async (ready = stage) => {
    await page.waitForFunction(() => !!window.harness.finishStatus);
    await page.evaluate(() => { const h = window.harness; h.finishStatus(); h.finishStatus = null; });
    await ready.waitFor();
  };
  await finishStatus();
  assert.deepEqual(await gitCalls(), ['git_status', 'git_mutate'], 'unrelated writes reuse the open diff');
  for (const operation of ['stage', 'unstage']) {
    await reset();
    await row('pending.vue').hover();
    const staging = operation === 'stage';
    await button(staging ? '暂存 pending.vue' : '取消暂存 pending.vue').click();
    await page.getByRole('button', { name: staging ? '取消暂存 pending.vue' : '暂存 pending.vue', exact: true, includeHidden: true }).waitFor({ state: 'attached' });
    assert.equal((await mutations())[0].params.expectedFileTokens.length, 1);
    await finishStatus();
    assert.deepEqual(await gitCalls(), ['git_mutate']);
  }
  await page.evaluate(() => { window.harness.rejectWrite = true; });
  await row('pending.vue').hover();
  await button('放弃 pending.vue 的未暂存更改').click();
  await confirmOne.click();
  await page.getByRole('alert').filter({ hasText: '所选文件已经改变' }).waitFor();
  assert.equal(await row('pending.vue').count(), 1);
  await reset();
  await page.evaluate(() => {
    const h = window.harness;
    Object.assign(h, { current: 'hidden', autoFetch: false, holdAuto: true, finishAuto: null, rejectWrite: false,
      branchName: 'main', upstream: { name: 'origin/main', ahead: 0, behind: 0 } });
    h.render();
  });
  await button('管理分支 main').waitFor();
  await page.clock.fastForward(185000);
  assert.deepEqual(await checks(), [], 'an explicit opt-out survives a full interval');
  await page.evaluate(() => {
    const h = window.harness;
    h.focused = false;
    document.hasFocus = () => h.focused;
    h.autoFetch = true;
    h.render();
  });
  await page.clock.fastForward(185000);
  assert.deepEqual(await checks(), [], 'an unfocused window stays offline');
  await page.evaluate(() => { window.harness.focused = true; window.dispatchEvent(new Event('focus')); });
  await page.waitForFunction(() => !!window.harness.finishAuto);
  await page.evaluate(() => { const h = window.harness; h.current = 'second'; h.render(); });
  await page.waitForFunction(() => window.harness.calls.some(c => c.method === 'git_status' && c.id === 'second'));
  assert.deepEqual((await checks()).map(c => c.id), ['hidden'], 'another project waits for the active check');
  await page.evaluate(() => {
    const h = window.harness;
    h.holdAuto = false;
    h.autoError = 'GIT_AUTH_REQUIRED';
    h.finishAuto();
  });
  await page.waitForFunction(() => document.querySelector('[aria-label="获取远端更新"]')?.title.includes('已暂停'));
  await page.clock.fastForward(600000);
  assert.deepEqual((await checks()).map(c => c.id), ['hidden', 'second'], 'authentication errors pause checks without repeated prompts');
  assert.equal(await page.getByRole('alert').count(), 0);
  await page.evaluate(() => { window.harness.autoError = null; });
  await button('获取远端更新').click();
  await page.getByText(/已获取 origin\/main/).waitFor();
  await reset();
  await page.clock.fastForward(175000);
  assert.deepEqual(await checks(), [], 'manual fetch starts a fresh interval');
  await page.clock.fastForward(10000);
  assert.equal((await checks()).length, 1, 'manual success resumes background checks');
  await reset();
  await page.evaluate(() => { window.harness.autoError = 'CONNECTION_FAILED'; });
  await page.clock.fastForward(181000);
  await page.clock.fastForward(181000);
  await page.clock.fastForward(181000);
  assert.equal((await checks()).length, 2, 'two network failures delay the next check for six minutes');
  await page.evaluate(() => { window.harness.autoError = null; });
  await page.clock.fastForward(181000);
  assert.equal((await checks()).length, 3, 'automatic retries resume without an error banner');
  assert.equal(await page.getByRole('alert').count(), 0);

  await page.evaluate(() => {
    const h = window.harness;
    Object.assign(h, { current: 'folders', dirty: true, autoFetch: false, review: null });
    const item = (fileId, displayPath, index = '.', worktree = 'M', kind = 'ordinary') => ({
      file: { projectId: h.current, fileId, displayPath }, fileToken: 'v-' + fileId, index, worktree, kind,
    });
    h.files = [
      item('demo', 'packages\\alpha\\src\\demo.vue', 'M'),
      item('new', 'packages/alpha/src/nested/new.vue', '?', '?', 'untracked'),
      item('staged', 'packages/alpha/src/staged.vue', 'M', '.'),
      item('conflict', 'packages/alpha/src/conflict.vue', 'U', 'U', 'unmerged'),
      item('peer', 'packages/alpha/src2/peer.vue', 'M'),
      ...Array.from({ length: 155 }, (_, i) => item('f' + i, 'packages/beta/deep/src/f' + i + '.ts')),
    ];
    h.render();
  });
  const groups = page.locator('.git-file-group');
  const disk = groups.last(), index = groups.nth(1);
  const folder = group => group.getByRole('button', { name: 'packages/alpha/src', exact: true });
  const ready = page.locator('[aria-label="全部暂存"]:enabled');
  await button('以树形显示更改').click();
  await folder(disk).waitFor();
  assert.equal(await groups.first().locator('.git-group-action').count(), 0, 'no batch actions for conflicts');
  await reset();
  await folder(disk).click();
  await button('暂存目录 packages/alpha/src').click();
  await page.getByText(/选中的 2 个文件中有未保存内容/).waitFor();
  await button('取消').click();
  assert.equal(await folder(disk).getAttribute('aria-expanded'), 'false', 'actions leave the folder collapsed');
  const discardFolder = button('放弃目录 packages/alpha/src 的未暂存更改');
  await folder(disk).hover();
  await discardFolder.click();
  await page.getByRole('alert').filter({ hasText: 'demo.vue' }).waitFor();
  await page.getByRole('alert').getByText('关闭', { exact: true }).click();
  await page.evaluate(() => { window.harness.dirty = false; });
  await folder(disk).hover();
  await discardFolder.click();
  await button('放弃 2 个文件的更改').waitFor();
  assert.deepEqual(await mutations(), [], 'wait for explicit confirmation');
  assert.equal(await page.locator('.git-discard-directory').textContent(), 'packages/alpha/src');
  assert.deepEqual(await page.locator('.git-discard-files code').allTextContents(),
    ['packages\\alpha\\src\\demo.vue', 'packages/alpha/src/nested/new.vue']);
  await button('放弃 2 个文件的更改').click();
  await finishStatus(ready);
  await folder(index).hover();
  await button('取消暂存目录 packages/alpha/src').click();
  await finishStatus(ready);
  await disk.locator('.git-load-more').waitFor();
  await button('packages/beta/deep/src').hover();
  await button('暂存目录 packages/beta/deep/src').click();
  await finishStatus(ready);
  const bulk = Array.from({ length: 155 }, (_, i) => 'f' + i);
  const writes = (await mutations()).map(({ params }) => params);
  assert.deepEqual(writes.map(({ operation, fileIds }) => [operation, fileIds]), [
    ['discard', ['demo', 'new']], ['unstage', ['demo', 'staged']], ['stage', bulk],
  ], 'each action covers only its group and subtree, including rows beyond the display limit');
  assert.deepEqual(writes[0].expectedFileTokens, ['v-demo', 'v-new']);
  assert.deepEqual(writes[2].expectedFileTokens, bulk.map(id => 'v-' + id));
  assert.deepEqual(errors, []);
  console.log('Git actions passed: background fetch, focus, cooldown, error recovery, project isolation, publish, staging, discard, folder actions and dirty editor protection.');
} finally {
  await browser.close();
}
