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
    export const start = async (method, params, listener, projectId) => ({ result: call(method, params, projectId), cancel: async () => {} });
    export const subscribe = async () => ({ close: async () => {} });
    export const errorMessage = error => error.message;
  `,
  '../plugins/service': 'export const usePluginEnabled = () => true;',
  '../editor/store': `
    export const editorStore = {
      getSnapshot: () => ({ buffers: new Map([['demo', { fileId: 'demo', projectId: window.harness.current, dirty: window.harness.dirty }]]) }),
      save: async (fileId, projectId) => window.harness.request('save', { fileId }, projectId),
    };
  `,
  '../settings/AppearanceProvider': "export const useSettings = () => ({ settings: { effective: { 'git.diffView': 'inline' } } });",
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
    import { GitPanel } from './apps/desktop/src/features/git/GitPanel';
    import { GitDiffSurface } from './apps/desktop/src/features/git/DiffViewer';
    const root = createRoot(document.querySelector('main'));
    const h = window.harness = {
      calls: [], current: 'alpha', visible: true, review: null, dirty: true, saveFails: false, token: 'reviewed',
      snapshot(projectId) {
        return { repoId: 'repo-' + projectId, repoToken: h.token, head: { state: 'branch', name: projectId, oid: 'abc' },
          upstream: null, files: [{ file: { projectId, fileId: 'demo', displayPath: 'demo.vue' }, kind: 'ordinary', index: 'M', worktree: 'M' }], truncated: false };
      },
      async request(method, params, id) {
        h.calls.push({ method, params, id });
        switch (method) {
          case 'settings_get': return { effective: { 'git.autoRefresh': false } };
          case 'session_get': return { commitDraft: '' };
          case 'session_update': return {};
          case 'git_status': return h.snapshot(id);
          case 'git_branches': return { repoToken: h.token, items: [], remotes: ['backup', 'origin'] };
          case 'git_diff': return { repoToken: h.token, diffId: 'd', patch: '@@ -1 +1 @@\\n-old\\n+new\\n', added: 1, removed: 1, nextCursor: null };
          case 'git_mutate':
            if (params.operation === 'stage') h.token += '-staged';
            return { snapshot: h.snapshot(id), commitOid: params.operation === 'commit' ? 'abc123' : undefined };
          case 'save':
            if (h.saveFails) return false;
            h.dirty = false;
            h.token = 'after-save';
            return true;
          default: throw Error(method);
        }
      },
      render() {
        root.render(<>
          {h.visible ? <GitPanel projectId={h.current}
            onSnapshot={({ projectId, snapshot }) => {
              if (h.review?.projectId === projectId) { h.review = { ...h.review, snapshot }; h.render(); }
            }}
            onOpenDiff={review => { h.review = review; h.render(); }} /> : <div>文件</div>}
          {h.review ? <GitDiffSurface {...h.review} onClose={() => { h.review = null; h.render(); }} /> : null}
        </>);
      },
    };
    h.render();
  ` },
});

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 750 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('http://horizon.test/', route => route.fulfill({
    contentType: 'text/html', body: '<main style="display:grid;grid-template-columns:300px 1fr;height:700px"></main>',
  }));
  await page.goto('http://horizon.test/');
  await page.addStyleTag({ content: await readFile(new URL('../src/features/git/git.css', import.meta.url), 'utf8') });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const button = name => page.getByRole('button', { name, exact: true });
  const mutations = () => page.evaluate(() => window.harness.calls.filter(c => c.method === 'git_mutate'));
  const reset = () => page.evaluate(() => { window.harness.calls = []; });
  const pushMode = async () => {
    await page.locator('.git-commit-menu summary').click();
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
  await button('发布分支').click();
  const remote = page.locator('.git-sync select');
  await remote.getByText('origin', { exact: true }).waitFor({ state: 'attached' });
  assert.equal(await remote.inputValue(), '');
  assert.equal(await button('推送 beta').isEnabled(), false);
  assert.deepEqual(await mutations(), []);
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
  await button('关闭分支与同步').click();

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
  assert.deepEqual(errors, []);
  console.log('Git actions passed: project isolation, explicit remote selection, sidebar-independent staging, cancel, disk-only, save failure and retry.');
} finally {
  await browser.close();
}
