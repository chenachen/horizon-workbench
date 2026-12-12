import type { Text } from '@codemirror/state';
import type { IRawGrammar, IRawTheme } from 'vscode-textmate';

export interface WorkerGrammar {
  scope: string;
  theme: IRawTheme;
  grammars: Map<string, IRawGrammar>;
  injections: Map<string, string[]>;
}

export type TokenizerRequest =
  | { kind: 'init'; grammar: WorkerGrammar }
  | { kind: 'lines'; from: number; lines: string[]; emitFrom: number };
export type TokenizerReply =
  | { kind: 'lines'; through: number; emitFrom: number; tokens: Uint32Array[] }
  | { kind: 'error'; message: string };

/** One outstanding batch. Edits invalidate its suffix, including edits made while it runs. */
export class LongLineTokenizer {
  private worker: Worker;
  private tokens: Array<Uint32Array | undefined> = [];
  private valid = 0;
  private inflightValidThrough?: number;

  constructor(grammar: WorkerGrammar, progress: () => void, fail: (error: Error) => void) {
    this.worker = new Worker(new URL('./textmate.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onerror = event => fail(new Error(event.message));
    this.worker.onmessage = ({ data }: MessageEvent<TokenizerReply>) => {
      if (data.kind === 'error') { fail(new Error(data.message)); return; }
      this.valid = Math.min(data.through, this.inflightValidThrough!);
      for (let n = data.emitFrom; n <= this.valid; n++) this.tokens[n - 1] = data.tokens[n - data.emitFrom];
      this.inflightValidThrough = undefined;
      progress();
    };
    this.worker.postMessage({ kind: 'init', grammar } satisfies TokenizerRequest);
  }

  get readyThrough(): number { return this.valid; }
  tokensFor(n: number): Uint32Array | undefined { return this.tokens[n - 1]; }

  invalidate(firstChanged: number): void {
    this.valid = Math.min(this.valid, firstChanged - 1);
    this.tokens.length = Math.min(this.tokens.length, this.valid);
    if (this.inflightValidThrough !== undefined) this.inflightValidThrough = Math.min(this.inflightValidThrough, firstChanged - 1);
  }

  advance(doc: Text, target: number, emitFrom: number): void {
    if (this.inflightValidThrough !== undefined || this.valid >= target) return;
    const from = this.valid + 1;
    // Replay the unchanged prefix in the worker to establish real grammar state.
    // A bounded batch lets rapid edits replace queued work before the next batch.
    const lines: string[] = [];
    let length = 0;
    for (let n = from; n <= target && lines.length < 256 && length < 65536; n++) {
      const line = doc.line(n).text;
      lines.push(line); length += line.length;
    }
    this.inflightValidThrough = from + lines.length - 1;
    this.worker.postMessage({ kind: 'lines', from, lines, emitFrom: Math.max(emitFrom, from) } satisfies TokenizerRequest);
  }

  dispose(): void {
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
    this.tokens = [];
  }
}
