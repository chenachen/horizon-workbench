import { useEffect, useState, useSyncExternalStore } from 'react';
import { RotateCcw, Check } from 'lucide-react';
import { call, errorMessage } from '../../bridge';
import type { SettingDefinition } from '../../../../../packages/plugins/src/types';
import { refreshAllPlugins } from './service';
import { configurationDrafts, type ConfigurationScope } from './configurationDrafts';

interface Configuration { revision: number; user: Record<string, unknown>; workspace: Record<string, unknown> | null; schema: SettingDefinition[] | null }
export function PluginConfiguration({ extensionId, workspaceId, workspaceName }: { extensionId: string; workspaceId?: string; workspaceName?: string }) {
  const drafts = useSyncExternalStore(configurationDrafts.subscribe, () => configurationDrafts.get(extensionId, workspaceId));
  const { scope } = drafts; const draft = drafts[scope];
  const [config, setConfig] = useState<Configuration | null>(null);
  const [error, setError] = useState(''); const [saving, setSaving] = useState('');
  useEffect(() => { let cancelled = false; setConfig(null); setError(''); void call<Configuration>('extension_config_get', { extensionId, workspaceId }).then(value => { if (!cancelled) setConfig(value); }).catch(error => { if (!cancelled) setError(errorMessage(error)); }); return () => { cancelled = true; }; }, [extensionId, workspaceId]);
  async function save(key: string, value: unknown) {
    if (!config || saving) return;
    const savedDraft = draft[key];
    setSaving(key); setError('');
    try { await call('extension_config_set', { extensionId, expectedRevision: config.revision, scope, workspaceId: scope === 'workspace' ? workspaceId : undefined, key, value }); const fresh = await call<Configuration>('extension_config_get', { extensionId, workspaceId }); setConfig(fresh); configurationDrafts.saved(extensionId, workspaceId, scope, key, savedDraft); await refreshAllPlugins(); }
    catch (error) { setError(errorMessage(error)); } finally { setSaving(''); }
  }
  if (!config) return <p className="plugin-muted" role={error ? 'alert' : 'status'}>{error || '正在读取扩展设置…'}</p>;
  return <section className="plugin-config">
    <div className="plugin-config-scope"><label>设置范围 <select value={scope} onChange={event => configurationDrafts.setScope(extensionId, workspaceId, event.target.value as ConfigurationScope)}><option value="user">用户默认</option>{workspaceId && <option value="workspace">工作区：{workspaceName}</option>}</select></label><span className="plugin-state">{scope === 'user' ? '所有工作区' : '当前工作区'}</span></div>
    {(Object.keys(drafts.user).length + Object.keys(drafts.workspace).length) > 0 && <p className="plugin-muted" role="status">有未保存的设置草稿，仅在当前窗口内保留。切换范围或返回后仍可继续编辑；点击字段右侧的保存按钮后生效。{Object.keys(draft).length > 0 && <button className="plugin-text-button" disabled={!!saving} onClick={() => configurationDrafts.discard(extensionId, workspaceId, scope)}>放弃此范围草稿</button>}</p>}
    {error && <p className="plugin-error" role="alert">{error}</p>}
    {!config.schema?.length && <p className="plugin-muted">此扩展未声明可配置字段。</p>}
    {config.schema?.map(field => {
      const local = scope === 'workspace' ? config.workspace?.[field.key] : config.user[field.key];
      const inherited = scope === 'workspace' ? config.user[field.key] : undefined;
      const value = field.key in draft ? draft[field.key] : local ?? inherited ?? field.default ?? (field.type === 'boolean' ? false : '');
      const changed = field.key in draft;
      return <div className="plugin-setting-row" key={field.key}><div><strong>{field.label}</strong><small>{changed && '未保存 · '}{local !== undefined ? scope === 'workspace' ? '当前工作区覆盖' : '用户设置' : inherited !== undefined ? '继承用户' : '扩展默认'}</small></div>
        {field.type === 'boolean' ? <label className="plugin-switch"><input aria-label={field.label} type="checkbox" checked={value === true} onChange={event => configurationDrafts.setValue(extensionId, workspaceId, scope, field.key, event.target.checked)} /><span /></label> : field.type === 'select' ? <select aria-label={field.label} value={String(value)} onChange={event => configurationDrafts.setValue(extensionId, workspaceId, scope, field.key, event.target.value)}>{field.options?.map(option => <option key={option}>{option}</option>)}</select> : <input aria-label={field.label} value={String(value)} placeholder={field.type === 'path' ? '输入路径' : undefined} onChange={event => configurationDrafts.setValue(extensionId, workspaceId, scope, field.key, event.target.value)} />}
        <button aria-label={`保存 ${field.label}`} title="保存设置" disabled={!changed || !!saving} onClick={() => void save(field.key, value)}><Check size={15} /></button>
        <button aria-label={`${field.label} 恢复继承`} title="恢复继承 / 默认" disabled={local === undefined || !!saving} onClick={() => void save(field.key, null)}><RotateCcw size={14} /></button>
      </div>;
    })}
  </section>;
}
