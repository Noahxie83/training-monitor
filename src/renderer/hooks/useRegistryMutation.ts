import { useCallback, useRef, useState } from 'react';
import type { Registry, SaveRegistryOptions } from '../../shared/contracts';
import { labelReconcileTasks, reconcileFailureReport, type ReconcileFailureReport, type ReconcileTaskRef } from '../utils/reconcile-errors';
import { parseHostUnreachableReconcileError } from './useMonitor';

/**
 * `committed_unresolved`: the registry change was persisted, but some remote guard transfers are
 * still unconfirmed (reported through `notice`, never as a safe skip).
 */
export type RegistryMutationOutcome = 'saved' | 'committed_unresolved' | 'force_local_pending' | 'failed';

export interface NoticeTask {
  taskId: string;
  label: string;
  hostLabel: string;
}

/** Follow-up the user must see after a save that did not fully apply as requested. */
export type RegistryMutationNotice =
  | {
      kind: 'guard_refresh_skipped';
      /** Which batch action asked for the change (decides the wording). */
      action?: 'rearm' | 'autostart';
      /** Tasks that kept their previous arm because the remote agent refused a safe adoption. */
      tasks: NoticeTask[];
      /** Tasks whose arm the save asked to change (adopted + skipped). */
      requestedCount: number;
    }
  | {
      /** Unknown / rolled-back guard transfers or unrestored waits: the remote state needs attention. */
      kind: 'reconcile_unresolved';
      report: ReconcileFailureReport;
    };

export interface RegistryMutationOptions {
  /** Runs with the registry the backend actually persisted (directly or after force-local). */
  onSuccess?: (saved: Registry) => void;
  /** Runs when the change was committed but a guard transfer is still unresolved. */
  onCommitted?: () => void;
  /** Forwarded to `saveRegistry`; `forceLocal` is added on the force-local confirmation. */
  saveOptions?: SaveRegistryOptions;
  /** Registry before the change, used to label tasks that the change removes. */
  baseRegistry?: Registry | null;
}

interface PendingForceLocal {
  registry: Registry;
  taskCount: number;
  unresolvedRestores: ReconcileTaskRef[];
  options: RegistryMutationOptions;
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
  pendingForceLocal: { taskCount: number; unresolvedRestores: ReconcileTaskRef[] } | null;
  forceLocalBusy: boolean;
  forceLocalError: string | null;
  confirmForceLocal: () => Promise<void>;
  cancelForceLocal: () => void;
  notice: RegistryMutationNotice | null;
  setNotice: (notice: RegistryMutationNotice | null) => void;
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** Reconciliation state worth a persistent notice: guard-transfer outcomes and unrestored waits. */
function reportOf(reason: unknown, next: Registry, base?: Registry | null): ReconcileFailureReport | null {
  const report = reconcileFailureReport(reason, next, base);
  if (!report) return null;
  if (report.code === 'HOST_UNREACHABLE_RECONCILE') return null;
  return report;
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

  /** Shared failure handling: `true` when the change was committed despite the failure. */
  const reportFailure = useCallback(
    (reason: unknown, next: Registry, opts: RegistryMutationOptions, showError: (message: string) => void): boolean => {
      const report = reportOf(reason, next, opts.baseRegistry);
      if (report) setNotice({ kind: 'reconcile_unresolved', report });
      if (report?.committed) {
        opts.onCommitted?.();
        return true;
      }
      showError(errorMessage(reason));
      return false;
    },
    [],
  );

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
          setPending({
            registry: next,
            taskCount: reconcile.taskCount,
            unresolvedRestores: labelReconcileTasks(reconcile.unresolvedRestores, next, opts.baseRegistry),
            options: opts,
          });
          return 'force_local_pending';
        }
        return reportFailure(reason, next, opts, setError) ? 'committed_unresolved' : 'failed';
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [updateRegistry, reportFailure],
  );

  const confirmForceLocal = useCallback(async () => {
    if (!pending || forceLocalBusy) return;
    setForceLocalBusy(true);
    setForceLocalError(null);
    try {
      const saved = await updateRegistry(pending.registry, { ...pending.options.saveOptions, forceLocal: true });
      const after = pending.options.onSuccess;
      setPending(null);
      setError(null);
      after?.(saved);
    } catch (reason) {
      if (reportFailure(reason, pending.registry, pending.options, setForceLocalError)) {
        setPending(null);
        setError(null);
      }
    } finally {
      setForceLocalBusy(false);
    }
  }, [pending, forceLocalBusy, updateRegistry, reportFailure]);

  const cancelForceLocal = useCallback(() => {
    if (forceLocalBusy) return;
    // The save is abandoned, but waits it already cancelled stay cancelled until restored: keep them visible.
    if (pending && pending.unresolvedRestores.length > 0) {
      setNotice({
        kind: 'reconcile_unresolved',
        report: {
          code: 'HOST_UNREACHABLE_RECONCILE',
          committed: false,
          taskCount: pending.taskCount,
          transfers: [],
          restores: pending.unresolvedRestores,
        },
      });
    }
    setPending(null);
    setForceLocalError(null);
  }, [forceLocalBusy, pending]);

  return {
    busy,
    error,
    setError,
    mutate,
    pendingForceLocal: pending ? { taskCount: pending.taskCount, unresolvedRestores: pending.unresolvedRestores } : null,
    forceLocalBusy,
    forceLocalError,
    confirmForceLocal,
    cancelForceLocal,
    notice,
    setNotice,
  };
}
