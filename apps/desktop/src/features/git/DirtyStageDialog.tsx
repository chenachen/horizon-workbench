import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../bridge';
import { editorStore } from '../editor/store';
import { GitModal } from './Modal';
import type { GitStatusFile } from './types';

export const dirtyFiles = (projectId: string) => [...editorStore.getSnapshot().buffers.values()].filter(b => b.projectId === projectId && b.dirty);

type Props = {
  projectId: string;
  files: GitStatusFile[];
  onClose(): void;
  onStage(diskOnly: boolean): Promise<void>;
};

export function DirtyStageDialog({ projectId, files, onClose, onStage }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const choose = async (diskOnly: boolean) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!diskOnly) {
        const fileIds = new Set(files.map(file => file.file.fileId));
        const selectedDirtyFiles = () => dirtyFiles(projectId).filter(buffer => fileIds.has(buffer.fileId));
        const saved = await Promise.all(selectedDirtyFiles().map(buffer => editorStore.save(buffer.fileId, projectId)));
        if (!mounted.current) return;
        if (saved.some(value => !value) || selectedDirtyFiles().length) {
          setError('仍有文件未保存，请检查编辑器中的内容后再试。');
          return;
        }
      }
      await onStage(diskOnly);
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return <GitModal title="文件有未保存内容" onClose={onClose} busy={busy}>
    <p>{files.length === 1 ? files[0].file.displayPath : `选中的 ${files.length} 个文件中有未保存内容`}。请选择暂存来源。</p>
    {error ? <div className="git-error" role="alert">{error}</div> : null}
    <footer className="git-toolbar">
      <button autoFocus data-initial-focus disabled={busy} onClick={onClose}>取消</button>
      <button disabled={busy} onClick={() => void choose(true)}>仅暂存磁盘内容</button>
      <button className="git-primary" disabled={busy} onClick={() => void choose(false)}>保存后暂存</button>
    </footer>
  </GitModal>;
}
