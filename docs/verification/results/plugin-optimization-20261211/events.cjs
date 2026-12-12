// Run from the Horizon repo root.
const { build } = require('esbuild');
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
  const retained = process.argv.includes('--retained');
  const listeners = new Set();
  const calls = [];
  globalThis.fixture = {
    async onEvent(topic, listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async call(method, params) {
      if (method !== 'extension_list') throw new Error(method);
      calls.push(params.projectId ?? '@app');
      if (!retained || !params.projectId) return { items: [] };
      return { items: [{
        id: 'horizon.editor', installState: 'installed', effectiveEnabled: true, runState: 'active',
        activationId: params.projectId + '-lease', effectivePaused: false,
      }] };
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
    if (retained) console.log('retained instances:', pluginRuntime.getDiagnostics().pluginInstances);
    await measure('current project only');
    const closeGlobal = await initializePlugins();
    try { await measure('plugin center on global, app on current'); } finally { closeGlobal(); }
  } finally {
    dispose();
    await pluginRuntime.dispose();
    delete globalThis.fixture;
  }
}

extensionEvents().catch(error => { console.error(error); process.exitCode = 1; });
