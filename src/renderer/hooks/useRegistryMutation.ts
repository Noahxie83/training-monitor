import { useCallback, useRef, useState } from 'react';
import type { Registry, SaveRegistryOptions } from '../../shared/contracts';
import { autoStartChangeSkippedIds } from '../utils/batch-registry';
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
      /**
       * Which action asked for the change (decides the wording): a batch re-arm, a batch parameter
       * edit, or a single-task auto-start edit in the task editor.
       */
      action?: 'rearm' | 'autostart' | 'edit';
      /**
       * Tasks that kept their previous rule and arm because the remote agent refused the change
       * (for `rearm`, the running tasks whose guard refresh it refused).
       */
      tasks: NoticeTask[];
      /** Tasks whose arm the save asked to change (adopted + skipped). */
      requestedCount: number;
      /**
       * `rearm` only: tasks re-armed without a guard refresh (no live attempt at preview) whose
       * replacement the backend refused, so they keep their previous rule and arm.
       */
      idleSkipped?: { tasks: NoticeTask[]; requestedCount: number };
      /** `edit` only: the backend also kept the task's previous launch scope (paths and log sources). */
      scopeKept?: boolean;
    }
  | {
      /** Unknown / rolled-back guard transfers or unrestored waits: the remote state needs attention. */
      kind: 'reconcile_unresolved';
      report: ReconcileFailureReport;
    };

/** Labels from the first registry that knows each task or host (the saved one, then the previous). */
function noticeTasks(registries: readonly Registry[], taskIds: readonly string[]): NoticeTask[] {
  const tasks = new Map(registries.flatMap((registry) => registry.tasks.map((task) => [task.taskId, task] as const)).reverse());
  const hosts = new Map(registries.flatMap((registry) => registry.hosts.map((host) => [host.hostId, host.label || host.hostId] as const)).reverse());
  return taskIds.map((taskId) => {
    const task = tasks.get(taskId);
    return { taskId, label: task?.label || taskId, hostLabel: task ? hosts.get(task.hostId) ?? task.hostId : '' };
  });
}

/**
 * The notice for a save the backend persisted while keeping some tasks' previous auto-start rule
 * and arm (a confirmed refusal), or `null` when every requested change was applied. `checkedIds`
 * are the tasks the wording names first (re-arm: the running guard refreshes); for re-arm,
 * `idleIds` are the other re-armed tasks.
 */
export function skippedAutoStartNotice(
  previous: Registry,
  requested: Registry,
  saved: Registry,
  { action, checkedIds, idleIds = [] }: { action: 'rearm' | 'autostart' | 'edit'; checkedIds: readonly string[]; idleIds?: readonly string[] },
): RegistryMutationNotice | null {
  const skipped = autoStartChangeSkippedIds(previous, requested, saved, checkedIds);
  const idle = action === 'rearm' ? autoStartChangeSkippedIds(previous, requested, saved, idleIds) : [];
  if (skipped.length === 0 && idle.length === 0) return null;
  const notice: RegistryMutationNotice = {
    kind: 'guard_refresh_skipped',
    action,
    requestedCount: checkedIds.length,
    tasks: noticeTasks([saved, previous], skipped),
  };
  if (idle.length > 0) notice.idleSkipped = { tasks: noticeTasks([saved, previous], idle), requestedCount: idleIds.length };
  if (action === 'edit') {
    const scope = (registry: Registry, taskId: string) => {
      const task = registry.tasks.find((item) => item.taskId === taskId);
      return task && JSON.stringify([task.hostId, task.allowedDirectories, task.entryPaths, task.sources]);
    };
    notice.scopeKept = skipped.some((taskId) => scope(saved, taskId) !== scope(requested, taskId));
  }
  return notice;
}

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
