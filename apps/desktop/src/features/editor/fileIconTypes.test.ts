import { describe, expect, it } from 'vitest';
import { fileIconKind } from './fileIconTypes';
import { fileArtwork, type FileIconKind } from './fileIconArtwork';

describe('file icons', () => {
  const cases: [string, FileIconKind][] = [
    ['C:\\repo\\App.VUE', 'vue'], ['src/entry.tsx', 'reactTs'], ['Button.jsx', 'react'],
    ['packages/a/package.json', 'package'], ['package-lock.json', 'npm'], ['pnpm-workspace.yaml', 'pnpm'],
    ['tsconfig.app.json', 'typescriptConfig'], ['tsconfig.node.json', 'typescriptConfig'], ['jsconfig.json', 'javascriptConfig'],
    ['config.json', 'json'], ['locales/zh-CN.json', 'json'], ['tsconfig.svg', 'svg'],
    ['.env.local', 'env'], ['.gitignore', 'git'], ['.eslintrc.cjs', 'eslint'], ['eslint.config.js', 'eslint'],
    ['auto-imports.d.ts', 'declaration'], ['vue.d.ts', 'declaration'], ['env.d.mts', 'declaration'],
    ['webpack.dev.js', 'webpack'], ['rspack.prod.config.js', 'rspack'], ['vite.config.mts', 'vite'],
    ['vite.svg', 'svg'], ['vue.config.cjs', 'vue'], ['next.ts', 'typescript'], ['app.spec.tsx', 'test'],
    ['postcss.config.js', 'postcss'], ['uno.config.ts', 'uno'], ['style.module.scss', 'scss'],
    ['favicon.ico', 'image'], ['图片.PNG', 'image'], ['logo.svg', 'svg'], ['index.html', 'html'],
    ['README.zh-CN.md', 'readme'], ['AGENTS.md', 'agent'], ['package.md', 'markdown'],
    ['Dockerfile.dev', 'docker'], ['LICENSE', 'license'], ['Makefile', 'make'], ['src/x.rs', 'rust'],
    ['data.tar.gz', 'archive'], ['query.sql', 'sql'], ['font.woff2', 'font'], ['run.ps1', 'powershell'],
    ['src/main.py', 'python'], ['src/main.CPP', 'cpp'], ['src/Main.java', 'java'], ['src/Foo.kt', 'kotlin'],
    ['pkg.json/no-extension', 'default'], ['constructor', 'default'], ['example.__proto__', 'default'],
  ];
  it.each(cases)('recognizes %s as %s', (path, kind) => {
    expect(fileIconKind(path)).toBe(kind);
    expect(fileArtwork(kind)).toBeTruthy();
  });
  it('reuses a single SVG tree for unrelated names of the same kind', () => {
    expect(fileArtwork(fileIconKind('foo.ts'))).toBe(fileArtwork(fileIconKind('dir/bar.mts')));
  });
});
