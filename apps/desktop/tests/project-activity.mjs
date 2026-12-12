import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const { outputFiles } = await build({
  stdin: { resolveDir: root, contents: `
    import React, { useSyncExternalStore } from 'react';
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import { useProjectActivity } from './apps/desktop/src/useProjectActivity';
    const h = window.harness = {
      queries: 0, navRenders: 0, detailRenders: 0, items: [], error: null,
      topics: new Map(), callbacks: new Map(), sequence: 0,
      query() {
        this.queries++;
        if (this.hold) return new Promise(resolve => { this.late = resolve; });
        if (this.error) return Promise.reject(new Error(this.error));
        return {items: this.items};
      },
      listen(topic, callback) { this.topics.set(topic, callback); return () => this.topics.delete(topic); },
    };
    function Details({source}) {
      const snapshot = useSyncExternalStore(source.subscribe, source.getSnapshot);
      h.detailRenders++;
      h.details = snapshot;
      return React.createElement('output', null, snapshot.error);
    }
    function Shell({hasProjects, details}) {
      const {resources,source} = useProjectActivity(hasProjects);
      h.navRenders++;
      h.resources = resources;
      return details ? React.createElement(Details, {source}) : null;
    }
    const root = createRoot(document.getElementById('root'));
    h.mount = (hasProjects,details) => flushSync(() => root.render(React.createElement(Shell,{hasProjects,details})));
    h.unmount = () => flushSync(() => root.unmount());
    window.setInterval = (cb,delay) => {
      if (delay !== 3000) throw new Error('unexpected timer ' + delay);
      const id = ++h.sequence; h.callbacks.set(id,cb); return id;
    };
    window.clearInterval = id => h.callbacks.delete(id);
    h.tick = () => { for (const cb of h.callbacks.values()) cb(); };
    h.settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  `}, bundle:true, write:false, platform:'browser', define:{'process.env.NODE_ENV':'"production"'},
  plugins:[{name:'native-fixture', setup(build) {
    build.onResolve({filter:/^\.\/bridge$/}, () => ({path:'bridge',namespace:'fixture'}));
    build.onResolve({filter:/^\.\/features\/plugins\/service$/}, () => ({path:'plugins',namespace:'fixture'}));
    build.onLoad({filter:/.*/,namespace:'fixture'}, args => ({contents: args.path === 'plugins'
      ? "export const subscribePluginChanges = cb => window.harness.listen('extensions', cb)"
      : "export const nativeAvailable = () => true, call = async method => { if (method !== 'resource_list') throw Error(method); return window.harness.query(); }, onEvent = async (topic, cb) => window.harness.listen(topic, cb), errorMessage = e => e.message"
    }));
  }}]
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({content:outputFiles[0].text});
  const inspect = () => page.evaluate(() => {
    const h = window.harness;
    return {q:h.queries,nav:h.navRenders,detail:h.detailRenders,topics:h.topics.size,timers:h.callbacks.size,resources:h.resources,details:h.details};
  });
  await page.evaluate(async () => { harness.mount(false,false); harness.tick(); await harness.settle(); });
  const empty = await inspect();
  assert.deepEqual([empty.q,empty.topics,empty.timers], [0,0,0]);
  await page.evaluate(async () => { harness.mount(true,false); await harness.settle(); });
  const initial = await inspect();
  await page.evaluate(async () => { for (let i=0;i<20;i++) { harness.tick(); await harness.settle(); } });
  const idle = await inspect();
  assert.equal(idle.q-initial.q,20); assert.equal(idle.nav-initial.nav,0);
  assert.equal(idle.timers,1); assert.equal(idle.topics,3);
  await page.evaluate(async () => { harness.mount(true,true); await harness.settle(); });
  const beforeHide = await inspect();
  await page.evaluate(async () => {
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    document.dispatchEvent(new Event('visibilitychange')); harness.tick(); await harness.settle();
  });
  const hidden = await inspect(); assert.equal(hidden.timers,0); assert.equal(hidden.q,beforeHide.q);
  await page.evaluate(async () => {
    delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); await harness.settle();
  });
  const opened = await inspect(); assert.equal(opened.timers,1); assert.equal(opened.q,hidden.q+1);
  await page.evaluate(async () => { harness.tick(); await harness.settle(); });
  const ticked = await inspect();
  assert.equal(ticked.nav,opened.nav); assert.ok(ticked.details.updatedAt > opened.details.updatedAt);
  await page.evaluate(async () => {
    harness.items=[{resourceId:'terminal',owner:{projectId:'p'},ownerExtensionId:'horizon.terminal',kind:'terminal',state:'running',pid:7}];
    harness.topics.get('horizon.process.v1')(); await harness.settle();
  });
  const active = await inspect(); assert.equal(active.resources[0].projectId,'p'); assert.equal(active.details.resources[0].pid,7);
  await page.evaluate(async () => { harness.error='read failed'; harness.tick(); await harness.settle(); });
  const failed=await inspect(); assert.equal(failed.nav,active.nav); assert.equal(failed.details.error,'read failed'); assert.equal(failed.details.updatedAt,active.details.updatedAt);
  await page.evaluate(async () => { harness.error=null; harness.tick(); await harness.settle(); });
  const recovered=await inspect(); assert.equal(recovered.nav,active.nav); assert.equal(recovered.details.error,''); assert.ok(recovered.details.updatedAt > active.details.updatedAt);
  await page.evaluate(async () => {
    harness.hold=true; harness.tick(); harness.mount(false,true);
    harness.late({items:harness.items}); await harness.settle();
  });
  const cleared=await inspect(); assert.deepEqual(cleared.resources,[]); assert.equal(cleared.details.updatedAt,null); assert.equal(cleared.timers,0); assert.equal(cleared.topics,0);
  await page.evaluate(() => harness.unmount());
  assert.deepEqual(errors,[]);
  console.log('Project activity passed: no projects 0 queries/0 timers; 20 unchanged polls, 0 shell renders; hidden window 0 timers; settings timestamp, resource event, read failure, recovery and teardown verified.');
} finally { await browser.close(); }
