import { useCallback, useRef, useState } from "react";
import { errorMessage, start } from "../../bridge";

export function decode(data: string) {
  return Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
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
