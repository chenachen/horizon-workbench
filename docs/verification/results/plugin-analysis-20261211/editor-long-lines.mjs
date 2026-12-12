import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// From the repository root, run node <this file> [output.json].
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const require = createRequire(new URL('../../../../apps/desktop/package.json', import.meta.url));
const wasm = await readFile(require.resolve('vscode-oniguruma/release/onig.wasm'));
const bundle = await build({
  stdin: { resolveDir: root, contents: `
    import { EditorView } from '@codemirror/view';
    import { EditorState } from '@codemirror/state';
    import { javascript } from '@codemirror/lang-javascript';
    import { createTextmateLanguage, disposeTextmateLanguage, textmateHighlightReady } from './apps/desktop/src/features/editor/textmate.ts';
    import grammar from './packages/plugins/builtins/horizon.language.javascript/syntaxes/javascript.tmLanguage.json';
    import manifest from './packages/plugins/builtins/horizon.theme.mist/manifest.json';

    const theme = manifest.contributes.themes[0];
    const input = {
      scopeName: grammar.scopeName, foreground: theme.light.text, background: theme.light.background,
      tokenColors: theme.tokenColors.light, loadGrammar: async scope => scope === grammar.scopeName ? grammar : null,
      getInjections: () => [], onError(error) { throw error; }
    };
    window.measure = async (chars, withColors, useFrames = true) => {
      const pattern = 'sum+=items[i].value;';
      const initial = pattern.repeat(chars / pattern.length);
      if (initial.length !== chars) throw Error('unexpected fixture length');
      const colors = withColors ? await createTextmateLanguage(input) : null;
      const view = new EditorView({
        state: EditorState.create({doc: initial, extensions: [javascript(), colors ?? []]}),
        parent: document.querySelector('main')
      });
      try {
        const times = [];
        for (let n = 0; n < 11; n++) {
          await new Promise(resolve => {
            if (useFrames) { requestAnimationFrame(resolve); return; }
            const channel = new MessageChannel();
            channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
            channel.port2.postMessage(null);
          });
          const start = performance.now();
          view.dispatch({changes: {from: 0, to: 1, insert: n % 2 === 0 ? 'v' : 's'}});
          const duration = performance.now() - start;
          if (!textmateHighlightReady(view) || view.state.doc.length !== chars) throw Error('editor incomplete');
          if (n >= 2) times.push(duration);
        }
        return times;
      } finally {
        view.destroy();
        if (colors) disposeTextmateLanguage(colors);
      }
    };
  `}, bundle: true, write: false, minify: true, platform: 'browser', format: 'esm', target: 'es2022',
  plugins: [{name: 'local-wasm', setup(build) {
    build.onResolve({filter: /onig\.wasm\?url$/}, () => ({path: 'url', namespace: 'fixture-wasm'}));
    build.onLoad({filter: /.*/, namespace: 'fixture-wasm'}, () => ({contents: 'export default "/onig.wasm"'}));
  }}]
});
const resources = new Map([
  ['/', ['text/html', '<!doctype html><meta charset="utf-8"><main></main><script type="module" src="/bench.js"></script>']],
  ['/bench.js', ['text/javascript', bundle.outputFiles[0].contents]],
  ['/onig.wasm', ['application/wasm', wasm]]
]);
const server = createServer((req, res) => {
  const hit = resources.get(req.url);
  if (!hit) { res.writeHead(404).end(); return; }
  res.writeHead(200, {'Content-Type': hit[0]}).end(hit[1]);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  let browserVersion, samples;
  if (process.argv.includes('--webkit')) {
    const swift = fileURLToPath(new URL('./editor-webkit.swift', import.meta.url));
    const {stdout} = await promisify(execFile)('swift', [swift,url], {timeout: 90000});
    ({browser: browserVersion, samples} = JSON.parse(stdout));
  } else {
    browser = await chromium.launch({headless: true});
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.goto(url);
    samples = [];
    for (const [chars, modes] of [[1000,[false,true]],[10000,[true,false]],[50000,[false,true]]]) {
      for (const colors of modes) {
        const ms = await page.evaluate(([n,on]) => window.measure(n,on), [chars,colors]);
        samples.push({ chars, textmate: colors, ms, medianMs: [...ms].sort((a,b) => a-b)[4] });
      }
    }
    assert.deepEqual(errors, []);
    browserVersion = browser.version();
  }
  const evidence = {browser: browserVersion, node: process.version, platform: process.platform, osRelease: os.release(), arch: process.arch,
    component: process.argv.includes('--webkit') ? 'macOS WKWebView, nonpersistent storage, offscreen; message task between samples' : 'Playwright Chromium headless, rAF between samples',
    fixture: 'One line of sum+=items[i].value; repeated. Synchronous one-character replacement at offset 0; 2 warmups then 9 samples. CodeMirror JS structure enabled in both cases.', samples};
  const json = JSON.stringify(evidence,null,2) + '\n';
  const output = process.argv.slice(2).find(arg => arg !== '--webkit');
  if (output) await writeFile(output, json);
  console.log(json);
} finally { await browser?.close(); server.close(); }
