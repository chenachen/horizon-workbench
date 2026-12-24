import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Check, GitBranch, X } from 'lucide-react';
import { indexBranches, searchBranches, type SwitchTarget } from './branchSearch';
import type { GitBranches } from './types';

const rowHeight = 50;
const overscan = 4;
// The list is at most 236 CSS px tall. Include both partially visible rows.
const visibleRows = 6;

type Props = {
  branches: GitBranches | null;
  loading: boolean;
  disabled: boolean;
  onSwitch(target: SwitchTarget): void;
};

export function BranchPicker({ branches, loading, disabled, onSwitch }: Props) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [first, setFirst] = useState(0);
  const rows = useMemo(() => branches ? indexBranches(branches) : [], [branches]);
  const results = useMemo(() => searchBranches(rows, filter), [rows, filter]);
  const start = Math.max(0, Math.min(first, results.length - visibleRows) - overscan);
  const end = Math.min(results.length, start + visibleRows + overscan * 2);
  const active = selectedKey ? results.findIndex(row => row.key === selectedKey)
    : filter.trim() && results[0]?.action ? 0 : -1;

  const search = (value: string) => {
    setFilter(value);
    setSelectedKey('');
    setFirst(0);
    if (list.current) list.current.scrollTop = 0;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || !results.length || !list.current) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      const action = results[active]?.action;
      const top = active * rowHeight - list.current.scrollTop;
      if (!event.repeat && !disabled && top >= 0 && top + rowHeight <= list.current.clientHeight && action) onSwitch(action);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    let next = active < 0 ? (delta > 0 ? 0 : results.length - 1) : active + delta;
    while (results[next] && !results[next].action) next += delta;
    if (!results[next]) return;
    setSelectedKey(results[next].key);
    const viewport = list.current;
    const top = next * rowHeight;
    if (top < viewport.scrollTop) viewport.scrollTop = top;
    else if (top + rowHeight > viewport.scrollTop + viewport.clientHeight) {
      viewport.scrollTop = top + rowHeight - viewport.clientHeight;
    }
    setFirst(Math.floor(viewport.scrollTop / rowHeight));
  };

  return <>
    <div className="git-branch-search">
      <div className="git-branch-search-head">
        <label htmlFor={id}>查找分支</label>
        <span className="git-branch-count">{branches ? filter.trim() ? `${results.length} / ${rows.length}` : `${rows.length} 个分支` : ''}</span>
      </div>
      <div className="git-branch-input">
        <input ref={input} id={id} data-initial-focus autoComplete="off" spellCheck={false}
          role="combobox" aria-expanded="true" aria-haspopup="grid" aria-controls={id + '-list'}
          aria-activedescendant={active >= start && active < end ? id + '-' + active : undefined}
          value={filter} onChange={event => search(event.target.value)} onKeyDown={onKeyDown}
          placeholder="输入分支名，↑ ↓ 选择，Enter 切换" />
        {filter && <button type="button" aria-label="清空分支搜索" onClick={() => { search(''); input.current?.focus(); }}><X size={14} /></button>}
      </div>
    </div>
    <div ref={list} id={id + '-list'} className="git-branch-list" role="grid" aria-label="分支列表"
      aria-rowcount={results.length} aria-busy={loading} tabIndex={0}
      onScroll={event => setFirst(Math.floor(event.currentTarget.scrollTop / rowHeight))}>
      {start > 0 && <div aria-hidden="true" style={{ height: start * rowHeight, flex: 'none' }} />}
      {results.slice(start, end).map(({ branch, key, hint, action }, i) => {
        const index = start + i;
        const label = action?.trackRemote ? '跟踪并切换' : branch.remote ? '切换本地' : '切换';
        return <div key={key} role="row" aria-rowindex={index + 1} id={id + '-' + index} aria-selected={active === index}
          className={`git-branch-row${branch.current ? ' current' : ''}`} style={{ height: rowHeight }}>
          <GitBranch size={15} />
          <span role="gridcell" title={branch.name + '\n' + hint + '\n' + branch.oid}>{branch.name}<small>{hint}</small></span>
          <div role="gridcell">
            {branch.current && <Check size={16} />}
            {action && <button disabled={disabled} title={label + ' ' + action.branch}
              onClick={() => onSwitch(action)}>{label}</button>}
          </div>
        </div>;
      })}
      {end < results.length && <div aria-hidden="true" style={{ height: (results.length - end) * rowHeight, flex: 'none' }} />}
      {!results.length && <p className="git-branch-empty">{loading && !branches ? '读取分支…' : filter.trim() ? '未找到匹配的分支' : '暂无分支'}</p>}
    </div>
  </>;
}
