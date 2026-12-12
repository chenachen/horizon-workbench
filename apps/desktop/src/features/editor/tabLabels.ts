/** Show a directory only for duplicate names. Count suffixes, so opening
 * ui/src/index.ts and api/src/index.ts disambiguates beyond their shared src. */
export function tabLabels(paths: string[]) {
  const parts = paths.map(path => path.split(/[\\/]/));
  const counts = new Map<string, number>();
  for (const path of parts) {
    let suffix = '';
    for (let i = path.length - 1; i >= 0; i--) {
      suffix = suffix ? path[i] + '/' + suffix : path[i];
      counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
    }
  }
  return parts.map(path => {
    const name = path[path.length - 1];
    if (counts.get(name) === 1) return { name, directory: '' };
    let start = path.length - 1;
    while (start > 0 && counts.get(path.slice(start).join('/')) !== 1) start--;
    return { name, directory: path.slice(start, -1).join('/') || '.' };
  });
}
