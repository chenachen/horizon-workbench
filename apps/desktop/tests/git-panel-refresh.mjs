import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Exercise the mounted Git panel and its real timers with a controlled host.
const fixtures = {
  '../../bridge': `
    export const call = (...args) => window.gitHarness.request(...args);
    export const start = async (...args) => ({ result: call(...args), cancel: async () => {} });
    export const subscribe = async ([topic], listener, projectId) => {
      const h = window.gitHarness;
      if (topic !== 'horizon.files.v1' || projectId !== 'project') return;
      h.filesChanged = listener;
      return { close: async () => { if (h.filesChanged === listener) h.filesChanged = undefined; } };
    };
    export const errorMessage = error => error.message;
  `,
  '../plugins/service': 'export const usePluginEnabled = () => true;',
  '../settings/AppearanceProvider': `
    import { useSyncExternalStore } from 'react';
    function listen(callback) {
      window.gitHarness.settingsChanged = callback;
      return () => { window.gitHarness.settingsChanged = null; };
    }
    export const useSettings = () => ({ settings: { effective: {
      'git.autoRefresh': useSyncExternalStore(listen, () => window.gitHarness.autoRefresh),
    } } });
  `,
  '../editor/store': 'export const editorStore = { getSnapshot: () => ({ buffers: new Map() }) };',
  './ConflictViewer': 'export const ConflictViewer = () => null;',
  './DiffViewer': 'export const DiffViewer = () => null;',
};
const bundle = await build({
  write: false, bundle: true, format: 'iife', platform: 'browser', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' },
  plugins: [{ name: 'git-panel-host', setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ path, importer }) => {
      if (/[\\/](GitPanel\.tsx|DirtyStageDialog\.tsx|write\.ts)$/.test(importer) && Object.hasOwn(fixtures, path)) return { path, namespace: 'fixture' };
    });
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: fixtures[path], resolveDir: fileURLToPath(new URL('../', import.meta.url)) }));
  } }],
  stdin: { resolveDir: fileURLToPath(new URL('../../../', import.meta.url)), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import { GitPanel } from './apps/desktop/src/features/git/GitPanel';
    const root = createRoot(document.querySelector('main'));
    const h = window.gitHarness = {
      calls: [], branchNames: ['main'], generation: 0, repoToken: 'base', observed: [], autoRefresh: true,
      render(sidebarVisible, reviewVisible) {
        flushSync(() => root.render(<GitPanel projectId="project" sidebarVisible={sidebarVisible} reviewVisible={reviewVisible} onSnapshot={({ snapshot }) => h.observed.push(snapshot.repoToken)} />));
      },
      async request(method, params) {
        if (method === 'session_get') return { commitDraft: '' };
        h.calls.push({ method, params });
        const repoToken = h.repoToken;
        const branches = { repoToken, remotes: [], items: h.branchNames.map(name => ({ name, oid: 'abc', current: name === 'main', remote: false })) };
        if (method === 'git_branches') return branches;
        if (method === 'git_status' && h.hold) await new Promise(resolve => { h.resume = resolve; });
        if (method === 'git_status') return { repoId: 'repo', repoToken, generation: ++h.generation,
          head: { state: 'branch', name: 'main', oid: 'abc' }, files: [], truncated: false, upstream: null,
          ...(params.includeBranches ? { branches } : {}) };
        throw new Error('Unexpected Git request ' + method);
      },
    };
  ` },
});
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('http://horizon.test/', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
  await page.goto('http://horizon.test/');
  await page.clock.install({ time: new Date('2026-12-11T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-12-11T00:00:10Z'));
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const render = (...visible) => page.evaluate(args => window.gitHarness.render(...args), visible);
  const calls = () => page.evaluate(() => window.gitHarness.calls.splice(0));

  await render(false, false);
  await page.clock.runFor(12_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.deepEqual(await calls(), [], 'hidden panel should not query Git on mount, timer, or focus');

  await render(true, false);
  const picker = page.getByRole('button', { name: /管理分支 main/ });
  await picker.waitFor();
  assert.deepEqual((await calls()).map(c => c.method), ['git_status'], 'revealing the panel refreshes immediately');
  await render(false, false);
  await page.evaluate(() => { window.gitHarness.repoToken = 'external-edit'; });
  await page.clock.runFor(60_000);
  assert.deepEqual(await calls(), [], 'collapsed sidebar stays idle for a minute');

  await render(false, true);
  await page.waitForFunction(() => window.gitHarness.observed.at(-1) === 'external-edit', undefined, { polling: 10 });
  await page.clock.runFor(6_000);
  const reviewReads = await calls();
  assert.deepEqual(reviewReads.map(c => c.method), ['git_status', 'git_status'], 'visible review takes a fresh snapshot and keeps polling');
  assert.ok(reviewReads.every(c => !c.params.includeBranches), 'visible review only needs status');

  await render(true, false);
  await picker.dispatchEvent('click');
  await page.locator('.git-branch-row.current').waitFor();
  await calls(); // Discard the branch dialog's initial read.
  await page.evaluate(() => window.gitHarness.branchNames.push('new-ref'));
  await page.clock.runFor(6_000);
  await page.locator('.git-branch-row').filter({ hasText: 'new-ref' }).waitFor();
  const branchReads = await calls();
  assert.deepEqual(branchReads.map(c => c.method), ['git_status'], 'one snapshot updates the branch list at each tick');
  assert.equal(branchReads[0].params.includeBranches, true);
  await page.getByRole('button', { name: '关闭分支与同步' }).dispatchEvent('click');
  const visibility = state => page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await visibility('hidden');
  await page.clock.runFor(12_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.deepEqual(await calls(), [], 'background window does not poll even with an open Git panel');
  await visibility('visible');
  assert.deepEqual((await calls()).map(c => c.method), ['git_status'], 'returning to the window refreshes immediately');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(60_000);
  assert.deepEqual((await calls()).map(c => c.method), ['git_status', 'git_status', 'git_status'], 'idle polls after 6, 12 and 24 s without a duplicate focus read');
  await page.clock.runFor(30_000);
  assert.equal((await calls()).length, 1, 'fourth idle interval grows to 48 s');
  await page.clock.runFor(120_000);
  assert.equal((await calls()).length, 2, 'poll interval capped at 60 s for external Git changes');

  const changed = () => page.evaluate(() => window.gitHarness.filesChanged());
  await changed(); await page.clock.runFor(300); await changed(); await page.clock.runFor(300);
  assert.deepEqual(await calls(), [], 'bursts wait for a quiet period');
  await page.clock.runFor(100);
  assert.equal((await calls()).length, 1, 'one refresh per burst');
  await changed(); await page.clock.runFor(1_000);
  assert.equal((await calls()).length, 0, 'repeated file notifications are rate limited');
  await page.clock.runFor(500);
  assert.equal((await calls()).length, 1, 'rate limiting keeps the latest file notification');
  await page.clock.runFor(6_000);
  assert.equal((await calls()).length, 1, 'file event resets backoff');
  await page.evaluate(() => { window.gitHarness.repoToken = 'new-index'; });
  await page.clock.runFor(12_000);
  assert.equal((await calls()).length, 1);
  await page.clock.runFor(6_000);
  assert.equal((await calls()).length, 1, 'detected token change resets backoff');

  await page.evaluate(() => { window.gitHarness.hold = true; });
  await changed(); await page.clock.runFor(400);
  await changed(); await page.clock.runFor(1_200);
  assert.equal((await calls()).length, 1, 'no parallel reads during a slow scan');
  await page.evaluate(() => { window.gitHarness.hold = false; window.gitHarness.resume(); });
  await page.clock.runFor(400);
  assert.equal((await calls()).length, 1, 'one follow-up if the file changes during a scan');
  for (let n = 0; n < 20; n++) { await changed(); await page.clock.runFor(300); }
  assert.equal((await calls()).length, 1, 'a stream of events cannot starve status updates');
  await page.clock.runFor(6_000); await calls();
  await changed();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(400);
  assert.equal((await calls()).length, 1, 'focus wakes an idle poller and consumes queued events');
  await page.clock.runFor(5_600);
  assert.equal((await calls()).length, 1, 'focus restarts with the base delay');
  await changed();
  await page.getByRole('button', { name: '刷新 Git 状态' }).dispatchEvent('click');
  await page.clock.runFor(6_000);
  assert.equal((await calls()).length, 2, 'manual refresh consumes queued events and resets backoff');

  await changed();
  await render(false, false);
  await page.clock.runFor(6_000);
  assert.deepEqual(await calls(), [], 'hiding the panel cancels a pending file update');
  assert.equal(await page.evaluate(() => !!window.gitHarness.filesChanged), false);
  await render(true, false); await calls();

  await page.evaluate(() => { window.gitHarness.autoRefresh = false; window.gitHarness.settingsChanged(); });
  await page.getByText('自动刷新已暂停').waitFor();
  await page.clock.runFor(18_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.deepEqual(await calls(), [], 'disabled auto-refresh skips interval and focus reads');
  assert.equal(await page.evaluate(() => !!window.gitHarness.filesChanged), false, 'file subscriptions stop when auto-refresh is disabled');
  await render(false, false);
  await render(true, false);
  assert.deepEqual((await calls()).map(c => c.method), ['git_status'], 'reopening with auto-refresh disabled still fetches current state');
  await visibility('hidden');
  await visibility('visible');
  assert.deepEqual((await calls()).map(c => c.method), ['git_status'], 'window reveal with auto-refresh disabled still fetches current state');
  assert.deepEqual(errors, []);
  console.log('Git panel refresh passed: visibility, branch changes, idle backoff, burst coalescing, in-flight edits, manual refresh and disabled auto-refresh');
} finally {
  await browser.close();
}
