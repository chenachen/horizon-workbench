import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskHandle } from '../../bridge';
import type { AgentSession, RunResult } from './types';

const bridge = vi.hoisted(() => ({ call: vi.fn(), start: vi.fn() }));
vi.mock('../../bridge', () => ({ ...bridge, errorMessage: (error: Error) => error.message }));

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const projectId = 'draft-project';
const draft = 'Original prompt';
const session: AgentSession = { sessionId: 'session', projectId, connectionId: 'connection', profile: 'chat', state: 'idle', instanceId: null, instanceEpoch: 0, resumeAvailable: false, reviewId: null };
const snapshot = { snapshotId: 'snapshot', manifestDigest: 'digest' };
const success: RunResult = { sessionId: session.sessionId, state: 'succeeded', text: 'Done', disposition: 'handled', runId: 'run' };
let store: typeof import('./store');

beforeEach(async () => {
  vi.resetModules(); vi.resetAllMocks();
  store = await import('./store');
  store.agentView.patch(projectId, { initialized: true, session, sessions: [session], connectionId: session.connectionId, draft });
});

function nativeRun(stage?: 'session' | 'context' | 'submit') {
  const waiting = deferred<void>(), release = deferred<void>(), result = deferred<RunResult>();
  const handle: TaskHandle<RunResult> = { taskId: 'task', requestId: 'request', state: 'queued', cancelMode: 'cooperative', result: result.promise, completion: result.promise, cancel: vi.fn().mockResolvedValue(undefined) };
  // Native bridge also handles terminal errors before callers await result.
  void result.promise.catch(() => {});
  if (stage === 'session') store.agentView.patch(projectId, { session: null, sessions: [] });
  bridge.call.mockImplementation(async (method: string) => {
    if (method === 'agent_session_create' || method === 'agent_context_prepare') {
      if ((stage === 'session' && method === 'agent_session_create') || (stage === 'context' && method === 'agent_context_prepare')) { waiting.resolve(); await release.promise; }
      return method === 'agent_session_create' ? session : snapshot;
    }
    if (method === 'agent_connections_list') return { items: [{ connectionId: session.connectionId }] };
    if (method === 'agent_sessions_list') return { items: [session] };
    if (method === 'agent_preferences_get') return { effectiveConnectionId: session.connectionId };
    if (method === 'agent_transcript_read') return { items: [], nextCursor: null };
    if (method === 'agent_cancel') return {};
    throw new Error(`Unexpected native call: ${method}`);
  });
  bridge.start.mockImplementation(async () => {
    if (stage === 'submit') { waiting.resolve(); await release.promise; }
    return handle;
  });
  return { waiting, release, result, handle };
}

const waitForTask = (handle: TaskHandle<RunResult>) => vi.waitFor(() => expect(store.agentView.get(projectId).task).toBe(handle));

describe('agent transcript page ownership', () => {
  const page = (text: string, nextCursor: string | null = null) => ({
    items: [{ messageId: text, role: 'assistant' as const, state: 'sent', text }], nextCursor,
  });
  const other = { ...session, sessionId: 'other-session' };

  beforeEach(() => {
    store.agentView.patch(projectId, { messages: page('latest').items, historyCursor: '60' });
  });

  it.each(['reply', 'error'])('ignores a late history %s after switching sessions', async kind => {
    const older = deferred<ReturnType<typeof page>>();
    bridge.call.mockReturnValueOnce(older.promise).mockResolvedValueOnce(page('other', '20'));
    const loading = store.loadEarlierMessages(projectId);
    await store.selectSession(projectId, other);
    if (kind === 'reply') older.resolve(page('stale'));
    else older.reject(new Error('stale history error'));
    await loading;
    expect(store.agentView.get(projectId)).toMatchObject({
      session: other, messages: page('other').items, historyCursor: '20', viewingHistory: false, error: null,
    });
  });

  it('keeps the navigation back to recent messages on the oldest page', async () => {
    bridge.call.mockResolvedValueOnce(page('first')).mockResolvedValueOnce(page('latest', '60'));
    await store.loadEarlierMessages(projectId);
    expect(bridge.call).toHaveBeenCalledWith('agent_transcript_read', { sessionId: session.sessionId, cursor: '60', limit: 100 }, projectId);
    expect(store.agentView.get(projectId)).toMatchObject({ messages: page('first').items, historyCursor: null, viewingHistory: true });
    await store.loadEarlierMessages(projectId);
    expect(bridge.call).toHaveBeenCalledTimes(1);
    await store.selectSession(projectId, session);
    expect(store.agentView.get(projectId)).toMatchObject({ messages: page('latest').items, historyCursor: '60', viewingHistory: false });
  });

  it('rejects obsolete pages after changing profiles and allows current errors to surface', async () => {
    const pending = deferred<ReturnType<typeof page>>();
    bridge.call.mockRejectedValueOnce(new Error('read failed')).mockReturnValueOnce(pending.promise);
    await expect(store.loadEarlierMessages(projectId)).rejects.toThrow('read failed');
    const read = store.loadEarlierMessages(projectId);
    store.setProfile(projectId, 'task');
    pending.resolve(page('stale', '100')); await read;
    expect(store.agentView.get(projectId)).toMatchObject({ session: null, messages: [], historyCursor: null, viewingHistory: false });
  });

  it('restores recent messages before submitting from history, and invalidates the previous review', async () => {
    store.agentView.patch(projectId, { viewingHistory: true, messages: page('old').items, reviewId: 'previous' });
    const run = nativeRun();
    bridge.call.mockResolvedValueOnce(page('recent', '4'));
    const sending = store.sendAgent(projectId);
    await waitForTask(run.handle);
    expect(store.agentView.get(projectId)).toMatchObject({ viewingHistory: false, historyCursor: '4', reviewRevision: 1 });
    expect(store.agentView.get(projectId).messages.map(message => message.text)).toEqual(['recent', draft]);
    run.result.resolve({ ...success, reviewId: 'previous' }); await sending;
    expect(store.agentView.get(projectId)).toMatchObject({ reviewId: 'previous', reviewRevision: 1 });
  });

  it.each([null, '60'])('keeps evicted messages reachable when the recent page starts at %s', async historyCursor => {
    const release = store.retainAgentView(projectId);
    const messages = Array.from({ length: 100 }, (_, index) => page(String(index)).items[0]);
    store.agentView.patch(projectId, { messages, historyCursor });
    const run = nativeRun(), sending = store.sendAgent(projectId);
    await waitForTask(run.handle);
    bridge.start.mock.calls[0][2]({ payload: { kind: 'agent.event', data: {
      payload: { type: 'messageFinal', messageId: 'response', text: 'Done', stopReason: 'stop' },
    } } });
    run.result.resolve(success); await sending;
    const recent = store.agentView.get(projectId).messages;
    expect(recent).toHaveLength(100);
    expect(recent[0].text).toBe('2');
    await store.loadEarlierMessages(projectId);
    expect(bridge.call).toHaveBeenCalledWith('agent_transcript_read', {
      sessionId: session.sessionId, cursor: String(Number(historyCursor) + 2), limit: 100,
    }, projectId);
    release();
  });
});

describe('agent draft ownership during submission', () => {
  it.each(['session', 'context', 'submit'] as const)('keeps text entered while %s startup is pending and submits the original snapshot', async stage => {
    const run = nativeRun(stage), sending = store.sendAgent(projectId);
    await run.waiting.promise;
    store.agentView.patch(projectId, { draft: `${draft}\nNext thought` });
    run.release.resolve();
    await waitForTask(run.handle);
    expect(store.agentView.get(projectId).draft).toBe(`${draft}\nNext thought`);
    expect(bridge.start).toHaveBeenCalledWith('agent_submit', expect.objectContaining({ text: draft, ...snapshot }), expect.any(Function), projectId);
    expect(store.agentView.get(projectId).messages.at(-1)).toMatchObject({ role: 'user', text: draft });
    run.result.resolve(success); await sending;
    expect(store.agentView.get(projectId).draft).toBe(`${draft}\nNext thought`);
  });

  it('clears an unchanged draft once native submission is accepted', async () => {
    const run = nativeRun('context'), sending = store.sendAgent(projectId);
    await run.waiting.promise;
    expect(store.agentView.get(projectId).draft).toBe(draft);
    run.release.resolve(); await waitForTask(run.handle);
    expect(store.agentView.get(projectId).draft).toBe('');
    run.result.resolve(success); await sending;
    expect(store.agentView.get(projectId).draft).toBe('');
  });

  it('keeps a draft edited back to the same text during startup', async () => {
    const run = nativeRun('submit'), sending = store.sendAgent(projectId);
    await run.waiting.promise;
    store.agentView.patch(projectId, { draft: 'Rewritten prompt' });
    store.agentView.patch(projectId, { draft });
    run.release.resolve(); await waitForTask(run.handle);
    expect(store.agentView.get(projectId).draft).toBe(draft);
    run.result.resolve(success); await sending;
  });

  it.each(['failed', 'cancelled'] as const)('restores the consumed draft after a native %s terminal result', async state => {
    const run = nativeRun(), sending = store.sendAgent(projectId);
    await waitForTask(run.handle);
    expect(store.agentView.get(projectId).draft).toBe('');
    if (state === 'cancelled') await store.cancelAgent(projectId);
    run.result.reject(Object.assign(new Error('Native stopped'), { code: state === 'cancelled' ? 'CANCELLED' : 'IO_ERROR' }));
    await sending;
    expect(store.agentView.get(projectId)).toMatchObject({ draft, status: state, error: state === 'cancelled' ? null : 'Native stopped', task: undefined });
    if (state === 'cancelled') expect(run.handle.cancel).toHaveBeenCalledTimes(1);
  });

  it.each(['Next prompt', ''])('keeps newer draft %j when a submitted run fails', async nextDraft => {
    const run = nativeRun(), sending = store.sendAgent(projectId);
    await waitForTask(run.handle);
    store.agentView.patch(projectId, { draft: 'New input' });
    store.agentView.patch(projectId, { draft: nextDraft });
    run.result.reject(new Error('Native failed')); await sending;
    expect(store.agentView.get(projectId)).toMatchObject({ draft: nextDraft, status: 'failed' });
  });

  it('keeps a draft deliberately cleared while context preparation later fails', async () => {
    const run = nativeRun('context'), sending = store.sendAgent(projectId);
    await run.waiting.promise;
    store.agentView.patch(projectId, { draft: '' });
    run.release.reject(new Error('Context failed')); await sending;
    expect(store.agentView.get(projectId)).toMatchObject({ draft: '', status: 'failed', error: 'Context failed' });
    expect(bridge.start).not.toHaveBeenCalled();
  });

  it('keeps the original draft and skips submission when cancelled during preparation', async () => {
    const run = nativeRun('context'), sending = store.sendAgent(projectId);
    await run.waiting.promise;
    await store.cancelAgent(projectId);
    run.release.resolve(); await sending;
    expect(store.agentView.get(projectId)).toMatchObject({ draft, status: 'cancelled', error: null });
    expect(bridge.start).not.toHaveBeenCalled();
  });
});
