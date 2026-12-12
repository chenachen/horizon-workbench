import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// The real panel, store and review share one project. No Pi runtime or remote model is involved.
const fixtures = {
  '../../bridge': `
    export const call = (...args) => window.h.request(...args);
    export const start = (...args) => window.h.start(...args);
    export const getProjectEpoch = () => 1, errorMessage = error => error.message;
  `,
  './AgentSettings': 'export const AgentSettings = () => null;',
  './ContextPicker': 'export const ContextPicker = () => null;',
  '../editor': 'export const editorStore = {}, applyReviewedEdit = () => null;',
};
const { outputFiles } = await build({
  write: false, platform: 'browser', jsx: 'automatic', bundle: true, format: 'iife',
  loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'agent-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(fixtures, path) ? { path, namespace: 'fixture' } : undefined);
    builder.onLoad({ namespace: 'fixture', filter: /.*/ }, ({ path }) => ({ contents: fixtures[path] }));
  } }],
  stdin: { resolveDir: fileURLToPath(new URL('../../../', import.meta.url)), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { AgentPanel } from './apps/desktop/src/features/agent/AgentPanel';
    import { agentView } from './apps/desktop/src/features/agent/store';
    const sessions = ['task-B', 'chat-A'].map(sessionId => ({
      sessionId, projectId: 'proj', connectionId: 'mock', state: 'idle', resumeAvailable: true,
      profile: sessionId === 'task-B' ? 'task' : 'chat', reviewId: sessionId === 'task-B' ? 'review' : null,
    }));
    const h = window.h = {
      current: () => agentView.get('proj'), reveals: 0, reads: 0, errors: [], hold: false, rev: 0,
      async request(method, args = {}) {
        if (method === 'agent_connections_list') return { items: [{ connectionId: 'mock', provider: { label: 'Test' } }] };
        if (method === 'agent_sessions_list') return { items: sessions };
        if (method === 'agent_preferences_get') return { effectiveConnectionId: 'mock' };
        if (method === 'agent_transcript_read') {
          if (h.hold && args.cursor) await new Promise(resolve => { h.resume = resolve; });
          const text = args.sessionId + (args.cursor ? ' first' : ' latest');
          return { items: [{ messageId: text, role: 'assistant', state: 'sent', text }], nextCursor: args.sessionId === 'chat-A' && !args.cursor ? '10' : null };
        }
        if (method === 'review_get') {
          h.reads++;
          const file = { fileId: 'one', displayPath: 'one.txt', projectId: 'proj' };
          return { reviewId: 'review', files: [{ file, relativePath: file.displayPath, kind: 'modified', baselineHash: 'before', afterHash: String(h.rev), canApply: true }] };
        }
        if (method === 'review_file_read') {
          const before = args.side === 'baseline';
          return { text: before ? 'initial' : h.rev ? 'green' : 'blue', binary: false, nextCursor: null, contentHash: before ? 'before' : String(h.rev) };
        }
        if (method === 'agent_context_prepare') return { snapshotId: 'snap', manifestDigest: 'digest' };
        throw Error(method);
      },
      async start(method) {
        if (method !== 'agent_submit') throw Error(method);
        return { result: new Promise(resolve => { h.complete = () => { h.rev++; resolve({ state: 'succeeded', reviewId: 'review' }); }; }) };
      },
    };
    createRoot(document.querySelector('main')).render(<AgentPanel projectId="proj" projectName="Demo" onError={e => h.errors.push(e)} onRevealEditor={() => h.reveals++} />);
  ` },
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<main></main><div id="agent-review-slot"></div>' }));
  await page.goto('http://localhost/');
  await page.addScriptTag({ content: outputFiles[0].text });
  const earlier = page.getByRole('button', { name: '查看更早 100 条' });
  const latest = page.getByRole('button', { name: '返回最近消息' });
  await earlier.click();
  await page.getByText('chat-A first').waitFor();
  assert.equal(await earlier.count(), 0);
  await latest.click();
  await page.getByText('chat-A latest').waitFor();
  assert.equal(await latest.count(), 0);

  await page.evaluate(() => { window.h.hold = true; });
  await earlier.click();
  await page.waitForFunction(() => !!window.h.resume);
  await page.getByLabel('历史会话').click();
  await page.locator('.agent-session-list button').filter({ hasText: 'task-B' }).click();
  await page.getByText('task-B latest').waitFor();
  await page.evaluate(() => window.h.resume());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await page.evaluate(() => window.h.current().messages[0].text), 'task-B latest');
  assert.equal(await page.evaluate(() => window.h.current().session.sessionId), 'task-B');

  await page.locator('.agent-review-link').click();
  await page.locator('.agent-diff-line.added').filter({ hasText: 'blue' }).waitFor();
  assert.equal(await page.evaluate(() => window.h.reveals), 1);
  await page.locator('.agent-composer textarea').fill('second');
  await page.getByLabel('发送给 Pi').click();
  await page.waitForFunction(() => !!window.h.complete);
  await page.locator('.agent-review-surface').waitFor({ state: 'detached' });
  await page.evaluate(() => window.h.complete());
  await page.locator('.agent-diff-line.added').filter({ hasText: 'green' }).waitFor();
  assert.equal(await page.evaluate(() => window.h.reads), 2);
  assert.deepEqual(await page.evaluate(() => window.h.errors), []);
  assert.deepEqual(errors, []);
  console.log('Agent history passed: oldest page, late session reply, review visibility and same-ID refresh.');
} finally { await browser.close(); }
