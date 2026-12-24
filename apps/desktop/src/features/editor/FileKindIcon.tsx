import { memo } from 'react';
import vue from '../../../../../packages/plugins/builtins/horizon.language.vue/manifest.json';
import { nativeAvailable } from '../../bridge';
import { usePluginEnabled } from '../plugins/service';
import { fileArtwork } from './fileIconArtwork';
import { fileIconKind } from './fileIconTypes';

type FileIconProps = { path: string; projectId: string };

function VueFileIcon({ projectId }: { projectId: string }) {
  const enabled = usePluginEnabled(vue.id, projectId);
  return fileArtwork(nativeAvailable() && !enabled ? 'default' : 'vue');
}

export const FileKindIcon = memo(function FileKindIcon({ path, projectId }: FileIconProps) {
  const kind = fileIconKind(path);
  return kind === 'vue' ? <VueFileIcon projectId={projectId} /> : fileArtwork(kind);
});
