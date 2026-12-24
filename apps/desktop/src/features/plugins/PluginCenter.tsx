import { useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Activity, Compass, Code2, PackageCheck, PackagePlus, PackageOpen, PanelsTopLeft, RefreshCw, Search, SlidersHorizontal } from 'lucide-react';
import { PluginDialog } from './PluginDialog';
import { PluginDetails } from './PluginDetails';
import type { PluginScope } from './PluginActions';
import { PluginCard } from './PluginCard';
import { PluginInstallDialog, PluginPackagePicker, type InstallPlan } from './PluginInstallDialog';
import { pluginCategories, pluginCategory, pluginUsesProcess, type PluginCategory } from './presentation';
import { PluginDeveloper } from './PluginDeveloper';
import { PluginRuntimeList } from './PluginRuntimeList';
import { PluginImpact, type PluginImpactPlan } from './PluginImpact';
import { PluginPresets } from './PluginPresets';
import { call, errorMessage, nativeAvailable, start } from '../../bridge';
import { builtinPackages } from '../../../../../packages/plugins/src/builtins';
import type { ExtensionState, StopReason } from '../../../../../packages/plugins/src/types';
import { activatePlugin, pluginRuntime, refreshAllPlugins, usePluginMigration, usePluginError, usePlugins } from './service';
import { getWorkerCommands, subscribeWorkerCommands } from './workerHost';
import './plugins.css';

interface StopPlan extends PluginImpactPlan { planId: string; digest: string; extensionId: string; action: StopReason | 'inherit'; dependents: string[] }
const tabs = [{ id: 'discover', title: '发现扩展', icon: Compass }, { id: 'installed', title: '已安装', icon: PackageCheck }, { id: 'updates', title: '更新', icon: RefreshCw }, { id: 'runtime', title: '运行状态', icon: Activity }, { id: 'developer', title: '开发者', icon: Code2 }] as const;
type Tab = typeof tabs[number]['id'];
function runtimeLabel(state: ExtensionState) {
  if (state.installState === 'absent') return '未安装';
  if (!state.effectiveEnabled) return '已禁用';
  if (state.effectivePaused) return '已暂停';
  if (state.runState === 'failed') return '异常';
  if (state.runState === 'cleanupFailed') return '清理失败';
  if (state.manifest?.runtime.kind === 'declarative' && !pluginUsesProcess(state.manifest)) return '无需进程';
  return ({ active: '运行中', activating: '启动中', sleeping: '已休眠', stopped: '待激活', pausing: '正在停止', paused: '已暂停' } as Record<string, string>)[state.runState] ?? state.runState;
}
export function PluginCenter({ projectId, workspaceId, workspaceName, onError, onClose, onAppearance }: { projectId?: string; workspaceId?: string; workspaceName?: string; onError?: (message: string) => void; onClose?: () => void; onAppearance?: () => void }) {
  const [scope, setScope] = useState<PluginScope>(workspaceId ? 'workspace' : 'user'); const [presetsOpen, setPresetsOpen] = useState(false);
  const states = usePlugins(projectId); const loadError = usePluginError(); const migration = usePluginMigration(); const commands = useSyncExternalStore(subscribeWorkerCommands, getWorkerCommands);
  const [tab, setTab] = useState<Tab>('installed'); const [query, setQuery] = useState(''); const [category, setCategory] = useState<PluginCategory>('全部');
  const [picker, setPicker] = useState<'install' | 'update' | null>(null);
  const [selected, setSelected] = useState<string | null>(null); const [install, setInstall] = useState<InstallPlan | null>(null); const [grants, setGrants] = useState<string[]>([]);
  const [stop, setStop] = useState<StopPlan | null>(null); const [deleteData, setDeleteData] = useState(false); const [busy, setBusy] = useState(''); const [error, setError] = useState(''); const [message, setMessage] = useState(''); const [logs, setLogs] = useState<string | null>(null);
  const busyRef = useRef(false); const [installing, setInstalling] = useState(false); const [cancelInstall, setCancelInstall] = useState<(() => Promise<unknown>) | null>(null); const [phase, setPhase] = useState('');
  const run = async (label: string, fn: () => Promise<void>) => { if (busyRef.current) return; busyRef.current = true; setBusy(label); setError(''); setMessage(''); setPhase(''); try { await fn(); } catch (cause) { const message = errorMessage(cause); setError(message); onError?.(message); } finally { busyRef.current = false; setCancelInstall(null); setInstalling(false); setBusy(''); setPhase(''); } };
  // Preparation, cancellation and log reads leave the catalog untouched.
  // activatePlugin already refreshes its project scope on completion.
  const mutate = (label: string, fn: () => Promise<void>) => run(label, async () => {
    await fn();
    await refreshAllPlugins(projectId);
  });
  const choosePackage = (development = false) => run('检查扩展包', async () => { const selection = await call<{ packageSelectionToken: string | null }>(development ? 'extension_dev_pick' : 'extension_pick_package'); if (!selection.packageSelectionToken) return; const plan = await call<InstallPlan>('extension_install_prepare', selection); setPicker(null); setInstall(plan); setGrants([]); });
  const beginStop = (state: ExtensionState, action: StopReason | 'inherit', actionScope: PluginScope = scope) => run('检查活动资源', async () => {
    const plan = await call<StopPlan>('extension_stop_prepare', { extensionId: state.id, action, scope: action === 'uninstall' ? 'user' : actionScope, workspaceId: actionScope === 'workspace' || action === 'disable' ? workspaceId : undefined }, projectId);
    if (action === 'disable' && !plan.resources.length && !plan.dirtyDocuments.length && !plan.dependents.length) {
      await executeStop(plan);
      await refreshAllPlugins(projectId);
    } else { setStop(plan); setDeleteData(false); }
  });
  const executeStop = async (plan: StopPlan) => {
    for (const group of plan.groups) for (const id of group.extensionIds) {
      if (group.projectId === '@app') continue;
      const readiness = await pluginRuntime.prepareDeactivate(id, { reason: plan.action === 'inherit' ? 'disable' : plan.action, projectId: group.projectId });
      if (!readiness.ready) throw new Error(`请先处理文档或任务：${readiness.blockers.join('、')}`);
    }
    const decisions = plan.dirtyDocuments.map(doc => ({ resourceId: doc.documentId, checkpointId: doc.documentId, action: 'retainCheckpoint' }));
    const task = await start('extension_stop_apply', { planId: plan.planId, digest: plan.digest, decisions, deleteData: plan.action === 'uninstall' && deleteData, stopDependents: true }, undefined, projectId); await task.result;
    setStop(null); if (plan.action === 'uninstall') setSelected(null);
    setMessage(plan.action === 'disable' ? `${plan.extensionNames[plan.extensionId] ?? plan.extensionId} 已禁用。` : '扩展资源已释放；恢复草稿与项目文件已保留。');
  };
  const applyStop = () => stop && mutate('停止扩展并释放资源', () => executeStop(stop));
  const setPolicy = (state: ExtensionState, actionScope: PluginScope, enabled: boolean) => {
    if (!enabled) return beginStop(state, 'disable', actionScope);
    return mutate('启用扩展', async () => {
      await call('extension_enable', { extensionId: state.id, scope: actionScope, workspaceId, expectedRevision: state.revision, enabled: true });
      setMessage(`${state.manifest?.name ?? state.id} 已${actionScope === 'workspace' ? '在此工作区' : ''}启用。`);
    });
  };
  const resume = (state: ExtensionState) => mutate('恢复扩展', async () => { await call('extension_resume', { extensionId: state.id, scope, workspaceId: scope === 'workspace' ? workspaceId : undefined, expectedRevision: state.revision }); });
  const installedById = new Map(states.map(state => [state.id, state]));
  const catalogue = tab === 'discover' ? builtinPackages.map(manifest => installedById.get(manifest.id) ?? { id: manifest.id, manifest, installState: 'absent' } as ExtensionState) : states;
  const filtered = catalogue.filter(state => (tab === 'discover' || state.installState !== 'absent') && (tab !== 'discover' || category === '全部' || pluginCategory(state.manifest) === category) && `${state.manifest?.name} ${state.id} ${state.manifest?.description} ${state.manifest?.author}`.toLowerCase().includes(query.toLowerCase()));
  const installedCount = states.filter(state => state.installState === 'installed').length;
  const visibleCommands = commands.filter(command => command.projectId === projectId);
  const selectTab = (next: Tab) => { setTab(next); setSelected(null); setQuery(''); setCategory('全部'); };
  const openPicker = (mode: 'install' | 'update') => { setPicker(mode); setError(''); };
  const detail = states.find(state => state.id === selected);
  return <section className="plugin-center" aria-label="插件中心">
    <header className="plugin-heading"><h2>插件中心</h2><div className="plugin-heading-actions">{onClose ? <button onClick={onClose}><ArrowLeft size={16} />返回工作台</button> : null}{onAppearance ? <button onClick={onAppearance}><PanelsTopLeft size={16} />布局与外观</button> : null}<button disabled={!!busy || !nativeAvailable()} onClick={() => setPresetsOpen(true)}><SlidersHorizontal size={16} />能力预设</button><button className="plugin-tonal" disabled={!!busy || !nativeAvailable()} onClick={() => openPicker('install')}><PackagePlus size={16} />安装扩展包</button></div></header>
    <nav className="plugin-tabs" role="tablist" aria-label="插件中心分类">{tabs.map(item => <button key={item.id} role="tab" aria-selected={tab === item.id} onClick={() => selectTab(item.id)}><item.icon size={15} />{item.title}{item.id === 'installed' ? <span>{installedCount}</span> : null}</button>)}</nav>
    {!detail && (tab === 'discover' || tab === 'installed') ? <div className="plugin-toolbar"><label className="plugin-search"><Search size={16} /><input aria-label="搜索扩展" placeholder="搜索名称、能力或作者" value={query} onChange={event => setQuery(event.target.value)} /></label><span className="plugin-workspace-context">工作区 <strong title={workspaceName}>{workspaceName ?? '未选择'}</strong></span></div> : null}
    {!detail && tab === 'discover' ? <><nav className="plugin-categories" aria-label="扩展分类">{pluginCategories.map(item => <button key={item} aria-pressed={category === item} className={category === item ? 'plugin-tonal' : 'plugin-text-button'} onClick={() => setCategory(item)}>{item}</button>)}</nav><section className="plugin-discovery-banner"><p>安装后仅在需要时启动扩展。</p><button onClick={() => selectTab('runtime')}><Activity size={15} />查看运行状态</button></section></> : null}
    {tab === 'installed' && !detail && query && <p className="plugin-result-count" role="status">匹配 {filtered.length} 个扩展</p>}
    {busy && !install && !stop && !picker ? <p className="plugin-notice" role="status">{busy}…</p> : null}
    {(error || loadError) && !install && !stop && !picker ? <p className="plugin-error" role="alert">{error || loadError}</p> : null}
    {message ? <p className="plugin-notice" role="status">{message}</p> : null}
    {migration ? <p className="plugin-notice" role="status">{migration}</p> : null}
    {!nativeAvailable() ? <p className="plugin-notice">浏览器预览中不可安装或启动扩展。请在 Horizon 桌面窗口中管理本地包。</p> : null}
    {presetsOpen ? <PluginPresets workspaceId={workspaceId} workspaceName={workspaceName} onClose={() => setPresetsOpen(false)} onApplied={async () => { await refreshAllPlugins(projectId); setMessage('能力预设已应用；终端与启动方案按需运行。'); }} /> : null}
    {picker ? <PluginPackagePicker update={picker === 'update'} busy={!!busy} error={error} onClose={() => setPicker(null)} onChoose={() => void choosePackage()} /> : null}
    {install ? <PluginInstallDialog plan={install} grants={grants} busy={!!busy} installing={installing} phase={phase} error={error} cancellable={!!cancelInstall} onClose={() => setInstall(null)} onCancel={() => { void cancelInstall?.(); }} onGrant={(id, allowed) => setGrants(old => allowed ? [...old, id] : old.filter(grant => grant !== id))} onInstall={() => void mutate('安装扩展包', async () => {
      setInstalling(true);
      const task = await start('extension_install_apply', { planId: install.planId, digest: install.digest, grantIds: grants }, event => { if (event.payload.type === 'progress') setPhase(String(event.payload.phase ?? '')); });
      setCancelInstall(() => task.cancel); await task.result; setInstall(null); selectTab('installed'); setMessage('安装完成。可按需要启用并打开扩展提供的入口。');
    })} /> : null}
    {stop ? <PluginDialog kind={stop.action === 'uninstall' ? 'uninstall' : 'stop'} title={`${stop.action === 'inherit' ? '使用用户设置' : stop.action === 'uninstall' ? '卸载' : stop.action === 'pause' ? '暂停' : stop.action === 'sleep' ? '休眠' : '停用'} ${states.find(state => state.id === stop.extensionId)?.manifest?.name ?? stop.extensionId}？`} busy={!!busy} onClose={() => setStop(null)}>
      <p>范围：{stop.action === 'uninstall' ? '用户级卸载（所有工作区）' : stop.scope === 'workspace' ? `工作区：${stop.workspaceName}` : stop.action === 'sleep' ? '用户级休眠（所有工作区）' : '用户（同时应用于当前工作区）'}。保存恢复草稿，停止所属服务，移除视图、命令与订阅。</p>
      {stop.dependents.length > 0 ? <p>同时停止依赖扩展：{stop.dependents.map(id => stop.extensionNames[id] ?? id).join('、')}</p> : null}
      <PluginImpact plan={stop} />
      {stop.action === 'uninstall' ? <label><input type="checkbox" checked={!deleteData} onChange={event => setDeleteData(!event.target.checked)} />保留扩展私有设置，便于以后重新安装</label> : null}
      {busy ? <p role="status">{busy}…</p> : null}{error ? <p className="plugin-error" role="alert">{error}</p> : null}
      <div className="plugin-actions"><button disabled={!!busy} onClick={() => setStop(null)}>取消</button><button className="plugin-danger" disabled={!!busy} onClick={applyStop}>保留恢复稿并{stop.action === 'inherit' ? '使用用户设置' : stop.action === 'uninstall' ? '卸载' : stop.action === 'pause' ? '暂停' : stop.action === 'sleep' ? '休眠' : '停用'}</button></div>
    </PluginDialog> : null}
    {!detail && tab === 'runtime' ? <><div className="plugin-section-heading plugin-runtime-heading"><div><h3>运行状态</h3><p>查看哪个扩展在工作，按需停止或恢复。</p></div><label>操作范围 <select aria-label="运行状态操作范围" value={scope} onChange={event => setScope(event.target.value as PluginScope)}><option value="user">用户级</option>{workspaceId ? <option value="workspace">工作区：{workspaceName}</option> : null}</select></label></div><PluginRuntimeList scopeLabel={scope === 'workspace' ? '工作区' : '用户'} states={filtered} busy={!!busy} projectId={projectId} status={runtimeLabel} onDetails={id => { setSelected(id); setLogs(null); }} onStop={(state, action) => void beginStop(state, action)} onResume={state => void resume(state)} onActivate={state => void run('激活扩展', async () => { await activatePlugin(state.id, projectId, 'command'); })} /></> : null}
    {!detail && tab === 'updates' ? <section className="plugin-updates"><div className="plugin-section-heading"><h3>本地扩展更新</h3><p>选择新版本扩展包，查看版本与权限变化后再更新。</p></div><div className="plugin-update-local"><span className="plugin-glyph"><PackagePlus size={21} /></span><div><h4>从本地扩展包更新</h4><p>使用已下载的 .horizon-extension 文件检查更新。</p></div><button className="plugin-tonal" disabled={!!busy} onClick={() => openPicker('update')}><PackagePlus size={15} />选择更新包</button></div><div className="plugin-update-policy"><div><h4>更新方式</h4><p>更新失败时保留旧版本与配置；新增权限始终先确认。</p></div><span className="plugin-state">手动选择本地包</span></div></section> : null}
    {!detail && tab === 'developer' ? <PluginDeveloper states={states} busy={!!busy} onError={setError} chooseDirectory={() => void choosePackage(true)} reload={id => void run('检查开发目录', async () => { setInstall(await call<InstallPlan>('extension_dev_reload_prepare', { extensionId: id }, projectId)); setGrants([]); })} logs={id => { setSelected(id); setLogs('正在读取运行记录…'); void run('读取日志', async () => { const result = await call<{ items: { time: string; message: string }[] }>('extension_logs', { extensionId: id }, projectId); setLogs(result.items?.map(item => `${new Date(item.time).toLocaleTimeString()}  ${item.message}`).join('\n') || '尚无运行记录。'); }); }} /> : null}
    {!detail && (tab === 'discover' || tab === 'installed') ? <div className="plugin-grid">{filtered.map(state => <PluginCard key={state.id} state={state} status={runtimeLabel(state)} busy={!!busy} onDetails={() => { setSelected(state.id); setLogs(null); }} workspaceName={workspaceName} onPolicy={(scope, enabled) => { void setPolicy(state, scope, enabled); }} onRestore={() => { void mutate('恢复默认包', async () => { await call('extension_restore', { extensionId: state.id }, projectId); }); }} />)}</div> : null}
    {!detail && filtered.length === 0 && !['updates', 'developer'].includes(tab) ? <div className="plugin-empty"><span className="plugin-glyph"><PackageOpen size={28} /></span><h3>{query || category !== '全部' ? '没有匹配的扩展' : '从需要的第一个扩展开始。'}</h3><p>{query || category !== '全部' ? '试试其他名称、能力或分类。' : '宿主管理仍可使用。恢复文件树、编辑器、Git 或布局插件，继续需要的工作。'}</p><div className="plugin-actions"><button className="plugin-primary" onClick={() => selectTab('discover')}><Compass size={15} />发现扩展</button><button disabled={!!busy || !nativeAvailable()} onClick={() => openPicker('install')}><PackagePlus size={15} />安装本地扩展包</button></div></div> : null}
    {visibleCommands.length > 0 ? <section className="plugin-command-list"><h3>扩展命令</h3>{visibleCommands.map(command => <button key={command.id} onClick={command.execute}>{command.title}</button>)}</section> : null}
    {detail && <PluginDetails key={detail.id} initialTab={logs === null ? 'overview' : 'logs'} state={detail} projectId={projectId} busy={!!busy} status={runtimeLabel(detail)} logs={logs} workspaceId={workspaceId} workspaceName={workspaceName} onBack={() => selectTab('installed')} onPolicy={(scope, enabled) => void setPolicy(detail, scope, enabled)} onUninstall={() => void beginStop(detail, 'uninstall')} onLogs={() => void run('读取日志', async () => { const result = await call<{ items: { time: string; message: string }[] }>('extension_logs', { extensionId: detail.id }, projectId); setLogs(result.items?.map(item => `${new Date(item.time).toLocaleTimeString()}  ${item.message}`).join('\n') || null); })} onUpdate={() => openPicker('update')} onRollback={() => void mutate('回退扩展版本', async () => { await call('extension_rollback', { extensionId: detail.id, expectedRevision: detail.revision }, projectId); })} onActivate={() => void run('激活扩展', async () => { await activatePlugin(detail.id, projectId, 'command'); })} />}
  </section>;
}
