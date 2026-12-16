import { FileText } from 'lucide-react';
import type { ReactNode } from 'react';
import vue from '../../../../../packages/plugins/builtins/horizon.language.vue/manifest.json';
import { nativeAvailable } from '../../bridge';
import { usePluginEnabled } from '../plugins/service';

type FileIconProps = { path: string; projectId: string };

function VueFileIcon({ projectId, children }: { projectId: string; children?: ReactNode }) {
  const enabled = usePluginEnabled(vue.id, projectId);
  if (nativeAvailable() && !enabled) return children;
  return <svg className="file-kind-icon file-kind-vue" width="15" height="15" viewBox="0 0 32 32" aria-hidden="true">
    <path fill="#42b883" d="M0 3h6.4L16 19.6 25.6 3H32L16 30.7Z" />
    <path fill="#35495e" d="M6.4 3h5.9L16 9.4 19.7 3h5.9L16 19.6Z" />
  </svg>;
}

export function PluginFileIcon({ path, projectId, children }: FileIconProps & { children?: ReactNode }) {
  const lower = path.toLowerCase();
  if (vue.contributes.languages[0].extensions.some(suffix => lower.endsWith(suffix))) {
    return <VueFileIcon projectId={projectId}>{children}</VueFileIcon>;
  }
  return children;
}

export function FileKindIcon({ path, projectId }: FileIconProps) {
  const extension = path.split('.').pop()?.toLowerCase();
  const symbol = ['ts', 'tsx'].includes(extension ?? '') ? 'TS' : ['js', 'jsx', 'mjs', 'cjs'].includes(extension ?? '') ? 'JS' : ['css', 'scss', 'sass', 'less'].includes(extension ?? '') ? '#' : extension === 'json' ? '{}' : ['md', 'markdown'].includes(extension ?? '') ? 'M↓' : ['html', 'xml', 'svg'].includes(extension ?? '') ? '<>' : extension === 'py' ? 'Py' : extension === 'rs' ? 'Rs' : '';
  if (symbol) return <span className="file-kind-icon" aria-hidden="true">{symbol}</span>;
  return <PluginFileIcon path={path} projectId={projectId}>
    <FileText className="file-kind-default" size={14} aria-hidden="true" />
  </PluginFileIcon>;
}
