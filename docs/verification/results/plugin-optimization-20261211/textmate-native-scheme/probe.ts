import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  createTextmateLanguage, disposeTextmateLanguage, textmateHighlightReady,
} from '../../../../../apps/desktop/src/features/editor/textmate';
import type { IRawGrammar } from 'vscode-textmate';

const doc = (open: string, label: string) => open + 'xy'.repeat(1600) + '\n' + label + '\n*/\nEND';
const pause = () => new Promise<void>(resolve => {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
  channel.port2.postMessage(null);
});
const errors: string[] = [];
let created = 0, terminated = 0;
let testMissingWorker = false;
const BrowserWorker = window.Worker;
class ObservedWorker extends BrowserWorker {
  private closed = false;
  constructor(url: string | URL, options?: WorkerOptions) { super(testMissingWorker ? new URL('/missing-worker.js', location.href) : url, options); created++; }
  terminate() { if (!this.closed) { this.closed = true; terminated++; } super.terminate(); }
}
window.Worker = ObservedWorker;

async function run() {
  const grammars = new Map<string, IRawGrammar>([
    ['source.fixture', {scopeName: 'source.fixture', patterns: [{ include: 'source.more' }], repository: {}}],
    ['source.more', {scopeName: 'source.more', patterns: [{ begin: '/\\*', end: '\\*/', name: 'comment.block.fixture' }], repository: {}}],
  ]);
  const createLanguage = (onError: (error: unknown) => void) => createTextmateLanguage({
    scopeName: 'source.fixture', foreground: '#111111', background: '#ffffff',
    tokenColors: [{scope: ['comment'], settings: {foreground: '#00aa55'}}],
    loadGrammar: async name => grammars.get(name) ?? null, getInjections: () => [],
    onError,
  });
  const language = await createLanguage(error => { errors.push(String(error)); });
  const state = (text: string) => EditorState.create({doc: text, extensions: [language]});
  const view = new EditorView({state: state(doc('/*','WORK')), parent: document.querySelector('main')!});
  const snapshots = [];
  const sample = async (name: string, expectedLabel: string, expectedColor: string) => {
    const start = performance.now();
    while (!textmateHighlightReady(view) && !errors.length) {
      if (performance.now() - start > 5000) throw Error(name + ' timed out');
      await pause();
    }
    if (errors.length) throw Error(errors.join('\n'));
    const lines = view.dom.querySelectorAll('.cm-line');
    const color = (el: Element) => getComputedStyle(el.querySelector('span') ?? el).color;
    const actual = color(lines[1]);
    if (lines[1].textContent !== expectedLabel || actual !== expectedColor || color(lines[3]) !== 'rgb(17, 17, 17)') {
      throw Error(name + ' unexpected highlighted document');
    }
    snapshots.push({name, text: lines[1].textContent, color: actual, lastLine: color(lines[3])});
  };
  const green = 'rgb(0, 170, 85)', plain = 'rgb(17, 17, 17)';
  try {
    await sample('custom grammar include and cross-line comment', 'WORK', green);
    view.dispatch({changes: {from: 0, to: 2, insert: 'xx'}});
    await sample('delete comment opener', 'WORK', plain);
    for (const insert of ['/*','xx','/*']) view.dispatch({changes: {from: 0, to: 2, insert}});
    await sample('latest of three edits', 'WORK', green);
    view.dispatch({changes: {from: 0, to: 2, insert: 'xx'}});
    view.setState(state(doc('/*','SECOND')));
    await sample('new editor state while first result pending', 'SECOND', green);
    if (!(created >= 2 && terminated >= 1)) throw Error('old worker was not released');
    view.dispatch({changes: {from: 0, to: 2, insert: 'xx'}});
  } finally {
    view.destroy(); disposeTextmateLanguage(language);
  }
  if (created !== terminated) throw Error('live worker after destroy');
  // Exercise asynchronous worker load failure while retaining editable text.
  testMissingWorker = true;
  const expectedErrors: string[] = [];
  const failedLanguage = await createLanguage(error => { expectedErrors.push(String(error)); });
  const failedView = new EditorView({state: EditorState.create({doc: doc('/*','FAILURE'), extensions:[failedLanguage]}), parent: document.querySelector('main')!});
  let remainsEditable = false;
  try {
    const start = performance.now();
    while (expectedErrors.length === 0 && performance.now() - start < 3000) await pause();
    failedView.dispatch({changes: {from: 0, insert: 'new text'}});
    remainsEditable = failedView.state.doc.sliceString(0, 8) === 'new text';
    if (expectedErrors.length !== 1 || !remainsEditable) throw Error('worker failure handling');
  } finally { failedView.destroy(); disposeTextmateLanguage(failedLanguage); }
  if (created !== terminated) throw Error('failed worker was not released');
  return {origin: location.origin, snapshots, workers: {created, terminated}, errors,
    missingWorker: {reported: expectedErrors.length, remainsEditable}};
}
Object.assign(window, {runProbe: run});
