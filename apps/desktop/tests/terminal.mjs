import assert from 'node:assert/strict';
import { join } from 'node:path';

// Use real xterm.js, including its input, ANSI parsing, selection and resize.
// Give each fake PTY a different process and session ID to catch routing bugs.
function installSessions() {
  const host = window.__TAURI_INTERNALS__;
  const invoke = host.invoke;
  const transform = host.transformCallback;
  const callbacks = new Map(), listeners = new Map(), sessions = [];
  window.testSessions = sessions;
  const global = {}, projects = {};
  let revision = 1;
  const profiles = () => [
    { id: 'powershell', name: 'Windows PowerShell' }, { id: 'cmd', name: '命令提示符' },
    { id: 'git-bash', name: 'Git Bash' }, { id: 'wsl:Team Linux', name: 'Team Linux (WSL)' },
    ...(global['terminal.profiles'] || []),
  ].map(({ id, name, cwd = '.' }) => ({ id, name, cwd, available: true }));
  const emit = (topic, payload) => {
    for (const { event, handler } of listeners.values()) {
      if (event === topic) callbacks.get(handler)?.({ payload });
    }
  };
  host.transformCallback = (fn, once) => {
    const id = transform(fn, once);
    callbacks.set(id, fn);
    return id;
  };
  window.exitTerminal = (index, code) => {
    const p = sessions[index];
    Object.assign(p, { state: 'exited', exitCode: code });
    emit('horizon:process:v1', p);
  };
  host.invoke = async (command, args) => {
    if (command === 'plugin:event|listen') listeners.set(args.handler, args);
    if (command === 'plugin:event|unlisten') listeners.delete(args.eventId);
    const { method, params, scope, requestId } = args?.call ?? {};
    if (!['settings_get', 'settings_patch', 'process_list', 'terminal_profiles', 'terminal_create', 'terminal_attach_view', 'terminal_stop'].includes(method))
      return invoke(command, args);
    window.calls.push({ method, params });
    let data;
    if (method === 'settings_patch') {
      if (params.expectedRevision !== revision) throw new Error('stale settings');
      const values = params.scope === 'global' ? global : (projects[params.projectId] ??= {});
      Object.assign(values, params.set);
      for (const key of params.unset) delete values[key];
      data = { revision: ++revision };
    }
    if (method === 'settings_get') {
      const overrides = projects[params.projectId] ?? {};
      const effective = { ...global, ...overrides };
      const sources = Object.fromEntries(Object.keys(effective).map(k => [k, k in overrides ? 'project' : 'global']));
      data = structuredClone({ revision, global, overrides, effective, sources });
    }
    if (method === 'process_list') data = { items: structuredClone(sessions) };
    if (method === 'terminal_profiles') data = { items: profiles().map(p => p.id), profiles: profiles() };
    if (method === 'terminal_create') {
      const id = sessions.length + 1;
      const shellRef = params.shellRef || projects[scope.projectId]?.['terminal.defaultProfile'] || global['terminal.defaultProfile'] || 'powershell';
      const profile = profiles().find(p => p.id === shellRef);
      const cwd = params.cwd || profile.cwd;
      const session = {
        terminalSessionId: 'session' + id, processInstanceId: 'process' + id, pid: 4100 + id,
        owner: { projectId: scope.projectId }, title: ['powershell','cmd'].includes(shellRef) ? shellRef + '.exe' : profile.name, state: 'running',
        cwd: 'D:\\projects\\sample-app' + (cwd === '.' ? '' : '\\' + cwd),
      };
      sessions.push(session);
      emit('horizon:process:v1', session);
      data = { terminalSessionId: session.terminalSessionId, shellRef, cwd };
    }
    if (method === 'terminal_attach_view') {
      const p = sessions.find(p => (p.terminalSessionId ?? p.processInstanceId) === params.terminalSessionId);
      data = { viewSubscriptionId: 'view-' + requestId };
      const text = p.owner.launchRunId ? p.title + ' running\nready' : p.title === 'cmd.exe' ? p.cwd + '>' :
        p.pid === 4103 ? 'PS ' + p.cwd + '> git status --short\r\n \x1b[31mM\x1b[0m src/App.tsx\r\nPS ' + p.cwd + '> ' :
        'PS ' + p.cwd + '> npm run dev\r\n\r\n\x1b[32m  VITE\x1b[0m   ready in 248 ms\r\n\r\n  ➜  Local:   \x1b[36mhttp://localhost:1420/\x1b[0m\r\n  ➜  中文输出已就绪\r\n';
      emit('horizon:terminal:v1', {
        ...data, terminalSessionId: params.terminalSessionId, byteOffset: '0',
        data: btoa(String.fromCharCode(...new TextEncoder().encode(text))),
      });
    }
    if (method === 'terminal_stop') {
      const index = sessions.findIndex(p => p.terminalSessionId === params.terminalSessionId);
      if (window.failStop) return { ok: false, error: { code: 'TIMEOUT', message: '测试停止失败' }, requestId };
      window.exitTerminal(index, 1);
      const taskId = 'stop-' + index;
      data = { taskId, requestId, state: 'queued', cancelMode: 'stop' };
      setTimeout(() => args.channel.onmessage({
        seq: 1, taskId, requestId, scope, payload: { type: 'terminal', state: 'succeeded', result: { exited: true } },
      }), 0);
    }
    return { ok: true, data, requestId };
  };
}

function installRuns() {
  const host = window.__TAURI_INTERNALS__;
  const invoke = host.invoke;
  const projectId = 'p0';
  const profiles = ['dev', 'legacy'].map(name => ({ projectId, name, profileId: name, revision: 1, steps: [] }));
  const runs = [];
  host.invoke = async (command, args) => {
    const { method, params, requestId, scope } = args?.call ?? {};
    if (!['launch_profile_list', 'launch_list', 'launch_prepare', 'launch_start', 'launch_stop', 'process_output_read'].includes(method))
      return invoke(command, args);
    window.calls.push({ method, params });
    const reply = data => ({ ok: true, data: structuredClone(data), requestId });
    if (method === 'launch_profile_list') return reply({ items: profiles });
    if (method === 'launch_list') return reply({ items: runs });
    if (method === 'launch_prepare') return reply({ planId: params.profileId, digest: 'digest', requiresApproval: true });
    if (method === 'process_output_read') return reply({ data: btoa('legacy output'), nextOffset: '13', bufferEnd: '13', eof: true });
    const taskId = 'task-' + requestId;
    let result;
    if (method === 'launch_start') {
      const id = params.planId;
      const step = { title: id, stepId: id, state: 'running', ready: true, processInstanceId: 'process-' + id,
        terminalSessionId: id === 'dev' ? 'pty-dev' : null };
      const run = { projectId, launchRunId: id, profileId: id, revision: 1, state: 'running', steps: [step] };
      runs.push(run);
      window.testSessions.push({ ...step, pid: 4123, owner: { projectId, launchRunId: id }, cwd: '.' });
      if (id === 'dev') {
        const setup = { stepId: 'setup', title: 'install', state: 'completed', processInstanceId: 'setup' };
        run.steps.unshift(setup);
        window.testSessions.unshift({ ...setup, state: 'exited', exitCode: 0, pid: 4110, owner: { projectId, launchRunId: id }, cwd: '.' });
        run.state = step.state = 'starting';
        step.ready = false;
        // The list may already contain a spawned service while launch_start
        // is still waiting for its readiness probe.
        window.dispatchEvent(new CustomEvent('horizon:launch-profiles-changed', { detail: { projectId } }));
        window.finishLaunch = () => {
          run.revision++;
          run.state = step.state = 'running';
          step.ready = true;
          args.channel.onmessage({ seq: 1, taskId, requestId, scope, payload: { type: 'terminal', state: 'succeeded', result: run } });
        };
        return reply({ taskId, requestId, state: 'queued', cancelMode: 'stop' });
      }
      result = run;
    } else {
      const run = runs.find(r => r.launchRunId === params.launchRunId);
      run.revision++;
      run.state = 'stopped';
      run.steps.at(-1).state = 'exited';
      window.testSessions.forEach((p, i) => {
        if (p.owner.launchRunId === run.launchRunId && p.state !== 'exited') window.exitTerminal(i, 0);
      });
      result = { failed: [] };
    }
    setTimeout(() => args.channel.onmessage({
      seq: 1, taskId, requestId, scope, payload: { type: 'terminal', state: 'succeeded', result },
    }), 0);
    return reply({ taskId, requestId, state: 'queued', cancelMode: 'stop' });
  };
  window.dispatchEvent(new CustomEvent('horizon:launch-profiles-changed', { detail: { projectId } }));
}

export async function verifyLaunchLogs(open) {
  for (const enabled of [true, false]) {
    const page = await open(true, false, enabled ? undefined : {
      'horizon.terminal': { enabledGlobal: false, effectiveEnabled: false, activationId: null, runState: 'stopped' },
    }, { launcher: true });
    try {
      const toolbar = page.locator('.process-launch-compact');
      const action = name => toolbar.getByRole('button', { name, exact: true });
      const panel = page.locator('.terminal-panel');
      const active = panel.locator('.terminal-pane[data-active=true]');
      const count = method => page.evaluate(m => window.calls.filter(c => c.method === m).length, method);
      await toolbar.waitFor();
      if (enabled) {
        await action('启动方案').click();
        await page.locator('.settings-modal .launcher-settings').waitFor();
        await page.locator('.settings-footer').getByText('完成', { exact: true }).click();
        await page.locator('.settings-modal').waitFor({ state: 'hidden' });
      }
      await page.evaluate(installSessions);
      await page.evaluate(installRuns);
      if (enabled) {
        await action('启动').click();
        assert.equal(await page.getByRole('dialog', { name: '审阅启动命令' }).count(), 0);
        await action('取消启动').waitFor();
        await toolbar.locator('select').selectOption('legacy');
        assert.equal(await action('取消启动').count(), 0);
        await toolbar.locator('select').selectOption('dev');
        await action('取消启动').waitFor();
        await action('日志').click();
        await active.getByText('dev running').waitFor();
        await panel.locator('.terminal-tab').filter({ hasText: 'install' }).waitFor();
        await page.evaluate(() => window.finishLaunch());
        await panel.getByLabel('隐藏终端面板').click();
        await action('日志').click();
        await active.locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' });
        assert.equal(await count('terminal_attach_view'), 1);
        assert.equal(await count('launch_start'), 1);
        assert.equal(await count('terminal_create'), 0);
      }
      await toolbar.locator('select').selectOption('legacy');
      await action('启动').click();
      await action('日志').click();
      if (!enabled) {
        await page.getByRole('dialog', { name: '运行日志' }).getByText('legacy output').waitFor();
        assert.equal(await count('terminal_attach_view'), 0);
        continue;
      }
      await active.getByText('legacy running').waitFor();
      await active.locator('[data-readonly=true]').waitFor();
      await panel.locator('.terminal-row[data-active=true]').hover();
      await panel.locator('.terminal-row[data-active=true]').getByLabel('关闭日志').click();
      await active.getByText('dev running').waitFor();
      assert.equal(await count('terminal_stop'), 0);
      assert.equal(await count('launch_stop'), 0);
      await action('日志').click();
      await active.getByText('legacy running').waitFor();
      await toolbar.locator('select').selectOption('dev');
      await action('日志').click();
      await active.getByText('dev running').waitFor();
      await action('停止').click();
      await action('查看上次运行日志').click();
      await active.getByText(/已退出/).waitFor();
      assert.equal(await count('launch_start'), 2);
      assert.equal(await count('launch_stop'), 1);
      assert.equal(await count('terminal_create'), 0);
    } finally {
      await page.close();
    }
  }
  console.log('Launch logs passed: PTY reuse, profile switch, read-only pipes, stop, history and terminal disabled.');
}

export async function verifyTerminal(open) {
  const page = await open(true, false);
  const panel = page.locator('.terminal-panel');
  const button = name => panel.getByRole('button', { name, exact: true });
  const menu = page.locator('.terminal-menu');
  const panes = page.locator('.terminal-pane:visible');
  const input = panel.locator('.terminal-pane[data-active=true] .xterm-helper-textarea:focus');
  const count = method => page.evaluate(method => window.calls.filter(c => c.method === method).length, method);
  const recent = method => page.evaluate(method => window.calls.filter(c => c.method === method).at(-1)?.params, method);
  const snap = async name => {
    if (process.env.HORIZON_TERMINAL_SCREENSHOTS) {
      await panel.screenshot({ path: join(process.env.HORIZON_TERMINAL_SCREENSHOTS, name + '.png') });
    }
  };
  try {
    await page.evaluate(installSessions);
    await page.keyboard.press('Control+Backquote');
    await panel.locator('.terminal-empty button').waitFor();
    assert.equal(await count('terminal_create'), 0);
    const beforeCreate = await count('process_list');
    await page.keyboard.press('Control+Shift+Backquote');
    await input.waitFor({ state: 'attached' });
    await panel.getByText(/中文输出已就绪/).first().waitFor();
    assert.equal(await count('terminal_create'), 1);
    assert.equal(await count('terminal_attach_view'), 1);
    assert.equal(await count('process_list') - beforeCreate, 1, 'creation and its event use one process snapshot');
    assert.equal(await panel.locator('.terminal-list').count(), 0);
    await snap('single');
    await page.keyboard.press('Control+f');
    await panel.getByLabel('查找终端输出').fill('中文');
    await panel.getByText('1/1', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await input.waitFor({ state: 'attached' });
    await page.keyboard.press('Control+c');
    await page.waitForFunction(() => window.calls.some(c => c.method === 'terminal_input' && c.params.data === '\x03'));
    await button('终端新建选项').click();
    await menu.waitFor();
    assert.equal(await menu.getByText('PowerShell 7').count(), 0);
    await button('终端新建选项').click();
    await menu.waitFor({ state: 'hidden' });
    await button('终端新建选项').click();
    await menu.getByLabel('新终端工作目录').fill('apps');
    await menu.getByText('命令提示符').click();
    await panel.locator('.terminal-list').waitFor();
    assert.deepEqual(await recent('terminal_create'), { shellRef: 'cmd', cwd: 'apps' });
    assert.equal(await panes.count(), 1);
    await input.waitFor({ state: 'attached' });
    await page.keyboard.press('Control+PageUp');
    await panel.locator('.terminal-row[data-active=true]').filter({ hasText: 'PowerShell' }).waitFor();
    assert.equal(await count('terminal_attach_view'), 2);
    await page.keyboard.press('Control+Shift+5');
    await panes.nth(1).waitFor();
    await input.waitFor({ state: 'attached' });
    await page.keyboard.type('a');
    assert.deepEqual(await recent('terminal_input'), { terminalSessionId: 'session3', data: 'a' });
    await page.keyboard.press('Alt+ArrowLeft');
    await page.keyboard.type('b');
    assert.deepEqual(await recent('terminal_input'), { terminalSessionId: 'session1', data: 'b' });
    const before = await panes.first().boundingBox();
    const divider = panel.getByRole('separator');
    await divider.press('ArrowRight');
    assert.ok((await panes.first().boundingBox()).width > before.width);
    await panel.locator('.terminal-tab').last().click();
    await panel.locator('.terminal-tab').first().click();
    assert.ok((await panes.first().boundingBox()).width > before.width, 'switching tabs keeps split sizes');
    await divider.dblclick();
    await button('最大化终端面板').click();
    assert.ok((await panel.boundingBox()).height > 500);
    await button('还原终端面板').click();
    assert.equal((await panes.first().boundingBox()).height, before.height);
    await panel.locator('.terminal-tab').nth(1).press('F2');
    await menu.getByLabel('终端名称').fill('开发服务');
    await page.keyboard.press('Enter');
    await panel.getByText('开发服务').waitFor();
    await button('隐藏终端面板').click();
    await page.keyboard.press('Control+Backquote');
    await input.waitFor({ state: 'attached' });
    assert.equal(await count('terminal_stop'), 0);
    assert.equal(await count('terminal_attach_view'), 3);
    await page.evaluate(() => window.exitTerminal(0, 1));
    await panel.getByText(/退出码 1 · 只读/).waitFor();
    const writes = await count('terminal_input');
    await page.keyboard.type('no');
    assert.equal(await count('terminal_input'), writes);
    await page.evaluate(() => {
      window.wallpaper = { region: 'editor' };
      window.skin = 'graphite';
      window.dispatchEvent(new Event('horizon:appearance-changed'));
    });
    await page.waitForFunction(() => document.documentElement.style.colorScheme === 'dark');
    await page.mouse.move(0, 0);
    await page.waitForFunction(() => {
      const root = document.querySelector('.process-xterm[data-readonly=true]');
      const cursor = root.querySelector('.xterm-cursor');
      return (!cursor || getComputedStyle(cursor).backgroundColor === 'rgba(0, 0, 0, 0)') &&
        getComputedStyle(root.querySelector('.xterm-viewport')).backgroundColor === getComputedStyle(root).backgroundColor;
    });
    await snap('split');
    await page.locator('.terminal-tab').nth(1).click();
    await page.mouse.move(0, 0);
    await input.waitFor({ state: 'attached' });
    await snap('split-active');
    await page.setViewportSize({ width: 480, height: 640 });
    await button('终端会话').click();
    await menu.getByText('命令提示符').click();
    await input.waitFor({ state: 'attached' });
    await snap('narrow');
    await page.evaluate(() => { window.failStop = true; });
    await button('结束终端').click();
    await panel.getByText('测试停止失败').waitFor();
    await button('关闭错误提示').click();
    await page.evaluate(() => { window.failStop = false; });
    await button('结束终端').click();
    // The failed attempt already issued terminal_stop. Wait for the retry's
    // confirmed exit and refreshed list before checking the remaining tabs.
    await panel.locator('.terminal-tab').filter({ hasText: '命令提示符' }).waitFor({ state: 'detached' });
    assert.deepEqual(await recent('terminal_stop'), { terminalSessionId: 'session2' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await panel.locator('.terminal-list').waitFor();
    assert.equal(await panel.locator('.terminal-tab').count(), 2);
    const first = panel.locator('.terminal-row').first();
    await first.hover();
    await first.getByRole('button', { name: '关闭会话' }).click();
    await panel.locator('.terminal-list').waitFor({ state: 'hidden' });
    assert.equal(await count('terminal_stop'), 2);
    await input.waitFor({ state: 'attached' });
    await page.keyboard.press('F6');
    await page.locator('.cm-content:focus').waitFor();
    await button('更多终端操作').click();
    await menu.getByText('返回编辑器').click();
    await page.locator('.cm-content:focus').waitFor();
    await page.keyboard.press('Control+Backquote');
    await panel.waitFor({ state: 'hidden' });
    await page.keyboard.press('Control+Shift+Backquote');
    await panel.locator('.terminal-list').waitFor();
    assert.equal(await count('terminal_create'), 4);
    await input.waitFor({ state: 'attached' });
    await page.keyboard.press('Control+Shift+5');
    await panes.nth(1).waitFor();
    await panel.locator('.terminal-tab').last().click({ button: 'right' });
    await menu.getByText('移出分屏').click();
    await panes.nth(1).waitFor({ state: 'hidden' });
    assert.equal(await count('terminal_stop'), 2);
    const options = () => button('终端新建选项').click();
    await options();
    await menu.getByText('选择默认终端…').click();
    await menu.getByText('Git Bash').click();
    await page.waitForFunction(() => window.calls.some(c => c.method === 'settings_patch'));
    assert.equal((await recent('settings_patch')).scope, 'global');
    await button('新建终端').click();
    await panel.locator('.terminal-row[data-active=true]').filter({ hasText: 'Git Bash' }).waitFor();
    await options();
    await menu.getByText('选择默认终端…').click();
    await menu.getByText('当前项目').click();
    await menu.getByText('Team Linux (WSL)').click();
    assert.equal((await recent('settings_patch')).projectId, 'p0');
    await page.keyboard.press('Control+Shift+Backquote');
    await panel.locator('.terminal-row[data-active=true]').filter({ hasText: 'Team Linux (WSL)' }).waitFor();
    await options();
    if (process.env.HORIZON_TERMINAL_SCREENSHOTS)
      await menu.screenshot({ path: join(process.env.HORIZON_TERMINAL_SCREENSHOTS, 'profiles.png') });
    await menu.getByText('配置终端设置…').click();
    const settings = page.locator('.settings-modal');
    const config = settings.locator('.terminal-settings');
    await config.getByText('添加配置').click();
    await config.getByLabel('终端名称').fill('Portable Shell');
    await config.getByLabel('可执行文件').fill('E:\\Developer Tools\\shell.exe');
    await config.getByLabel('初始目录').fill('tools');
    await config.getByLabel('启动参数').fill('--login\nargument with spaces');
    await config.getByLabel('环境变量').fill('MODE=dev=local');
    await config.getByText('保存终端配置').click();
    await config.locator('.terminal-config-item').waitFor();
    const profile = (await recent('settings_patch')).set['terminal.profiles'][0];
    assert.deepEqual(profile.args, ['--login', 'argument with spaces']);
    assert.deepEqual(profile.env, { MODE: 'dev=local' });
    await config.getByLabel('终端字号').selectOption('16');
    await config.getByLabel('光标样式').selectOption('bar');
    await config.getByLabel('历史滚动行数').fill('5000');
    await config.getByLabel('历史滚动行数').press('Enter');
    await page.waitForFunction(() => window.calls.some(c => c.method === 'settings_patch' && c.params.set['terminal.scrollback'] === 5000));
    await settings.getByLabel('设置对象').selectOption('p0');
    await config.getByText('使用全局设置', { exact: true }).click();
    await page.waitForFunction(() => window.calls.some(c => c.method === 'settings_patch' && c.params.unset.includes('terminal.defaultProfile')));
    await config.getByLabel('默认终端').selectOption(profile.id);
    await config.getByText('使用全局设置', { exact: true }).waitFor();
    if (process.env.HORIZON_TERMINAL_SCREENSHOTS)
      await settings.screenshot({ path: join(process.env.HORIZON_TERMINAL_SCREENSHOTS, 'terminal-settings.png') });
    await settings.locator('.settings-footer').getByText('完成', { exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    await button('新建终端').click();
    await panel.locator('.terminal-row[data-active=true]').filter({ hasText: 'Portable Shell' }).waitFor();
    await panel.locator('.terminal-project').filter({ hasText: 'tools' }).waitFor();
    await input.waitFor({ state: 'attached' });
    await panel.locator('.terminal-pane[data-active=true] .xterm-cursor-bar').waitFor();
    assert.equal(await panel.locator('.terminal-pane[data-active=true] .xterm-rows').evaluate(el => getComputedStyle(el).fontSize), '16px');
    await options();
    await menu.getByText('配置终端设置…').click();
    await config.getByLabel('编辑 Portable Shell').click();
    await config.getByLabel('终端名称').fill('Renamed');
    await config.getByText('保存终端配置').click();
    await config.getByLabel('删除 Renamed').click();
    await config.getByText('确认删除').click();
    await config.locator('.terminal-config-item').waitFor({ state: 'hidden' });
    assert.deepEqual((await recent('settings_patch')).set['terminal.profiles'], []);
    console.log('Terminal passed: real xterm, focus, input, search, sessions, splits, resizing, exit and hide.');
  } catch (error) {
    console.error(await panel.innerText({ timeout: 500 }).catch(() => 'Panel hidden'));
    console.error(await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 300)));
    throw error;
  } finally {
    await page.close();
  }
}
