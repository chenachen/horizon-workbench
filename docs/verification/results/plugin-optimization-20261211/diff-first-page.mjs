import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Run from repo root: node <script> <sidecar> [frontend git revision].
// The transport maps the one file handle to its fixture path and forwards every
// actual read to the sidecar process. Count requests; tool/IPC timing is excluded.
const workspace = process.cwd();
const binary = path.resolve(process.argv[2]);
const revision = process.argv[3];
const fixture = await mkdtemp(path.join(tmpdir(), 'horizon-diff-ui-'));
const git = (...args) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=fixture@example.test','-c','commit.gpgsign=false',...args], {cwd:fixture});
async function read(method, params) {
  const p = spawn(binary,[],{stdio:['pipe','pipe','inherit']});
  const chunks = [];
  p.stdout.on('data',part => chunks.push(part));
  p.stdin.end(JSON.stringify({method,root:fixture,cacheDir:path.join(fixture,'.git','cache-test'),params}));
  await new Promise((resolve,reject) => { p.on('exit', code => code===0?resolve():reject(Error(String(code)))); p.on('error', reject); });
  const message = JSON.parse(Buffer.concat(chunks).toString());
  assert.equal(message.type,'result',JSON.stringify(message.error));
  return message.data;
}
const mock = {
  '../../bridge': `export const errorMessage=e=>e.message,call=window.horizonRead,start=async(m,p)=>({result:window.horizonRead(m,p),cancel:async()=>{}}),subscribe=async()=>({close:async()=>{}});`,
  '../plugins/service': 'export const usePluginEnabled=()=>true;',
  '../settings/AppearanceProvider': "export const useSettings=()=>({settings:{effective:{'git.diffView':'inline'}},refresh:async()=>{}});",
  '../agent/store': 'export const queueAgentContext=()=>{};',
};
let browser;
try {
  git('init','-q');
  const lines=Array.from({length:65536},(_,i)=>('line '+String(i).padStart(6,'0')+' ').padEnd(63,'x')+'\n');
  await writeFile(path.join(fixture,'a.txt'),lines.join(''));
  git('add','a.txt'); git('commit','-qm','base');
  lines[32768]='changed'.padEnd(63,'y')+'\n';
  await writeFile(path.join(fixture,'a.txt'),lines.join(''));
  const snapshot=await read('git_status',{});
  const result=await build({stdin:{resolveDir:workspace,loader:'tsx',contents:`
    import {createRoot} from 'react-dom/client';
    import {GitDiffSurface} from './apps/desktop/src/features/git/DiffViewer';
    const selection = {file:{fileId:'a',projectId:'project',displayPath:'a.txt'},base:'indexToWorktree'};
    createRoot(document.querySelector('main')).render(<GitDiffSurface projectId="project" selection={selection} snapshot={{...window.snapshot,files:[]}} onClose={()=>{}}/>);
  `}, format:'iife',bundle:true,write:false,jsx:'automatic',plugins:[{name:'fixture',setup(b) {
    b.onResolve({filter:/.*/},args=> args.path in mock ? {path:args.path,namespace:'test'} : undefined);
    b.onLoad({filter:/.*/,namespace:'test'},args=>({contents:mock[args.path]}));
    if (revision) b.onLoad({filter:/\/git\/(DiffViewer|FullFileDiff|diffModel)\.tsx?$/},args=>({
      contents:execFileSync('git',['show',revision+':'+path.relative(workspace,args.path)],{encoding:'utf8'}),
      loader:args.path.endsWith('.tsx')?'tsx':'ts', resolveDir:path.dirname(args.path)
    }));
  }}]});
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1100,height:700}});
  const counts={git_diff:0,git_diff_page:0}, errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('horizonRead',async (method,params)=>{
    assert.ok(method in counts); counts[method]++;
    const {fileId,...native}=params;
    return read(method,fileId ? {...native,path:'a.txt'} : native);
  });
  await page.setContent('<main style="height:650px"></main>');
  await page.evaluate(s=>{window.snapshot=s},snapshot);
  await page.addStyleTag({content:await readFile('apps/desktop/src/features/git/git.css','utf8')});
  await page.addScriptTag({content:result.outputFiles[0].text});
  await page.locator('.git-diff-line').first().waitFor();
  await page.waitForFunction(()=>!document.querySelector('.git-diff-loading'));
  const first={...counts};
  if(revision===undefined || revision==='58ed9e8') {
    assert.deepEqual(first,{git_diff:1,git_diff_page:revision?32:0});
  }
  if (!revision) {
    await page.getByRole('button',{name:'下一处变更'}).click();
    await page.getByText(/^changedy+$/).first().waitFor();
    assert.ok(counts.git_diff_page>0 && counts.git_diff_page<32);
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({frontend:revision??'working tree',sidecarSHA256:createHash('sha256').update(await readFile(binary)).digest('hex'),
    scenario:'4 MiB ASCII, 65536 lines, one changed line in middle; real sidecar + Chromium review surface with test bridge',firstPage:first,...(!revision && {afterJumpToChange:counts})},null,2));
} finally { await browser?.close(); await rm(fixture,{recursive:true,force:true}); }
