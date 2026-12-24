import { memo, type ReactNode } from 'react';

// The tab and the front cover use separate tones. Opening the folder exposes
// the paper and angles the cover, so the state is legible without colour.
const sky = ['#67b5fc', '#357acb'] as const;
const mint = ['#4ed5b5', '#1a9788'] as const;
const lilac = ['#b49afb', '#785add'] as const;
const honey = ['#ffc258', '#de872d'] as const;
const coral = ['#ff938a', '#da5968'] as const;
const slate = ['#a1b5ce', '#607c9e'] as const;

function folder(kind: string, [cover, back]: readonly [string, string], badge?: ReactNode) {
  const draw = (open: boolean) => (
    <svg className={`folder-kind-icon folder-kind-${kind}`} data-open={open} aria-hidden="true"
      width="16" height="16" viewBox="0 0 16 16">
      <path fill={back} d="M.5 3.4A1.4 1.4 0 0 1 1.9 2h3.5c.6 0 .9.1 1.3.5l1 1h5.1A1.2 1.2 0 0 1 14 4.7V13l-1 1H2a1.5 1.5 0 0 1-1.5-1.5Z" />
      {open && <rect x="2" y="4.5" width="11" height="7" rx=".8" fill="#f1f7ff" />}
      <path fill={cover} d={open
        ? 'M.9 13.5 3.1 7a1.4 1.4 0 0 1 1.4-1h10.3a1 1 0 0 1 1 1.3l-1.9 5.5a1.8 1.8 0 0 1-1.7 1.2H2q-.8 0-1.1-.5Z'
        : 'M.5 5H14a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 14 14H2a1.5 1.5 0 0 1-1.5-1.5Z'} />
      <path fill="#fff" opacity=".33" d={open ? 'M3.1 7q.3-1 1.4-1h10.3q.9 0 1 1Z' : 'M.5 5H14q1.2 0 1.4 1H.5Z'} />
      {badge && <g transform={open ? 'translate(9 10.3)' : 'translate(8 9.7)'} fill="none" stroke="#19304e"
        strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">{badge}</g>}
    </svg>
  );
  return { closed: draw(false), open: draw(true) };
}

const plain = folder('default', sky);
const kinds = new Map<string, typeof plain>();
function register(names: string, icon: typeof plain) {
  for (const name of names.split(' ')) kinds.set(name, icon);
}

register('src source lib', folder('source', mint, <path d="m-2-2-2 2 2 2m4-4 2 2-2 2M.6-2.2-.6 2.2" />));
register('packages apps modules', folder('packages', honey,
  <path strokeWidth="1" d="m0-2.7 3 1.4v2.7L0 2.8l-3-1.4v-2.7ZM-3-1.3l3 1.4 3-1.4M0 .1v2.6" />));
register('components widgets ui', folder('components', lilac,
  <path stroke="none" fill="#392f68" d="M-2.8-2.5h2.3v2h-2.3zm3.3 0h2.3v2H.5zm-3.3 3h2.3v2h-2.3zm3.3 0h2.3v2H.5z" />));
register('views pages screens layouts', folder('views', ['#538ffd', '#345ec2'],
  <g stroke="none">
    <path fill="#bcdcff" d="M-3-3h4v5h-4Z" />
    <path fill="#fff" d="M-1-2h3l2 2v3h-5Z" />
    <path fill="#94c0ff" d="M2-2v2h2Z" />
  </g>));
register('assets images image img pictures icons media', folder('images', coral, <>
  <circle cx="-2.2" cy="-1.5" r=".9" fill="#542942" stroke="none" />
  <path fill="#542942" stroke="none" d="m-4 2 2.6-2.6L0 .6l1.8-2.7L4.2 2Z" />
</>));
register('js javascript scripts', folder('scripts', honey,
  <path strokeWidth="1.15" d="M-1-2v2.7q0 1.5-1.3 1.5-.9 0-1.3-.8M3.4-1.6C2-3 .1-1.5 1.3-.5c.5.4 2.1.5 2.1 1.5 0 1.3-1.9 1.7-2.9.6" />));
register('ts typescript', folder('typescript', sky,
  <path strokeWidth="1.15" d="M-4-2h3.5M-2.2-2v4M3.4-1.6C2-3 .1-1.5 1.3-.5c.5.4 2.1.5 2.1 1.5 0 1.3-1.9 1.7-2.9.6" />));
register('styles style css scss less sass', folder('styles', lilac,
  <path strokeWidth="1.1" d="m-1-2.3-.9 4.6m3.8-4.6L1 2.3M-3-1h6M-3 1h6" />));
register('test tests __tests__ __test__ e2e spec', folder('tests', mint, <path strokeWidth="1.6" d="m-3 0 2 2 4-4" />));
register('docs doc documentation', folder('docs', honey, <path strokeWidth="1.1" d="M-3-2h6M-3 0h6M-3 2h3.5" />));
register('node_modules', folder('dependencies', ['#99d374', '#53a060'],
  <path strokeWidth="1.25" d="M0-2.5 2.5-1v2L0 2.5-2.5 1v-2Z" />));
register('dist build out target coverage', folder('output', slate, <path d="M0 1.5v-4M-2-.5l2-2 2 2M-3 2h6" />));
register('config configs settings .vscode .idea', folder('config', slate,
  <path d="M-3-1.4h6M-3 1.4h6M-1-2.3v1.8M1 .5v1.8" />));

export const FolderKindIcon = memo(function FolderKindIcon({ name, expanded }: { name: string; expanded: boolean }) {
  const icon = kinds.get(name.toLowerCase()) ?? plain;
  return expanded ? icon.open : icon.closed;
});
