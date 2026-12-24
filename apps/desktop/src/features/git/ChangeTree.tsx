import { useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { FolderKindIcon } from '../editor/FolderKindIcon';
import type { GitStatusFile } from './types';

export function changePath(path: string) {
  const parts = path.split(/[\\/]/);
  const name = parts.pop()!;
  return { name, parts };
}

type FolderNode = {
  path: string;
  directories: Map<string, FolderNode>;
  files: GitStatusFile[];
  count: number;
};

const folder = (path: string): FolderNode => ({ path, directories: new Map(), files: [], count: 0 });
const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function buildTree(files: GitStatusFile[]) {
  const root = folder('');
  for (const file of files) {
    let node = root;
    for (const part of changePath(file.file.displayPath).parts) {
      let child = node.directories.get(part);
      if (!child) {
        child = folder(node.path ? `${node.path}/${part}` : part);
        node.directories.set(part, child);
      }
      node = child;
      node.count++;
    }
    node.files.push(file);
  }
  return root;
}

// Collect on demand from the full tree, including collapsed and not-yet-rendered rows.
function folderFiles(directory: FolderNode) {
  const files: GitStatusFile[] = [];
  function collect(node: FolderNode) {
    for (const file of node.files) files.push(file);
    for (const child of node.directories.values()) collect(child);
  }
  collect(directory);
  return files;
}

type Row = { depth: number } & (
  | { directory: FolderNode; label: string; expanded: boolean }
  | { file: GitStatusFile }
);

function visibleRows(root: FolderNode, collapsed: Set<string>) {
  const rows: Row[] = [];
  function visit(parent: FolderNode, depth: number) {
    const dirs = [...parent.directories.values()].sort((a, b) => order.compare(a.path, b.path));
    for (let node of dirs) {
      // Compact chains without sibling files, keeping the full path as the stable key.
      while (!node.files.length && node.directories.size === 1) node = node.directories.values().next().value!;
      const label = node.path.slice(parent.path ? parent.path.length + 1 : 0);
      const expanded = !collapsed.has(node.path);
      rows.push({ depth, directory: node, label, expanded });
      if (expanded) visit(node, depth + 1);
    }
    const files = [...parent.files].sort((a, b) => order.compare(a.file.displayPath, b.file.displayPath));
    for (const file of files) rows.push({ depth, file });
  }
  visit(root, 0);
  return rows;
}

export function ChangeTree({ files, renderFile, renderFolderActions }: {
  files: GitStatusFile[];
  renderFile(file: GitStatusFile): ReactNode;
  renderFolderActions?(path: string, getFiles: () => GitStatusFile[]): ReactNode;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [limit, setLimit] = useState(150);
  const root = useMemo(() => buildTree(files), [files]);
  const rows = useMemo(() => visibleRows(root, collapsed), [root, collapsed]);
  const toggle = (path: string) => setCollapsed(previous => {
    const next = new Set(previous);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });
  return <div className="git-change-tree">
    {rows.slice(0, limit).map(row => {
      const style = { paddingInlineStart: Math.min(row.depth, 6) * 12 };
      if ('file' in row) return <div key={`file:${row.file.file.fileId}`} style={style}>{renderFile(row.file)}</div>;
      const { directory, label, expanded } = row;
      const slash = label.indexOf('/');
      return <div className="git-change-folder-row" key={`dir:${directory.path}`} style={style}>
        <button className="git-change-folder" title={directory.path} aria-label={directory.path}
          aria-expanded={expanded} onClick={() => toggle(directory.path)}>
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <FolderKindIcon name={label.slice(label.lastIndexOf('/') + 1)} expanded={expanded} />
          <span className="git-folder-label">
            <bdi>{slash < 0 ? label : label.slice(0, slash)}</bdi>
            {slash >= 0 && <span className="git-path-tail"><bdi>{label.slice(slash)}</bdi></span>}
          </span>
          <small>{directory.count}</small>
        </button>
        {renderFolderActions?.(directory.path, () => folderFiles(directory))}
      </div>;
    })}
    {rows.length > limit && <button className="git-load-more" onClick={() => setLimit(n => n + 150)}>显示更多（剩余 {rows.length - limit} 项）</button>}
  </div>;
}
