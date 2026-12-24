import { useRef, useState } from "react";
import { ArrowLeft, Check, Plus, RefreshCw, Search, X } from "lucide-react";
import type { Candidate, Step } from "./index";

export const maxSteps = 32;

function scriptKey({ cwd, command }: Step) {
  return command.kind === "exec" ? JSON.stringify([cwd, command.executable, command.args]) : null;
}

type Props = {
  candidates: Candidate[];
  steps: Step[];
  busy: boolean;
  loading: boolean;
  back: () => void;
  refresh: () => void;
  add: (candidate: Candidate) => void;
  undo: (step: Step, startedEmpty: boolean) => void;
  hasDraft: boolean;
};

export function ScriptPicker({ candidates, steps, busy, loading, back, refresh, add, undo, hasDraft }: Props) {
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const updateQuery = (value: string) => {
    setQuery(value);
    input.current?.closest(".settings-content")?.scrollTo({ top: 0 });
    input.current?.focus({ preventScroll: true });
  };
  // Only allow undo for steps added during this visit. Existing steps may have
  // custom settings and dependencies that must be edited in the profile.
  const [original] = useState(() => ({ ids: new Set(steps.map(step => step.stepId)), hasDraft }));
  const selected = new Map(steps.map(step => [scriptKey(step), step]));
  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = candidates.filter(c => {
    const haystack = [c.scriptName, c.sourceFile, c.cwd, c.originalCommand].join(" ").toLowerCase();
    return words.every(word => haystack.includes(word));
  });
  return (
    <div className="script-picker" onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (query) updateQuery("");
      else if (!busy && !loading) back();
    }}>
      <div className="script-tools">
        <div className="process-toolbar">
          <button aria-label="返回方案" title="返回方案" disabled={busy || loading} className="launcher-icon" onClick={back}><ArrowLeft size={16}/></button>
          <h3>选择脚本</h3>
          <span role="status">{loading ? "正在扫描…" : query.trim() ? `${matches.length} / ${candidates.length} 个脚本` : `共 ${candidates.length} 个脚本`}</span>
          <button disabled={busy || loading} onClick={refresh}><RefreshCw size={13}/>重新扫描</button>
        </div>
        <div className="script-search">
          <Search size={15}/>
          <input ref={input} autoFocus aria-label="搜索脚本" placeholder="搜索脚本名、目录或命令" value={query}
            onChange={e => updateQuery(e.target.value)}
            onKeyDown={event => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat || busy || loading) return;
              if (matches.length === 1 && steps.length < maxSteps && !selected.has(scriptKey(matches[0].suggestedStep))) {
                event.preventDefault();
                add(matches[0]);
              }
            }} />
          {query && <button aria-label="清空搜索" className="launcher-icon" onClick={() => updateQuery("")}><X size={14}/></button>}
        </div>
        {steps.length >= maxSteps && <small role="status">每个方案最多包含 {maxSteps} 个进程。</small>}
      </div>
      {matches.length === 0 && !loading && <div className="process-empty">
        {candidates.length ? <>没有匹配的脚本。<button className="custom-reset" onClick={() => updateQuery("")}>清空搜索</button></>
          : "没有发现可用的 package.json 脚本，可以返回新建方案。"}
      </div>}
      {matches.map(candidate => {
        const step = selected.get(scriptKey(candidate.suggestedStep));
        const existing = step && original.ids.has(step.stepId);
        return (
          <div className="process-candidate" key={JSON.stringify([candidate.sourceFile, candidate.scriptName])} data-added={!!step}>
            <div>
              <div className="script-source"><strong>{candidate.scriptName}</strong><small>{candidate.sourceFile}</small></div>
              <code>{candidate.originalCommand}</code>
            </div>
            <button aria-pressed={!!step} disabled={busy || loading || existing || (!step && steps.length >= maxSteps)}
              title={existing ? "已有进程请在方案中编辑" : step ? "撤销本次添加" : "只添加到草稿，不运行脚本"}
              onClick={() => step ? undo(step, !original.hasDraft) : add(candidate)}>
              {step ? <Check size={14}/> : <Plus size={14}/>}
              {existing ? "已在方案" : step ? "撤销添加" : "添加到草稿"}
            </button>
          </div>
        );
      })}
    </div>
  );
}
