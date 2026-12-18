import { useCallback, useRef, useState } from 'react';
import type { Registry, SaveRegistryOptions } from '../../shared/contracts';
import { parseHostUnreachableReconcileError } from './useMonitor';

export type RegistryMutationOutcome = 'saved' | 'force_local_pending' | 'failed';

interface PendingForceLocal {
  registry: Registry;
  taskCount: number;
  onSuccess?: () => void;
}

export interface RegistryMutationController {
  busy: boolean;
  error: string | null;
  setError: (message: string | null) => void;
  /**
   * Persists `next` with one atomic save. When an offline host prevents confirming remote
   * waiter cancellation, the mutation is parked for `ForceLocalReconcileModal` instead.
   */
  mutate: (next: Registry, opts?: { onSuccess?: () => void }) => Promise<RegistryMutationOutcome>;
  pendingForceLocal: { taskCount: number } | null;
  forceLocalBusy: boolean;
  forceLocalError: string | null;
  confirmForceLocal: () => Promise<void>;
  cancelForceLocal: () => void;
}

export function useRegistryMutation(
  updateRegistry: (registry: Registry, options?: SaveRegistryOptions) => Promise<Registry>,
): RegistryMutationController {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingForceLocal | null>(null);
  const [forceLocalBusy, setForceLocalBusy] = useState(false);
  const [forceLocalError, setForceLocalError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const mutate = useCallback(
    async (next: Registry, opts: { onSuccess?: () => void } = {}): Promise<RegistryMutationOutcome> => {
      if (busyRef.current) return 'failed';
      busyRef.current = true;
      setBusy(true);
      setError(null);
      try {
        await updateRegistry(next);
        opts.onSuccess?.();
        return 'saved';
      } catch (reason) {
        const reconcile = parseHostUnreachableReconcileError(reason);
        if (reconcile) {
          setForceLocalError(null);
          setPending({ registry: next, taskCount: reconcile.taskCount, onSuccess: opts.onSuccess });
          return 'force_local_pending';
        }
        setError(reason instanceof Error ? reason.message : String(reason));
        return 'failed';
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [updateRegistry],
  );

  const confirmForceLocal = useCallback(async () => {
    if (!pending || forceLocalBusy) return;
    setForceLocalBusy(true);
    setForceLocalError(null);
    try {
      await updateRegistry(pending.registry, { forceLocal: true });
      const after = pending.onSuccess;
      setPending(null);
      setError(null);
      after?.();
    } catch (reason) {
      setForceLocalError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setForceLocalBusy(false);
    }
  }, [pending, forceLocalBusy, updateRegistry]);

  const cancelForceLocal = useCallback(() => {
    if (forceLocalBusy) return;
    setPending(null);
    setForceLocalError(null);
  }, [forceLocalBusy]);

  return {
    busy,
    error,
    setError,
    mutate,
    pendingForceLocal: pending ? { taskCount: pending.taskCount } : null,
    forceLocalBusy,
    forceLocalError,
    confirmForceLocal,
    cancelForceLocal,
  };
}
