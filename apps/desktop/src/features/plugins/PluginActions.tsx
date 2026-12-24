import { useId, useState } from 'react';
import { ActionMenu } from '../../components/ActionMenu';
import { ChevronDown, Settings } from 'lucide-react';
import type { ExtensionState } from '../../../../../packages/plugins/src/types';

export type PluginScope = 'user' | 'workspace';
export interface PluginPolicyActions {
  onPolicy(scope: PluginScope, enabled: boolean): void;
}

export function PluginActions({ state, busy, workspaceName, onPolicy }: PluginPolicyActions & {
  state: ExtensionState; busy: boolean; workspaceName?: string;
}) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const menuId = useId();
  const name = state.manifest?.name ?? state.id;
  const close = (restoreFocus: boolean) => {
    setTrigger(null);
    if (restoreFocus) trigger?.focus({ preventScroll: true });
  };
  const choose = (scope: PluginScope) => { close(true); onPolicy(scope, !state.effectiveEnabled); };

  return <div className={`plugin-policy-actions${state.effectiveEnabled ? '' : ' plugin-enable-split split-button'}`}>
    {!state.effectiveEnabled && <button className="plugin-enable-main" disabled={busy}
      title="启用此扩展" onClick={() => onPolicy('user', true)}>启用</button>}
    <button className="plugin-manage" disabled={busy} aria-label={`管理 ${name}`}
      title={state.effectiveEnabled ? '管理扩展' : '选择启用范围'} aria-haspopup="menu" aria-expanded={!!trigger} aria-controls={trigger ? menuId : undefined}
      onClick={event => setTrigger(trigger ? null : event.currentTarget)}
      onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setTrigger(event.currentTarget); } }}>
      {state.effectiveEnabled ? <Settings size={16} /> : <ChevronDown size={13} />}
    </button>
    {trigger && <ActionMenu id={menuId} className="plugin-policy-options" label={`${name} 启用范围`} trigger={trigger} onClose={close}>
      <button role="menuitem" disabled={busy} onClick={() => choose('user')}>{state.effectiveEnabled ? '禁用' : '启用'}</button>
      {workspaceName && <button role="menuitem" disabled={busy} onClick={() => choose('workspace')}>{state.effectiveEnabled ? '禁用（工作区）' : '启用（工作区）'}</button>}
    </ActionMenu>}
  </div>;
}
