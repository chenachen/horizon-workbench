import type { FileIconKind } from './fileIconArtwork';

// Index the rules once. No file reads, per-path caches or scans of the entire icon set.
function index(groups: Partial<Record<FileIconKind, string>>) {
  const result = new Map<string, FileIconKind>();
  for (const [kind, names] of Object.entries(groups)) {
    for (const name of names.split(' ')) result.set(name, kind as FileIconKind);
  }
  return result;
}

const filenames = index({
  package: 'package.json composer.json deno.json deno.jsonc bower.json lerna.json project.json',
  npm: 'package-lock.json npm-shrinkwrap.json .npmrc .npmignore',
  pnpm: 'pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs pnpmfile.cjs',
  yarn: 'yarn.lock .yarnrc .yarnrc.yml .pnp.cjs .pnp.js',
  bun: 'bun.lock bun.lockb bunfig.toml',
  node: '.nvmrc .node-version .npm-version nodemon.json .node_repl_history',
  git: '.gitignore .gitattributes .gitmodules .gitconfig .gitkeep .git-blame-ignore-revs .mailmap',
  github: 'codeowners funding.yml dependabot.yml',
  ci: 'jenkinsfile .travis.yml .gitlab-ci.yml azure-pipelines.yml bitbucket-pipelines.yml',
  docker: '.dockerignore compose.yaml compose.yml docker-compose.yaml docker-compose.yml',
  make: 'makefile gnumakefile justfile cmakelists.txt build.gradle build.gradle.kts settings.gradle.kts gradlew',
  settings: '.editorconfig .browserslistrc .stylelintrc .watchmanconfig .tool-versions .vsconfig .pre-commit-config.yaml',
  vscode: 'settings.json extensions.json launch.json tasks.json .vscodeignore',
  python: 'pyproject.toml requirements.txt pipfile pipfile.lock poetry.lock uv.lock .python-version setup.cfg',
  go: 'go.mod go.sum go.work go.work.sum',
  rust: 'cargo.toml cargo.lock rust-toolchain rust-toolchain.toml',
  java: 'pom.xml gradle.properties',
  ruby: 'gemfile gemfile.lock rakefile .ruby-version',
  apple: 'podfile podfile.lock package.swift',
  dart: 'pubspec.yaml pubspec.lock',
  text: 'authors notice contributors',
  shell: '.bashrc .bash_profile .zshrc .zprofile .profile .fishrc .huskyrc',
  angular: 'angular.json .angular-cli.json',
  typescriptConfig: 'tsconfig',
  javascriptConfig: 'jsconfig',
  prettier: '.prettierignore',
  eslint: '.eslintignore',
  translation: '.i18nrc',
});

const documents = index({
  readme: 'readme contributing getting_started security',
  license: 'license licence copying unlicense',
  changelog: 'changelog changes history release-notes',
  agent: 'agents claude gemini .cursorrules copilot-instructions',
});

// A tool name only takes precedence for config files, not for e.g. vite.svg.
const configs = index({
  eslint: 'eslint .eslintrc',
  prettier: 'prettier .prettierrc',
  babel: 'babel .babelrc',
  typescriptConfig: 'tsconfig',
  javascriptConfig: 'jsconfig',
  vite: 'vite',
  vitest: 'vitest',
  webpack: 'webpack',
  rspack: 'rspack rsbuild',
  rollup: 'rollup',
  uno: 'uno unocss',
  postcss: 'postcss .postcssrc',
  tailwind: 'tailwind tailwindcss',
  test: 'jest playwright cypress karma mocha .mocharc babel-jest',
  nuxt: 'nuxt',
  next: 'next',
  vue: 'vue',
  svelte: 'svelte',
  angular: 'angular',
  astro: 'astro',
  settings: '.stylelintrc stylelint .swcrc',
});

const extensions = index({
  javascript: 'js mjs cjs es es6 jsm njs',
  typescript: 'ts mts cts',
  react: 'jsx',
  reactTs: 'tsx',
  vue: 'vue',
  svelte: 'svelte',
  astro: 'astro',
  html: 'html htm xhtml shtml hbs handlebars mustache ejs njk pug jade slim twig liquid erb haml jinja jinja2 wxml',
  css: 'css wxss',
  scss: 'scss sass',
  less: 'less',
  style: 'styl stylus pcss postcss',
  wasm: 'wasm wat wast',
  json: 'json jsonc json5 jsonl ndjson geojson webmanifest har',
  yaml: 'yaml yml',
  toml: 'toml',
  xml: 'xml xsl xslt xsd plist pom csproj fsproj vbproj resx iml props targets storyboard xaml axml rss atom',
  settings: 'ini conf config cfg cnf properties prefs desktop service settings rc hjson editorconfig',
  vscode: 'code-workspace code-snippets vsix',
  env: 'env dotenv',
  lock: 'lock lockb',
  markdown: 'md mdx markdown mdown mkd mkdn mdwn qmd rmd',
  text: 'txt text rst adoc asciidoc org nfo rtf',
  pdf: 'pdf',
  word: 'doc docx docm odt pages',
  table: 'csv tsv xls xlsx xlsm ods numbers parquet',
  slides: 'ppt pptx pps odp keynote',
  tex: 'tex latex bib cls sty',
  image: 'png jpg jpeg jpe jfif webp gif avif bmp dib tif tiff ico icns heic heif jxl apng psd ai eps raw dng cur tga exr',
  svg: 'svg svgz',
  design: 'fig sketch xd ase afdesign',
  video: 'mp4 mov webm mkv m4v avi flv wmv mpg mpeg ogv 3gp vob m3u8',
  audio: 'mp3 wav flac aac ogg opus m4a wma aif aiff midi mid mka caf',
  font: 'ttf otf woff woff2 eot ttc pfb',
  model: 'glb gltf fbx stl obj blend dae 3ds usdz',
  archive: 'zip rar gz tgz tar bz bz2 tbz2 7z xz txz zst lz4 brotli br cab iso deb rpm apk ipa dmg',
  binary: 'bin dat dll exe lib sys so dylib o a pdb class jar aar war msi app node elf out pyc pyo pyd',
  key: 'pem crt key cer csr p12 pfx jks pub gpg asc der keystore',
  database: 'db sqlite sqlite3 db3 mdb accdb rdb dbf',
  sql: 'sql ddl dml mysql pgsql psql plsql hql',
  graphql: 'gql graphql graphqls',
  schema: 'prisma proto avsc thrift prisma-schema',
  http: 'http rest curl',
  git: 'patch diff gitignore gitattributes gitmodules',
  log: 'log trace',
  map: 'map tsbuildinfo',
  shell: 'sh bash zsh fish ksh csh command bashrc bash_profile zshrc zprofile profile envrc',
  powershell: 'ps1 psd1 psm1 ps1xml bat cmd',
  docker: 'dockerfile',
  make: 'mk cmake gradle ninja bazel bzl',
  python: 'py pyw pyi pyx pxd pxi',
  notebook: 'ipynb',
  go: 'go',
  rust: 'rs',
  java: 'java jsp jspx',
  kotlin: 'kt kts',
  swift: 'swift',
  apple: 'm mm',
  c: 'c h',
  cpp: 'cpp cxx cc hpp hh hxx inl ipp cu cuh',
  csharp: 'cs csx razor cshtml sln',
  php: 'php php3 php4 php5 php7 php8 phtml phps',
  ruby: 'rb gemspec ru gem rake',
  lua: 'lua luau',
  dart: 'dart',
  r: 'r rproj rdata',
  scala: 'scala sc sbt',
  elixir: 'ex exs eex heex',
  code: 'zig nim v vhdl sv sol fs fsx vb hs pl pm erl hrl groovy jl clj cljs edn lisp el coffee asm s pas ml mli vala gd vuex shader glsl frag vert wgsl hlsl',
  translation: 'po pot mo xliff xlf arb strings',
});

export function fileIconKind(path: string): FileIconKind {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase();
  const exact = filenames.get(name);
  if (exact) return exact;
  const dot = name.indexOf('.', 1);
  const stem = dot < 0 ? name : name.slice(0, dot);
  if (stem === '.env' || stem === '.envrc') return 'env';
  if (stem === 'dockerfile' || stem === 'containerfile' || stem === 'docker-compose') return 'docker';
  if (dot < 0) return documents.get(name) ?? (name.startsWith('.') ? configs.get(name) ?? extensions.get(name.slice(1)) : undefined) ?? 'default';
  const ext = name.slice(name.lastIndexOf('.') + 1);
  if (/^(md|markdown|txt|rst|adoc|mdx)$/.test(ext)) return documents.get(stem) ?? extensions.get(ext) ?? 'text';
  if (/^(?:[cm]?[jt]sx?|jsonc?|ya?ml)$/.test(ext)) {
    if (/(^|\.)d\.[cm]?ts$/.test(name)) return 'declaration';
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(name)) return 'test';
    const config = configs.get(stem);
    if (config && (name.startsWith('.') || name.includes('.config.') || stem === 'tsconfig' || stem === 'jsconfig'
      || stem === 'webpack' || stem === 'rspack' || stem === 'vitest')) return config;
  }
  return extensions.get(ext) ?? 'default';
}
