import { useCallback, useRef, useState } from 'react';
import type { Registry, SaveRegistryOptions } from '../../shared/contracts';
import { parseHostUnreachableReconcileError } from './useMonitor';

export type RegistryMutationOutcome = 'saved' | 'force_local_pending' | 'failed';

/** Follow-up the user must see after a save that did not fully apply as requested. */
export interface RegistryMutationNotice {
  kind: 'guard_refresh_skipped';
  /** Tasks that kept their previous arm because the remote agent could not adopt the live attempt. */
  tasks: { taskId: string; label: string; hostLabel: string }[];
  /** Guard refreshes requested in the save (adopted + skipped). */
  requestedCount: number;
}

export interface RegistryMutationOptions {
  /** Runs with the registry the backend actually persisted (directly or after force-local). */
  onSuccess?: (saved: Registry) => void;
  /** Forwarded to `saveRegistry`; `forceLocal` is added on the force-local confirmation. */
  saveOptions?: SaveRegistryOptions;
}

interface PendingForceLocal {
  registry: Registry;
  taskCount: number;
  onSuccess?: (saved: Registry) => void;
  saveOptions?: SaveRegistryOptions;
}

export interface RegistryMutationController {
  busy: boolean;
  error: string | null;
  setError: (message: string | null) => void;
  /**
   * Persists `next` with one atomic save. When an offline host prevents confirming remote
   * waiter cancellation, the mutation is parked for `ForceLocalReconcileModal` instead.
   */
  mutate: (next: Registry, opts?: RegistryMutationOptions) => Promise<RegistryMutationOutcome>;
  pendingForceLocal: { taskCount: number } | null;
  forceLocalBusy: boolean;
  forceLocalError: string | null;
  confirmForceLocal: () => Promise<void>;
  cancelForceLocal: () => void;
  notice: RegistryMutationNotice | null;
  setNotice: (notice: RegistryMutationNotice | null) => void;
}

export function useRegistryMutation(
  updateRegistry: (registry: Registry, options?: SaveRegistryOptions) => Promise<Registry>,
): RegistryMutationController {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingForceLocal | null>(null);
  const [forceLocalBusy, setForceLocalBusy] = useState(false);
  const [forceLocalError, setForceLocalError] = useState<string | null>(null);
  const [notice, setNotice] = useState<RegistryMutationNotice | null>(null);
  const busyRef = useRef(false);

  const mutate = useCallback(
    async (next: Registry, opts: RegistryMutationOptions = {}): Promise<RegistryMutationOutcome> => {
      if (busyRef.current) return 'failed';
      busyRef.current = true;
      setBusy(true);
      setError(null);
      try {
        const saved = opts.saveOptions ? await updateRegistry(next, opts.saveOptions) : await updateRegistry(next);
        opts.onSuccess?.(saved);
        return 'saved';
      } catch (reason) {
        const reconcile = parseHostUnreachableReconcileError(reason);
        if (reconcile) {
          setForceLocalError(null);
          setPending({ registry: next, taskCount: reconcile.taskCount, onSuccess: opts.onSuccess, saveOptions: opts.saveOptions });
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
      const saved = await updateRegistry(pending.registry, { ...pending.saveOptions, forceLocal: true });
      const after = pending.onSuccess;
      setPending(null);
      setError(null);
      after?.(saved);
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
    notice,
    setNotice,
  };
}
