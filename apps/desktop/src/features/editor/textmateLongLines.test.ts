import { Text } from '@codemirror/state';
import { afterEach, expect, it, vi } from 'vitest';
import { LongLineTokenizer, type TokenizerReply, type TokenizerRequest } from './textmateLongLines';

class WorkerProbe {
  requests: TokenizerRequest[] = [];
  onmessage?: ((event: { data: TokenizerReply }) => void) | null;
  terminate = vi.fn();
  postMessage(request: TokenizerRequest) { this.requests.push(request); }
  reply(through: number, emitFrom: number) {
    const tokens = Array.from({ length: Math.max(0, through - emitFrom + 1) }, (_, i) => Uint32Array.of(i + emitFrom));
    this.onmessage?.({ data: { kind: 'lines', through, emitFrom, tokens } });
  }
}

afterEach(() => vi.unstubAllGlobals());

it('retains only unchanged lines from a reply in flight and sends the newest edit in the next batch', () => {
  const worker = new WorkerProbe();
  vi.stubGlobal('Worker', class { constructor() { return worker; } });
  const progress = vi.fn();
  const tokenizer = new LongLineTokenizer({ scope: 'fixture', theme: { settings: [] }, grammars: new Map(), injections: new Map() }, progress, vi.fn());
  const lines = Array.from({ length: 300 }, (_, i) => 'line ' + i);
  tokenizer.advance(Text.of(lines), 300, 2);
  expect(worker.requests[1]).toMatchObject({ kind: 'lines', from: 1, emitFrom: 2, lines: lines.slice(0, 256) });

  tokenizer.invalidate(25);
  tokenizer.invalidate(80);
  lines[24] = 'latest';
  tokenizer.advance(Text.of(lines), 300, 2);
  expect(worker.requests).toHaveLength(2);
  worker.reply(256, 2);
  expect(progress).toHaveBeenCalledTimes(1);
  expect(tokenizer.readyThrough).toBe(24);
  expect(tokenizer.tokensFor(24)).toEqual(Uint32Array.of(24));
  expect(tokenizer.tokensFor(25)).toBeUndefined();

  tokenizer.advance(Text.of(lines), 300, 2);
  expect(worker.requests[2]).toMatchObject({ kind: 'lines', from: 25, emitFrom: 25, lines: lines.slice(24, 280) });
  tokenizer.dispose();
  expect(worker.terminate).toHaveBeenCalledOnce();
  worker.reply(280, 25);
  expect(progress).toHaveBeenCalledTimes(1);
});
