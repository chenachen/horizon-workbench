import type { IOnigLib } from 'vscode-textmate';
import { loadWASM, OnigScanner, OnigString } from 'vscode-oniguruma';
import onigurumaUrl from 'vscode-oniguruma/release/onig.wasm?url';

let oniguruma: Promise<IOnigLib> | undefined;
export function loadOniguruma(): Promise<IOnigLib> {
  if (!oniguruma) {
    oniguruma = fetch(onigurumaUrl).then(async response => {
      if (!response.ok) throw new Error(`无法加载 TextMate 正则引擎 (${response.status})`);
      await loadWASM(await response.arrayBuffer());
      return {
        createOnigScanner: (patterns: string[]) => new OnigScanner(patterns),
        createOnigString: (text: string) => new OnigString(text),
      };
    }).catch(error => { oniguruma = undefined; throw error; });
  }
  return oniguruma;
}
