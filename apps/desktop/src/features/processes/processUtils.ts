import { useCallback, useRef, useState } from "react";
import { errorMessage, start } from "../../bridge";

export function decode(data: string) {
  const bytes = Uint8Array as typeof Uint8Array & { fromBase64?(text: string): Uint8Array };
  if (bytes.fromBase64) return bytes.fromBase64(data);
  const raw = atob(data);
  const result = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) result[i] = raw.charCodeAt(i);
  return result;
}

// Send the first item immediately. Only merge items waiting behind an in-flight
// IPC, so an idle terminal doesn't incur an extra timer or animation frame.
export function terminalSender<T>(
  send: (item: T) => Promise<unknown>,
  failed: (error: unknown) => void,
  merge: (previous: T, next: T) => T | undefined = (_, next) => next,
) {
  const queue: T[] = [];
  let sending = false;
  const flush = async () => {
    sending = true;
    while (queue.length) {
      try { await send(queue.shift()!); }
      catch (e) { failed(e); }
    }
    sending = false;
  };
  return (item: T) => {
    const merged = queue.length ? merge(queue[queue.length - 1], item) : undefined;
    if (merged === undefined) queue.push(item);
    else queue[queue.length - 1] = merged;
    if (!sending) void flush();
  };
}

// Each UTF-16 code unit encodes to at most three UTF-8 bytes. Never merge
// individual input events into a message exceeding the PTY's 64 KiB limit.
export function mergeTerminalInput(previous: string, next: string) {
  return (previous.length + next.length) * 3 <= 65536 ? previous + next : undefined;
}
export async function task<T>(method: string, params: unknown, projectId: string) {
  return (await start<T>(method, params, undefined, projectId)).result;
}
export function useError(onError?: (error: string) => void) {
  const [error, setError] = useState("");
  const callback = useRef(onError);
  callback.current = onError;
  const report = useCallback((e: unknown) => {
    const message = errorMessage(e);
    setError(message);
    callback.current?.(message);
  }, []);
  return { error, setError, report };
}
