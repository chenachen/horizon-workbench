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

// Derived from the December 11 synchronous baseline. Wait for completed colors
// outside the measured transaction, and verify long-line correctness in both engines.
// node packages/editor/tests/long-line-highlighting.mjs [--webkit] [output.json]
const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(new URL('../../../apps/desktop/package.json', import.meta.url));
const wasm = await readFile(require.resolve('vscode-oniguruma/release/onig.wasm'));
const bundler = { bundle: true, write: false, minify: true, platform: 'browser', format: 'esm', target: 'es2022',
  plugins: [{name: 'local-wasm', setup(build) {
    build.onResolve({filter: /onig\.wasm\?url$/}, () => ({path: 'url', namespace: 'fixture-wasm'}));
    build.onLoad({filter: /.*/, namespace: 'fixture-wasm'}, () => ({contents: 'export default "/onig.wasm"'}));
  }}]
};
const worker = await build({ ...bundler, entryPoints: [root + '/apps/desktop/src/features/editor/textmate.worker.ts'] });
const bundle = await build({ ...bundler,
  stdin: { resolveDir: root, contents: String.raw`
    import { EditorView } from '@codemirror/view';
    import { EditorState } from '@codemirror/state';
    import { history, undo } from '@codemirror/commands';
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
    const OriginalWorker = Worker;
    let created = 0, live = 0, verified = false;
    window.Worker = class extends OriginalWorker {
      constructor(...args) { super(...args); created++; live++; }
      terminate() { super.terminate(); live--; }
    };
    const eq = (a,b,step) => { if (a !== b) throw Error(step + ': ' + JSON.stringify([a,b])); };
    async function ready(view) {
      const until = performance.now() + 10000;
      while (!textmateHighlightReady(view)) {
        if (performance.now() > until) throw Error('timed out waiting for colors');
        await new Promise(r => setTimeout(r, 4));
      }
    }
    function markAt(view, pos) {
      let found;
      for (const source of view.state.facet(EditorView.decorations)) {
        const ranges = typeof source === 'function' ? source(view) : source;
        ranges.between(pos, pos + 1, (a,b,mark) => { if (a <= pos && b > pos && mark.spec.class?.includes('cm-tm-fg-')) found = mark.spec.class; });
      }
      if (!found) throw Error('missing token at ' + pos);
      return found;
    }
    async function verify() {
      const colors = await createTextmateLanguage(input);
      const state = doc => EditorState.create({ doc, extensions: [history(), colors] });
      const view = new EditorView({ state: state('const v = 1;'), parent: document.querySelector('main') });
      try {
        await ready(view);
        const keyword = markAt(view, 0);
        eq(created,0,'no worker for short files');
        const long = 'sum+=items[i].value;'.repeat(2500);
        const text = '/*start\n' + long + '*/\nconst end = 7;';
        view.setState(state(text));
        await ready(view);
        const after = () => markAt(view,view.state.doc.line(3).from);
        eq(after(),keyword,'long line closed preceding block comment');
        const comment = markAt(view,0);
        if (comment === keyword) throw Error('fixture comment equals keyword');
        const ending = view.state.doc.line(2).to;
        view.dispatch({changes:{from:ending-2,to:ending}});
        // Keep the first parse in flight while a second edit replaces the text.
        view.dispatch({changes:{from:ending-2,insert:'*/'}});
        view.dispatch({changes:{from:ending-2,to:ending,insert:'//'}});
        await ready(view);
        eq(after(),comment,'latest edit preserves open comment into next line');
        if (!undo(view)) throw Error('missing undo history');
        await ready(view);
        eq(after(),keyword,'undo restores outgoing long-line state');
        view.dispatch({changes:{from:0,to:2,insert:'  '}});
        const other = state('const other = 9;');
        view.setState(other);
        await ready(view);
        eq(created > 0,true,'long file launched worker');
        eq(live,0,'tab switch releases pending worker');
        eq(markAt(view,0),keyword,'second tab keeps its colors');
        view.setState(state(text));
        view.dispatch({changes:{from:0,insert:' '}});
        disposeTextmateLanguage(colors);
        eq(live,0,'releasing grammar terminates worker');
      } finally {
        view.destroy();
        disposeTextmateLanguage(colors);
      }
      eq(live,0,'no worker after release');
    }
    window.runMeasure = async (chars, withColors, useFrames = true) => {
      if (!verified) { await verify(); verified = true; }
      const pattern = 'sum+=items[i].value;';
      const initial = pattern.repeat(chars / pattern.length);
      if (initial.length !== chars) throw Error('unexpected fixture length');
      const colors = withColors ? await createTextmateLanguage(input) : null;
      const view = new EditorView({
        state: EditorState.create({doc: initial, extensions: [javascript(), colors ?? []]}),
        parent: document.querySelector('main')
      });
      try {
        await ready(view);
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
          await ready(view);
          if (view.state.doc.length !== chars) throw Error('editor incomplete');
          if (n >= 2) times.push(duration);
        }
        return times;
      } finally {
        view.destroy();
        if (colors) disposeTextmateLanguage(colors);
      }
    };
  `},
});
const resources = new Map([
  ['/', ['text/html', '<!doctype html><meta charset="utf-8"><main></main><script src="/start.js"></script>']],
  // WKNavigationDelegate can finish before deferred module evaluation. Install the
  // callable entry synchronously, then await the actual module before measuring.
  ['/start.js', ['text/javascript', 'window.measure = async (...args) => { await import("/bench.js"); return window.runMeasure(...args); };']],
  ['/textmate.worker.ts', ['text/javascript', worker.outputFiles[0].contents]],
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
    const swift = fileURLToPath(new URL('../../../docs/verification/results/plugin-analysis-20261211/editor-webkit.swift', import.meta.url));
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
    checks: ['Short file starts no worker', 'Cross-line comment state', 'Rapid edits supersede pending colors', 'Undo', 'Switching tabs and disposing grammar terminate work'],
    fixture: 'One line of sum+=items[i].value; repeated. Synchronous one-character replacement at offset 0; 2 warmups then 9 samples. CodeMirror JS structure enabled in both cases. Completed colors awaited outside dispatch timing.', samples};
  const json = JSON.stringify(evidence,null,2) + '\n';
  const output = process.argv.slice(2).find(arg => arg !== '--webkit');
  if (output) await writeFile(output, json);
  console.log(json);
} finally { await browser?.close(); server.close(); }
