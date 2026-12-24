import type { IOnigLib, OnigScanner } from 'vscode-textmate';
import { createBinding } from 'virtual:horizon-oniguruma';
import onigurumaUrl from 'vscode-oniguruma/release/onig.wasm?url';

// TextMate owns the rule IDs. Only the ordered regexes belong to the
// scanner, which can be shared even when two grammars use different IDs.
export function shareScanners(binding: IOnigLib): IOnigLib {
  const scanners = new Map<string, { scanner: OnigScanner; users: number }>();
  return {
    createOnigString: text => binding.createOnigString(text),
    createOnigScanner(patterns) {
      const key = JSON.stringify(patterns);
      let entry = scanners.get(key);
      if (!entry) {
        entry = { scanner: binding.createOnigScanner(patterns), users: 0 };
        scanners.set(key, entry);
      }
      entry.users++;
      const shared = entry;
      let disposed = false;
      return {
        findNextMatchSync: shared.scanner.findNextMatchSync.bind(shared.scanner),
        dispose() {
          if (disposed) return;
          disposed = true;
          if (--shared.users === 0) {
            scanners.delete(key);
            shared.scanner.dispose?.();
          }
        },
      };
    },
  };
}

let oniguruma: Promise<IOnigLib> | undefined;
export function loadOniguruma(): Promise<IOnigLib> {
  if (!oniguruma) {
    const pending = fetch(onigurumaUrl).then(async response => {
      if (!response.ok) throw new Error(`无法加载 TextMate 正则引擎 (${response.status})`);
      const binding = createBinding();
      await binding.loadWASM(await response.arrayBuffer());
      return shareScanners(binding);
    });
    oniguruma = pending;
    void pending.catch(() => { if (oniguruma === pending) oniguruma = undefined; });
  }
  return oniguruma;
}

export function releaseOniguruma() { oniguruma = undefined; }
