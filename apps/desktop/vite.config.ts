import { defineConfig, type Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import react from '@vitejs/plugin-react';

// The upstream UMD module keeps its WASM heap in a module-scoped singleton.
// Instantiate the unchanged distribution inside a factory so the last user
// can release the whole heap. No runtime script injection or eval.
export function onigurumaFactory(): Plugin {
  const id = 'virtual:horizon-oniguruma';
  return {
    name: 'horizon-oniguruma',
    resolveId(source) { if (source === id) return '\0' + id; },
    load(source) {
      if (source !== '\0' + id) return;
      const entry = createRequire(import.meta.url).resolve('vscode-oniguruma');
      this.addWatchFile(entry);
      return `export function createBinding() {
        const module = { exports: {} }, exports = module.exports;
        ${readFileSync(entry, 'utf8')}
        return module.exports;
      }`;
    },
  };
}

export default defineConfig({
  plugins: [react(), onigurumaFactory()],
  worker: { plugins: () => [onigurumaFactory()] },
  clearScreen: false,
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 800 },
  server: { host: '127.0.0.1', port: 1420, strictPort: true, fs: { allow: ['../..'] } },
});
