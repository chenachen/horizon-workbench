import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, Check, Download, FileCode2, Pencil, Play, Plus, Save, ScrollText, Square, Trash2, Upload } from "lucide-react";
import { Modal } from "../../components/Modal";
import { usePluginEnabled } from "../plugins/service";
import { ScriptPicker, maxSteps } from "./ScriptPicker";
import { decode, task, useError } from "./processUtils";
import { openTerminalSession } from "./terminalSessions";
export { openTerminalSession };
export { TerminalPanel } from "./TerminalPanel";
import { useConfirmChanges, useFormState, type FormDirtyListener } from "../../components/UnsavedChanges";
import { defaultLaunchShell, platform } from "../../platform";
import {
  call,
  start,
  onEvent,
  errorMessage,
  type TaskHandle,
} from "../../bridge";
import "./processes.css";

type Props = { projectId: string; onError?: (error: string) => void };
type Ready = {
  kind: "processStarted" | "exit" | "tcp" | "http" | "stdout";
  codes?: number[];
  host?: string;
  port?: number;
  timeoutMs?: number;
  url?: string;
  statusCodes?: number[];
  pattern?: string;
};
export type Step = {
  stepId: string;
  title: string;
  dependsOn: string[];
  command:
    | { kind: "exec"; executable: string; args: string[] }
    | { kind: "shell"; shell: string; script: string };
  cwd: string;
  env: Record<string, string>;
  secretRefs: Record<string, string>;
  mode: "pipe" | "pty" | "terminal";
  lifecycle: "service" | "oneshot";
  ready: Ready;
  onReady?: { openTerminal?: boolean; openUrl?: string; autoOpenUrl?: boolean };
};
type Profile = {
  schemaVersion: 1;
  profileId: string;
  projectId: string;
  revision: number;
  name: string;
  requiredExtensions: { id: string; versionRange: string }[];
  failurePolicy: "stopStarted" | "keepRunning";
  steps: Step[];
};
type RunStep = {
  stepId: string;
  title: string;
  state: string;
  ready: boolean;
  verified?: boolean;
  pid?: number;
  processInstanceId?: string;
  terminalSessionId?: string;
  openTerminal?: boolean;
  error?: string;
  stopError?: string;
  url?: string;
  urlError?: string;
};
type Run = {
  launchRunId: string;
  createdAt: number;
  projectId: string;
  profileId: string;
  profileRevision: number;
  state: string;
  revision: number;
  steps: RunStep[];
};
type Plan = {
  planId: string;
  digest: string;
};
export type Candidate = {
  sourceFile: string;
  scriptName: string;
  originalCommand: string;
  cwd: string;
  suggestedStep: Step;
};
const openedTerminalSteps = new Set<string>();
const modeLabels = {
  terminal: "使用默认终端",
  pty: "直接运行（交互式 PTY）",
  pipe: "直接运行（日志管道）",
};
const labels: Record<string, string> = {
  running: "运行中",
  exited: "已退出",
  starting: "启动中",
  stopping: "停止中",
  stopped: "已停止",
  failed: "失败",
  partial: "部分运行",
  queued: "等待依赖",
  skipped: "未启动",
  completed: "已完成",
};

function stepStatus(step: RunStep) {
  const details = step.pid ? [`PID ${step.pid}`] : [];
  if (step.state === "starting" || step.state === "running") {
    if (!step.ready) details.push("尚未就绪");
    else details.push(step.verified ? "就绪已验证" : "运行中，未验证就绪");
  }
  return details.length ? <small>{details.join(" · ")}</small> : null;
}

function describeStep(step: Step) {
  const { command } = step;
  const program = command.kind === "shell" ? command.shell
    : command.args[0] === "run" && command.args[1] ? `${command.executable} run ${command.args[1]}` : command.executable;
  return `${program} · ${step.cwd === "." ? "项目根目录" : step.cwd}`;
}
type DraftIssue = { field: string; message: string; step?: number };

function newStep(terminalEnabled: boolean): Step {
  return {
    stepId: crypto.randomUUID(),
    title: "新进程",
    dependsOn: [],
    command: { kind: "exec", executable: "npm", args: ["run", "dev"] },
    cwd: ".",
    env: {},
    secretRefs: {},
    mode: terminalEnabled ? "terminal" : "pipe",
    lifecycle: "service",
    ready: { kind: "processStarted" },
  };
}
function newProfile(projectId: string, step: Step): Profile {
  return {
    schemaVersion: 1,
    profileId: crypto.randomUUID(),
    projectId,
    revision: 0,
    name: "开发环境",
    requiredExtensions: [],
    failurePolicy: "stopStarted",
    steps: [step],
  };
}
function useLauncher(projectId: string, onError?: Props["onError"]) {
  const source = useRef(Symbol("launcher")).current;
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [handle, setHandle] = useState<{ profileId: string; task: TaskHandle<Run> } | null>(null);
  const { error, setError, report } = useError(onError);
  const currentProject = useRef(projectId);
  currentProject.current = projectId;
  const reload = useCallback(async () => {
    const [profiles, runs] = await Promise.all([
      call<{ items: Profile[] }>("launch_profile_list", {}, projectId),
      call<{ items: Run[] }>("launch_list", {}, projectId),
    ]);
    if (currentProject.current !== projectId) return;
    setProfiles(profiles.items);
    setRuns((previous) => {
      const existing = new Map(previous.map((run) => [run.launchRunId, run]));
      return runs.items.map((run) =>
        (existing.get(run.launchRunId)?.revision ?? -1) > run.revision
          ? existing.get(run.launchRunId)!
          : run,
      );
    });
    setSelected((id) =>
      profiles.items.some((p) => p.profileId === id)
        ? id
        : (profiles.items[0]?.profileId ?? ""),
    );
  }, [projectId]);
  useEffect(() => {
    let disposed = false;
    let close: (() => void) | undefined;
    setProfiles([]);
    setRuns([]);
    setBusy(false);
    setError("");
    setHandle(null);
    const profilesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId: string; profileId?: string; source?: symbol }>).detail;
      if (detail.source === source || detail.projectId !== projectId || disposed) return;
      void reload()
        .then(() => {
          if (!disposed && detail.profileId) setSelected(detail.profileId);
        })
        .catch((error) => {
          if (!disposed) report(error);
        });
    };
    window.addEventListener("horizon:launch-profiles-changed", profilesChanged);
    void onEvent<Run>("horizon.launch.v1", (run) => {
      if (run.projectId !== projectId || disposed) return;
      setRuns((all) =>
        (all.find((r) => r.launchRunId === run.launchRunId)?.revision ?? -1) >=
        run.revision
          ? all
          : [...all.filter((r) => r.launchRunId !== run.launchRunId), run],
      );
      for (const step of run.steps) {
        const key = `${run.launchRunId}:${step.stepId}`;
        if (
          step.ready &&
          step.openTerminal &&
          step.terminalSessionId &&
          !openedTerminalSteps.has(key)
        ) {
          openedTerminalSteps.add(key);
          if (openedTerminalSteps.size > 256)
            openedTerminalSteps.delete(
              openedTerminalSteps.values().next().value!,
            );
          openTerminalSession(projectId, step.terminalSessionId);
        }
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else {
          close = fn;
          void reload().catch(report);
        }
      })
      .catch(report);
    return () => {
      disposed = true;
      close?.();
      window.removeEventListener("horizon:launch-profiles-changed", profilesChanged);
    };
  }, [projectId, reload, report, source]);
  const profile = profiles.find((p) => p.profileId === selected);
  const active = runs.find(
    (r) => r.profileId === selected && !["failed", "stopped"].includes(r.state),
  );
  const execute = async (plan: Plan, replacement?: string) => {
    setBusy(true);
    let operation: TaskHandle<Run> | null = null;
    try {
      const method = replacement ? "launch_restart" : "launch_start";
      const params = replacement
        ? {
            launchRunId: replacement,
            replacementPlanId: plan.planId,
            planDigest: plan.digest,
            approved: true,
          }
        : { planId: plan.planId, planDigest: plan.digest, approved: true };
      operation = await start<Run>(method, params, undefined, projectId);
      if (currentProject.current === projectId) setHandle({ profileId: selected, task: operation });
      await operation.result;
      await reload();
    } catch (e) {
      await reload().catch(() => {});
      // Both launch views have inline alerts. Avoid covering the retry button with a toast.
      if (currentProject.current === projectId) setError(errorMessage(e));
    } finally {
      setHandle(current => current?.task === operation ? null : current);
      if (currentProject.current === projectId) setBusy(false);
    }
  };
  const prepare = async (replacement?: string) => {
    if (!profile) return;
    setBusy(true);
    setError("");
    try {
      const prepared = await call<Plan>(
        "launch_prepare",
        { profileId: profile.profileId, profileRevision: profile.revision },
        projectId,
      );
      if (currentProject.current !== projectId) return;
      await execute(prepared, replacement);
    } catch (e) {
      if (currentProject.current === projectId) report(e);
    } finally {
      if (currentProject.current === projectId) setBusy(false);
    }
  };
  const stop = async (run: Run) => {
    setBusy(true);
    try {
      const result = await task<{ failed: string[] }>(
        "launch_stop",
        { launchRunId: run.launchRunId },
        projectId,
      );
      if (result.failed.length)
        throw new Error(`停止未确认：${result.failed.join(", ")}`);
      await reload();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };
  return {
    source,
    profiles,
    setProfiles,
    runs,
    selected,
    setSelected,
    profile,
    active,
    busy,
    error,
    setError,
    report,
    reload,
    prepare,
    stop,
    cancel: handle?.profileId === selected ? () => handle.task.cancel().catch(report) : undefined,
  };
}

export function LauncherToolbar({ projectId, onError, onConfigure }: Props & { onConfigure: () => void }) {
  const model = useLauncher(projectId, onError);
  const terminalEnabled = usePluginEnabled("horizon.terminal", projectId);
  const [log, setLog] = useState<{ runId: string; processId: string }>();
  const logRun = log && model.runs.find(r => r.projectId === projectId && r.launchRunId === log.runId);
  const run = model.active ?? model.runs.filter(r => r.profileId === model.selected)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  const steps = run?.steps.flatMap(step => {
    const id = (terminalEnabled && step.terminalSessionId) || step.processInstanceId;
    return id ? [{ id, state: step.state }] : [];
  }) ?? [];
  const target = steps.find(step => step.state === "starting")
    ?? steps.find(step => step.state === "running") ?? steps.at(-1);
  const showLogs = () => {
    if (!run || !target) return;
    if (terminalEnabled) {
      openTerminalSession(projectId, target.id, steps.map(step => step.id));
    } else {
      setLog({ runId: run.launchRunId, processId: target.id });
    }
  };
  if (!model.profiles.length && !run && !logRun && !model.error) {
    return <div className="process-launch-compact">
      <button onClick={onConfigure} title="配置项目启动方案">
        <Plus aria-hidden="true" size={13} />启动方案
      </button>
    </div>;
  }
  const logTitle = `查看「${model.profile?.name}」的运行日志`;
  return (
    <div className="process-launch-compact">
      <select
        aria-label="启动方案"
        title={model.profile?.name}
        disabled={!model.profiles.length}
        value={model.selected}
        onChange={(e) => model.setSelected(e.target.value)}
      >
        <option value="" disabled>
          {model.profiles.length ? "选择方案" : "在设置添加启动方案"}
        </option>
        {model.profiles.map((p) => (
          <option key={p.profileId} value={p.profileId}>
            {p.name}
          </option>
        ))}
      </select>
      {model.active ? (
        <button disabled={!target} title={logTitle} onClick={showLogs}>
          <ScrollText aria-hidden="true" size={13} />日志
        </button>
      ) : (
        <button disabled={model.busy || !model.profile} onClick={() => void model.prepare()}>
          <Play aria-hidden="true" size={11} fill="currentColor" />启动
        </button>
      )}
      {model.cancel ? (
        <button className="process-stop" onClick={model.cancel}>
          <Square aria-hidden="true" size={10} fill="currentColor" />取消启动
        </button>
      ) : model.active ? (
        <button
          className="process-stop"
          disabled={model.busy}
          onClick={() => void model.stop(model.active!)}
        >
          <Square aria-hidden="true" size={10} fill="currentColor" />停止
        </button>
      ) : target ? (
        <button title={logTitle} aria-label="查看上次运行日志" onClick={showLogs}>
          <ScrollText aria-hidden="true" size={13} />
        </button>
      ) : null}
      {model.error ? (
        <span role="alert" className="process-error" title={model.error}>
          {model.error}
        </span>
      ) : null}
      {log && logRun && createPortal(
        <Modal title="运行日志" wide onClose={() => setLog(undefined)}>
          <select aria-label="日志进程" value={log.processId}
            onChange={e => setLog({ ...log, processId: e.target.value })}>
            {logRun.steps.filter(s => s.processInstanceId).map(s =>
              <option key={s.stepId} value={s.processInstanceId}>{s.title}</option>)}
          </select>
          <ProcessLog projectId={projectId} processId={log.processId} report={model.report} />
        </Modal>, document.body)}
    </div>
  );
}

export function LauncherPanel({ projectId, onError, onDirtyChange, footer, reveal }: Props & {
  onDirtyChange?: FormDirtyListener;
  footer: HTMLDivElement | null;
  reveal: () => void;
}) {
  const model = useLauncher(projectId, onError);
  const terminalEnabled = usePluginEnabled("horizon.terminal", projectId);
  const [draft, setDraft] = useState<Profile | null>(null);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [problem, setProblem] = useState<DraftIssue>();
  const panel = useRef<HTMLElement>(null);
  const errorField = useRef("");
  const [saving, setSaving] = useState(false);
  const [log, setLog] = useState<string>();
  const [notice, setNotice] = useState("");
  const [warnings, setWarnings] = useState("");
  const [deleting, setDeleting] = useState<Profile | null>(null);
  const [initialDraft, setInitialDraft] = useState<Profile | null>(null);
  const visibleRuns = model.runs
    .filter(run => run.profileId === model.selected)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5);
  const failedStep = model.error && visibleRuns[0]?.steps.find(step => step.error === model.error);
  useEffect(() => {
    if (model.error && !model.busy && !draft) {
      const alert = panel.current?.querySelector('.process-error[role="alert"]');
      (alert?.closest(".process-run-step") ?? alert)?.scrollIntoView({ block: "nearest" });
    }
  }, [model.error, model.busy, failedStep, draft]);
  const draftDirty = !!draft && JSON.stringify(draft) !== JSON.stringify(initialDraft);
  const confirmChanges = useConfirmChanges();
  const focusEditor = (selector = ".profile-name") => {
    requestAnimationFrame(() => {
      const field = panel.current?.querySelector<HTMLElement>(selector);
      const step = field?.closest("details");
      if (step) step.open = true;
      field?.focus({ preventScroll: true });
      if (selector === ".profile-name") {
        panel.current?.closest(".settings-content")?.scrollTo({ top: 0 });
        if (field instanceof HTMLInputElement) field.select();
      } else field?.scrollIntoView({ block: "center" });
    });
  };
  const editDraft = () => {
    reveal();
    setPicking(false);
    focusEditor(errorField.current || ".profile-name");
  };
  const clearProblem = () => {
    errorField.current = "";
    setProblem(undefined);
  };
  const resetDraft = () => {
    clearProblem();
    setWarnings("");
    setPicking(false);
    setDraft(null);
    setInitialDraft(null);
  };
  const beginEditing = (profile: Profile) => {
    clearProblem();
    model.setError("");
    setInitialDraft(profile);
    setDraft(profile);
    setNotice("");
    focusEditor();
  };
  useEffect(() => {
    resetDraft();
    setCandidates(null);
    setLog(undefined);
    setNotice("");
    setDeleting(null);
  }, [projectId]);
  const save = async () => {
    if (!draft || saving) return;
    clearProblem();
    setSaving(true);
    model.setError("");
    setNotice("");
    try {
      const invalid = (field: string, message: string, step?: number): never => {
        setProblem({ field, message, step });
        errorField.current = (step === undefined ? "" : `[data-step="${step}"] `) + "." + field;
        throw new Error(message);
      };
      if (!draft.name.trim()) invalid("profile-name", "请填写方案名称");
      if (!draft.steps.length) invalid("add-process", "请至少添加一个进程");
      draft.steps.forEach((step, i) => {
        const command = step.command;
        if (command.kind === "exec" && !command.executable.trim()) invalid("step-program", `进程 ${i + 1} 需要填写可执行程序`, i);
        if (command.kind === "shell" && !command.script.trim()) invalid("step-script", `进程 ${i + 1} 需要填写脚本`, i);
        if (step.ready.kind === "tcp" && (!step.ready.port || !Number.isInteger(step.ready.port) || step.ready.port > 65535 || step.ready.port < 1)) {
          invalid("step-port", `进程 ${i + 1} 的端口应在 1 到 65535 之间`, i);
        }
      });
      const saved = await call<Profile>(
        "launch_profile_save",
        { profile: draft, expectedRevision: draft.revision || null },
        projectId,
      );
      model.setProfiles(profiles => [...profiles.filter(profile => profile.profileId !== saved.profileId), saved]);
      model.setSelected(saved.profileId);
      resetDraft();
      setNotice(`已保存「${saved.name}」 · ${saved.steps.length} 个进程`);
      requestAnimationFrame(() => panel.current?.closest(".settings-content")?.scrollTo({ top: 0 }));
      window.dispatchEvent(new CustomEvent("horizon:launch-profiles-changed", {
        detail: { projectId, profileId: saved.profileId, source: model.source },
      }));
      await model.reload().catch(error => model.report(`方案已保存，但列表刷新失败：${errorMessage(error)}`));
    } catch (error) {
      if (!errorField.current) setProblem({ field: "", message: errorMessage(error) });
      throw error;
    } finally {
      setSaving(false);
    }
  };
  const form = useFormState(draft && draftDirty ? [{
    label: "启动方案", name: draft.name.trim() || "未命名方案", detail: `${draft.steps.length} 个进程 · 保存不会启动进程`, save, edit: editDraft,
  }] : [], saving && !!draft, onDirtyChange);
  const submit = () => { void save().catch(editDraft); };
  const canSave = !!draft && (!draft.revision || draftDirty) && !saving && !scanning;
  useEffect(() => {
    if (!footer || !draft) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(platform === "macos" ? event.metaKey : event.ctrlKey) || event.key.toLowerCase() !== "s" ||
          !(event.target instanceof HTMLElement) || !event.target.closest(".settings-panel") ||
          event.target.closest('[role="dialog"]')) return;
      event.preventDefault();
      if (canSave && !event.repeat) submit();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });
  const discover = async () => {
    setScanning(true);
    model.setError("");
    setNotice("");
    try {
      const data = await call<{ candidates: Candidate[]; warnings?: string[] }>(
        "launch_detect",
        {},
        projectId,
      );
      setCandidates(data.candidates);
      setPicking(true);
      setWarnings(data.warnings?.join(" ") ?? "");
    } catch (e) {
      model.report(e);
    } finally {
      setScanning(false);
    }
  };
  const remove = async () => {
    if (!deleting || saving) return;
    const profile = deleting;
    setSaving(true);
    model.setError("");
    try {
      for (const run of model.runs.filter(
        (r) => r.profileId === profile.profileId && !["failed", "stopped"].includes(r.state),
      )) {
        const stopped = await task<{ failed: string[] }>(
          "launch_stop",
          { launchRunId: run.launchRunId },
          projectId,
        );
        if (stopped.failed.length)
          throw new Error(`停止未确认，方案已保留：${stopped.failed.join(", ")}`);
      }
      await call(
        "launch_profile_delete",
        {
          profileId: profile.profileId,
          expectedRevision: profile.revision,
        },
        projectId,
      );
      await model.reload();
      setDeleting(null);
      window.dispatchEvent(new CustomEvent("horizon:launch-profiles-changed", {
        detail: { projectId, source: model.source },
      }));
    } catch (e) {
      model.report(e);
    } finally {
      setSaving(false);
    }
  };
  const transfer = async (purpose: "import" | "export") => {
    setSaving(true);
    model.setError("");
    try {
      const picked = await call<{ selectionToken: string | null }>(
        "launch_profile_pick",
        { purpose },
        projectId,
      );
      if (!picked.selectionToken) return;
      if (purpose === "import") {
        const imported = await call<{ profile: Profile; warnings: string[] }>(
          "launch_profile_import",
          { selectionToken: picked.selectionToken },
          projectId,
        );
        setInitialDraft(null);
        setDraft(imported.profile);
        focusEditor();
        setNotice("");
        setWarnings(imported.warnings.join(" "));
      } else if (model.profile) {
        await call(
          "launch_profile_export",
          {
            profileId: model.profile.profileId,
            profileRevision: model.profile.revision,
            selectionToken: picked.selectionToken,
          },
          projectId,
        );
        setNotice("方案已导出；凭据引用和敏感环境变量已脱敏。");
      }
    } catch (e) {
      model.report(e);
    } finally {
      setSaving(false);
    }
  };
  const openPicker = () => {
    if (candidates) setPicking(true);
    else void discover();
  };
  const addScript = (candidate: Candidate) => {
    clearProblem();
    const step = { ...candidate.suggestedStep, stepId: crypto.randomUUID() };
    if (!draft) setInitialDraft(null);
    setDraft(draft
      ? { ...draft, steps: [...draft.steps, step] }
      : { ...newProfile(projectId, step), name: candidate.scriptName });
  };
  const undoScript = (step: Step, startedEmpty: boolean) => {
    if (!draft) return;
    const steps = draft.steps.filter(item => item !== step);
    if (startedEmpty && !steps.length) setDraft(null);
    else setDraft({ ...draft, steps, name: startedEmpty && draft.steps[0] === step ? steps[0].title : draft.name });
  };
  const scriptButton = <button disabled={saving || scanning} onClick={openPicker}
    className={!draft && !model.profiles.length ? "filled" : "tonal"}>
    <FileCode2 size={15}/>{scanning ? "正在扫描…" : draft ? "从脚本添加" : "发现脚本"}
  </button>;
  return (
    <section ref={panel} className="process-panel launcher-settings" aria-label="项目启动方案设置">
      {draft && footer && createPortal(<>
        <span className="launcher-summary" role="status">
          <strong>{draft.name.trim() || "未命名方案"}</strong>
          <small>{draft.steps.length} 个进程{draftDirty ? " · 未保存" : ""}</small>
        </span>
        {picking && <button className="text-button" disabled={saving || scanning} onClick={editDraft}>查看草稿</button>}
        <button className="primary-button" disabled={!canSave} onClick={submit} title={platform === "macos" ? "保存方案 (⌘S)" : "保存方案 (Ctrl+S)"}>
          <Save size={15}/>{saving ? "正在保存…" : "保存方案"}
        </button>
      </>, footer)}
      {model.error && !failedStep && <p className="process-error" role="alert">{model.error}</p>}
      {notice && <p className="launcher-notice" role="status"><Check size={14}/>{notice}</p>}
      {warnings && <p className="process-meta" role="status">{warnings}</p>}
      {picking && candidates ? (
        <ScriptPicker candidates={candidates} steps={draft?.steps ?? []} hasDraft={!!draft}
          loading={scanning} busy={saving} refresh={discover} add={addScript} undo={undoScript}
          back={() => {
            setPicking(false);
            if (draft) focusEditor();
            else requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>(".process-heading button")?.focus());
          }}
        />
      ) : !draft ? (
        <div className="process-heading">
          <div>
            <h2>项目启动方案</h2>
            <p>从 package.json 选择脚本，或手动配置进程。保存方案不会启动进程。</p>
          </div>
          {scriptButton}
          <button disabled={saving || scanning} onClick={() => beginEditing(newProfile(projectId, newStep(terminalEnabled)))}><Plus size={15}/>新建方案</button>
          <button disabled={saving || scanning} onClick={() => void transfer("import")}><Download size={15}/>导入方案</button>
        </div>
      ) : null}
      {draft && !picking ? (
        <fieldset disabled={saving || scanning} className="profile-editor" onChange={clearProblem}>
          <div className="process-toolbar">
            <h3>{draft.revision ? "编辑方案" : "新建方案"}</h3>
            {scriptButton}
            <button className="custom-reset" onClick={async () => {
              if (await confirmChanges(form)) {
                resetDraft();
                setNotice("");
              }
            }}>取消</button>
          </div>
          <label>
            方案名称
            <input className="profile-name" aria-invalid={errorField.current === ".profile-name"}
              aria-label="方案名称" value={draft.name} placeholder="例如：本地开发"
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}/>
          </label>
          {problem && problem.step === undefined && <p className="process-error" role="alert">{problem.message}</p>}
          <details className="launcher-options" open={!!draft.requiredExtensions.length || draft.failurePolicy !== "stopStarted"}>
            <summary>失败处理与所需扩展</summary>
            <div className="process-grid">
              <label>失败处理
                <select value={draft.failurePolicy} onChange={(e) => setDraft({ ...draft, failurePolicy: e.target.value as Profile["failurePolicy"] })}>
                  <option value="stopStarted">停止本次已启动进程</option>
                  <option value="keepRunning">保留进程用于排错</option>
                </select>
              </label>
              <label>所需扩展（每行 ID@版本）
                <DraftTextarea value={draft.requiredExtensions.map(x => `${x.id}@${x.versionRange}`).join("\n")}
                  onValue={value => setDraft({
                    ...draft, requiredExtensions: value.split("\n").filter(Boolean).map(line => {
                      const [id, versionRange = "*"] = line.split("@");
                      return { id, versionRange };
                    }),
                  })} placeholder="horizon.terminal@*"/>
              </label>
            </div>
          </details>
          <div className="process-toolbar">
            <h3>进程 <small>{draft.steps.length} / {maxSteps}</small></h3>
            <button className="add-process" disabled={draft.steps.length >= maxSteps} onClick={() => {
              setDraft({ ...draft, steps: [...draft.steps, newStep(terminalEnabled)] });
              clearProblem();
              focusEditor(`[data-step="${draft.steps.length}"] input`);
            }}><Plus size={14}/>添加进程</button>
          </div>
          {draft.steps.map((step, index) => (
            <StepEditor
              key={step.stepId}
              issue={problem?.step === index ? problem : undefined}
              step={step}
              steps={draft.steps}
              index={index}
              onChange={(next) =>
                setDraft({
                  ...draft,
                  steps: draft.steps.map((s) =>
                    s.stepId === step.stepId ? next : s,
                  ),
                })
              }
              onMove={offset => {
                const steps = [...draft.steps];
                steps.splice(index, 1);
                steps.splice(index + offset, 0, step);
                setDraft({ ...draft, steps });
                clearProblem();
              }}
              onDelete={() => {
                setDraft({ ...draft, steps: draft.steps.filter(s => s.stepId !== step.stepId) });
                clearProblem();
              }}
            />
          ))}
          {!draft.steps.length && <p className="process-meta">从项目脚本添加，或点击“添加进程”配置命令。</p>}
        </fieldset>
      ) : null}
      {model.profiles.length > 0 && !draft && !picking && (
        <div className="process-card launcher-saved">
          <div className="process-toolbar">
            <select aria-label="已保存方案" value={model.selected} onChange={(e) => {
              model.setError("");
              setNotice("");
              model.setSelected(e.target.value);
            }}>
              <option value="" disabled>选择方案</option>
              {model.profiles.map(p => <option key={p.profileId} value={p.profileId}>{p.name}</option>)}
            </select>
            <button disabled={saving || scanning || !model.profile}
              onClick={() => model.profile && beginEditing(structuredClone(model.profile))}><Pencil size={14}/>编辑</button>
            <button className="filled" disabled={!model.profile || model.busy || !!model.active || saving || scanning}
              onClick={() => { setNotice(""); void model.prepare(); }}><Play size={14}/>启动</button>
          </div>
          {model.profile?.steps.map(step => (
            <div className="saved-step" key={step.stepId}>
              <strong>{step.title}</strong><small>{describeStep(step)}</small>
            </div>
          ))}
          <div className="process-toolbar">
            <button className="custom-reset" disabled={!model.profile || saving} onClick={() => void transfer("export")}>
              <Upload size={14}/>导出方案
            </button>
            <button className="custom-reset danger-text" disabled={!model.profile || model.busy || saving} onClick={() => {
              if (model.profile) {
                model.setError("");
                setDeleting(structuredClone(model.profile));
              }
            }}><Trash2 size={14}/>删除方案</button>
          </div>
        </div>
      )}
      <div className="process-toolbar launcher-running">
        {model.active ? (
          <>
            <strong>运行中 · {model.profile?.name}</strong>
            <button
              disabled={model.busy}
              onClick={() => void model.stop(model.active!)}
            >
              停止全部
            </button>
            <button
              disabled={model.busy}
              onClick={() => { setNotice(""); void model.prepare(model.active!.launchRunId); }}
            >
              重启
            </button>
          </>
        ) : null}
        {model.cancel ? (
          <button onClick={model.cancel}>取消启动</button>
        ) : null}
      </div>
      {model.active && model.profile && model.active.profileRevision !== model.profile.revision ? (
        <p className="process-notice">
          当前运行使用配置版本 {model.active.profileRevision}；已保存版本 {model.profile.revision}。
          当前进程保持启动时配置，重启后使用新版本。
        </p>
      ) : null}
      {visibleRuns.map((run) => (
          <div key={run.launchRunId} className="process-card">
            <div className="process-toolbar">
              <strong>{labels[run.state] ?? run.state}</strong>
              <small>
                配置版本 {run.profileRevision} · {run.launchRunId}
              </small>
            </div>
            {run.steps.map((step) => (
              <div className="process-run-step" key={step.stepId}>
                <div>
                  <strong>{step.title}</strong>
                  <span className={`process-state ${step.state}`}>
                    {labels[step.state] ?? step.state}
                  </span>
                  {stepStatus(step)}
                  {step.error ? (
                    <p className="process-error" role={step === failedStep ? "alert" : undefined}>{step.error}</p>
                  ) : null}
                  {step.stopError ? (
                    <p className="process-error">停止未确认：{step.stopError}</p>
                  ) : null}
                  {step.urlError ? (
                    <p className="process-error">{step.urlError}</p>
                  ) : null}
                </div>
                <div className="process-toolbar">
                  {step.processInstanceId ? (
                    <>
                      <button onClick={() => setLog(step.processInstanceId)}>
                        日志
                      </button>
                      {step.terminalSessionId ? (
                        <button
                          onClick={() =>
                            openTerminalSession(
                              projectId,
                              step.terminalSessionId!,
                            )
                          }
                        >
                          打开终端
                        </button>
                      ) : null}
                      <button
                        disabled={[
                          "exited",
                          "completed",
                          "failed",
                          "queued",
                          "skipped",
                        ].includes(step.state)}
                        onClick={() =>
                          void task(
                            "process_stop",
                            {
                              processInstanceId: step.processInstanceId,
                              mode: "graceful",
                            },
                            projectId,
                          ).catch(model.report)
                        }
                      >
                        停止此项
                      </button>
                    </>
                  ) : null}
                  {step.url ? (
                    <button
                      disabled={!step.ready}
                      onClick={() =>
                        void call(
                          "launch_open_url",
                          { launchRunId: run.launchRunId, stepId: step.stepId },
                          projectId,
                        ).catch(model.report)
                      }
                    >
                      打开 URL
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        ))}
      {log ? (
        <div className="process-card">
          <div className="process-toolbar">
            <strong>进程日志</strong>
            <button onClick={() => setLog(undefined)}>关闭日志</button>
          </div>
          <ProcessLog
            key={`${projectId}:${log}`}
            projectId={projectId}
            processId={log}
            report={model.report}
          />
        </div>
      ) : null}
      {deleting ? (
        <DeleteProfileDialog
          profile={deleting}
          runs={model.runs.filter((run) => run.profileId === deleting.profileId && !["failed", "stopped"].includes(run.state))}
          busy={saving}
          error={model.error}
          onCancel={() => setDeleting(null)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </section>
  );
}

function DeleteProfileDialog({ profile, runs, busy, error, onCancel, onConfirm }: {
  profile: Profile;
  runs: Run[];
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const container = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    container.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => previous?.focus();
  }, []);
  return (
    <div className="process-dialog-backdrop">
      <section ref={container} className="process-dialog" role="dialog" aria-modal="true" aria-label="删除启动方案"
        onKeyDown={(e) => {
          if (e.key === "Escape" && !busy) { e.stopPropagation(); onCancel(); }
          if (e.key === "Tab") {
            const buttons = [...(container.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
            if (!buttons.length) { e.preventDefault(); return; }
            if (e.shiftKey && document.activeElement === buttons[0]) { e.preventDefault(); buttons.at(-1)?.focus(); }
            else if (!e.shiftKey && document.activeElement === buttons.at(-1)) { e.preventDefault(); buttons[0]?.focus(); }
          }
        }}>
        <h2>删除启动方案</h2>
        <p>{profile.name} · 配置版本 {profile.revision}</p>
        <p>{runs.length ? "先停止下列运行组及其自有进程，再删除方案。停止未确认时保留方案。" : "仅删除方案配置，项目文件、依赖包与输出文件保留。"}</p>
        {runs.map((run) => (
          <div className="process-card" key={run.launchRunId}>
            <strong>{run.launchRunId} · 配置版本 {run.profileRevision}</strong>
            {run.steps.filter((step) => !["exited", "completed", "failed", "queued", "skipped"].includes(step.state)).map((step) => (
              <small key={step.stepId}>{step.title} · {labels[step.state] ?? step.state}{step.pid ? ` · PID ${step.pid}` : ""}</small>
            ))}
          </div>
        ))}
        {runs.length ? <p>只删除配置，项目文件保留；取消不会停止或删除任何内容。</p> : null}
        {error ? <p role="alert" className="process-error">{error}</p> : null}
        <div className="process-toolbar">
          <button disabled={busy} onClick={onCancel}>取消</button>
          <button disabled={busy} onClick={onConfirm}>{busy ? "正在处理…" : runs.length ? "停止后删除" : "删除方案"}</button>
        </div>
      </section>
    </div>
  );
}

function mapText(map: Record<string, string>) {
  return Object.entries(map)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}
function DraftTextarea({
  value,
  onValue,
  placeholder,
}: {
  value: string;
  onValue: (text: string) => void;
  placeholder?: string;
}) {
  const [text, setText] = useState(value);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(value);
  }, [value]);
  return (
    <textarea
      value={text}
      placeholder={placeholder}
      onFocus={() => {
        editing.current = true;
      }}
      onBlur={() => {
        editing.current = false;
      }}
      onChange={(e) => {
        setText(e.target.value);
        onValue(e.target.value);
      }}
    />
  );
}
function parseMap(text: string) {
  return Object.fromEntries(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const index = line.indexOf("=");
        return index < 0
          ? [line, ""]
          : [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}
function StepEditor({
  step,
  issue,
  steps,
  index,
  onChange,
  onMove,
  onDelete,
}: {
  step: Step;
  issue?: DraftIssue;
  steps: Step[];
  index: number;
  onChange: (step: Step) => void;
  onMove: (offset: number) => void;
  onDelete: () => void;
}) {
  const change = (value: Partial<Step>) => onChange({ ...step, ...value });
  const ready = (value: Partial<Ready>) =>
    change({ ready: { ...step.ready, ...value } });
  const dependencies = steps.filter(other => other.dependsOn.includes(step.stepId));
  const [expanded, setExpanded] = useState(index === 0 && steps.length === 1);
  return (
    <details className="process-step-editor" data-step={index} open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary>
        <strong>{index + 1}. {step.title || "未命名进程"}</strong>
        <code>{describeStep(step)}</code>
      </summary>
      <div className="process-grid">
        <label>
          名称
          <input
            value={step.title}
            onChange={(e) => change({ title: e.target.value })}
          />
        </label>
        <label>
          工作目录
          <input
            value={step.cwd}
            onChange={(e) => change({ cwd: e.target.value })}
          />
        </label>
        <label>
          命令形式
          <select
            value={step.command.kind}
            onChange={(e) =>
              change({
                command:
                  e.target.value === "exec"
                    ? { kind: "exec", executable: "", args: [] }
                    : { kind: "shell", shell: defaultLaunchShell, script: "" },
                mode: step.mode === "terminal" ? "pty" : step.mode,
              })
            }
          >
            <option value="exec">程序与参数</option>
            <option value="shell">显式 Shell 脚本</option>
          </select>
        </label>
        {step.command.kind === "exec" ? (
          <>
            <label>
              可执行程序
              <input
                className="step-program"
                aria-invalid={issue?.field === "step-program"}
                value={step.command.executable}
                onChange={(e) =>
                  change({
                    command: {
                      ...(step.command as Extract<
                        Step["command"],
                        { kind: "exec" }
                      >),
                      executable: e.target.value,
                    },
                  })
                }
              />
              {issue?.field === "step-program" && <small role="alert">{issue.message}</small>}
            </label>
            <label className="process-wide">
              参数（每行一个，保留空格）
              <textarea
                value={step.command.args.join("\n")}
                onChange={(e) =>
                  change({
                    command: {
                      ...(step.command as Extract<
                        Step["command"],
                        { kind: "exec" }
                      >),
                      args: e.target.value ? e.target.value.split("\n") : [],
                    },
                  })
                }
              />
            </label>
          </>
        ) : (
          <>
            <label>
              Shell
              <input
                value={step.command.shell}
                onChange={(e) =>
                  change({
                    command: {
                      ...(step.command as Extract<
                        Step["command"],
                        { kind: "shell" }
                      >),
                      shell: e.target.value,
                    },
                  })
                }
              />
            </label>
            <label className="process-wide">
              脚本
              <textarea
                className="step-script"
                aria-invalid={issue?.field === "step-script"}
                value={step.command.script}
                onChange={(e) =>
                  change({
                    command: {
                      ...(step.command as Extract<
                        Step["command"],
                        { kind: "shell" }
                      >),
                      script: e.target.value,
                    },
                  })
                }
              />
              {issue?.field === "step-script" && <small role="alert">{issue.message}</small>}
            </label>
          </>
        )}
        <label>
          运行方式
          <select
            value={step.mode}
            onChange={(e) => change({ mode: e.target.value as Step["mode"] })}
          >
            {step.command.kind === "exec" && <option value="terminal">{modeLabels.terminal}</option>}
            <option value="pty">{modeLabels.pty}</option>
            <option value="pipe">{modeLabels.pipe}</option>
          </select>
        </label>
        <label>
          生命周期
          <select
            value={step.lifecycle}
            onChange={(e) =>
              change({
                lifecycle: e.target.value as Step["lifecycle"],
                ready:
                  e.target.value === "oneshot"
                    ? { kind: "exit", codes: [0] }
                    : { kind: "processStarted" },
              })
            }
          >
            <option value="service">常驻服务</option>
            <option value="oneshot">一次性命令</option>
          </select>
        </label>
        <label>
          环境变量（KEY=value）
          <DraftTextarea
            value={mapText(step.env)}
            onValue={(value) => change({ env: parseMap(value) })}
          />
        </label>
        <label>
          凭据引用（KEY=凭据ID）
          <DraftTextarea
            value={mapText(step.secretRefs)}
            onValue={(value) => change({ secretRefs: parseMap(value) })}
          />
        </label>
        <fieldset className="process-wide">
          <legend>等待这些进程就绪</legend>
          {steps
            .filter((s) => s.stepId !== step.stepId)
            .map((s) => (
              <label className="process-check" key={s.stepId}>
                <input
                  type="checkbox"
                  checked={step.dependsOn.includes(s.stepId)}
                  onChange={(e) =>
                    change({
                      dependsOn: e.target.checked
                        ? [...step.dependsOn, s.stepId]
                        : step.dependsOn.filter((id) => id !== s.stepId),
                    })
                  }
                />
                {s.title}
              </label>
            ))}
          {steps.length === 1 ? (
            <small>添加其他进程后可设置依赖。</small>
          ) : null}
        </fieldset>
        <label>
          就绪条件
          <select
            value={step.ready.kind}
            onChange={(e) => {
              const kind = e.target.value as Ready["kind"];
              change({
                ready:
                  kind === "tcp"
                    ? { kind, host: "127.0.0.1", port: 3000, timeoutMs: 30000 }
                    : kind === "http"
                      ? {
                          kind,
                          url: "http://127.0.0.1:3000",
                          statusCodes: [200],
                          timeoutMs: 30000,
                        }
                      : kind === "stdout"
                        ? { kind, pattern: "ready", timeoutMs: 30000 }
                        : kind === "exit"
                          ? { kind, codes: [0] }
                          : { kind },
              });
            }}
          >
            <option value="processStarted">进程启动（未验证）</option>
            <option value="exit">成功退出</option>
            <option value="tcp">本地 TCP 端口</option>
            <option value="http">本地 HTTP 响应</option>
            <option value="stdout">日志正则匹配</option>
          </select>
        </label>
        {["tcp", "http", "stdout"].includes(step.ready.kind) ? (
          <label>
            超时（毫秒）
            <input
              type="number"
              min={100}
              max={600000}
              value={step.ready.timeoutMs}
              onChange={(e) => ready({ timeoutMs: Number(e.target.value) })}
            />
          </label>
        ) : null}
        {step.ready.kind === "tcp" ? (
          <>
            <label>
              本地地址
              <select
                value={step.ready.host}
                onChange={(e) => ready({ host: e.target.value })}
              >
                <option>127.0.0.1</option>
                <option>::1</option>
              </select>
            </label>
            <label>
              端口
              <input
                className="step-port"
                aria-invalid={issue?.field === "step-port"}
                type="number"
                min={1}
                max={65535}
                value={step.ready.port}
                onChange={(e) => ready({ port: Number(e.target.value) })}
              />
              {issue?.field === "step-port" && <small role="alert">{issue.message}</small>}
            </label>
          </>
        ) : null}
        {step.ready.kind === "http" ? (
          <>
            <label>
              探测 URL
              <input
                value={step.ready.url}
                onChange={(e) => ready({ url: e.target.value })}
              />
            </label>
            <label>
              允许状态码（逗号分隔）
              <input
                value={step.ready.statusCodes?.join(",")}
                onChange={(e) =>
                  ready({ statusCodes: e.target.value.split(",").map(Number) })
                }
              />
            </label>
          </>
        ) : null}
        {step.ready.kind === "stdout" ? (
          <label>
            日志正则
            <input
              value={step.ready.pattern}
              onChange={(e) => ready({ pattern: e.target.value })}
            />
          </label>
        ) : null}
        {step.ready.kind === "exit" ? (
          <label>
            允许退出码（逗号分隔）
            <input
              value={step.ready.codes?.join(",")}
              onChange={(e) =>
                ready({ codes: e.target.value.split(",").map(Number) })
              }
            />
          </label>
        ) : null}
        <label className="process-wide">
          就绪后可打开的 URL
          <input
            value={step.onReady?.openUrl ?? ""}
            onChange={(e) =>
              change({
                onReady: e.target.value
                  ? { ...step.onReady, openUrl: e.target.value }
                  : { ...step.onReady, openUrl: undefined, autoOpenUrl: false },
              })
            }
            placeholder="http://127.0.0.1:3000"
          />
        </label>
        <label className="process-check process-wide">
          <input
            type="checkbox"
            disabled={!step.onReady?.openUrl}
            checked={step.onReady?.autoOpenUrl ?? false}
            onChange={(e) => change({ onReady: { ...step.onReady, autoOpenUrl: e.target.checked } })}
          />
          就绪后自动打开 URL（每次运行一次）
        </label>
        <label className="process-check process-wide">
          <input
            type="checkbox"
            disabled={step.mode === "pipe"}
            checked={step.mode !== "pipe" && (step.onReady?.openTerminal ?? false)}
            onChange={(e) =>
              change({
                onReady: { ...step.onReady, openTerminal: e.target.checked },
              })
            }
          />
          就绪时自动展开此进程的终端
        </label>
      </div>
      <div className="process-toolbar step-tools">
        {steps.length > 1 && <>
          <button disabled={index === 0} onClick={() => onMove(-1)}><ArrowUp size={14}/>上移</button>
          <button disabled={index === steps.length - 1} onClick={() => onMove(1)}><ArrowDown size={14}/>下移</button>
        </>}
        <button className="custom-reset danger-text" disabled={!!dependencies.length} onClick={onDelete}>删除此进程</button>
      </div>
      {dependencies.length > 0 && <small>请先在「{dependencies.map(s => s.title).join("、")}」中解除对此进程的依赖。</small>}
    </details>
  );
}
function ProcessLog({
  projectId,
  processId,
  report,
}: {
  projectId: string;
  processId: string;
  report: (e: unknown) => void;
}) {
  const [text, setText] = useState("");
  const [gap, setGap] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const retry = useRef<(() => void) | null>(null);
  const reportRef = useRef(report);
  reportRef.current = report;
  useEffect(() => {
    let disposed = false;
    let loading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let offset = "0";
    let characters = 0;
    const decoder = new TextDecoder();
    setText("");
    setGap(false);
    setReadError(null);
    const load = async () => {
      if (disposed || loading) return;
      loading = true;
      timer = undefined;
      setReadError(null);
      try {
        const output = await call<{
          data: string;
          nextOffset: string;
          bufferEnd: string;
          gap: boolean;
          eof?: boolean;
        }>(
          "process_output_read",
          { processInstanceId: processId, offset },
          projectId,
        );
        if (disposed) return;
        if (output.gap) setGap(true);
        const data = decoder.decode(decode(output.data), { stream: !output.eof });
        characters += data.length;
        if (characters > 200000) setGap(true);
        if (data) setText((old) => (old + data).slice(-200000));
        offset = output.nextOffset;
        if (output.eof) return;
        timer = setTimeout(
          () => void load(),
          offset === output.bufferEnd ? 800 : 0,
        );
      } catch (e) {
        if (!disposed) {
          setReadError(errorMessage(e));
          reportRef.current(e);
        }
      } finally {
        loading = false;
      }
    };
    retry.current = () => void load();
    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
      retry.current = null;
    };
  }, [projectId, processId]);
  return (
    <>
      {readError !== null ? (
        <div className="process-toolbar" role="alert">
          <span className="process-error">日志读取已中断：{readError}</span>
          <button type="button" onClick={() => retry.current?.()}>重试读取</button>
        </div>
      ) : null}
      {gap ? (
        <p className="process-meta">较早日志已截断，当前显示最近输出。</p>
      ) : null}
      <pre className="process-log" tabIndex={0}>
        {text || "等待输出…"}
      </pre>
    </>
  );
}
