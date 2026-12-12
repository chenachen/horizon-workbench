import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// The real review component and dialogs, with a deterministic local bridge.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const bundle = await build({
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
  stdin: { loader: 'tsx', resolveDir: root, contents: `
    import { createRoot } from 'react-dom/client';
    import { AgentReview } from './apps/desktop/src/features/agent/AgentReview';
    const file = (fileId,kind = 'modified') => ({
      file:{fileId}, relativePath:fileId, kind, canApply:true, expectedDiskRevision:{id:fileId},
      baselineHash:'before-'+fileId, afterHash:kind === 'deleted' ? null : 'after-'+fileId,
    });
    const files = [file('lines.txt'), file('paged.txt'), file('plain.txt'), file('gone.txt','deleted')];
    const h = window.reviewHarness = {
      reads:[], applies:[], mismatch:false, listCount:0,
      async call(method, params) {
        if(method === 'review_get') {
          h.listCount++;
          return structuredClone({reviewId:'review',files,baseline:'fixture'});
        }
        if(method !== 'review_file_read') throw Error(method);
        h.reads.push(params);
        const {fileId,side,cursor} = params;
        const before = side === 'baseline';
        const contentHash = h.mismatch ? 'unexpected' : (before ? 'before-' : 'after-') + fileId;
        let text = before ? 'old' : 'new';
        if(fileId === 'lines.txt') text = 'same\\n'.repeat(5000) + text;
        if(fileId === 'paged.txt') text = cursor ? 'tail ' + text : 'start';
        return {text,contentHash,binary:false,nextCursor:fileId === 'paged.txt' && !cursor ? '5' : null};
      },
      async start(method,params) {
        if(method !== 'review_apply') throw Error(method);
        h.applies.push(params.targets);
        return {result:Promise.resolve({results:params.targets.map(({fileId})=>({fileId,state:'applied'}))})};
      },
    };
    createRoot(document.getElementById('root')).render(
      <AgentReview projectId="project" reviewId="review" onClose={()=>{}} onDiscard={()=>{}} />
    );
  ` },
  plugins: [{ name: 'review-host', setup(b) {
    const modules = {
      '../../bridge': 'export const getProjectEpoch=()=>1,errorMessage=e=>e.message,call=(...args)=>window.reviewHarness.call(...args),start=(...args)=>window.reviewHarness.start(...args);',
      '../editor': 'export const applyReviewedEdit=()=>false,editorStore={};',
    };
    b.onResolve({filter:/.*/}, args => args.path in modules ? {path:args.path,namespace:'mock'} : undefined);
    b.onLoad({filter:/.*/,namespace:'mock'}, args => ({contents: modules[args.path]}));
  }}],
});
const browser = await chromium.launch({headless:true});
try {
  const page = await browser.newPage({viewport:{width:1000,height:750}});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<main id="root"></main><div id="agent-review-slot" style="height:700px"></div>');
  await page.addStyleTag({content:await readFile(new URL('../src/features/agent/agent.css',import.meta.url),'utf8')});
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const button = name => page.getByRole('button',{name,exact:true});
  const choose = name => page.locator('.agent-review-files button').filter({hasText:name}).click();
  const dialog = page.getByRole('dialog');
  const record = () => page.evaluate(() => window.reviewHarness.applies);

  await page.getByText('部分差异',{exact:true}).waitFor();
  assert.equal(await page.locator('.agent-diff-count').count(),0,'line 5001 should not look like +0/-0');
  await button('查看完整文件').click();
  assert.match(await dialog.locator('pre').textContent(),/new$/);
  await button('原始基线').click();
  assert.match(await dialog.locator('pre').textContent(),/old$/);
  await page.keyboard.press('Escape');
  await button('接受本文件').click();
  await dialog.getByText('lines.txt · 部分差异').waitFor();
  await button('返回审查').click();
  assert.deepEqual(await record(),[]);

  await choose('paged.txt');
  await button('查看完整文件').click();
  await dialog.getByRole('button',{name:'下一页'}).click();
  await dialog.getByText('tail new').waitFor();
  await dialog.getByRole('button',{name:'上一页'}).click();
  await dialog.getByText('start',{exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await choose('plain.txt');
  await page.getByText('new',{exact:true}).waitFor();
  await button('接受全部').click();
  assert.deepEqual(await dialog.getByRole('listitem').allTextContents(),[
    'lines.txt · 部分差异','paged.txt · 部分差异','gone.txt · 尚未预览',
  ]);
  assert.equal(await page.evaluate(() => window.reviewHarness.listCount),1);
  assert.deepEqual(await record(),[]);
  await button('确认接受完整修改').click();
  await page.waitForFunction(() => window.reviewHarness.listCount === 2);
  assert.deepEqual((await record())[0].map(t=>t.expectedAfterHash),['after-lines.txt','after-paged.txt','after-plain.txt',null]);
  await page.evaluate(() => { window.reviewHarness.mismatch = true; });
  await button('刷新任务审查').click();
  await page.getByRole('alert').filter({hasText:'文件内容已变化'}).waitFor();
  assert.equal(await button('接受全部').isDisabled(),true);
  assert.equal(await button('接受本文件').isDisabled(),true);
  assert.deepEqual(errors,[]);
  console.log('Agent review passed: truncated lines, full text pages, confirmations, bound hashes, stale preview.');
} finally { await browser.close(); }
