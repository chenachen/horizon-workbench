import { ArrowRight, Columns2, FileCode2, FoldVertical, List, Minus, Plus, UnfoldVertical, X } from 'lucide-react';
import { FileBreadcrumb } from '../editor/FileBreadcrumb';
import type { DiffBase } from './types';

const status = { indexToWorktree: '未暂存', headToIndex: '已暂存', commitToParent: '提交差异' };

type DiffHeaderProps = {
  projectId: string;
  path: string;
  base: DiffBase;
  sources: [string, string];
  counts?: { added: number; removed: number; truncated: boolean };
  folded: boolean;
  onToggleFold?: () => void;
  split: boolean;
  preferSplit: boolean;
  savingMode: boolean;
  onToggleMode(): void;
  stage?: { disabled: boolean; run(): void };
  onOpenFile?: () => void;
  onClose(): void;
};

export function DiffHeader({
  projectId, path, base, sources, counts, folded, onToggleFold, split, preferSplit, savingMode, onToggleMode, stage, onOpenFile, onClose,
}: DiffHeaderProps) {
  const comparison = `${sources[0]} → ${sources[1]}`;
  const foldLabel = folded ? '展开全部未更改区域' : '折叠未更改区域';
  const stageLabel = base === 'headToIndex' ? '取消暂存' : '暂存文件';
  return <header className="git-diff-header" aria-label="文件差异">
    <div className="git-diff-identity">
      <FileBreadcrumb projectId={projectId} path={path} filenameClass="git-diff-filename" />
      {counts && <span className="git-diff-counts" title={counts.truncated ? '已加载内容中的改动行数' : '改动行数'}>
        <span>+{counts.added}</span><span>−{counts.removed}</span>
      </span>}
    </div>
    <div className="git-diff-comparison" title={`${status[base]} · ${comparison}`}>
      {split ? <><span>{sources[0]}</span><ArrowRight size={14} aria-hidden="true" /><span>{sources[1]}</span></> :
        <span>{status[base]}</span>}
    </div>
    <div className="git-diff-actions">
      <button className="git-fold-action" aria-label={foldLabel} title={foldLabel} aria-pressed={folded} disabled={!onToggleFold} onClick={onToggleFold}>
        {folded ? <UnfoldVertical size={16} /> : <FoldVertical size={16} />}
      </button>
      <button aria-label="切换行内或并排差异" title={preferSplit && !split ? '首选并排，当前宽度使用行内显示' : split ? '切换到行内差异' : '切换到并排差异'}
        aria-pressed={preferSplit} disabled={savingMode} aria-busy={savingMode} onClick={onToggleMode}>
        {split ? <Columns2 size={16} /> : <List size={16} />}
      </button>
      {stage && <button className="git-stage-action" aria-label={stageLabel} title={stageLabel} disabled={stage.disabled} onClick={stage.run}>
        {base === 'headToIndex' ? <Minus size={15} /> : <Plus size={15} />}<span>{stageLabel}</span>
      </button>}
      {onOpenFile && <button aria-label="打开文件" title="打开文件" onClick={onOpenFile}><FileCode2 size={16} /></button>}
      <button className="git-diff-close" aria-label="关闭差异" title="关闭差异" onClick={onClose}><X size={16} /></button>
    </div>
  </header>;
}
