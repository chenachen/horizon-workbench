import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Terminal } from "@xterm/xterm";
import {
  Check, ChevronDown, ChevronUp, CircleAlert, CircleCheck, ClipboardPaste, CodeXml, Columns2, Copy, Ellipsis,
  Eraser, Folder, PanelTop, Pencil, Plus, RotateCcw, ScrollText, Search, Settings2, SquareDashed,
  Terminal as ShellIcon, Trash2, X,
} from "lucide-react";
import { platform } from "../../platform";
import { call } from "../../bridge";
import type { SettingsSnapshot } from "../settings/AppearanceProvider";
import { terminalOptions, type ProfileInfo } from "./terminalProfiles";
import { TerminalView } from "./TerminalView";
import { TerminalFind } from "./TerminalFind";
import { atButton, TerminalMenu, type MenuPosition } from "./TerminalMenu";
import { PaneDivider } from "./PaneDivider";
import { sessionStatus, useTerminalSessions, type Session } from "./terminalSessions";
import "./terminal.css";

type Props = {
  projectId: string;
  projectName?: string;
  visible: boolean;
  createRequested: boolean;
  onCreated: () => void;
  newShortcut: string;
  onOpenLauncher: () => void;
  onTerminalSettings: () => void;
  settings: SettingsSnapshot | null;
  onClose: () => void;
  onError?: (message: string) => void;
};
type Menu = {
  kind: "profiles" | "defaults" | "actions" | "rename" | "sessions" | "context";
  at: MenuPosition;
  target?: Session;
};
const mac = platform === "macos";
const splitShortcut = mac ? "⌘ \\" : "Ctrl + Shift + 5";

function details(p: Session) {
  return [p.cwd, "PID " + p.pid, sessionStatus(p)].join("\n");
}
function closeAction(p: Session) {
  return p.logOnly ? "关闭日志" : p.state === "exited" ? "关闭会话" : "结束终端";
}

export function TerminalPanel({
  projectId, projectName, visible, createRequested, onCreated, newShortcut, onOpenLauncher, onClose, onError, settings, onTerminalSettings,
}: Props) {
  const model = useTerminalSessions(projectId, settings, onError);
  const options = useMemo(() => terminalOptions(settings?.effective), [settings]);
  const [defaultScope, setDefaultScope] = useState<"global" | "project">("global");
  const { profiles, items, groups, active, panes, name, busy, select, create, split, report } = model;
  const activeId = active?.terminalSessionId;
  const cwd = activeId && model.launchFor(activeId)?.cwd;
  const panel = useRef<HTMLElement>(null);
  const terminals = useRef(new Map<string, Terminal>());
  const [menu, setMenu] = useState<Menu>();
  const [directory, setDirectory] = useState("");
  const [maximized, setMaximized] = useState(false);
  const [find, setFind] = useState<Terminal>();
  const [visited, setVisited] = useState<string[]>([]);
  const paneKey = panes.map(p => p.terminalSessionId).join(",");
  const target = menu?.target ?? active;
  const targetId = target?.terminalSessionId;
  const terminal = targetId ? terminals.current.get(targetId) : undefined;

  const focus = useCallback((id?: string) => {
    if (!panel.current?.clientHeight) return;
    if (id) terminals.current.get(id)?.focus();
    else panel.current.querySelector<HTMLElement>(".terminal-empty button")?.focus();
  }, []);
  const register = useCallback((id: string, instance?: Terminal) => {
    if (!instance) { terminals.current.delete(id); return; }
    terminals.current.set(id, instance);
    if (instance.element?.closest(".terminal-pane[data-active=true]") &&
        !document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]')) focus(id);
  }, [focus]);

  useEffect(() => {
    const reveal = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.projectId !== projectId) return;
      setFind(undefined);
      setMenu(undefined);
      const terminal = terminals.current.get(detail.terminalSessionId);
      terminal?.scrollToBottom();
      if (activeId === detail.terminalSessionId) focus(activeId);
    };
    window.addEventListener("horizon:open-terminal", reveal);
    return () => window.removeEventListener("horizon:open-terminal", reveal);
  }, [projectId, activeId, focus]);

  useEffect(() => {
    if (!createRequested || !visible) return;
    onCreated();
    void create();
  }, [createRequested, visible]);

  useLayoutEffect(() => {
    if (!visible) {
      setMaximized(false);
      setMenu(undefined);
      setFind(undefined);
      return;
    }
    if (!find || !activeId || find !== terminals.current.get(activeId)) {
      setFind(undefined);
      focus(activeId);
    }
    panel.current?.querySelector(".terminal-row[data-active=true]")?.scrollIntoView({ block: "nearest" });
  }, [activeId, visible, model.loading, focus]);

  useLayoutEffect(() => {
    // Keep recently visited xterms mounted, including their scroll positions.
    // Older panes can be reconstructed from the host's bounded output buffer.
    const ids = panes.map(p => p.terminalSessionId);
    setVisited(previous => [...ids, ...previous.filter(id => !ids.includes(id)).slice(0, 5)]);
    const shown = [...(panel.current?.querySelectorAll<HTMLElement>(".terminal-pane:not([hidden])") ?? [])];
    if (shown.some(el => el.dataset.split !== paneKey)) {
      for (const el of shown) {
        el.dataset.split = paneKey;
        el.style.removeProperty("flex-grow");
      }
    }
  }, [paneKey]);

  const choose = (p: Session) => {
    select(p.terminalSessionId);
    setMenu(undefined);
    focus(p.terminalSessionId);
  };
  const close = (p: Session) => {
    if (p !== active) focus(activeId);
    return model.close(p);
  };
  const show = (kind: Menu["kind"], button: HTMLElement, target?: Session) => {
    if (menu?.at.anchor === button) dismiss(true);
    else setMenu({ kind, target, at: atButton(button) });
  };

  const dismiss = (restore: boolean) => {
    setMenu(undefined);
    if (restore) focus(activeId);
  };
  const saveDefault = async (id?: string) => {
    if (!settings) return;
    const scoped = defaultScope === "project" ? projectId : undefined;
    dismiss(true);
    try {
      await call("settings_patch", {
        scope: defaultScope, projectId: scoped, expectedRevision: settings.revision,
        set: id ? { "terminal.defaultProfile": id } : {},
        unset: id ? [] : ["terminal.defaultProfile"],
      }, scoped);
      window.dispatchEvent(new Event("horizon:settings-changed"));
    } catch (e) { report(e); }
  };
  const launch = (profile?: ProfileInfo) => {
    dismiss(false);
    void create({ shellRef: profile?.id, cwd: directory.trim() || undefined });
    setDirectory("");
  };
  const toggleSize = () => {
    setMaximized(value => !value);
    focus(activeId);
  };
  const editor = () => {
    setMaximized(false);
    requestAnimationFrame(() => {
      const region = document.querySelector<HTMLElement>(".editor-region");
      const controls = region?.querySelectorAll<HTMLElement>(".cm-content, button:enabled, [tabindex='0']");
      const visible = [...(controls ?? [])].filter(el => el.getClientRects().length);
      (visible.find(el => el.matches(".cm-content")) ?? visible[0])?.focus();
    });
  };
  const search = () => {
    const current = targetId && terminals.current.get(targetId);
    if (!current) return;
    dismiss(false);
    setFind(current);
    panel.current?.querySelector<HTMLInputElement>(".terminal-find input")?.select();
  };
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (menu || e.nativeEvent.isComposing) return;
    const key = e.key.toLowerCase();
    const mod = mac ? e.metaKey : e.ctrlKey;
    if (e.key === "F6" && !e.shiftKey) editor();
    else if (!active) return;
    else if (mod && key === "f" && !e.shiftKey) search();
    else if (e.target instanceof HTMLInputElement) return;
    else if (mac ? e.metaKey && key === "\\" : e.ctrlKey && e.shiftKey && e.code === "Digit5") {
      if (!e.repeat) void split(active);
    } else if (mac ? e.metaKey && e.shiftKey && ["BracketLeft", "BracketRight"].includes(e.code)
      : e.ctrlKey && ["PageUp", "PageDown"].includes(e.key)) {
      const delta = e.key === "PageUp" || e.code === "BracketLeft" ? -1 : 1;
      choose(groups[(groups.indexOf(panes) + delta + groups.length) % groups.length][0]);
    } else if (panes.length > 1 && e.altKey && (!mac || e.metaKey) && ["ArrowLeft", "ArrowRight"].includes(e.key)) {
      const delta = e.key === "ArrowLeft" ? -1 : 1;
      choose(panes[(panes.indexOf(active) + delta + panes.length) % panes.length]);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const splitButton = (p: Session) => <button aria-label="拆分终端"
    title={"拆分终端 (" + splitShortcut + ")"} disabled={busy} onClick={() => void split(p)}>
    <Columns2 size={16} />
  </button>;
  const closeButton = (p: Session) => {
    const action = closeAction(p);
    return <button aria-label={action} title={action + " · " + name(p)} disabled={busy}
      onClick={() => void close(p)}>{p.logOnly ? <X size={16} /> : <Trash2 size={16} />}</button>;
  };
  const icon = (p: Session) => p.state !== "exited" ? (p.logOnly ? <ScrollText size={15} /> : <ShellIcon size={15} />)
    : p.exitCode ? <CircleAlert size={15} className="terminal-failed" /> : <CircleCheck size={15} />;
  const menuActions = (p: Session) => <>
    <button role="menuitem" onClick={() => setMenu({ ...menu!, kind: "rename", target: p })}>
      <Pencil size={15} />重命名
    </button>
    <button role="menuitem" disabled={busy} onClick={() => { dismiss(false); void split(p); }}>
      <Columns2 size={15} />拆分终端<kbd>{splitShortcut}</kbd>
    </button>
    {groups.some(g => g.length > 1 && g.includes(p)) &&
      <button role="menuitem" onClick={() => { choose(p); model.unsplit(p.terminalSessionId); }}>
        <PanelTop size={15} />移出分屏
      </button>}
    <button role="menuitem" disabled={busy} onClick={() => { dismiss(false); void close(p); }}>
      {p.logOnly ? <X size={15} /> : <Trash2 size={15} />}{closeAction(p)}
    </button>
  </>;
  const list = items.length > 1;

  return <section className="terminal-panel" ref={panel} aria-label="项目终端"
    data-maximized={maximized} data-multiple={list} onKeyDownCapture={onKey}>
    <div className="terminal-toolbar" onDoubleClick={e => {
      if (!(e.target as Element).closest("button")) toggleSize();
    }}>
      <strong>终端</strong>
      <span className="terminal-project" title={active?.cwd ?? projectName}>
        {projectName}{cwd && cwd !== "." && " / " + cwd}
      </span>
      {active && <button className="terminal-current" aria-label="终端会话" title={details(active)}
        aria-haspopup="menu" onClick={e => show(list ? "sessions" : "actions", e.currentTarget)}>
        {icon(active)}<span>{name(active)}</span>{list && <ChevronDown size={13} />}
      </button>}
      <div className="split-button">
        <button aria-label="新建终端" title={"新建终端" + (newShortcut ? " (" + newShortcut + ")" : "")}
          disabled={busy} onClick={e => void (e.altKey && active ? split(active) : create())}><Plus size={18} /></button>
        <button className="terminal-dropdown" aria-label="终端新建选项" title="选择 Shell 和工作目录"
          aria-haspopup="menu" aria-expanded={menu?.kind === "profiles"} onClick={e => show("profiles", e.currentTarget)}>
          <ChevronDown size={14} />
        </button>
      </div>
      {active && <div className="terminal-current-actions">{splitButton(active)}{closeButton(active)}</div>}
      <button aria-label="更多终端操作" title="更多终端操作" aria-haspopup="menu"
        onClick={e => show("actions", e.currentTarget)}><Ellipsis size={17} /></button>
      <span className="terminal-rule" />
      <button aria-label={maximized ? "还原终端面板" : "最大化终端面板"}
        title={maximized ? "还原终端面板" : "最大化终端面板"} onClick={toggleSize}>
        {maximized ? <ChevronDown size={17} /> : <ChevronUp size={17} />}
      </button>
      <button aria-label="隐藏终端面板" title="隐藏终端面板（保留进程）" onClick={onClose}><X size={16} /></button>
    </div>

    {model.error && <div role="alert" className="terminal-alert">
      <CircleAlert size={15} /><span>{model.error}</span>
      <button aria-label="关闭错误提示" onClick={model.clearError}><X size={14} /></button>
    </div>}
    <div className="terminal-body">
      {!active && <div className="terminal-empty">
        {model.loading ? "正在连接终端…" : <>
          <button disabled={busy} onClick={() => void create()}>
            <Plus size={16} />{busy ? "正在启动…" : "新建终端"}{newShortcut && <kbd>{newShortcut}</kbd>}
          </button>
          <span>{model.preferred?.name ?? "默认终端"} · {projectName}</span>
        </>}
      </div>}
      <div className="terminal-panes" hidden={!active}>
        {items.map(p => {
          const id = p.terminalSessionId;
          const shown = panes.includes(p);
          if (!shown && !visited.includes(id)) return null;
          const readOnly = !!p.logOnly || p.state !== "running" || p.exitCode != null;
          return <div key={id} hidden={!shown} className="terminal-pane" data-active={p === active}
            onFocus={() => { if (p !== active) select(id); }}
            onPointerDown={e => {
              if (e.button === 0 && (e.target as Element).closest(".process-xterm")) {
                if (p !== active) select(id);
                focus(id);
              }
            }}
            onContextMenu={e => {
              if (terminals.current.get(id)?.modes.mouseTrackingMode !== "none" && !e.shiftKey) return;
              e.preventDefault();
              select(id);
              setMenu({ kind: "context", target: p, at: { x: e.clientX, top: e.clientY, bottom: e.clientY, alignLeft: true } });
            }}>
            <TerminalView options={options} projectId={projectId} sessionId={id} readOnly={readOnly} logOnly={p.logOnly} register={register} onError={report} />
            {readOnly && <div className="terminal-exit" role="status">
              {icon(p)}<span>{sessionStatus(p)} · 只读</span>
              {p.state === "exited" && (p.owner.launchRunId ?
                <button onClick={onOpenLauncher}>启动方案</button> :
                <button disabled={busy} onClick={() => void create(model.launchFor(id))}>
                  <RotateCcw size={13} />新建会话
                </button>)}
            </div>}
            {shown && p !== panes.at(-1) && <PaneDivider />}
          </div>;
        })}
        {find && <TerminalFind terminal={find} onClose={() => { setFind(undefined); focus(activeId); }} />}
      </div>
      {list && <div className="terminal-list" aria-label="终端会话列表" role="group">
        {groups.map(group => <div key={group[0].terminalSessionId} className="terminal-group">
          {group.map((p, i) => <div className="terminal-row" key={p.terminalSessionId} data-active={p === active}
            title={details(p)} onContextMenu={e => {
              e.preventDefault();
              setMenu({ kind: "actions", target: p, at: { x: e.clientX, top: e.clientY, bottom: e.clientY } });
            }}>
            <button className="terminal-tab" aria-pressed={p === active}
              onClick={e => e.altKey ? void split(p) : choose(p)}
              onKeyDown={e => {
                if (e.key === "Delete") void close(p);
                if (e.key === "F2") show("rename", e.currentTarget, p);
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const tabs = panel.current!.querySelectorAll<HTMLElement>(".terminal-tab");
                  tabs[(items.indexOf(p) + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
                }
              }}>
              {group.length > 1 && <span className="terminal-branch">{i === 0 ? "┌" : i === group.length - 1 ? "└" : "├"}</span>}
              {icon(p)}<span className="terminal-name">{name(p)}</span>
            </button>
            <div className="terminal-row-actions">{splitButton(p)}{closeButton(p)}</div>
          </div>)}
        </div>)}
      </div>}
    </div>
    {menu && <TerminalMenu key={menu.kind} label="终端菜单" position={menu.at} dismiss={dismiss}>
      {menu.kind === "profiles" ? <>
        <label><Folder size={14} />工作目录
          <input type="text" aria-label="新终端工作目录" value={directory} placeholder="使用配置目录"
            onChange={e => setDirectory(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                launch();
              }
            }} />
        </label>
        <hr />
        {model.profilesError && <p role="alert">{model.profilesError}</p>}
        {profiles.map(profile =>
          <button key={profile.id} role="menuitem" disabled={busy || !profile.available}
            title={profile.available ? profile.name : "程序不存在，请检查终端配置"}
            onClick={() => launch(profile)}>
            <ShellIcon size={15} /><span>{profile.name}</span>
            {!profile.available ? <kbd>不可用</kbd> : profile === model.preferred && <kbd>默认</kbd>}
          </button>)}
        <hr />
        <button role="menuitem" disabled={!settings} onClick={() => {
          setDefaultScope(settings?.sources["terminal.defaultProfile"] === "project" ? "project" : "global");
          setMenu({ ...menu, kind: "defaults" });
        }}><Check size={15} />选择默认终端…</button>
        <button role="menuitem" onClick={() => { dismiss(false); onTerminalSettings(); }}>
          <Settings2 size={15} />配置终端设置…
        </button>
      </> : menu.kind === "defaults" ? <>
        <div className="terminal-scope">
          <button aria-pressed={defaultScope === "global"} onClick={() => setDefaultScope("global")}>全局默认</button>
          <button aria-pressed={defaultScope === "project"} onClick={() => setDefaultScope("project")}>当前项目</button>
        </div>
        <hr />
        <button role="menuitem" onClick={() => void saveDefault()}>
          {defaultScope === "global" ? "自动选择" : "使用全局设置"}
          {!settings?.[defaultScope === "global" ? "global" : "overrides"]?.["terminal.defaultProfile"] && <Check size={14} />}
        </button>
        {profiles.map(profile => <button key={profile.id} role="menuitem"
          disabled={!profile.available} onClick={() => void saveDefault(profile.id)}>
          <ShellIcon size={15} /><span>{profile.name}</span>
          {settings?.[defaultScope === "global" ? "global" : "overrides"]?.["terminal.defaultProfile"] === profile.id && <Check size={14} />}
        </button>)}
      </> : menu.kind === "rename" && target ?
        <form onSubmit={e => {
          e.preventDefault();
          model.rename(target.terminalSessionId, new FormData(e.currentTarget).get("name") as string);
          dismiss(true);
        }}>
          <input type="text" data-initial name="name" aria-label="终端名称" maxLength={60} defaultValue={name(target)} />
          <button type="submit" aria-label="确定重命名"><Check size={15} /></button>
        </form>
      : menu.kind === "sessions" ? items.map(p =>
        <button key={p.terminalSessionId} role="menuitem" title={details(p)} onClick={() => choose(p)}>
          {icon(p)}<span>{name(p)}</span><kbd>{p.pid}</kbd>{p === active && <Check size={14} />}
        </button>)
      : <>
        {terminal && menu.kind === "context" && <>
          <button role="menuitem" disabled={!terminal.hasSelection()} onClick={() => {
            void navigator.clipboard.writeText(terminal.getSelection()).catch(report); dismiss(true);
          }}><Copy size={15} />复制<kbd>{mac ? "⌘ C" : "Ctrl + C"}</kbd></button>
          <button role="menuitem" disabled={target?.logOnly || target?.state !== "running"} onClick={() => {
            void navigator.clipboard.readText().then(text => terminal.paste(text)).catch(report); dismiss(true);
          }}><ClipboardPaste size={15} />粘贴<kbd>{mac ? "⌘ V" : "Ctrl + V"}</kbd></button>
          <button role="menuitem" onClick={() => { terminal.selectAll(); dismiss(true); }}><SquareDashed size={15} />全选</button>
          <hr />
        </>}
        {terminal && <>
          <button role="menuitem" onClick={() => { if (target) choose(target); search(); }}>
            <Search size={15} />查找<kbd>{mac ? "⌘ F" : "Ctrl + F"}</kbd>
          </button>
          <button role="menuitem" onClick={() => { terminal.clear(); dismiss(true); }}>
            <Eraser size={15} />清除终端
          </button>
        </>}
        {target && <>{menuActions(target)}<hr /></>}
        <button role="menuitem" onClick={() => { dismiss(false); onOpenLauncher(); }}>
          <Settings2 size={15} />启动方案
        </button>
        <button role="menuitem" onClick={() => { dismiss(false); editor(); }}><CodeXml size={15} />返回编辑器<kbd>F6</kbd></button>
      </>}
    </TerminalMenu>}
  </section>;
}
