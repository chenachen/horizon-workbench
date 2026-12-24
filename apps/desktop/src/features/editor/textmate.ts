import { Facet, RangeSetBuilder, StateEffect, type ChangeDesc, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, logException, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { INITIAL, Registry, type IGrammar, type IRawGrammar, type IRawTheme, type StateStack } from 'vscode-textmate';
import { loadOniguruma } from './textmateOniguruma';
import { LongLineTokenizer, type WorkerGrammar } from './textmateLongLines';
import type { TokenColorRule } from '../../../../../packages/plugins/src/types';

export interface TextmateLanguageInput {
  scopeName: string;
  loadGrammar(scopeName: string): Promise<IRawGrammar | null>;
  getInjections(scopeName: string): string[];
  tokenColors?: TokenColorRule[];
  foreground: string;
  background: string;
  onError?(error: unknown): void;
}

function textmateTheme(input: TextmateLanguageInput): IRawTheme {
  const base = { settings: { foreground: input.foreground, background: input.background } };
  if (input.tokenColors !== undefined) return { settings: [base, ...input.tokenColors] };
  const styles = getComputedStyle(document.documentElement);
  const color = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  const accent = color('--h-accent', '#4b6fa5');
  const green = color('--h-green', '#338261');
  const muted = color('--h-muted', '#73829a');
  return { settings: [
    base,
    { scope: ['keyword', 'storage.type', 'storage.modifier'], settings: { foreground: accent } },
    { scope: ['string', 'constant.other.symbol'], settings: { foreground: green } },
    { scope: ['comment', 'meta.preprocessor'], settings: { foreground: muted } },
    { scope: ['constant.numeric', 'constant.language', 'entity.name.type', 'entity.name.class', 'support.type'], settings: { foreground: accent } },
    { scope: 'markup.heading', settings: { fontStyle: 'bold' } },
    { scope: 'markup.italic', settings: { fontStyle: 'italic' } },
    { scope: 'markup.bold', settings: { fontStyle: 'bold' } },
  ] };
}

type CachedLine = { text: string; incoming: StateStack; outgoing: StateStack; tokens: Uint32Array };

/** Line states let edits stop propagating once a multiline grammar returns to its cached state. */
export class TextmateDocument {
  private lines: Array<CachedLine | undefined> = [];
  private nextLine = 1;
  private dirtyThrough = 0;

  constructor(private grammar: IGrammar, private document: Text) {}

  get readyThrough(): number { return this.nextLine - 1; }

  tokensFor(line: number): Uint32Array | undefined {
    return line <= this.readyThrough ? this.lines[line - 1]?.tokens : undefined;
  }

  fork(document: Text, changes: ChangeDesc): TextmateDocument {
    const result = new TextmateDocument(this.grammar, this.document);
    result.lines = this.lines;
    result.nextLine = this.nextLine;
    result.dirtyThrough = this.dirtyThrough;
    result.update(document, changes);
    return result;
  }

  update(document: Text, changes: ChangeDesc): void {
    const previous = this.document;
    let firstOldLine = previous.lines + 1;
    let lastOldLine = 0;
    let firstNewLine = document.lines + 1;
    let lastNewLine = 0;
    changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      firstOldLine = Math.min(firstOldLine, previous.lineAt(fromA).number);
      lastOldLine = Math.max(lastOldLine, previous.lineAt(toA).number);
      firstNewLine = Math.min(firstNewLine, document.lineAt(fromB).number);
      lastNewLine = Math.max(lastNewLine, document.lineAt(toB).number);
    });
    if (!lastOldLine) return;
    const previousDirtyEnd = previous.line(Math.max(1, Math.min(previous.lines, this.dirtyThrough))).to;
    const mappedDirtyLine = this.dirtyThrough ? document.lineAt(changes.mapPos(previousDirtyEnd, 1)).number : 0;
    const tail = this.lines.slice(lastOldLine);
    const replacement: Array<CachedLine | undefined> = tail.length ? new Array(lastNewLine - firstNewLine + 1) : [];
    this.lines = this.lines.slice(0, firstOldLine - 1).concat(replacement, tail);
    this.nextLine = Math.min(this.nextLine, firstNewLine);
    this.dirtyThrough = Math.max(mappedDirtyLine, lastNewLine);
    this.document = document;
  }

  tokenizeThrough(line: number, deadline = Infinity, maxLineLength = Infinity): boolean {
    const target = Math.min(line, this.document.lines);
    while (this.nextLine <= target && performance.now() < deadline) {
      const index = this.nextLine - 1;
      const row = this.document.line(this.nextLine);
      if (row.length > maxLineLength) return false;
      const text = row.text;
      const incoming = index ? this.lines[index - 1]!.outgoing : INITIAL;
      let cached = this.lines[index];
      if (!cached || cached.text !== text || !cached.incoming.equals(incoming)) {
        const result = this.grammar.tokenizeLine2(text, incoming);
        cached = { text, incoming, outgoing: result.ruleStack, tokens: result.tokens };
        this.lines[index] = cached;
      }
      this.nextLine++;
      const next = this.lines[index + 1];
      if (this.nextLine > this.dirtyThrough && next?.incoming.equals(cached.outgoing)) {
        this.nextLine = this.lines.length + 1;
        this.dirtyThrough = 0;
      }
    }
    return true;
  }
}

// A read-only view may align two revisions or hide rows. Tokenize the original
// document, mapping only visible rows back into the display document.
export type TextmateProjection = { doc: Text; sourceLine(displayLine: number): number | undefined };

type Configuration = {
  styles: Extension;
  grammar: IGrammar;
  registry: Registry;
  marks: Map<number, Decoration>;
  documents: WeakMap<Text, TextmateDocument>;
  disposed: boolean;
  failed: boolean;
  workerGrammar: WorkerGrammar;
  longLines: Set<LongLineTokenizer>;
  onError?: TextmateLanguageInput['onError'];
};
const configuration = Facet.define<Configuration, Configuration>({ combine: values => values[0] });
const languageConfigurations = new WeakMap<Extension, Configuration>();
const tokenizationProgress = StateEffect.define<null>();

function cachedDocument(config: Configuration, document: Text): TextmateDocument {
  let cached = config.documents.get(document);
  if (!cached) {
    cached = new TextmateDocument(config.grammar, document);
    config.documents.set(document, cached);
  }
  return cached;
}

export function tokenForeground(metadata: number): number { return (metadata >>> 15) & 0x1ff; }

function tokenMark(config: Configuration, metadata: number): Decoration {
  let mark = config.marks.get(metadata);
  if (mark) return mark;
  const foreground = tokenForeground(metadata);
  const fontStyle = (metadata >>> 11) & 0xf;
  const classes = [`cm-tm-fg-${foreground}`];
  if (fontStyle & 1) classes.push('cm-tm-italic');
  if (fontStyle & 2) classes.push('cm-tm-bold');
  if (fontStyle & 4) classes.push('cm-tm-underline');
  if (fontStyle & 8) classes.push('cm-tm-strikethrough');
  mark = Decoration.mark({ class: classes.join(' ') });
  config.marks.set(metadata, mark);
  return mark;
}

class TextmateView {
  decorations: DecorationSet = Decoration.none;
  private config: Configuration;
  private document: TextmateDocument;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private background?: LongLineTokenizer;

  constructor(private view: EditorView, private projection?: TextmateProjection, source?: Configuration) {
    this.config = source ?? view.state.facet(configuration);
    this.document = cachedDocument(this.config, projection?.doc ?? view.state.doc);
    this.refresh();
  }

  private lastSourceLine() {
    const { state, viewport } = this.view;
    const last = state.doc.lineAt(viewport.to).number;
    if (!this.projection) return last;
    const first = state.doc.lineAt(viewport.from).number;
    for (let i = last; i >= first; i--) {
      const n = this.projection.sourceLine(i);
      if (n) return n;
    }
    return 0;
  }

  get ready(): boolean {
    return !this.config.disposed && !this.config.failed && this.readyThrough >= this.lastSourceLine();
  }

  get readyThrough(): number { return Math.max(this.document.readyThrough, this.background?.readyThrough ?? 0); }
  tokensFor(line: number) { return this.document.tokensFor(line) ?? this.background?.tokensFor(line); }
  get colors() { return this.config.registry.getColorMap(); }

  // Share the viewport cache. Never start a worker or scan a large file just for the overview.
  prefetchOverview(through: number): boolean {
    const { doc } = this.view.state;
    const target = Math.min(through, doc.lines);
    const ready = this.readyThrough;
    if (!this.ready || this.background || target <= ready) return false;
    if (target - ready > 4000 || doc.line(target).to - doc.line(ready + 1).from > 256_000) return false;
    return this.document.tokenizeThrough(target, performance.now() + 2, 512) && this.readyThrough < target;
  }

  update(update: ViewUpdate): void {
    const config = this.projection ? this.config : update.state.facet(configuration);
    const configurationChanged = config !== this.config;
    if (configurationChanged) {
      this.stopBackground();
      this.config = config;
      this.document = cachedDocument(config, update.state.doc);
    } else if (!this.projection && update.docChanged) {
      if (this.background) {
        let first = update.state.doc.lines + 1;
        update.changes.iterChangedRanges((_a, _b, from) => { first = Math.min(first, update.state.doc.lineAt(from).number); });
        this.background.invalidate(first);
      }
      this.document = config.documents.get(update.state.doc) ?? this.document.fork(update.state.doc, update.changes);
      config.documents.set(update.state.doc, this.document);
    }
    const backgroundProgress = update.transactions.some(transaction => transaction.effects.some(effect => effect.is(tokenizationProgress)));
    if (configurationChanged || update.docChanged || update.viewportChanged || backgroundProgress || !this.ready) this.refresh();
  }

  private refresh(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.config.disposed || this.config.failed) { this.decorations = Decoration.none; return; }
    try {
      const lastLine = this.lastSourceLine();
      // About 4 ms per 1,000 characters in the packaged JS grammar on WKWebView.
      // Stop before a long line can spend a frame inside one synchronous regex pass.
      const shortLines = this.document.tokenizeThrough(lastLine, performance.now() + 8, 2048);
      if (!shortLines) {
        if (!this.background) {
          this.background = new LongLineTokenizer(this.config.workerGrammar, () => {
            this.view.dispatch({ effects: tokenizationProgress.of(null) });
          }, error => this.fail(error));
          this.config.longLines.add(this.background);
        }
        this.background.advance(this.projection?.doc ?? this.view.state.doc, lastLine, this.document.readyThrough + 1);
      } else if (this.background && this.document.readyThrough === (this.projection?.doc ?? this.view.state.doc).lines) this.stopBackground();
      const builder = new RangeSetBuilder<Decoration>();
      for (const range of this.view.visibleRanges) {
        const first = this.view.state.doc.lineAt(range.from).number;
        const last = this.view.state.doc.lineAt(range.to).number;
        for (let number = first; number <= last; number++) {
          const line = this.view.state.doc.line(number);
          const source = this.projection ? this.projection.sourceLine(number) : number;
          if (!source) continue;
          const tokens = this.tokensFor(source);
          if (!tokens) continue;
          // CodeMirror can hide most of a long line behind horizontal viewport gaps.
          // Decorate only the visible intervals, including a second interval on the same line.
          let start = 0, end = tokens.length >> 1;
          if (range.from > line.from) while (start + 1 < end) {
            const middle = (start + end) >> 1;
            if (line.from + tokens[middle * 2] <= range.from) start = middle;
            else end = middle;
          }
          for (let index = start * 2; index < tokens.length && line.from + tokens[index] < range.to; index += 2) {
            const from = Math.max(range.from, line.from + tokens[index]);
            const to = Math.min(range.to, line.to, index + 2 < tokens.length ? line.from + tokens[index + 2] : line.to);
            if (from < to) builder.add(from, to, tokenMark(this.config, tokens[index + 1]));
          }
        }
      }
      this.decorations = builder.finish();
      if (!this.ready && shortLines) this.timer = setTimeout(() => {
        this.timer = undefined;
        this.view.dispatch({ effects: tokenizationProgress.of(null) });
      }, 0);
    } catch (error) { this.fail(error); }
  }

  private fail(error: unknown): void {
    this.stopBackground();
    this.config.failed = true;
    this.decorations = Decoration.none;
    if (this.config.onError) this.config.onError(error);
    else logException(this.view.state, error, 'TextMate highlighting');
  }

  private stopBackground(): void {
    if (!this.background) return;
    if (this.config.longLines.delete(this.background)) this.background.dispose();
    this.background = undefined;
  }

  destroy(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.stopBackground();
  }
}

const textmateView = ViewPlugin.define(view => new TextmateView(view), { decorations: plugin => plugin.decorations });

export function textmateHighlightReady(view: EditorView): boolean {
  return view.plugin(textmateView)?.ready ?? true;
}

export function textmateOverview(view: EditorView) { return view.plugin(textmateView); }

export async function createTextmateLanguage(input: TextmateLanguageInput): Promise<Extension> {
  const workerGrammar: WorkerGrammar = { scope: input.scopeName, theme: textmateTheme(input), grammars: new Map(), injections: new Map() };
  const registry = new Registry({
    onigLib: loadOniguruma(),
    theme: workerGrammar.theme,
    loadGrammar: async scope => {
      const raw = await input.loadGrammar(scope);
      if (raw) workerGrammar.grammars.set(scope, raw);
      return raw;
    },
    getInjections: scope => {
      const injections = input.getInjections(scope);
      if (injections.length) workerGrammar.injections.set(scope, injections);
      return injections;
    },
  });
  try {
    const grammar = await registry.loadGrammar(input.scopeName);
    if (!grammar) throw new Error(`无法加载 TextMate 语法 ${input.scopeName}`);
    const styles: Record<string, Record<string, string>> = {
      '.cm-tm-italic': { fontStyle: 'italic' },
      '.cm-tm-bold': { fontWeight: 'bold' },
      '.cm-tm-underline': { textDecoration: 'underline' },
      '.cm-tm-strikethrough': { textDecoration: 'line-through' },
      '.cm-tm-underline.cm-tm-strikethrough': { textDecoration: 'underline line-through' },
    };
    registry.getColorMap().forEach((color, index) => { if (color) styles[`.cm-tm-fg-${index}`] = { color }; });
    const config: Configuration = { styles: EditorView.theme(styles), grammar, registry, workerGrammar, longLines: new Set(), marks: new Map(), documents: new WeakMap(), disposed: false, failed: false, onError: input.onError };
    const extension: Extension = [configuration.of(config), textmateView, config.styles];
    languageConfigurations.set(extension, config);
    return extension;
  } catch (error) { registry.dispose(); throw error; }
}

export function projectTextmateLanguage(extension: Extension, projection: TextmateProjection): Extension {
  const config = languageConfigurations.get(extension);
  if (!config || config.disposed) return [];
  return [config.styles, ViewPlugin.define(view => new TextmateView(view, projection, config), {
    decorations: plugin => plugin.decorations,
  })];
}

export function disposeTextmateLanguage(extension: Extension): void {
  const config = languageConfigurations.get(extension);
  if (config && !config.disposed) {
    config.disposed = true;
    for (const tokenizer of config.longLines) tokenizer.dispose();
    config.longLines.clear();
    config.workerGrammar.grammars.clear();
    config.workerGrammar.injections.clear();
    config.registry.dispose();
    config.marks.clear();
    config.documents = new WeakMap();
  }
  languageConfigurations.delete(extension);
}
