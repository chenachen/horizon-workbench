import type { ReactNode } from 'react';

// Draw at the size used by the tree. Paths, rather than system fonts, keep the
// most common marks crisp across platforms and independent of editor zoom.
const ink = '#20283b', white = '#fff', gold = '#ffcf48', blue = '#388cf5';
const sky = 'var(--file-sky,#54bbfa)', teal = 'var(--file-teal,#2fc8ac)';
const amber = 'var(--file-amber,#ffbc46)', purple = 'var(--file-purple,#ad8bff)';
const red = '#f46157', pink = '#eb669c', orange = '#fb8345', green = '#40bf81';
const slate = 'var(--file-slate,#a9bad0)';
const solid = (fill: string, d: string) => <path fill={fill} d={d} />;
const line = (stroke: string, d: string, width = 1.6) =>
  <path fill="none" stroke={stroke} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" d={d} />;
const square = (fill: string) => <rect x="1" y="1" width="14" height="14" rx="2.6" fill={fill} />;
const dot = (fill: string, cx: number, cy: number, r: number) => <circle fill={fill} cx={cx} cy={cy} r={r} />;
const tile = (fill: string, mark: string, color = white) => <>{square(fill)}
  <text x="8" y="11.4" textAnchor="middle" fill={color} fontFamily="Arial,sans-serif" fontWeight="bold"
    fontSize={mark.length === 1 ? 10 : 8.6} textLength={mark.length === 1 ? 7.8 : 11.8} lengthAdjust="spacingAndGlyphs">{mark}</text>
</>;
const sheet = (color: string, detail: ReactNode) => <>
  {solid(color, 'M4 1h5l4.5 4.5V14c0 .6-.5 1-1 1H4a1.5 1.5 0 0 1-1.5-1.5v-11A1.5 1.5 0 0 1 4 1')}
  {solid('#fff9', 'M9 1v3.5a1 1 0 0 0 1 1h3.5Z')}{detail}
</>;
const cube = (top: string, left: string, right: string) => <>
  {solid(top, 'M8 .5 15 4 8 7.7 1 4Z')}{solid(left, 'M1 4 8 7.7V16l-7-4Z')}{solid(right, 'M15 4 8 7.7V16l7-4Z')}
</>;
const config = (fill: string, center: string) => <>
  {solid(fill, 'M6.5.7h3l.5 1.9 1.4.8 1.9-.5 1.5 2.6-1.4 1.6v1.8l1.4 1.6-1.5 2.6-1.9-.5-1.4.8-.5 1.9h-3L6 13.4l-1.4-.8-1.9.5-1.5-2.6 1.4-1.6V7.1L1.2 5.5l1.5-2.6 1.9.5L6 2.6Z')}
  {dot(center, 8, 8, 3.2)}
</>;
const shield = (fill: string, light: string, detail: string) => <>
  {solid(fill, 'M1.5 1h13l-1.2 12.5L8 15.2l-5.3-1.7Z')}
  {solid(light, 'M8 2.5h5L12 12.4l-4 1.3Z')}
  {solid(white, detail)}
</>;
const script = (ts: boolean) => {
  const fg = ts ? white : ink;
  return <>{square(ts ? '#3286ec' : '#ffda47')}
    {solid(fg, ts ? 'M2.2 5.5h5.9v1.7H6.05v6.2h-1.8V7.2H2.2Z' : 'M5.5 5.5h1.9v5.3c0 3.4-4 3.7-5.2 1.3l1.5-.95c.7 1.24 1.8 1.1 1.8-.24Z')}
    {solid(fg, 'M13.7 6.8 12.3 7.7c-.8-1.3-2.4-.6-1.75.32.5.7 3.4.88 3.4 3.22 0 2.74-4.1 3.1-5.6.84l1.4-1c.94 1.47 3.01.99 2.39-.13-.45-.8-3.49-.94-3.49-3.28 0-2.67 3.84-3.12 5.05-.87')}
  </>;
};
const atom = (color: string) => <g stroke={color} strokeWidth="1.15" fill="none">
  <ellipse cx="8" cy="8" rx="7.3" ry="2.85" />
  <ellipse cx="8" cy="8" rx="7.3" ry="2.85" transform="rotate(60 8 8)" />
  <ellipse cx="8" cy="8" rx="7.3" ry="2.85" transform="rotate(-60 8 8)" />
  <circle cx="8" cy="8" r="1.4" fill={color} stroke="none" />
</g>;
const terminal = (color: string) => <>{solid(color, 'M2 2h12q2 0 1.7 2l-1.5 8Q14 14 12 14H2q-2 0-1.7-2l1.5-8Q2 2 4 2')}
  {line(white, 'm5.6 5 2.8 3-4 3m4.6 0h2.5', 1.45)}</>;
const data = (color: string, shade: string) => <>
  {solid(shade, 'M2 4h12v8c0 4-12 4-12 0Z')}
  {solid(color, 'M2 4a6 2.7 0 1 1 12 0 6 2.7 0 1 1-12 0M2 6q6 3.4 12 0v2Q8 12 2 8Zm0 4q6 3.4 12 0v2q-6 4-12 0Z')}
</>;
const bolt = 'M7.5 1 13 .1 10 6h2L6.2 15l1.2-6H5.2Z';
const brackets = 'M5 4 1.5 8 5 12m6-8 3.5 4-3.5 4M9.4 2 6.6 14';
const lines = 'M5.4 7h5.2m-5.2 2.6h5.2m-5.2 2.6h3.1';
const marks = {
  default: sheet(slate, null),
  text: sheet('#afc6df', line('#344966', lines, 1.25)),
  javascript: script(false),
  typescript: script(true),
  declaration: <>{solid(blue, 'M1 1h5v14H1V1M10 1h5v14h-5Z')}{solid('#b8e0ff','M3 3h10v10H3Z')}{solid('#15508e','M5 4.5h3a3.5 3.5 0 0 1 0 7H5Zm2 1.7v3.6h1a1.8 1.8 0 0 0 0-3.6Z')}</>,
  vue: <>{solid('#3ecd90', 'M0 1.6h3.3L8 9.7l4.7-8.1H16L8 15.4Z')}{solid('var(--file-vue,#4c6e94)', 'M3.3 1.6h3L8 4.5l1.7-2.9h3L8 9.7Z')}</>,
  react: atom('var(--file-sky,#44c8e8)'),
  reactTs: atom('#538ffd'),
  angular: <>{solid('#ec366c','M8 .4 15 3l-1.1 9L8 15.6 2.1 12 1 3Z')}{line(white,'m4.6 11.5 3.4-8 3.4 8M6 9h4')}</>,
  svelte: <>{solid('#fe502a','M14.2 2.8c1.4 2 .7 4-.1 5.2.8 1.9 0 4.1-2 5.4l-3.2 2C5.2 17 1.1 14.6 1 11.2q-.1-2 1-3.2C.6 4 5 2.6 7.2 1 10-.5 12.6.2 14.2 2.8')}{line(white,'M11.2 5c-1.2-2.4-3.7-.5-5.4.5C3.4 7.1 5.1 10 8 8s4.6 1 2.2 2.5c-1.7 1-4.2 2.9-5.4.5')}</>,
  nuxt: <>{line('#21c683', 'M1 13 7 2.5 13 13Zm5 0 4.6-8L15 13Z', 1.85)}</>,
  next: <>{dot(slate,8,8,7.5)}{dot('#232a39',8,8,6.6)}{line(white,'M5 11V5l7 9M11 5v4',1.4)}</>,
  astro: <>{solid('var(--file-slate,#dae5ff)','m1 12 4.5-11h5L15 12l-4-2-3-7-3 7Z')}{solid('#ff6245','M4 10q4 3 8 0Q8 14 8 16q-1-2-4-6')}</>,
  html: shield('#ed562e','#ff7a3c','M4 3.7h8l-.2 1.7H6l.1 1.4h5.6l-.5 5-3.2 1-3.2-1-.2-2.4h1.8l.1 1.1 1.5.5 1.5-.5.2-2H4.4Z'),
  css: shield('#3974e8','#549eff','M4 3.7h8l-.8 8.1-3.2 1-3.2-1-.2-2.4h1.8l.1 1.1 1.5.5 1.5-.5.2-2H6l-.2-1.7h4.1l.1-1.4H4.2Z'),
  scss: <>{dot('#d85795',8,8,7.4)}{line(white,'M5 11q-2-1 2-2c3-1-4-2-1-4 5-3 8 0 2 1m-3 6c5-2 4-3 6-4',1.45)}</>,
  less: <>{line('#588fe6','M4 2H2v4L1 8l1 2v4h2m8-12h2v4l1 2-1 2v4h-2',1.7)}{line(sky,'M6.5 4v7h3',1.8)}</>, style: line(pink, brackets),
  wasm: tile('#6959eb','W'),
  json: line(amber,'M5.5 1.8c-4 0 .2 6.2-4.1 6.2 4.3 0 .1 6.2 4.1 6.2m5-12.4c4 0-.2 6.2 4.1 6.2-4.3 0-.1 6.2-4.1 6.2',2.2),
  yaml: <>{line(red,'M3 2 8 8l5-6M8 8v6',2.4)}{dot(amber,13,9,1.2)}{dot(amber,13,13,1.2)}</>,
  toml: <>{line(slate,'M4 2H1.6v12H4m8-12h2.4v12H12')}{line(red,'M5 5h6M8 5v6',2)}</>,
  xml: line(orange, brackets, 1.9), code: line(sky, brackets, 1.9),
  settings: config(slate,'#44546e'), typescriptConfig: config(blue,'#d3efff'), javascriptConfig: config('#edb521','#fff3b2'),
  env: <>{square('#eab944')}{line(ink,'M11 4.4H6v7.2h5M6 8h4',1.8)}{dot(ink,3.5,11.7,1)}</>,
  package: <>{cube('#ffd694','#f6aa52','#d87a32')}{solid('#fff1cb','M4 2.5 11 6v3l1.8-1V5L6 1.5Z')}</>,
  npm: <>{square('#e44541')}{solid(white,'M4 4h8v8H9.5V6H7v6H4Z')}</>,
  pnpm: <>{solid('#f7ad24','M1 1h4v4H1Zm5 0h4v4H6Zm5 0h4v4h-4Zm0 5h4v4h-4Z')}{solid(slate,'M6 6h4v4H6Zm-5 5h4v4H1Zm10 0h4v4h-4Z')}</>,
  yarn: tile('#3299c5','Y'), bun: <>{dot('#ffdfbb',8,8,7)}{dot(ink,5,8,1.2)}{dot(ink,11,8,1.2)}{line(ink,'M6.5 11q1.5 2 3 0',1.2)}</>,
  node: <>{solid('#65ba56','M8 0 15 4v8l-7 4-7-4V4Z')}{line(white,'M5.3 11V5l5.4 6V5')}</>,
  git: <>{solid('#f0573b','M8 0 16 8 8 16 0 8Z')}{line(white,'m5 3 6 6M8 6v6',1.25)}{dot(white,8,6,1.4)}{dot(white,11,9,1.3)}{dot(white,8,12,1.3)}</>,
  github: <>{dot(slate,8,8,7.5)}{solid(ink,'M4 3.4 6.1 5q2-.7 3.8 0L12 3.4v3q2 4-2.7 4.7l.6 3.9H6.1l.6-3.9Q2 10.4 4 6.4Z')}</>,
  ci: <>{line(teal,'M3 3v10h9M3 3h9')}{dot(green,3,3,2.3)}{dot(sky,12,3,2.3)}{dot(sky,12,13,2.3)}</>,
  docker: solid('#2a9cf5','M0 8h11q1-1 1-3l1.8 1.3L16 6q-.7 2.2-3 3c-1.7 6-12 8-13-1M1 5h2v2H1Zm3 0h2v2H4Zm3 0h2v2H7Zm-3-3h2v2H4Zm3 0h2v2H7Z'),
  vscode: solid('#32a7ef','M1 5 3 3l3.5 3L12 1l3 1v12l-3 1-5.5-5L3 13l-2-2 3.5-3Zm7.5 3L12 11V5Z'),
  make: config(orange,ink),
  eslint: <>{solid('#8671ee','M4.1 1h7.8l4 7-4 7H4.1l-4-7Z')}{solid('#5543c2','m8 2.8 4.5 2.6v5.2L8 13.2l-4.5-2.6V5.4Z')}{line('#ddd8ff','m8 3.6 4 2.2v4.4l-4 2.2-4-2.2V5.8Z',1.15)}</>,
  prettier: <>{line(sky,'M2 2h8M9 8h5M2 14h5',2)}{line(amber,'M2 5h4m-4 6h9',2)}{line(pink,'M9 5h4M2 8h4m4 6h3',2)}</>,
  babel: tile('#f3d65d','B',ink),
  vite: <>{solid('#9b62f5','M.3 2 8 3.5 15.7 2 8 15.8Z')}{solid('#58caff','M.3 2 8 3.5l-2.7 7Z')}{solid('#ffda43',bolt)}</>,
  vitest: <>{line('#76bd42','m1.6 9.8 4 4 8.7-9',2.5)}{solid(gold,'M5 1h5L7 5h2L4 11l1-4H2Z')}</>,
  webpack: <>{cube('#98dcff','#57a8ea','#2b79bd')}{line('#e2f7ff','M1 4 8 8 15 4M8 8v7',1.3)}</>,
  rspack: <>{cube('#ffbf6e','#fa7b39','#e94627')}{solid('#fff2d1','M7 3h4L8.5 7H11l-5 6 1-4H4.5Z')}</>,
  rollup: <>{solid('#f24441','M3 1h6c6 0 7 7 2 9l3 5H3Z')}{solid('#ffc549','M3 15 9 4 7 10l6 5Z')}</>,
  uno: <>{dot('#8f96a9',11.5,4.5,3.4)}{dot('#68bfde',4.5,11.5,3.4)}{dot('#bf99fc',11.5,11.5,3.4)}</>,
  postcss: <>{line('#f56347','M8 2a6 6 0 1 1-6 6 6 6 0 0 1 6-6Zm0 0L2 12h12Z',1.6)}</>,
  tailwind: solid('#29bedb','M4 6c.6-2.7 3-4 6-3 2.6.9 3 3.6 6 1-1 4-4.4 5-7.8 2.2C6.6 5 5.5 5 4 6M0 12c.6-2.7 3-4 6-3 2.6.9 3 3.6 6 1-1 4-4.4 5-7.8 2.2C2.6 11 1.5 11 0 12'),
  test: <>{solid('#33bb7d','M5 1h6v2h-1v3l4.6 7Q15.5 15 13 15H3Q.5 15 1.4 13L6 6V3H5Z')}{line(white,'m5.5 11 1.6 1.6L11 9',1.45)}</>,
  markdown: <>{solid('#4e9af1','M2 2.3h12a2 2 0 0 1 2 2v7.4a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V4.3a2 2 0 0 1 2-2')}{solid(white,'M1.7 11V5h1.9l1.6 2.3L6.8 5h1.8v6H7V7.5l-1.8 2.3-1.8-2.3V11ZM11 5h1.8v3h1.7l-2.6 3.2L9.3 8H11Z')}</>,
  readme: <>{solid('#528ff2','M.5 2q4-1 7 1.5V15q-3-2.5-7-1.5Z')}{solid(sky,'M15.5 2q-4-1-7 1.5V15q3-2.5 7-1.5Z')}{line(white,'m3 6 2 .6M3 9l2 .6m6-3L13 6m-2 3.6 2-.6',1.2)}</>,
  license: <>{dot(amber,8,8,7)}{line(ink,'M10 5.7a3.1 3.1 0 1 0 0 4.6',1.6)}</>,
  changelog: <>{line(teal,'M2 4v4h4M2 8a6 6 0 1 1 2 4M8 5v3l2 1.5')}</>,
  agent: <>{solid(purple,'M7 .4Q8 7 14 8q-6 1-7 7.6Q6 9 0 8q6-1 7-7.6')}{solid(sky,'M13 0q0 3 3 3-3 0-3 3 0-3-3-3 3 0 3-3')}</>,
  image: <>{square('#9870ec')}{dot('#ffe49d',5,5.2,1.6)}{solid('#e8deff','m2.6 12.6 3.2-4.2 1.8 2 2.9-4 3 6.2Z')}</>,
  svg: <>{line(orange,'m8 1 7 7-7 7-7-7ZM4 8h8M8 4v8',1.65)}{dot(amber,8,8,2)}</>,
  design: <>{dot(red,5.5,3.5,2.55)}{dot(pink,10.5,3.5,2.55)}{dot(purple,5.5,8,2.55)}{dot(sky,10.5,8,2.55)}{dot(teal,5.5,12.5,2.55)}</>,
  pdf: sheet('#f05b54',line(white,'M5 11q4-2 3-6-2 4 3 5-4-1-6 1',1.3)),
  word: tile('#3886da','W'), slides: tile('#e96844','P'), tex: tile('#459e9b','Te'),
  table: <>{square('#2fa673')}{line(white,'M4 4h8v8H4ZM4 7h8M7 7v5',1.25)}</>,
  video: <>{square('#df5990')}{solid(white,'M6 4.5 12 8l-6 3.5Z')}</>,
  audio: <>{solid(pink,'M5 3 14 1v10h-2V5L7 6v7H5Z')}{dot(pink,4,12.5,2.7)}{dot(pink,11.5,10.5,2.7)}</>,
  font: line(purple,'m2 13 5.8-11 5.7 11M4 10h8',2.2),
  model: cube('#c6abff','#9f6af1','#7448ce'),
  archive: sheet(amber,solid('#805028','M6 1h1.5v2H6Zm1.5 2H9v2H7.5ZM6 5h1.5v2H6Zm1.5 2H9v2H7.5ZM6 10h3v3H6Z')),
  binary: tile('#66778e','01'),
  key: <>{line(amber,'M6 10 14 2m-2 2 2 2M10 6l2 2',2.3)}{dot(amber,4.8,11.2,4)}{dot('#79512a',4.8,11.2,1.45)}</>,
  lock: <>{line(slate,'M4.5 8V6C4.5.5 11.5.5 11.5 6V8',1.9)}{solid(amber,'M2 7h12v8H2Z')}{line(ink,'M8 10v2')}</>,
  database: data('#af8aff','#6649b3'), sql: data('#55c2fa','#216ca4'),
  graphql: <>{line('#e950a6','M8 1 14 4.5v7L8 15l-6-3.5v-7L8 1Zm0 0 6 10.5H2Z',1.5)}</>,
  schema: line(teal,'m1.5 10 8-9 5 13-9-1Zm4 3 4-12',1.8),
  http: line(sky,'M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 1 1 0-13M1.5 8h13m-6.5-6.5q-5 6.5 0 13 5-6.5 0-13',1.35),
  log: sheet(slate,line(ink,'m5 7 2 2-2 2m3 0h3',1.3)), map: line(slate,'M2 3 6 1l4 2 4-2v12l-4 2-4-2-4 2ZM6 1v12m4-10v12',1.3),
  shell: terminal('#299b7c'), powershell: terminal('#3e86e8'),
  python: <>{solid('#489be6','M2 11Q0 11 0 8t2-3h5V4H4V2q0-2 4-2t4 2v3q0 2-2 2H6q-3 0-3 4Z')}{solid(gold,'M14 5q2 0 2 3t-2 3H9v1h3v2q0 2-4 2t-4-2v-3q0-2 2-2h4q3 0 3-4Z')}{dot(white,6.2,2.1,.85)}{dot(ink,9.8,13.9,.85)}</>,
  go: tile('#24aaca','Go'), rust: <>{config('#dc8356',ink)}{dot(ink,8,8,4.5)}{solid(white,'M6 11V5h2.5q3 .5 1 3.5L11 11H9L7.5 8.6V11Zm1.5-4h1V6h-1Z')}</>,
  java: <>{line(sky,'M2 9q5 2 10 0l-1 4q-4 2-8 0ZM12 9h2v2l-2 1',1.45)}{line(orange,'M6 7C1 4 10 4 8 1M9 7q-2-1 2-3',1.6)}</>,
  ruby: <>{solid('#ee4b55','M1 12 3 5 9 1l5 1 1 5-3 8Z')}{solid('#a42c47','M1 12 10 9l2 6Z')}{solid('#ff9881','M3 5 9 1l1 5Z')}</>,
  apple: <>{solid(slate,'M8 4q-4-1.8-5.5 1C.3 9 4 16 6 15l2-.7 2 .7q2 .5 4.2-4Q10 8.7 14 5c-2-3-4.5-1.2-6-1M8 3Q8 0 11 0 11 3 8 3')}</>,
  dart: <>{solid('#2991e7','M1 6 6 1h5l4 4v10H6L1 10Z')}{solid('#4ed6ed','M6 1h5l4 4v6Z')}{solid('#1365aa','M1 6h5l9 9H6Z')}</>,
  notebook: <>{line(orange,'M2 5Q8 0 14 5M2 11q6 5 12 0',2.2)}{dot(slate,12,1,1)}{dot(slate,4,15,1)}</>,
  kotlin: <>{square('#8c60ed')}{solid('#ff7368','M1 1h14L1 15Z')}{solid('#c763d4','M1 15 8 8l7 7Z')}</>,
  swift: <>{square('#fa6943')}{solid(white,'M3 4l5 3.6L5 3l5.6 4.6Q12 6 10 3q3 2 2 7l1 3q-1.6-2-3-1c-2 .8-5.5 0-7.5-3q3 2 6 .7Z')}</>,
  c: tile('#488acb','C'),
  cpp: <>{solid('#3787df','M8 0 15.5 4v8L8 16 .5 12V4Z')}{line(white,'M8 5a3.5 3.5 0 1 0 0 6',1.85)}{line(white,'M8 8h2.4m-1.2-1.2v2.4M12 8h2.4m-1.2-1.2v2.4',1.1)}</>,
  csharp: tile('#815ad5','C#'),
  php: <><ellipse cx="8" cy="8" rx="8" ry="5.8" fill="#9893e4" />{line(ink,'m2 11 1-5h1a1.5 1.5 0 1 1 0 3H2.5m4 0 1-5m-.4 2q3-.5 2.2 1.5L9 9m1 2 1-5h1a1.5 1.5 0 1 1 0 3h-1.5',1.1)}</>,
  lua: <>{dot('#5268d1',8,8,6.5)}{dot(white,10,6,2)}{dot(sky,14,2,1.6)}</>,
  r: tile('#4d84d8','R'), scala: tile('#d74d58','Sc'), elixir: tile('#8757ba','Ex'), translation: tile('#309baf','Aa'),
};

export type FileIconKind = keyof typeof marks;

// Cache by kind only. Every occurrence of a type can reuse the same React tree.
const icons = new Map<FileIconKind, ReactNode>();
export function fileArtwork(kind: FileIconKind) {
  let icon = icons.get(kind);
  if (!icon) {
    icon = <svg aria-hidden="true" className={`file-kind-icon file-kind-${kind}`} width="16" height="16" viewBox="0 0 16 16">
      {marks[kind]}
    </svg>;
    icons.set(kind, icon);
  }
  return icon;
}
