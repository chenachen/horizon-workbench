import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { call, errorMessage, nativeAvailable } from '../bridge';
import { platform } from '../platform';
import { ErrorNotice } from './ErrorNotice';
import { Modal } from './Modal';

export type PendingChange = { label: string; edit?: () => void } & (
  { name?: string; detail?: string; save: () => Promise<unknown> } | { review: () => void }
);
export type FormState = { busy: boolean; labels: string; changes: () => PendingChange[] };
export type FormDirtyListener = (form: FormState | null) => void;

// Publish only status changes to the shell, but always save the latest field values.
export function useFormState(changes: PendingChange[], busy: boolean, onChange?: FormDirtyListener) {
  const current = useRef(changes);
  useLayoutEffect(() => { current.current = changes; });
  const labels = changes.map(change => change.label).join('、');
  const form = useMemo(() => ({ busy, labels, changes: () => current.current }), [busy, labels]);
  useLayoutEffect(() => { onChange?.(form); }, [onChange, form]);
  useLayoutEffect(() => () => { current.current = []; onChange?.(null); }, [onChange]);
  return form;
}

type ConfirmChanges = (...forms: (FormState | null)[]) => Promise<boolean>;
type Request = { changes: PendingChange[]; resolve: (leave: boolean) => void };
const ConfirmationContext = createContext<ConfirmChanges | null>(null);

export function useConfirmChanges() {
  const confirm = useContext(ConfirmationContext);
  if (!confirm) throw new Error('Missing FormConfirmationProvider');
  return confirm;
}

function UnsavedChanges({ changes, finish }: { changes: PendingChange[]; finish: (leave: boolean) => void }) {
  const continueButton = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [remaining, setRemaining] = useState(changes);
  const conflict = remaining.find(change => 'review' in change);
  const resume = () => {
    finish(false);
    if (error) remaining[0].edit?.();
  };
  useEffect(() => { continueButton.current?.focus(); }, []);
  const save = async () => {
    if (saving || conflict) return;
    setSaving(true);
    setError('');
    for (const [index, change] of remaining.entries()) {
      if (!('save' in change)) return;
      try {
        await change.save();
      } catch (reason) {
        // A retry must not create a second copy of an already saved item.
        setRemaining(remaining.slice(index));
        setError(`${change.label}保存失败，${errorMessage(reason)}`);
        setSaving(false);
        return;
      }
    }
    finish(true);
  };
  return createPortal(
    <Modal className="unsaved-changes" title={error ? '保存未完成' : '要保存修改吗？'} closeDisabled={saving} onClose={resume}>
      <ul>{remaining.map(change => <li key={change.label}>
        <strong>{change.label}{'name' in change && change.name ? `「${change.name}」` : ''}</strong>
        {'detail' in change && change.detail ? <small>{change.detail}</small> : null}
      </li>)}</ul>
      {!error && <p>{conflict ? '请先处理快捷键冲突，再保存修改。' : '放弃后，本次修改将丢失。'}</p>}
      {error && <p role="alert">{error}</p>}
      <footer className="form-actions">
        <button type="button" className="text-button danger-text" disabled={saving} onClick={() => finish(true)}>放弃修改</button>
        <button type="button" ref={continueButton} disabled={saving} onClick={resume}>继续编辑</button>
        {conflict ? <button type="button" className="primary-button" onClick={() => { finish(false); conflict.review(); }}>处理冲突</button>
          : <button type="button" className="primary-button" disabled={saving} onClick={() => void save()}>{saving ? '正在保存…' : remaining.length > 1 ? '全部保存' : '保存'}</button>}
      </footer>
    </Modal>, document.body,
  );
}

// The inner Cancel buttons and the window close event must share one pending decision.
export function FormConfirmationProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Request | null>(null);
  const [error, setError] = useState('');
  const active = useRef<Request | null>(null);
  const finish = useCallback((request: Request, leave: boolean) => {
    if (active.current !== request) return;
    active.current = null;
    setPending(null);
    request.resolve(leave);
  }, []);
  const confirm = useCallback<ConfirmChanges>((...forms) => {
    if (active.current || forms.some(form => form?.busy)) return Promise.resolve(false);
    const changes = forms.flatMap(form => form?.changes() ?? []);
    if (!changes.length) return Promise.resolve(true);
    return new Promise(resolve => {
      const request = { changes, resolve };
      active.current = request;
      // macOS needs the system sheet for VoiceOver in a nested WebKit dialog.
      if (platform === 'macos' && nativeAvailable()) {
        const focus = document.activeElement as HTMLElement | null;
        void call<{ discard: boolean }>('form_discard_confirm').then(result => {
          if (!result.discard) focus?.focus({ preventScroll: true });
          finish(request, result.discard === true);
        }, reason => {
          setError(`确认未完成，修改已保留。${errorMessage(reason)}`);
          finish(request, false);
        });
      } else setPending(request);
    });
  }, [finish]);
  useEffect(() => () => { active.current?.resolve(false); active.current = null; }, []);
  return <ConfirmationContext.Provider value={confirm}>
    {children}
    {pending && <UnsavedChanges changes={pending.changes} finish={leave => finish(pending, leave)} />}
    {error && <ErrorNotice message={error} onClose={() => setError('')} />}
  </ConfirmationContext.Provider>;
}
