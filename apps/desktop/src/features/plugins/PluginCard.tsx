import { PluginActions, type PluginPolicyActions } from './PluginActions';
import { Zap } from 'lucide-react';
import type { ExtensionState } from '../../../../../packages/plugins/src/types';
import { PluginGlyph, pluginCategory, pluginScope, pluginTrigger, pluginUsesProcess } from './presentation';

export function PluginCard({ state, status, busy, onDetails, onPolicy, workspaceName, onRestore }: {
  state: ExtensionState; status: string; busy: boolean; workspaceName?: string;
  onDetails(): void; onRestore(): void;
} & PluginPolicyActions) {
  const installed = state.installState !== 'absent';
  const active = state.effectiveEnabled && !state.effectivePaused && state.runState === 'active' && pluginUsesProcess(state.manifest);
  return <article className="plugin-card">
    <div className="plugin-card-top"><PluginGlyph manifest={state.manifest} /><div><h3><button className="plugin-title-link" onClick={onDetails}>{state.manifest?.name ?? state.id}</button></h3><small>{state.manifest?.author ?? '本地扩展'} · {pluginCategory(state.manifest)}</small></div><span className={`plugin-state ${active ? 'active' : state.effectivePaused ? 'paused' : ''}`}>{status}</span></div>
    <p>{state.manifest?.description}</p>
    <div className="plugin-trigger"><Zap size={12} />{pluginTrigger(state.manifest)}</div>
    {state.error ? <p className="plugin-error">{state.error.message}</p> : null}
    <div className="plugin-card-foot"><small className="plugin-scope-description">v{state.installedVersion ?? state.manifest?.version}{installed ? ` · ${pluginScope(state)}` : ''}</small><div className="plugin-card-actions">
      {installed ? <PluginActions state={state} busy={busy} workspaceName={workspaceName} onPolicy={onPolicy} /> : <button className="plugin-primary" disabled={busy} onClick={onRestore}>恢复安装</button>}
    </div></div>
  </article>;
}
