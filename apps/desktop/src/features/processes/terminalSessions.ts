import { useCallback, useEffect, useRef, useState } from "react";
import { call, onEvent } from "../../bridge";
import { defaultProfile, useTerminalProfiles } from "./terminalProfiles";
import type { SettingsSnapshot } from "../settings/AppearanceProvider";
import { task, useError } from "./processUtils";

export type Session = {
  terminalSessionId: string;
  title: string;
  cwd: string;
  pid: number;
  state: string;
  logOnly?: boolean;
  exitCode?: number | null;
  owner: { projectId: string; launchRunId?: string };
};
type HostProcess = Omit<Session, "terminalSessionId" | "logOnly"> & {
  processInstanceId: string;
  terminalSessionId?: string | null;
};

type Launch = { cwd?: string; shellRef?: string };
type Tab = { group?: string; name?: string; launch?: Launch; closed?: boolean };
type Layout = { selected?: string; tabs: Record<string, Tab> };

// The host owns processes and their bounded history. Only keep presentation
// choices here so switching projects never starts or stops a shell.
const layouts = new Map<string, Layout>();

export function openTerminalSession(projectId: string, terminalSessionId: string, reveal = [terminalSessionId]) {
  const tabs = { ...layouts.get(projectId)?.tabs };
  for (const id of reveal) tabs[id] = { ...tabs[id], closed: false };
  layouts.set(projectId, { selected: terminalSessionId, tabs });
  window.dispatchEvent(new CustomEvent("horizon:open-terminal", {
    detail: { projectId, terminalSessionId },
  }));
}

// The host can stream a pipe's output by process ID. Only expose those
// read-only tabs when requested, without treating them as interactive PTYs.
function visibleSessions(items: HostProcess[], projectId: string, tabs: Layout["tabs"]): Session[] {
  const sessions: Session[] = [];
  for (const p of items) {
    if (p.owner.projectId !== projectId) continue;
    if (p.terminalSessionId) sessions.push({ ...p, terminalSessionId: p.terminalSessionId });
    else if (p.owner.launchRunId && tabs[p.processInstanceId]) {
      sessions.push({ ...p, terminalSessionId: p.processInstanceId, logOnly: true });
    }
  }
  return sessions;
}

export function sessionTitle(session: Session) {
  if (session.owner.launchRunId) return session.title;
  const shell = session.title.replace(/\.exe$/i, "");
  if (shell === "powershell") return "PowerShell";
  if (shell === "cmd") return "命令提示符";
  if (shell === "pwsh") return "PowerShell 7";
  return shell;
}

export function sessionStatus(session: Session) {
  if (session.state === "stopping") return "正在停止";
  if (session.state === "exited") return session.exitCode == null
    ? "已退出" : "已退出 · 退出码 " + session.exitCode;
  return "运行中";
}

export function groupSessions(items: Session[], tabs: Layout["tabs"]) {
  const groups = new Map<string, Session[]>();
  for (const item of items) {
    const id = item.terminalSessionId;
    const tab = tabs[id];
    if (tab?.closed && (item.logOnly || item.state === "exited")) continue;
    const group = tab?.group ?? id;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(item);
  }
  return [...groups.values()];
}

export function useTerminalSessions(projectId: string, settings: SettingsSnapshot | null, onError?: (message: string) => void) {
  const [layout, setLayout] = useState<Layout>(() => layouts.get(projectId) ?? { tabs: {} });
  const [sessions, setSessions] = useState<Session[]>();
  const { profiles, error: profilesError } = useTerminalProfiles(projectId, settings?.revision);
  const preferred = defaultProfile(profiles, settings);
  const [busy, setBusy] = useState(false);
  const { error, setError, report } = useError(onError);
  const latest = useRef(0);
  const mounted = useRef(false);
  const pending = useRef(false);
  const changingSessions = useRef(false);

  const reload = useCallback(async () => {
    const request = ++latest.current;
    const current = layouts.get(projectId);
    const { items } = await call<{ items: HostProcess[] }>("process_list", {}, projectId);
    if (!mounted.current || request !== latest.current) return;
    const projectSessions = visibleSessions(items, projectId, current?.tabs ?? {});
    setSessions(projectSessions);
    // The host evicts older history. Discard the associated tab metadata too.
    if (current && current === layouts.get(projectId)) {
      const available = new Set(projectSessions.map(p => p.terminalSessionId));
      if (current.selected && current.tabs[current.selected]?.closed === false && !available.has(current.selected)) {
        setError("这次运行的日志已超出保留范围。");
      }
      const entries = Object.entries(current.tabs);
      if (entries.some(([id]) => !available.has(id))) {
        const tabs = Object.fromEntries(entries.filter(([id]) => available.has(id)));
        const next = { ...current, tabs };
        layouts.set(projectId, next);
        setLayout(next);
      }
    }
  }, [projectId, setError]);

  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    const refresh = () => void reload().catch(e => {
      if (!disposed) {
        setSessions(previous => previous ?? []);
        report(e);
      }
    });
    const listener = onEvent<HostProcess>("horizon.process.v1", (p) => {
      // Create/stop emit their own lifecycle events. The post-operation list
      // below covers those events and sees the updated split/selection metadata.
      if (!disposed && !changingSessions.current && p.owner.projectId === projectId &&
          (p.terminalSessionId || layouts.get(projectId)?.tabs[p.processInstanceId])) refresh();
    });
    void listener.then(() => { if (!disposed) refresh(); }).catch(e => {
      if (!disposed) { report(e); refresh(); }
    });
    const open = (event: Event) => {
      if ((event as CustomEvent).detail.projectId !== projectId) return;
      setError("");
      setLayout(layouts.get(projectId)!);
      refresh();
    };
    window.addEventListener("horizon:open-terminal", open);
    return () => {
      disposed = true;
      mounted.current = false;
      ++latest.current;
      window.removeEventListener("horizon:open-terminal", open);
      void listener.then(close => close()).catch(() => {});
    };
  }, [projectId, reload, report, setError]);

  const groups = groupSessions(sessions ?? [], layout.tabs);
  const items = groups.flat();
  const active = items.find(p => p.terminalSessionId === layout.selected)
    ?? [...items].reverse().find(p => p.state === "running") ?? items.at(-1);
  const panes = groups.find(group => active && group.includes(active)) ?? [];
  const name = (p: Session) => layout.tabs[p.terminalSessionId]?.name || sessionTitle(p);
  const update = (change: (next: Layout) => void) => {
    const current = layouts.get(projectId) ?? layout;
    const next = { ...current, tabs: { ...current.tabs } };
    change(next);
    layouts.set(projectId, next);
    if (mounted.current) setLayout(next);
  };
  const select = (id: string) => update(next => { next.selected = id; });
  const patch = (id: string, changes: Tab) => update(next => {
    next.tabs[id] = { ...next.tabs[id], ...changes };
  });

  const run = async (operation: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    changingSessions.current = true;
    try {
      try { await operation(); }
      catch (e) { if (mounted.current) report(e); }
      finally { changingSessions.current = false; }
      if (mounted.current) await reload();
    } catch (e) {
      if (mounted.current) report(e);
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const create = (launch: Launch = {}, splitFrom?: string) =>
    run(async () => {
      const { terminalSessionId: id, shellRef, cwd } = await call<{ terminalSessionId: string; shellRef: string; cwd: string }>(
        "terminal_create", launch, projectId,
      );
      update(next => {
        next.selected = id;
        const group = splitFrom && (next.tabs[splitFrom]?.group ?? splitFrom);
        next.tabs[id] = { launch: { shellRef: shellRef ?? launch.shellRef, cwd: cwd ?? launch.cwd }, group };
      });
    });

  const split = (p: Session) => {
    const id = p.terminalSessionId;
    return create(layout.tabs[id]?.launch, id);
  };

  const close = (p: Session) => run(async () => {
    const id = p.terminalSessionId;
    if (!p.logOnly && p.state !== "exited") {
      const result = await task<{ exited: boolean }>("terminal_stop", { terminalSessionId: id }, projectId);
      if (!result.exited) throw new Error("终端尚未停止，请重试");
    }
    update(next => {
      next.tabs[id] = { ...next.tabs[id], closed: true };
      if ((next.selected ?? active?.terminalSessionId) === id) {
        const index = items.indexOf(p);
        const neighbor = panes.find(other => other !== p) ?? items[index + 1] ?? items[index - 1];
        next.selected = neighbor?.terminalSessionId;
      }
    });
  });

  return {
    profiles, profilesError, preferred, groups, panes, items, active, name, select, create, split, close, busy, error, report,
    loading: !sessions && !error, clearError: () => setError(""),
    rename: (id: string, name: string) => patch(id, { name: name.trim() }),
    unsplit: (id: string) => patch(id, { group: crypto.randomUUID() }),
    launchFor: (id: string) => layout.tabs[id]?.launch,
  };
}
