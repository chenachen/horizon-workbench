import assert from 'node:assert/strict';
import { join } from 'node:path';

function installLauncher() {
  const host = window.__TAURI_INTERNALS__;
  const invoke = host.invoke;
  const profiles = {};
  let failedRun;
  host.invoke = async (command, args) => {
    const { method, requestId, params, scope } = args?.call ?? {};
    if (!['launch_profile_list', 'launch_profile_save', 'launch_detect', 'launch_list', 'launch_prepare', 'launch_start'].includes(method)) return invoke(command, args);
    window.calls.push({ method, params, scope });
    const reply = data => ({ ok: true, requestId, data: structuredClone(data) });
    const items = profiles[scope.projectId] ??= [];
    if (method === 'launch_profile_list') return reply({ items });
    if (method === 'launch_list') return reply({ items: failedRun?.projectId === scope.projectId ? [failedRun] : [] });
    if (method === 'launch_prepare') return reply({ planId: params.profileId, digest: 'test-digest', requiresApproval: true });
    if (method === 'launch_start') {
      const profile = items.find(p => p.profileId === params.planId);
      const error = { code: 'IO_ERROR', message: 'Windows 无法运行「broken.exe」（错误 193）' };
      failedRun = {
        launchRunId: 'failed-run', createdAt: Date.now(), projectId: scope.projectId,
        profileId: profile.profileId, profileRevision: profile.revision, state: 'failed', revision: 2,
        steps: profile.steps.map(({ stepId, title }, i) => ({ stepId, title, ready: false,
          state: i ? 'skipped' : 'failed', error: i ? undefined : error.message })),
      };
      const taskId = 'launch-test';
      setTimeout(() => args.channel.onmessage({ taskId, requestId, scope, seq: 1, payload: { type: 'terminal', state: 'failed', error } }), 0);
      return reply({ taskId, requestId, state: 'queued', cancelMode: 'stop' });
    }
    if (method === 'launch_detect') {
      return reply({ candidates: Array.from({ length: window.scriptCount ?? 12 }, (_, i) => {
        const name = 'dev-' + i;
        return { sourceFile: i < 2 ? 'package.json' : 'apps/web/package.json', scriptName: name, originalCommand: i === 2 ? 'pnpm --filter web run dev' : 'npm run ' + name, cwd: '.',
          suggestedStep: { title: name, cwd: '.', dependsOn: [], env: {}, secretRefs: {}, mode: 'pipe', lifecycle: 'service',
            command: { kind: 'exec', executable: 'npm', args: ['run', name] }, ready: { kind: 'processStarted' } } };
      }) });
    }
    if (window.holdSave) await new Promise(resolve => { window.resumeSave = resolve; });
    if (window.failNextSave) {
      window.failNextSave = false;
      return { ok: false, requestId, error: { code: 'IO_ERROR', message: '临时写入失败' } };
    }
    const { profile, expectedRevision } = params;
    const index = items.findIndex(p => p.profileId === profile.profileId);
    if ((items[index]?.revision ?? null) !== expectedRevision || !profile.name.trim())
      return { ok: false, requestId, error: { code: 'INVALID_ARGUMENT', message: '请填写方案名称' } };
    const saved = { ...profile, revision: (expectedRevision ?? 0) + 1 };
    items[index === -1 ? items.length : index] = saved;
    return reply(saved);
  };
}

export async function verifyUnsavedSettings(open) {
  const page = await open(true, false, undefined, { launcher: true });
  const settings = page.locator('.settings-modal');
  const dialog = page.locator('.unsaved-changes');
  const button = (root, name) => root.getByRole('button', { name, exact: true });
  const click = name => button(settings, name).click();
  const choose = name => button(dialog, name).click();
  const name = settings.getByLabel('方案名称', { exact: true });
  const saves = () => page.evaluate(() => window.calls.filter(c => c.method === 'launch_profile_save'));
  const openProjects = async () => {
    await page.locator('.topbar [aria-label="设置"]').click();
    await click('项目与资源');
    await button(settings, '新建方案').waitFor();
  };
  const screenshot = async file => {
    if (process.env.HORIZON_SETTINGS_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.HORIZON_SETTINGS_SCREENSHOTS, file + '.png') });
  };
  try {
    await page.evaluate(installLauncher);
    await openProjects();
    await click('新建方案');
    await click('完成');
    await settings.waitFor({ state: 'hidden' });
    await openProjects();
    await click('资源与休眠');
    await settings.getByLabel('后台项目休眠').waitFor();
    await click('启动方案');
    await click('发现脚本');
    await settings.getByLabel('搜索脚本').waitFor();
    await click('完成');
    await settings.waitFor({ state: 'hidden' });
    await openProjects();
    await click('发现脚本');
    const search = settings.getByLabel('搜索脚本');
    await search.fill('apps/web FILTER');
    assert.equal(await settings.locator('.process-candidate').count(), 1);
    await search.press('Enter');
    await search.press('Enter');
    assert.equal(await button(settings, '撤销添加').count(), 1);
    await click('撤销添加');
    await search.fill('missing-script');
    await settings.getByText('没有匹配的脚本。').waitFor();
    await search.press('Escape');
    assert.equal(await search.inputValue(), '');
    await button(settings, '添加到草稿').first().click();
    await click('撤销添加');
    assert.equal(await button(settings, '保存方案').count(), 0);
    await button(settings, '添加到草稿').first().click();
    await button(settings, '添加到草稿').first().click();
    await click('重新扫描');
    assert.equal(await button(settings, '撤销添加').count(), 2);
    await screenshot('picker-light');
    await button(settings, '撤销添加').last().click();
    await click('完成');
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /启动方案「dev-0」/);
    assert.equal(await dialog.locator('button:focus').innerText(), '继续编辑');
    await screenshot('unsaved-light');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await button(settings, '撤销添加').count(), 1);
    await page.setViewportSize({ width: 960, height: 760 });
    await page.evaluate(() => {
      window.wallpaper = { assetId: null };
      window.dispatchEvent(new Event('horizon:appearance-changed'));
    });
    await page.waitForFunction(() => document.documentElement.style.colorScheme === 'dark');
    await page.evaluate(() => Promise.all(document.getAnimations().filter(animation => animation instanceof CSSTransition).map(animation => animation.finished.catch(() => {}))));
    await screenshot('picker-dark');
    await page.setViewportSize({ width: 640, height: 480 });
    await screenshot('picker-small');
    await page.setViewportSize({ width: 960, height: 760 });
    await click('完成');
    await dialog.waitFor();
    await screenshot('unsaved-dark');
    assert.equal(await dialog.evaluate(el => getComputedStyle(el).backgroundColor ===
      getComputedStyle(document.querySelector('.settings-modal')).backgroundColor), true);
    await page.setViewportSize({ width: 360, height: 550 });
    await screenshot('unsaved-narrow');
    assert.ok(await dialog.evaluate(el => [...el.querySelectorAll('button')].every(button => {
      const rect = button.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
    })));
    await page.setViewportSize({ width: 960, height: 760 });
    await choose('继续编辑');
    await click('外观');
    await click('查看草稿');
    await settings.locator('.profile-editor input:focus').waitFor();
    assert.equal(await name.inputValue(), 'dev-0');
    await screenshot('editor');
    await name.fill('开发服务');
    await name.press('Escape');
    await choose('关闭弹窗');
    assert.equal((await saves()).length, 0);
    await page.evaluate(() => { window.holdSave = true; });
    await click('完成');
    await choose('保存');
    await button(dialog, '正在保存…').waitFor();
    assert.equal(await button(dialog, '关闭弹窗').isDisabled(), true);
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.requestClose());
    assert.equal(await dialog.count(), 1);
    assert.equal((await saves()).length, 1);
    await page.evaluate(() => { window.holdSave = false; window.resumeSave(); });
    await settings.waitFor({ state: 'hidden' });
    const [first] = await saves();
    assert.equal(first.params.profile.name, '开发服务');
    assert.equal(first.params.expectedRevision, null);
    assert.deepEqual(first.params.profile.steps[0].command.args, ['run', 'dev-0']);
    await openProjects();
    await click('编辑');
    await name.fill('改动');
    await name.fill('开发服务');
    await name.press('Escape');
    await settings.waitFor({ state: 'hidden' });
    await openProjects();
    await click('编辑');
    await name.fill('');
    await click('关闭弹窗');
    await choose('保存');
    await dialog.getByRole('alert').filter({ hasText: '请填写方案名称' }).waitFor();
    await screenshot('unsaved-error');
    await choose('继续编辑');
    assert.equal(await name.inputValue(), '');
    await settings.locator('.profile-name:focus').waitFor();
    await name.fill('已修正');
    await settings.locator('.profile-editor').getByText('取消', { exact: true }).click();
    await page.evaluate(() => window.requestClose());
    await choose('保存');
    await name.waitFor({ state: 'hidden' });
    assert.equal((await saves()).at(-1).params.expectedRevision, 1);
    await click('编辑');
    assert.equal(await name.inputValue(), '已修正');
    await name.fill('丢弃');
    await click('完成');
    await choose('放弃修改');
    await settings.waitFor({ state: 'hidden' });
    assert.equal((await saves()).length, 2);

    await openProjects();
    await click('编辑');
    assert.equal(await name.inputValue(), '已修正');
    await name.fill('切换前');
    const scope = settings.getByLabel('当前项目', { exact: true });
    await scope.selectOption('p1');
    await choose('继续编辑');
    assert.equal(await name.inputValue(), '切换前');
    await scope.selectOption('p1');
    await choose('保存');
    await page.waitForFunction(() => document.querySelector('select[aria-label="当前项目"]')?.value === 'p1');
    assert.equal((await saves()).at(-1).scope.projectId, 'p0');

    await click('新建方案');
    await name.fill('第二个项目');
    await click('终端');
    await click('添加配置');
    await settings.getByLabel('终端名称').fill('终端 A');
    await click('完成');
    await choose('全部保存');
    await dialog.getByRole('alert').filter({ hasText: '绝对路径' }).waitFor();
    await choose('继续编辑');
    await settings.getByLabel('可执行文件').fill('C:\\tools\\example.exe');
    await click('完成');
    await choose('保存');
    await settings.waitFor({ state: 'hidden' });
    assert.equal((await saves()).length, 4);
    assert.equal(await page.evaluate(() => window.globalSettings['terminal.profiles'][0].name), '终端 A');

    await openProjects();
    await click('AI 连接');
    await click('添加连接');
    const connection = page.locator('.agent-connection-modal');
    await connection.getByLabel('连接名称').fill('测试连接');
    await page.keyboard.press('Escape');
    await choose('保存');
    await dialog.getByRole('alert').filter({ hasText: '模型 ID' }).waitFor();
    await choose('继续编辑');
    assert.equal(await connection.getByLabel('连接名称').inputValue(), '测试连接');
    await connection.getByLabel('模型 ID').fill('example');
    await connection.getByLabel('认证归属').selectOption('external');
    await button(connection, '取消').click();
    await choose('保存');
    await connection.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.calls.find(c => c.method === 'agent_connection_save').params.connection.provider.model), 'example');

    await click('快捷键');
    await click('修改快速打开文件快捷键');
    await page.keyboard.press('Control+s');
    await click('外观');
    await click('完成');
    await choose('处理冲突');
    await button(settings, '替换绑定').waitFor();
    assert.equal(await page.evaluate(() => window.globalSettings.shortcuts), undefined);
    await click('取消');
    await click('修改快速打开文件快捷键');
    await page.keyboard.press('Control+u');
    await click('外观');
    await click('外观方案');
    await settings.getByLabel('外观组合名称').fill('调试配色');
    await page.evaluate(() => window.requestClose());
    await dialog.waitFor();
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await settings.getByLabel('外观组合名称').inputValue(), '调试配色');
    await click('完成');
    await choose('全部保存');
    await settings.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.globalSettings.shortcuts['file.open']), 'Ctrl+U');
    assert.equal(await page.evaluate(() => window.calls.find(c => c.method === 'appearance_preset_save').params.name), '调试配色');
    await openProjects();
    await click('发现脚本');
    await button(settings, '添加到草稿').first().click();
    await button(settings, '添加到草稿').first().click();
    await click('查看草稿');
    await settings.locator('.process-step-editor summary').first().click();
    await click('下移');
    await settings.locator('.step-program').last().fill('');
    await settings.locator('.process-step-editor summary').last().click();
    await click('保存方案');
    await settings.locator('.step-program:focus').waitFor();
    await settings.getByRole('alert').filter({ hasText: '进程 2 需要填写可执行程序' }).waitFor();
    await screenshot('step-error');
    await settings.locator('.step-program').last().fill('npm');
    await name.fill('两项服务');
    await name.press('Control+s');
    await settings.getByText('已保存「两项服务」 · 2 个进程').waitFor();
    assert.deepEqual((await saves()).at(-1).params.profile.steps.map(step => step.title), ['dev-1', 'dev-0']);
    await screenshot('saved');
    await click('编辑');
    await click('从脚本添加');
    assert.equal(await button(settings, '已在方案').count(), 2);
    await screenshot('existing');
    await button(settings, '添加到草稿').first().click();
    await page.evaluate(() => { window.failNextSave = true; });
    await click('保存方案');
    await settings.getByRole('alert').filter({ hasText: '临时写入失败' }).waitFor();
    assert.equal(await settings.locator('.process-step-editor').count(), 3);
    assert.equal(await name.inputValue(), '两项服务');
    await click('保存方案');
    await settings.getByText('已保存「两项服务」 · 3 个进程').waitFor();
    await click('发现脚本');
    await page.evaluate(() => { window.scriptCount = 35; });
    await click('重新扫描');
    await settings.getByText('共 35 个脚本').waitFor();
    await button(settings, '添加到草稿').last().click();
    await search.fill('dev-0');
    await button(settings, '添加到草稿').click();
    await search.press('Escape');
    for (let i = 0; i < 30; i++) await button(settings, '添加到草稿').first().click();
    assert.equal(await button(settings, '添加到草稿').first().isDisabled(), true);
    assert.equal(await button(settings, '撤销添加').count(), 32);
    await button(settings, '撤销添加').first().click();
    assert.equal(await button(settings, '添加到草稿').first().isEnabled(), true);
    await click('完成');
    await choose('放弃修改');
    await settings.waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.calls.filter(c => ['form_discard_confirm', 'launch_start', 'launch_prepare', 'app_exit_plan'].includes(c.method))), []);
    const launch = page.locator('.statusbar select[aria-label="启动方案"]');
    await launch.waitFor();
    assert.ok(await launch.evaluate(el => {
      const bar = el.closest('.statusbar').getBoundingClientRect();
      return [el, el.nextElementSibling].every(control => {
        const rect = control.getBoundingClientRect();
        return rect.top >= bar.top && rect.bottom <= bar.bottom;
      });
    }), 'Launcher controls must fit inside the status bar');
    const customPicker = await page.evaluate(() => CSS.supports('appearance: base-select') && CSS.supports('selector(::picker(select))'));
    if (customPicker) {
      await launch.click();
      assert.ok(await launch.evaluate(el => el.matches(':open') && getComputedStyle(el, '::picker(select)').appearance === 'base-select'));
      await page.keyboard.press('Escape');
    }
    await openProjects();
    const savedProfiles = settings.getByLabel('已保存方案');
    if (customPicker) {
      await savedProfiles.click();
      await page.keyboard.press('Escape');
      assert.ok(await settings.isVisible(), 'Escape should close only the picker inside the settings dialog');
      assert.ok(await savedProfiles.evaluate(el => !el.matches(':open')));
    }
    await savedProfiles.selectOption({ label: '两项服务' });
    await click('编辑');
    await name.fill('启动失败测试');
    await click('保存方案');
    await settings.getByText('已保存「启动失败测试」 · 3 个进程').waitFor();
    await click('启动');
    const rows = settings.locator('.process-run-step');
    await rows.first().getByText('失败', { exact: true }).waitFor();
    await rows.first().getByRole('alert').waitFor();
    assert.match(await rows.first().innerText(), /broken.exe.*193/);
    assert.equal(await page.getByText(/Windows 无法运行.*broken.exe/).count(), 1);
    assert.deepEqual(await rows.locator('.process-state').allTextContents(), ['失败', '未启动', '未启动']);
    assert.doesNotMatch(await settings.innerText(), /等待依赖|尚未就绪|已保存「/);
    assert.equal(await button(settings, '启动').isEnabled(), true);
    await rows.last().scrollIntoViewIfNeeded();
    await screenshot('launch-failure');
    console.log('Unsaved settings passed: dirty detection, script drafts, save, discard, focus, failure, project switching and simultaneous forms.');
  } catch (error) {
    await screenshot('failure');
    console.error(await page.locator('dialog[open]').allInnerTexts());
    throw error;
  } finally {
    await page.close();
  }
}
