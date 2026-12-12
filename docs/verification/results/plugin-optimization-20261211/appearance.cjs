// Run from the repo root. Uses installed Playwright Chromium, React and the real
// AppearanceProvider/plugin service. Only the Tauri bridge is replaced.
const { build } = require('esbuild');
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import React from 'react';
        import {createRoot} from 'react-dom/client';
        import {AppearanceProvider,useAppearance} from './apps/desktop/src/features/settings/AppearanceProvider';
        import {builtinPackages} from './packages/plugins/src/builtins';
        const g=globalThis;
        g.calls=[];g.listeners=new Map();g.manifests=builtinPackages;
        const oldTheme=g.manifests.find(m=>m.id==='horizon.theme.paper');
        g.addTheme=()=>{
          g.manifests=[...g.manifests,{...oldTheme,id:'local.custom',contributes:{themes:[
            {...oldTheme.contributes.themes[0],id:'local.custom.theme'}
          ]}}];
          g.theme='local.custom.theme';
        };
        g.call=async(method,params)=>{
          g.calls.push([method,params]);
          if(method==='settings_get') return {effective:{}};
          if(method==='extension_list') return {items:g.manifests.map(manifest=>({
            id:manifest.id,installState:'installed',runState:'stopped',manifest
          }))};
          if(method==='appearance_get') return {
            revision:1,effective:{mode:'light',themeId:g.theme||'horizon.theme.mist',
              layoutId:'horizon.layout.mist',geometryByLayout:{},colorsByTheme:{},
              background:{assetId:null,opacity:0,overlay:1,position:{x:0.5,y:0.5},fit:'cover'}},
            effectiveGeometry:{sidebarWidth:params.windowGeometry.width/4},sources:[]
          };
          throw Error(method);
        };
        g.listen=async(topic,callback)=>{
          if(g.listeners.has(topic)) throw Error('duplicate '+topic);
          g.listeners.set(topic,callback);
          return ()=>g.listeners.delete(topic);
        };
        function Probe(){return React.createElement('span',{},String(useAppearance().themes.length))}
        g.root=createRoot(document.body);
        g.root.render(React.createElement(AppearanceProvider,{onError:e=>{g.error=e.message}},React.createElement(Probe)));
      `,
    },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [{ name: 'bridge', setup(b) {
      b.onResolve({ filter: /\/bridge$/ }, () => ({ path: 'bridge', namespace: 'fake' }));
      b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({
        contents: 'export const call=(...args)=>globalThis.call(...args),onEvent=(...args)=>globalThis.listen(...args),nativeAvailable=()=>true,start=()=>{},errorMessage=String;',
      }));
    } }],
  });
  const browser = await chromium.launch({ executablePath: chromium.executablePath() });
  try {
    const page = await browser.newPage();
    page.on('pageerror', console.error);
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'mist');
    const calls = () => page.evaluate(() => window.calls.splice(0).map(x => x[0]));
    const initial = await calls();
    console.log({ initial });
    assert.equal(initial.filter(x => x === 'extension_list').length, 1);
    await page.evaluate(() => {
      window.listeners.get('horizon.extension.v1')({ projectId: 'A', extensionId: 'horizon.layout.mist' });
      window.listeners.get('horizon.extension.v1')({ extensionId: 'horizon.git' });
    });
    await page.waitForTimeout(20);
    assert.deepEqual(await calls(), []);
    await page.setViewportSize({ width: 1000, height: 500 });
    await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--sidebar-width') === '250px');
    assert.deepEqual(await calls(), ['appearance_get']);
    await page.evaluate(() => { window.listeners.get('appearance.changed')({}); });
    await page.waitForFunction(() => window.calls.length === 1);
    assert.deepEqual(await calls(), ['appearance_get']);
    await page.evaluate(() => {
      window.addTheme();
      window.listeners.get('horizon.extension.v1')({ extensionId: 'local.custom', catalogChanged: true });
    });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'local.custom.theme' && document.querySelector('span').textContent === '9');
    assert.deepEqual((await calls()).sort(), ['appearance_get', 'extension_list']);
    await page.evaluate(() => {
      window.theme = 'horizon.theme.mist';
      window.manifests = window.manifests.filter(x => x.id !== 'local.custom');
      window.listeners.get('horizon.extension.v1')({ extensionId: 'local.custom', catalogChanged: true });
    });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'mist' && document.querySelector('span').textContent === '8');
    assert.deepEqual((await calls()).sort(), ['appearance_get', 'extension_list']);
    await page.evaluate(() => window.root.unmount());
    await page.waitForFunction(() => window.listeners.size === 0);
    console.log('passed mount, no work on project/local-unrelated change, geometry-only refresh, appearance preference refresh, global install and fallback, listener teardown');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
