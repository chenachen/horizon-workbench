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
      const patch = id === 'B' ? '@@ -1 +1 @@\\n-old B\\n+new B\\n' :
        '@@ -1,103 +1,103 @@\\n' + Array.from({length:100}, (_,n) => ' line-' + (n+1)).join('\\n') + '\\n old';
      return {diffId:id,repoToken:'v1',base:'commitToParent',file:file(id),binary:false,truncated:false,
        fullContext:true,added:1,removed:1,patch,byteLength:'2000',nextCursor:id === 'B' ? null : 'page-2'};
    };
    const h = window.diffProbe = {
      reads:[],starts:[], root,
      start(method,{fileId}) {
        if(method !== 'git_diff') throw Error(method);
        h.starts.push(fileId);
        return Promise.resolve({result:Promise.resolve(seed(fileId)), cancel:async()=>{}});
      },
      read(method,params) {
        if(method !== 'git_diff_page') throw Error(method);
        return new Promise((resolve,reject) => h.reads.push({params,resolve,reject}));
      },
      reply(n,patch,nextCursor){h.reads[n].resolve({patch,nextCursor})},
      fail(n){h.reads[n].reject(Error('test read error'))},
      show(id, history = false) {
        const selection = { file:file(id),base:'commitToParent',commitOid:'abc', ...(history ? {
          commit:{oid:'abc',subject:'fixture',author:'fixture',time:'2026-12-11'},
          commitFiles:[{file:file('A'),status:'M'},{file:file('B'),status:'M'}]}: {})};
        root.render(<GitDiffSurface projectId="project" selection={selection} snapshot={snapshot} onClose={()=>{}} />);
      }
    };
    h.show('A', true);
  ` },
  bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
  plugins: [{name: 'diff-test-host', setup(b) {
    const modules = {
      '../../bridge': 'export const errorMessage=e=>e.message,call=(...args)=>window.diffProbe.read(...args),start=(...args)=>window.diffProbe.start(...args),subscribe=async()=>({close:async()=>{}});',
      '../plugins/service': 'export const usePluginEnabled=()=>true;',
      '../settings/AppearanceProvider': "export const useSettings=()=>({settings:{effective:{'git.diffView':'inline'}},refresh:async()=>{}});",
      '../agent/store': 'export const queueAgentContext=()=>{};',
    };
    b.onResolve({filter: /.*/}, args => args.path in modules ? {path:args.path,namespace:'mock'} : undefined);
    b.onLoad({filter: /.*/,namespace:'mock'}, args => ({contents:modules[args.path]}));
  }}],
});
const browser = await chromium.launch({headless:true});
try {
  const page = await browser.newPage({viewport:{width:1100,height:700}});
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

  await text('line-1').waitFor();
  await settle();
  assert.equal((await reads()).length,0,'opening waits for user demand after the first page');

  await next.click();
  await waitReads(1);
  await reply(0,'-101\n-removed-102\n+added-102\n','page-3');
  await text('added-102').waitFor();
  await settle();
  assert.deepEqual(await reads(),[{diffId:'A',cursor:'page-2'}],'navigation stops after finding the change');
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

  await page.getByRole('button',{name:'M B'}).click();
  await text('new B').waitFor();
  await page.getByRole('button',{name:'M A'}).click();
  await text('line-1').waitFor();
  // A downward scroll requests exactly one page. An in-flight response from A
  // must not replace the selected historical file B.
  await page.locator('.git-file-diff').evaluate(el=>{el.scrollTop=el.scrollHeight;});
  await waitReads(5);
  await page.getByRole('button',{name:'M B'}).click();
  await text('new B').waitFor();
  await reply(4,' wrong-history-file\n',null);
  await settle();
  assert.equal(await text('wrong-history-file').count(),0);
  assert.equal(await text('new B').count(),1);
  assert.deepEqual(errors,[]);
  console.log('Git diff paging passed: initial page only, targeted navigation, retry, cancellation, scrolling, history switch.');
} finally { await browser.close(); }
