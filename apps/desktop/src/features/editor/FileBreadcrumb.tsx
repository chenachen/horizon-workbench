import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { BreadcrumbPicker } from './BreadcrumbPicker';
import { projectPath } from './directoryNavigation';
import { FileKindIcon } from './FileKindIcon';
import { FolderKindIcon } from './FolderKindIcon';

type Props = {
  path: string;
  filenameClass?: string;
  projectId: string;
  projectEpoch?: number;
  fileId?: string;
  showHidden?: boolean | 'auto';
  onOpen?: (fileId: string) => void;
};

export function FileBreadcrumb({ path, filenameClass, projectId, projectEpoch, fileId, showHidden = 'auto', onOpen }: Props) {
  const parts = path.split(/[\\/]/);
  const interactive = projectEpoch !== undefined && fileId && onOpen && projectPath(path).length > 0;
  const bar = useRef<HTMLDivElement>(null);
  const [picker, setPicker] = useState<{ index: number; trigger: HTMLButtonElement } | null>(null);
  useLayoutEffect(() => {
    setPicker(null);
    const node = bar.current;
    if (!interactive || !node) return;
    const showFile = () => { node.scrollLeft = node.scrollWidth; };
    showFile();
    const observer = new ResizeObserver(showFile);
    observer.observe(node);
    return () => observer.disconnect();
  }, [interactive, path, projectEpoch]);

  return <div ref={bar} className={`editor-breadcrumb${interactive ? ' navigable' : ''}`} title={path}
    onWheel={event => {
      if (interactive && event.currentTarget.contains(event.target as Node) && !event.deltaX && !event.ctrlKey) {
        event.currentTarget.scrollLeft += event.deltaY;
      }
    }}>
    {parts.map((part, index) => {
      const last = index === parts.length - 1;
      const open = index === picker?.index;
      const content = <>{part && (last
        ? <FileKindIcon projectId={projectId} path={part} />
        : <FolderKindIcon name={part} expanded={open} />)}{part}</>;
      return <span key={index} className={last ? filenameClass : undefined} title={last ? path : undefined} dir="auto">
        {index > 0 && <ChevronRight size={11} />}
        {interactive ? <button type="button" aria-haspopup="tree" aria-expanded={open}
          title={last ? path : parts.slice(0, index + 1).join('/')}
          onClick={event => setPicker(open ? null : { index, trigger: event.currentTarget })}
          onKeyDown={event => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setPicker({ index, trigger: event.currentTarget });
            }
          }}>{content}</button> : content}
      </span>;
    })}
    {interactive && picker && <BreadcrumbPicker key={picker.index} {...picker} path={path}
      projectId={projectId} projectEpoch={projectEpoch} fileId={fileId} showHidden={showHidden}
      onClose={() => setPicker(null)} onOpen={onOpen} />}
  </div>;
}
