import { useState, type ReactNode } from 'react';
import { Pencil, Plus, Terminal, Trash2 } from 'lucide-react';
import type { SettingsSnapshot } from './AppearanceProvider';
import { useTerminalProfiles, type CustomProfile } from '../processes/terminalProfiles';
import { platform } from '../../platform';
import './terminalSettings.css';

export type TerminalDraft = Omit<CustomProfile, 'args' | 'env'> & { args: string; env: string };

export function terminalDraftFor(id: string, profile?: CustomProfile): TerminalDraft {
  return profile ? { ...profile, args: profile.args.join('\n'), env: Object.entries(profile.env).map(([k,v]) => k + '=' + v).join('\n') }
    : { id, name: '', executable: '', cwd: '.', args: '', env: '' };
}

export function updatedProfiles(draft: TerminalDraft, custom: CustomProfile[]) {
  const next = parseProfile(draft);
  if (custom.some(p => p.id !== next.id && p.name.toLowerCase() === next.name.toLowerCase()))
    throw new Error('终端名称已存在');
  return custom.some(p => p.id === next.id)
    ? custom.map(p => p.id === next.id ? next : p) : [...custom, next];
}

export function parseProfile(draft: TerminalDraft): CustomProfile {
  const name = draft.name.trim();
  if (!name) throw new Error('请输入终端名称');
  const executable = draft.executable.trim();
  if (!executable) throw new Error('请输入程序的绝对路径');
  const env: Record<string, string> = Object.create(null);
  const keys = new Set<string>();
  for (const line of draft.env.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const index = line.indexOf('=');
    const key = index > 0 && line.slice(0, index).trim();
    if (!key) throw new Error('环境变量请每行填写一个名称和值，用等号分隔');
    const normalized = platform === 'windows' ? key.toUpperCase() : key;
    if (keys.has(normalized)) throw new Error('环境变量名称重复，请检查 ' + key);
    keys.add(normalized);
    env[key] = line.slice(index + 1);
  }
  return { id: draft.id, name, executable, cwd: draft.cwd.trim() || '.',
    args: draft.args.split(/\r?\n/).filter(line => line !== ''), env };
}

function Field({ label, children, reset, source }: {
  label: string; children: ReactNode; reset: () => void; source: string;
}) {
  return <div className="setting-row">
    <div className="setting-copy"><span>{label}</span><small className="setting-source">{source}</small></div>
    <div className="setting-control">{children}
      <button className="custom-reset" onClick={reset}>{source === '项目覆盖' ? '使用全局设置' : '恢复默认'}</button>
    </div>
  </div>;
}

function revealTerminalForm(form: HTMLFormElement | null) {
  form?.scrollIntoView({ block: 'nearest' });
}

export function TerminalSettings({ settings, projectId, busy, write, draft, edit }: {
  settings: SettingsSnapshot; projectId?: string; busy: boolean;
  write: (values: Record<string, unknown>, unset?: string[]) => Promise<unknown>;
  draft: TerminalDraft | null; edit: (draft: TerminalDraft | null) => void;
}) {
  const { profiles, error } = useTerminalProfiles(projectId, settings.revision);
  const custom = (settings.global['terminal.profiles'] ?? []) as CustomProfile[];
  const [problem, setProblem] = useState('');
  const [deleting, setDeleting] = useState('');
  const values = settings.effective;
  const patch = (key: string, value: string | number) => void write({ [key]: value });
  const field = (key: string) => ({
    reset: () => void write({}, [key]),
    source: settings.sources[key] === 'project' ? '项目覆盖' : settings.sources[key] === 'global' ? '全局默认' : '应用默认',
  });
  const preferred = String(values['terminal.defaultProfile'] ?? '');
  const font = String(values['terminal.fontFamily'] ?? '');
  const limit = Number(values['terminal.scrollback'] ?? 10000);
  const begin = (p?: CustomProfile) => {
    setProblem('');
    setDeleting('');
    edit(terminalDraftFor(p?.id ?? 'custom:' + crypto.randomUUID(), p));
  };
  const save = async () => {
    if (!draft) return;
    setProblem('');
    try {
      await write({ 'terminal.profiles': updatedProfiles(draft, custom) });
      edit(null);
    } catch (e) { setProblem(e instanceof Error ? e.message : String(e)); }
  };

  return <div className="terminal-settings">
    <Field label="默认终端" {...field('terminal.defaultProfile')}>
      <select aria-label="默认终端" value={preferred} disabled={busy}
        onChange={e => patch('terminal.defaultProfile', e.target.value)}>
        <option value="">自动选择</option>
        {preferred && !profiles.some(p => p.id === preferred) && <option value={preferred} disabled>配置不可用</option>}
        {profiles.map(p => <option key={p.id} value={p.id} disabled={!p.available}>
          {p.name}{!p.available && '（不可用）'}
        </option>)}
      </select>
    </Field>
    {error && <p className="setting-note-error" role="alert">{error}</p>}
    <section className="settings-group">
      <div className="terminal-config-heading">
        <h3 className="settings-group-label">自定义终端</h3>
        {!draft && <button disabled={busy} onClick={() => begin()}><Plus size={14} />添加配置</button>}
      </div>
      <p>配置保存在本机，所有项目都可选用。更改启动参数后，新建会话时生效。</p>
      {custom.map(p => <div className="terminal-config-item" key={p.id}>
        <Terminal size={15} />
        <div><strong>{p.name}</strong><small title={p.executable}>{p.executable}</small></div>
        {deleting === p.id ? <>
          <span>删除后，引用它的默认设置会重置。</span>
          <button disabled={busy} onClick={() => setDeleting('')}>取消</button>
          <button className="danger" disabled={busy} onClick={() => {
            void write({ 'terminal.profiles': custom.filter(item => item.id !== p.id) })
              .then(() => setDeleting('')).catch(() => {});
          }}>确认删除</button>
        </> : <>
          <button aria-label={'编辑 ' + p.name} title="编辑" disabled={busy || !!draft} onClick={() => begin(p)}><Pencil size={14} /></button>
          <button aria-label={'删除 ' + p.name} title="删除" disabled={busy || !!draft} onClick={() => setDeleting(p.id)}><Trash2 size={14} /></button>
        </>}
      </div>)}
      {draft && <form ref={revealTerminalForm} className="terminal-config-form" onSubmit={e => { e.preventDefault(); void save(); }}>
        <label>终端名称<input autoFocus value={draft.name} maxLength={60} required onChange={e => edit({ ...draft, name: e.target.value })} /></label>
        <label>初始目录<input value={draft.cwd} placeholder="项目相对路径，默认 ." onChange={e => edit({ ...draft, cwd: e.target.value })} /></label>
        <label className="wide">可执行文件<input required value={draft.executable} placeholder="填写 Shell 程序的绝对路径"
          onChange={e => edit({ ...draft, executable: e.target.value })} /></label>
        <label>启动参数<textarea rows={3} value={draft.args} placeholder="每行一个参数，含空格也无需加引号"
          onChange={e => edit({ ...draft, args: e.target.value })} /></label>
        <label>环境变量<textarea rows={3} value={draft.env} placeholder="每行一个 KEY=VALUE"
          onChange={e => edit({ ...draft, env: e.target.value })} /></label>
        <small className="wide">参数和环境变量以明文保存在本机，请勿填写密码或令牌。</small>
        {problem && <div className="wide setting-note-error" role="alert">{problem}</div>}
        <div className="wide settings-button-row">
          <button type="button" disabled={busy} onClick={() => edit(null)}>取消</button>
          <button className="filled" type="submit" disabled={busy}>保存终端配置</button>
        </div>
      </form>}
    </section>
    <section className="settings-group">
      <h3 className="settings-group-label">显示与滚动</h3>
      <Field label="终端字体" {...field('terminal.fontFamily')}>
        <input aria-label="终端字体" key={font} defaultValue={font} placeholder="跟随编辑器" maxLength={128}
          onBlur={e => { if (font !== e.target.value.trim()) patch('terminal.fontFamily', e.target.value.trim()); }}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
      </Field>
      <Field label="终端字号" {...field('terminal.fontSize')}>
        <select aria-label="终端字号" value={Number(values['terminal.fontSize'] ?? 0)} disabled={busy}
          onChange={e => patch('terminal.fontSize', Number(e.target.value))}>
          <option value={0}>跟随编辑器</option>
          {Array.from({ length: 33 }, (_, i) => i + 8).map(n => <option key={n} value={n}>{n} px</option>)}
        </select>
      </Field>
      <Field label="光标样式" {...field('terminal.cursorStyle')}>
        <select aria-label="光标样式" value={String(values['terminal.cursorStyle'] ?? 'block')} disabled={busy}
          onChange={e => patch('terminal.cursorStyle', e.target.value)}>
          <option value="block">方块</option><option value="bar">竖线</option><option value="underline">下划线</option>
        </select>
      </Field>
      <Field label="历史滚动行数" {...field('terminal.scrollback')}>
        <input type="number" key={limit} aria-label="历史滚动行数" min={0} max={100000} step={1} defaultValue={limit}
          onBlur={e => {
            if (!e.target.value || !e.target.validity.valid) e.target.value = String(limit);
            else if (e.target.valueAsNumber !== limit) patch('terminal.scrollback', e.target.valueAsNumber);
          }} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
      </Field>
    </section>
  </div>;
}
