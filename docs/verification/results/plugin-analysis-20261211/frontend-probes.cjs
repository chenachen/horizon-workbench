// Run from the Horizon repo root.
const { build } = require('esbuild');
const { chromium } = require('playwright');
const { Module } = require('node:module');
const path = require('node:path');

function bridgeStub(importPath, source) {
  return {
    name: 'test-bridge',
    setup(builder) {
      builder.onResolve({ filter: importPath }, () => ({ path: 'bridge', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: source }));
    },
  };
}

async function extensionEvents() {
  const { outputFiles } = await build({
    stdin: { contents: "export {initializePlugins,pluginRuntime} from './apps/desktop/src/features/plugins/service';", resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    plugins: [bridgeStub(/^\.\.\/\.\.\/bridge$/, `
      export const call=(...args)=>globalThis.fixture.call(...args), onEvent=(...args)=>globalThis.fixture.onEvent(...args);
      export const nativeAvailable=()=>true, start=()=>{};
    `)],
  });
  const file = new Module();
  file.filename = path.resolve('frontend-probe-in-memory.cjs');
  file.paths = module.paths;
  file._compile(outputFiles[0].text, file.filename);
  const { initializePlugins, pluginRuntime } = file.exports;
  const listeners = new Set();
  const calls = [];
  globalThis.fixture = {
    async onEvent(topic, listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async call(method, params) {
      if (method !== 'extension_list') throw new Error(method);
      calls.push(params.projectId ?? '@app');
      return { items: [] };
    },
  };
  const nextTurn = () => new Promise(resolve => setImmediate(resolve));
  let dispose = await initializePlugins();
  for (let n = 1; n <= 10; n++) {
    dispose();
    await nextTurn();
    dispose = await initializePlugins('project' + n);
  }
  let publications = 0;
  pluginRuntime.subscribe(() => publications++);
  async function measure(label) {
    calls.length = 0;
    publications = 0;
    for (const notify of listeners) notify({ projectId: 'project10', extensionId: 'horizon.git' });
    for (let i = 0; i < 5; i++) await nextTurn();
    const perScope = Object.fromEntries([...new Set(calls)].map(id => [id, calls.filter(value => value === id).length]));
    console.log(label, JSON.stringify({ listeners: listeners.size, listRequests: calls.length, perScope, publications }));
  }
  try {
    await measure('current project only');
    const closeGlobal = await initializePlugins();
    try { await measure('plugin center on global, app on current'); } finally { closeGlobal(); }
  } finally {
    dispose();
    await pluginRuntime.dispose();
    delete globalThis.fixture;
  }
}

async function idleResources() {
  const { outputFiles } = await build({
    stdin: { contents: `
      import React,{Profiler} from 'react';
      import {createRoot} from 'react-dom/client';
      import {useProjectActivity} from './apps/desktop/src/useProjectActivity';
      function Probe(){return React.createElement('span', null, useProjectActivity().resources.length)}
      globalThis.calls=0;
      globalThis.commits=0;
      createRoot(document.body).render(React.createElement(Profiler,{
        id:'probe',onRender:()=>globalThis.commits++
      },React.createElement(Probe)));
    `, resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'browser',
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [bridgeStub(/^\.\/bridge$/, `
      export const call=async()=>{globalThis.calls++;return {items:[]}},onEvent=async()=>()=>{},nativeAvailable=()=>true,errorMessage=String;
    `)],
  });
  const browser = await chromium.launch({ executablePath: chromium.executablePath() });
  try {
    const page = await browser.newPage();
    await page.evaluate(() => {
      const original = window.setInterval;
      window.setInterval = (callback, delay, ...args) => {
        if (delay === 3000) { window.tick = callback; return 42; }
        return original.call(window, callback, delay, ...args);
      };
    });
    await page.addScriptTag({ content: outputFiles[0].text });
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForFunction(() => typeof window.tick === 'function');
    await settle();
    const before = await page.evaluate(() => ({ calls, commits }));
    for (let i = 0; i < 20; i++) {
      await page.evaluate(() => tick());
      await settle();
    }
    const after = await page.evaluate(() => ({ calls, commits }));
    console.log(JSON.stringify({ scenario: '20 prescribed timer ticks, constant empty resources, production hook plus React Profiler, synthetic bridge', before, after }));
  } finally {
    await browser.close();
  }
}

(async () => { await extensionEvents(); await idleResources(); })().catch(error => { console.error(error); process.exitCode = 1; });
