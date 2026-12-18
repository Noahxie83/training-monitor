import { useCallback, useEffect, useRef } from 'react';

/**
 * Runs external navigation requests (desktop group/task focus events) immediately, or — while
 * `blocked` (a batch confirmation or force-local dialog is open) — keeps only the newest one and
 * runs it once the dialog closes. A dialog therefore always applies to the scope it was opened for.
 */
export function useDeferredWhileBlocked(blocked: boolean): (run: () => void) => void {
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const pending = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (blocked || !pending.current) return;
    const run = pending.current;
    pending.current = null;
    run();
  }, [blocked]);

  return useCallback((run: () => void) => {
    if (blockedRef.current) pending.current = run;
    else run();
  }, []);
}
