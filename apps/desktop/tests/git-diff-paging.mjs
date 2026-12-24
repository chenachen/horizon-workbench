import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Real review surface, virtual scrolling and buttons. Keep each continuation
// pending until the test explicitly supplies its response.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const bundled = await build({
  stdin: { resolveDir: root, loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { GitDiffSurface } from './apps/desktop/src/features/git/DiffViewer';
    const root = createRoot(document.getElementById('root'));
    const file = fileId => ({projectId:'project',fileId,displayPath:fileId});
    const snapshot = {repoId:'repo',repoToken:'v1',files:[],head:{state:'branch'},truncated:false};
    const seed = id => {
      if (id === 'wrapped') {
        const lines = Array.from({length:3800}, (_,i) => i === 3500 ? '-old target\\n+new target' :
          i % 15 === 0 ? ' ' + 'long '.repeat(160) : ' line-' + i);
        return {diffId:id,repoToken:'v1',patch:'@@ -1,3800 +1,3800 @@\\n'+lines.join('\\n')+'\\n',
          added:1,removed:1,nextCursor:null};
      }
      const body = Array.from({length:100}, (_,n) => ' line-' + (n+1));
      if (id === 'C') body[49] = '-old C\\n+new C';
      const count = id === 'C' ? 2 : id === 'D' ? 0 : 1;
      const patch = id === 'B' ? '@@ -1 +1 @@\\n-old B\\n+new B\\n' :
        '@@ -1,103 +1,103 @@\\n' + body.join('\\n') + '\\n old';
      return {diffId:id,repoToken:'v1',base:'commitToParent',file:file(id),binary:false,truncated:false,
        fullContext:true,added:count,removed:count,patch,byteLength:'2000',nextCursor:id === 'B' ? null : 'page-2'};
    };
    const h = window.diffProbe = {
      reads:[],starts:[],pending:[], root,
      start(method,{fileId}) {
        if(method !== 'git_diff') throw Error(method);
        h.starts.push(fileId);
        if (h.defer) {
          const result = new Promise((resolve,reject) => h.pending.push({resolve:()=>resolve(seed(fileId)),reject}));
          return Promise.resolve({result, cancel:async()=>{}});
        }
        return Promise.resolve({result:Promise.resolve(seed(fileId)), cancel:async()=>{}});
      },
      read(method,params) {
        if(method !== 'git_diff_page') throw Error(method);
        return new Promise((resolve,reject) => h.reads.push({params,resolve,reject}));
      },
      reply(n,patch,nextCursor){h.reads[n].resolve({patch,nextCursor})},
      fail(n){h.reads[n].reject(Error('test read error'))},
      show(id, history = false, base = 'commitToParent', token = 'v1') {
        const selection = { file:file(id),base,commitOid:base === 'commitToParent' ? 'abc' : undefined, ...(history ? {
          commit:{oid:'abc',subject:'fixture',author:'fixture',time:'2026-12-11'},
          commitFiles:[{file:file('A'),status:'M'},{file:file('B'),status:'M'}]}: {})};
        const repo = {...snapshot,repoToken:token,files:[{file:file(id),kind:'ordinary',index:'M',worktree:'M'}]};
        root.render(<GitDiffSurface projectId="project" selection={selection} snapshot={repo} onRefreshSnapshot={()=>{}} onClose={()=>{}} />);
      }
    };
    h.show('A', true);
  ` },
  bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
  plugins: [{name: 'diff-test-host', setup(b) {
    const modules = {
      '../../bridge': 'export const nativeAvailable=()=>false,errorMessage=e=>e.message,call=(...args)=>window.diffProbe.read(...args),start=(...args)=>window.diffProbe.start(...args),subscribe=async()=>({close:async()=>{}});',
      '../editor/syntax': 'export const syntaxService = { load: async () => [], retain: () => () => {}, subscribe: () => () => {} };',
      '../plugins/service': 'export const usePluginEnabled=()=>true;',
      '../settings/AppearanceProvider': "export const useSettings=()=>({settings:{effective:{'git.diffView':'inline','editor.wordWrap':'on'}},refresh:async()=>{}});",
      '../agent/store': 'export const queueAgentContext=()=>{};',
    };
    b.onResolve({filter: /.*/}, args => args.path in modules ? {path:args.path,namespace:'mock'} : undefined);
    b.onLoad({filter: /.*/,namespace:'mock'}, args => ({contents:modules[args.path]}));
  }}],
});
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({viewport:{width:1100,height:700}});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<main id="root" style="height:650px"></main>');
  await page.addStyleTag({content: await readFile(new URL('../src/features/git/git.css', import.meta.url), 'utf8')});
  await page.addScriptTag({content:bundled.outputFiles[0].text});
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const reads = () => page.evaluate(() => window.diffProbe.reads.map(r => r.params));
  const waitReads = n => page.waitForFunction(n => window.diffProbe.reads.length === n,n);
  const reply = (n,text,next) => page.evaluate(args => window.diffProbe.reply(...args),[n,text,next]);
  const more = page.getByRole('button',{name:'继续读取',exact:true});
  const next = page.getByRole('button',{name:'下一处变更',exact:true});
  const text = value => page.getByText(value,{exact:true}).first();
  const inView = value => text(value).evaluate(el => {
    const line = el.getBoundingClientRect(), pane = el.closest('.cm-scroller').getBoundingClientRect();
    return line.top >= pane.top && line.bottom <= pane.bottom;
  });

  await text('line-1').waitFor();
  await waitReads(1);
  await reply(0,'-101\n-removed-102\n+added-102\n','page-3');
  await text('added-102').waitFor();
  await settle();
  assert.ok(await inView('added-102'), 'the first change is visible without a navigation click');
  assert.deepEqual(await reads(),[{diffId:'A',cursor:'page-2',throughFirstChange:true}],'opening batches up to the first change');
  assert.equal(await page.locator('.git-diff-change-number').textContent(),'1 / 1');

  await more.click();
  await waitReads(2);
  await page.getByRole('button',{name:'停止续读'}).click();
  await reply(1,' discarded-after-stop\n',null);
  await settle();
  assert.equal(await text('discarded-after-stop').count(),0);
  assert.equal(await more.isEnabled(),true);

  await more.click();
  await waitReads(3);
  await page.evaluate(() => window.diffProbe.fail(2));
  await page.getByRole('alert').filter({hasText:'test read error'}).waitFor();
  assert.equal(await text('added-102').count(),1,'a failed continuation keeps readable content');
  await more.click();
  await waitReads(4);
  await reply(3,' tail-103\n',null);
  await text('tail-103').waitFor();
  assert.equal(await more.count(),0);
  assert.deepEqual((await reads()).slice(1).map(r=>r.cursor),['page-3','page-3','page-3']);
  assert.ok((await reads()).slice(1).every(r=>!r.throughFirstChange),'manual reads still request one page');

  await page.getByRole('button',{name:'M B'}).click();
  await text('new B').waitFor();
  await page.getByRole('button',{name:'M A'}).click();
  await text('line-1').waitFor();
  // An in-flight lookup for A must not replace the selected historical file B.
  await waitReads(5);
  await page.getByRole('button',{name:'M B'}).click();
  await text('new B').waitFor();
  await reply(4,' wrong-history-file\n',null);
  await settle();
  assert.equal(await text('wrong-history-file').count(),0);
  assert.equal(await text('new B').count(),1);

  // A recent page is immediately readable while the service checks it. Previews
  // cannot be exported, and an outdated or rejected read must never replace B.
  await page.evaluate(() => { window.diffProbe.defer = true; });
  await page.getByRole('button',{name:'M A'}).click();
  await text('正在核对差异…').waitFor();
  await text('line-1').waitFor();
  assert.equal((await reads()).length,5,'unverified previews do not request pages');
  assert.equal(await page.getByRole('button',{name:'加入 AI 上下文'}).isDisabled(), true);
  assert.equal(await more.count(), 0);
  await page.getByRole('button',{name:'M B'}).click();
  await text('new B').waitFor();
  await page.waitForFunction(() => window.diffProbe.pending.length === 2);
  await page.evaluate(() => window.diffProbe.pending[0].resolve());
  await settle();
  assert.equal(await text('line-1').count(), 0);
  await page.evaluate(() => window.diffProbe.pending[1].reject(Error('stale snapshot')));
  await page.getByRole('alert').filter({hasText:'stale snapshot'}).waitFor();
  assert.equal(await text('new B').count(), 0);
  await page.evaluate(() => {
    window.diffProbe.defer = false;
    window.diffProbe.show('A',false,'indexToWorktree');
  });
  await text('line-1').waitFor();
  const stage = page.getByRole('button',{name:'暂存文件',exact:true});
  assert.equal(await stage.isEnabled(),true);
  await waitReads(6);
  const pane = page.locator('.git-file-diff');
  await pane.evaluate(el => { el.scrollTop = 500; });
  await settle();
  await reply(5,'-101\n','page-3');
  await waitReads(7);
  assert.ok((await reads()).slice(5).every(r=>r.throughFirstChange),'lookup continues across bounded batches');
  await reply(6,'-removed-102\n+added-102\n','page-4');
  await text('1 / 1').waitFor();
  await settle();
  assert.equal(await pane.evaluate(el => el.scrollTop),500,'automatic lookup respects manual scrolling');
  await next.click();
  await settle();
  assert.ok(await inView('added-102'));
  const show = (base, token = 'v1') => page.evaluate(([base,token]) => {
    window.diffProbe.defer = true;
    window.diffProbe.show('A',false,base,token);
  },[base,token]);
  await show('headToIndex');
  await text('读取完整文件…').waitFor();
  assert.equal(await text('line-1').count(),0,'the index must not preview disk contents');
  await show('indexToWorktree');
  await text('正在核对差异…').waitFor();
  assert.equal(await stage.isDisabled(),true);
  await show('headToIndex','v2');
  await text('读取完整文件…').waitFor();
  await show('indexToWorktree','v2');
  await page.waitForFunction(() => window.diffProbe.pending.length >= 6);
  assert.equal(await text('line-1').count(),0,'a new snapshot must invalidate previous previews');

  await page.evaluate(() => {
    window.diffProbe.defer = false;
    window.diffProbe.show('C');
  });
  await text('new C').waitFor();
  await settle();
  assert.equal((await reads()).length,7,'a first-page change leaves later changes on demand');
  await next.click();
  await waitReads(8);
  assert.ok(!(await reads())[7].throughFirstChange,'explicit navigation uses the regular cursor');
  await reply(7,'-101\n-old second\n+new second\n tail-103\n',null);
  await text('new second').waitFor();
  await settle();
  assert.ok(await inView('new second'));

  await page.evaluate(() => window.diffProbe.show('D'));
  await text('line-1').waitFor();
  await settle();
  assert.equal((await reads()).length,8,'no automatic reads when Git reports no changes');
  await pane.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await waitReads(9);
  await reply(8,'-101\n line-102\n line-103\n',null);
  await text('line-103').waitFor();

  await page.evaluate(() => window.diffProbe.show('A'));
  await waitReads(10);
  await page.getByRole('button',{name:'停止续读'}).click();
  await reply(9,' ignored\n','page-3');
  await settle();
  assert.equal((await reads()).length,10,'stopping a lookup prevents automatic retries');
  assert.equal(await more.isEnabled(),true);

  await page.evaluate(() => window.diffProbe.show('wrapped'));
  await text('old target').waitFor();
  await settle();
  assert.ok(await inView('old target'),'wrapped lines above the change are measured before revealing it');
  assert.deepEqual(errors,[]);
  console.log('Git diff paging passed: navigation, retry, cancellation, history, read-only previews and invalidation.');
} finally { await browser.close(); }
