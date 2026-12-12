import { INITIAL, Registry, type IGrammar, type StateStack } from 'vscode-textmate';
import { loadOniguruma } from './textmateOniguruma';
import type { TokenizerReply, TokenizerRequest } from './textmateLongLines';

let ready: Promise<IGrammar>;
const stack: StateStack[] = [];

self.onmessage = async ({ data }: MessageEvent<TokenizerRequest>) => {
  if (data.kind === 'init') {
    const { scope, theme, grammars, injections } = data.grammar;
    const registry = new Registry({
      onigLib: loadOniguruma(), theme,
      loadGrammar: async name => grammars.get(name) ?? null,
      getInjections: name => injections.get(name) ?? [],
    });
    ready = registry.loadGrammar(scope).then(grammar => {
      if (!grammar) throw new Error(`无法加载 TextMate 语法 ${scope}`);
      return grammar;
    });
    // The lines request below observes initialization failures.
    void ready.catch(() => {});
    return;
  }
  try {
    const grammar = await ready;
    const { from, lines, emitFrom } = data;
    stack.length = from - 1;
    const tokens: Uint32Array[] = [];
    for (const [i, line] of lines.entries()) {
      const result = grammar.tokenizeLine2(line, stack.at(-1) ?? INITIAL);
      stack.push(result.ruleStack);
      if (from + i >= emitFrom) tokens.push(result.tokens);
    }
    self.postMessage({ kind: 'lines', through: stack.length, emitFrom, tokens } satisfies TokenizerReply,
      { transfer: tokens.map(t => t.buffer) });
  } catch (error) {
    self.postMessage({ kind: 'error', message: error instanceof Error ? error.message : String(error) } satisfies TokenizerReply);
  }
};
