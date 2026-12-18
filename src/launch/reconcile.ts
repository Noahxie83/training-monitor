import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { HostRegistration, Registry, TaskRegistration } from '../shared/contracts';
import { SERVER_WAIT_CANCEL_BATCH_LIMIT, type ServerWaitCancelItem, type ServerWaitResult, type Transport } from '../transport/types';
import { launchConfigHash } from './controller';

const CONFIRMED_SERVER_WAIT_STATES: ServerWaitResult['state'][] = ['cancelled', 'missing', 'started'];

export interface PendingRemoteCancel {
  hostId: string;
  taskId: string;
  armId: string;
  configHash: string;
  task: TaskRegistration;
  queuedAt: string;
  targetRevision?: number;
  stateDir?: string;
  hostAllowedRoots?: string[];
}

export interface ServerWaitRestore extends PendingRemoteCancel {
  cancelToken: string;
}

export interface PendingGuardTransfer {
  hostId: string;
  taskId: string;
  previous: ServerWaitCancelItem;
  next: ServerWaitCancelItem;
  stateDir?: string;
  hostAllowedRoots: string[];
  allowIdleReplacement: boolean;
  rearmFinished: boolean;
}

export type WaitReconcileIntent =
  | { kind: 'restore'; item: ServerWaitRestore }
  | { kind: 'transfer'; item: PendingGuardTransfer }
  | { kind: 'staged-cancel'; item: PendingRemoteCancel; registryHash: string };

export function waitIntentKey(intent: WaitReconcileIntent): string {
  const { kind, item } = intent;
  if (kind === 'transfer') {
    return JSON.stringify([kind, intent.item.hostId, intent.item.taskId, intent.item.previous.configHash, intent.item.next.configHash]);
  }
  const cancel = item as PendingRemoteCancel;
  return JSON.stringify([kind, cancel.hostId, cancel.taskId, cancel.armId, cancel.configHash,
    ...(kind === 'restore' ? [(intent.item as ServerWaitRestore).cancelToken] : [])]);
}

export interface ReconcileFailures {
  unresolvedRestores: ServerWaitRestore[];
  unresolvedTransfers: PendingGuardTransfer[];
}

export interface HostUnreachableReconcileError extends Error, ReconcileFailures {
  code: 'HOST_UNREACHABLE_RECONCILE';
  errorCode: 'HOST_UNREACHABLE_RECONCILE';
  errorParams: { taskCount: number; unresolvedRestoreCount?: number; unresolvedTransferCount?: number };
  affectedTasks: PendingRemoteCancel[];
}

export interface GuardTransferReconcileError extends Error, ReconcileFailures {
  code: 'GUARD_TRANSFER_UNRESOLVED' | 'GUARD_TRANSFER_ABORTED';
  errorCode: GuardTransferReconcileError['code'];
  errorParams: { taskCount: number; unresolvedRestoreCount: number; unresolvedTransferCount: number; committed: boolean };
}

export interface CancelChangedServerWaitsOptions {
  forceLocal?: boolean;
  now?: () => number;
  onPendingCancel?: (pending: PendingRemoteCancel) => void | Promise<void>;
  persistIntents?: (intents: WaitReconcileIntent[]) => Promise<void>;
  deleteIntent?: (intent: WaitReconcileIntent) => Promise<void>;
}

function isServerWaitTask(task: TaskRegistration | undefined): boolean {
  return task?.autoStart?.enabled === true && task.autoStart.execution === 'server_tmux';
}

function unreachableReconcileError(affectedTasks: PendingRemoteCancel[], unresolvedRestores: ServerWaitRestore[]): HostUnreachableReconcileError {
  const err = new Error(
    'HOST_UNREACHABLE_RECONCILE: 无法确认服务器取消等待，原规则仍可能运行，请重新连接后再修改。',
  ) as HostUnreachableReconcileError;
  err.code = 'HOST_UNREACHABLE_RECONCILE';
  err.errorCode = err.code;
  err.errorParams = { taskCount: affectedTasks.length,
    ...(unresolvedRestores.length ? { unresolvedRestoreCount: unresolvedRestores.length } : {}) };
  err.affectedTasks = affectedTasks;
  err.unresolvedRestores = unresolvedRestores;
  err.unresolvedTransfers = [];
  return err;
}

export function guardTransferError(failures: ReconcileFailures, taskCount: number, committed = false): GuardTransferReconcileError {
  const code = failures.unresolvedTransfers.length ? 'GUARD_TRANSFER_UNRESOLVED' : 'GUARD_TRANSFER_ABORTED';
  const err = new Error(`${code}:${taskCount}:${committed ? 'committed' : 'aborted'}`) as GuardTransferReconcileError;
  err.code = code;
  err.errorCode = code;
  err.errorParams = { taskCount, unresolvedRestoreCount: failures.unresolvedRestores.length,
    unresolvedTransferCount: failures.unresolvedTransfers.length, committed };
  Object.assign(err, failures);
  return err;
}

export function withReconcileFailures(error: unknown, failures: ReconcileFailures): Error {
  const err = error instanceof Error ? error : new Error(String(error));
  Object.assign(err, failures);
  if (failures.unresolvedTransfers.length || failures.unresolvedRestores.length) {
    err.message += ` (unresolved restores: ${failures.unresolvedRestores.length}, unresolved guard transfers: ${failures.unresolvedTransfers.length})`;
  }
  return err;
}

function isConfirmed(result: ServerWaitResult | undefined, armId: string, configHash: string): boolean {
  return !!result && !result.unconfirmed && result.armId === armId && result.configHash === configHash &&
    CONFIRMED_SERVER_WAIT_STATES.includes(result.state);
}

export function targetsEnabledServerWait(registry: Registry, hostId: string, taskId: string, armId: string, configHash: string): boolean {
  const host = registry.hosts.find(item => item.hostId === hostId);
  const task = registry.tasks.find(item => item.taskId === taskId && item.hostId === hostId);
  return !!host?.enabled && !!task?.enabled && isServerWaitTask(task) && task.autoStart?.armId === armId &&
    launchConfigHash(host, task) === configHash;
}

export async function restoreServerWait(transport: Transport, item: Pick<ServerWaitRestore, 'task' | 'configHash' | 'cancelToken'>, signal: AbortSignal): Promise<boolean> {
  try {
    const result = await transport.restoreServerWait?.(item.task, item.configHash, item.cancelToken, signal);
    return !!result?.restoreAcknowledged && !result.unconfirmed && result.armId === item.task.autoStart?.armId &&
      result.configHash === item.configHash && result.state !== 'cancelled' && result.state !== 'failed' && !result.errorCode;
  } catch {
    return false;
  }
}

export async function resolveGuardTransfer(transport: Transport, item: PendingGuardTransfer, commit: boolean, signal: AbortSignal): Promise<boolean> {
  try {
    const result = await transport.resolveServerWaitGuard?.(item.previous, item.next, commit, signal, item);
    return !!result?.guardResolved && !result.unconfirmed && result.armId === item.next.task.autoStart?.armId &&
      result.configHash === item.next.configHash;
  } catch {
    return false;
  }
}

async function cancelHostWaits(
  transport: Transport,
  tasks: ServerWaitCancelItem[],
  signal: AbortSignal,
): Promise<Map<string, ServerWaitResult>> {
  const results = new Map<string, ServerWaitResult>();
  if (transport.cancelServerWaits) {
    for (let start = 0; start < tasks.length && !signal.aborted; start += SERVER_WAIT_CANCEL_BATCH_LIMIT) {
      const batch = tasks.slice(start, start + SERVER_WAIT_CANCEL_BATCH_LIMIT);
      try {
        const replies = await transport.cancelServerWaits(batch, signal);
        for (const [taskId, reply] of replies) {
          if (batch.some(item => item.task.taskId === taskId)) results.set(taskId, reply);
        }
      } catch {
        // Keep confirmations from the other batches on the same host.
      }
    }
  } else if (transport.cancelServerWait) {
    const concurrency = 2;
    let nextIndex = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
      while (!signal.aborted && nextIndex < tasks.length) {
        const { task, configHash } = tasks[nextIndex++]!;
        try {
          results.set(task.taskId, await transport.cancelServerWait!(task, configHash, signal));
        } catch {
          // Continue the queue so all other attempts can still be confirmed.
        }
      }
    }));
  }
  return results;
}

type RegistryTransportProvider = (host: HostRegistration, registry: Registry) => Transport | Promise<Transport>;

export async function cancelChangedServerWaits(
  current: Registry,
  next: Registry,
  transportProvider: RegistryTransportProvider,
  signal: AbortSignal,
  options: CancelChangedServerWaitsOptions = {},
  guardRefreshIds: ReadonlySet<string> = new Set(),
): Promise<{
  pendingCancels: PendingRemoteCancel[];
  restores: ServerWaitRestore[];
  restoreCancelledWaits: () => Promise<ServerWaitRestore[]>;
}> {
  const oldHosts = new Map(current.hosts.map(host => [host.hostId, host]));
  const nextHosts = new Map(next.hosts.map(host => [host.hostId, host]));
  const nextTasks = new Map(next.tasks.map(task => [task.taskId, task]));
  const changedByHost = new Map<HostRegistration, ServerWaitCancelItem[]>();
  for (const oldTask of current.tasks) {
    const oldHost = oldHosts.get(oldTask.hostId);
    if (guardRefreshIds.has(oldTask.taskId) || !isServerWaitTask(oldTask) || !oldHost || oldHost.target.kind !== 'ssh') continue;

    const nextTask = nextTasks.get(oldTask.taskId);
    const nextHost = nextTask && nextHosts.get(nextTask.hostId);
    const configHash = launchConfigHash(oldHost, oldTask);
    const requiresCancellation = !nextTask
      || !nextHost
      || nextTask.hostId !== oldTask.hostId
      || (oldTask.enabled && !nextTask.enabled)
      || (oldHost.enabled && !nextHost.enabled)
      || !isServerWaitTask(nextTask)
      || (oldTask.enabled && oldHost.enabled && configHash !== launchConfigHash(nextHost, nextTask));
    if (requiresCancellation) {
      const changed = changedByHost.get(oldHost) ?? [];
      changed.push({ task: oldTask, configHash });
      changedByHost.set(oldHost, changed);
    }
  }

  const nowIso = new Date((options.now ?? Date.now)()).toISOString();
  const byHost = await Promise.all([...changedByHost].map(async ([host, items]) => {
    let transport: Transport | undefined;
    let results: Map<string, ServerWaitResult> | undefined;
    if (!signal.aborted) {
      try {
        transport = await transportProvider(host, current);
        results = await cancelHostWaits(transport, items, signal);
      } catch {
        // Failure to open the host leaves all of its changed tasks unconfirmed.
      }
    }
    const restores: ServerWaitRestore[] = [];
    const pending = items.flatMap(({ task, configHash }): PendingRemoteCancel[] => {
      const armId = task.autoStart!.armId;
      const item = {
        hostId: host.hostId, taskId: task.taskId, armId, configHash, task: structuredClone(task), queuedAt: nowIso,
        targetRevision: next.revision + 1,
        ...(host.stateDir ? { stateDir: host.stateDir } : {}), hostAllowedRoots: [...host.allowedRoots],
      };
      const result = results?.get(task.taskId);
      if (isConfirmed(result, armId, configHash)) {
        if (result?.state === 'cancelled' && result.cancelToken) {
          restores.push({ ...item, cancelToken: result.cancelToken });
        }
        return [];
      }
      return [item];
    });
    let storageError: unknown;
    try {
      if (restores.length) await options.persistIntents?.(restores.map(item => ({ kind: 'restore', item })));
    } catch (error) {
      storageError = error;
    }
    return { transport, pending, restores, storageError };
  }));
  const restoreCancelledWaits = async (): Promise<ServerWaitRestore[]> => {
    const unresolved = await Promise.all(byHost.map(async ({ transport, restores }) => {
      const failures: ServerWaitRestore[] = [];
      if (!transport) return failures;
      for (const item of restores) {
        const intent: WaitReconcileIntent = { kind: 'restore', item };
        if (await restoreServerWait(transport, item, AbortSignal.timeout(45_000))) {
          await options.deleteIntent?.(intent).catch(() => undefined);
        } else {
          failures.push(item);
          // Normally persisted before registry commit; retry persistence if that first write failed.
          await options.persistIntents?.([intent]).catch(() => undefined);
        }
      }
      return failures;
    }));
    return unresolved.flat();
  };
  const pendingCancels = byHost.flatMap(({ pending }) => pending);
  const restores = byHost.flatMap(result => result.restores);
  const storageFailure = byHost.find(result => result.storageError !== undefined);
  if (storageFailure) {
    throw withReconcileFailures(storageFailure.storageError, { unresolvedRestores: await restoreCancelledWaits(), unresolvedTransfers: [] });
  }
  if (pendingCancels.length && !options.forceLocal) {
    throw unreachableReconcileError(pendingCancels, await restoreCancelledWaits());
  }
  try {
    for (const item of pendingCancels) await options.onPendingCancel?.(item);
  } catch (error) {
    throw withReconcileFailures(error, { unresolvedRestores: await restoreCancelledWaits(), unresolvedTransfers: [] });
  }
  return { pendingCancels, restores, restoreCancelledWaits };
}

export async function reconcileServerWaitsForRegistryChange(
  current: Registry,
  next: Registry,
  transportProvider: RegistryTransportProvider,
  signal: AbortSignal,
  options: CancelChangedServerWaitsOptions & { guardRefreshTaskIds?: string[] },
): Promise<{
  registry: Registry;
  pendingCancels: PendingRemoteCancel[];
  restores: ServerWaitRestore[];
  transfers: PendingGuardTransfer[];
  restoreCancelledWaits: () => Promise<ReconcileFailures>;
}> {
  const requestedGuards = new Set(options.guardRefreshTaskIds);
  const guardIds = new Set<string>();
  const renewals: { host: HostRegistration; item: PendingGuardTransfer; index: number }[] = [];
  const tasks = [...next.tasks];
  const oldTasks = new Map(current.tasks.map(task => [task.taskId, task]));
  const oldHosts = new Map(current.hosts.map(host => [host.hostId, host]));
  const nextHosts = new Map(next.hosts.map(host => [host.hostId, host]));
  for (const [index, original] of tasks.entries()) {
    const nextHost = nextHosts.get(original.hostId);
    const old = oldTasks.get(original.taskId);
    const host = old && oldHosts.get(old.hostId);
    const explicitRefresh = requestedGuards.has(original.taskId);
    const replacingPolicy = !!old?.enabled && !!host?.enabled && isServerWaitTask(old) &&
      JSON.stringify(old.autoStart) !== JSON.stringify(original.autoStart);
    if ((!explicitRefresh && !replacingPolicy) || !original.enabled || !nextHost?.enabled ||
        nextHost.target.kind !== 'ssh' || !isServerWaitTask(original)) continue;
    guardIds.add(original.taskId);
    const { autoStart: _discard, ...task } = original;
    const skipped = old?.autoStart ? { ...task, autoStart: old.autoStart } : task;
    tasks[index] = skipped;
    if (!old?.autoStart || !host) continue;
    const configHash = launchConfigHash(host, old);
    if (launchConfigHash(nextHost, skipped) !== configHash) throw new Error('INVALID_GUARD_REFRESH_SCOPE');
    if (!old.enabled || !host.enabled || host.target.kind !== 'ssh' || !isServerWaitTask(old)) continue;
    const proposed = original.autoStart!.armId === old.autoStart.armId
      ? { ...original, autoStart: { ...original.autoStart!, armId: randomUUID() } }
      : original;
    const { armId: _oldArm, ...oldPolicy } = old.autoStart;
    const { armId: _newArm, ...newPolicy } = proposed.autoStart!;
    renewals.push({ host, index, item: {
      hostId: host.hostId, taskId: old.taskId,
      previous: { task: old, configHash }, next: { task: proposed, configHash: launchConfigHash(nextHost, proposed) },
      stateDir: host.stateDir, hostAllowedRoots: [...host.allowedRoots],
      allowIdleReplacement: !explicitRefresh,
      rearmFinished: !explicitRefresh && original.autoStart!.armId !== old.autoStart.armId && isDeepStrictEqual(oldPolicy, newPolicy),
    } });
  }
  const cancellations = await cancelChangedServerWaits(current, next, transportProvider, signal, options, guardIds);
  const attempted: { transport: Transport; item: PendingGuardTransfer }[] = [];
  const restoreCancelledWaits = async (): Promise<ReconcileFailures> => {
    const [unresolvedRestores, transfers] = await Promise.all([
      cancellations.restoreCancelledWaits(),
      Promise.all(attempted.map(async ({ transport, item }) => {
        if (!await resolveGuardTransfer(transport, item, false, AbortSignal.timeout(45_000))) return item;
        await options.deleteIntent?.({ kind: 'transfer', item }).catch(() => undefined);
        return null;
      })),
    ]);
    return { unresolvedRestores, unresolvedTransfers: transfers.filter((item): item is PendingGuardTransfer => item !== null) };
  };

  let knownUnknownOutcome = false;
  try {
    for (const { host, item, index } of renewals) {
      let transport: Transport;
      try { transport = await transportProvider(host, current); } catch { continue; }
      // Without a resolution operation, there is no safe way to compensate a lost acknowledgment.
      if (!transport.refreshServerWaitGuard || !transport.resolveServerWaitGuard || signal.aborted) continue;
      if (!options.persistIntents) throw new Error('RECONCILE_STORE_UNAVAILABLE');
      const intent: WaitReconcileIntent = { kind: 'transfer', item };
      await options.persistIntents([intent]);
      attempted.push({ transport, item });
      const result = await transport.refreshServerWaitGuard(item.previous, item.next, signal, {
        allowIdleReplacement: item.allowIdleReplacement, rearmFinished: item.rearmFinished,
      }).catch(() => undefined);
      const matching = result && !result.unconfirmed && result.armId === item.next.task.autoStart?.armId &&
        result.configHash === item.next.configHash;
      if (matching && result.errorCode === 'GUARD_REFRESH_UNAVAILABLE' && result.state === 'blocked') {
        attempted.pop();
        await options.deleteIntent?.(intent);
        continue;
      }
      if (matching && !result.errorCode && result.cancelToken &&
          ((result.guardAdopted && result.state === 'started' && result.pid !== null && result.startedAt !== null) ||
            (item.allowIdleReplacement && result.guardReplaced && result.state === 'waiting'))) {
        tasks[index] = item.next.task;
        continue;
      }
      knownUnknownOutcome = true;
      throw new Error('GUARD_TRANSFER_UNCONFIRMED');
    }
  } catch (error) {
    const failures = await restoreCancelledWaits();
    if (knownUnknownOutcome) throw guardTransferError(failures, attempted.length);
    throw withReconcileFailures(error, failures);
  }
  return {
    registry: { ...next, tasks }, pendingCancels: cancellations.pendingCancels, restores: cancellations.restores,
    transfers: attempted.map(({ item }) => item), restoreCancelledWaits,
  };
}

/**
 * Flush queued remote cancellations once a previously offline host reconnects.
 * Returns the remaining unconfirmed cancellations (if any).
 */
export async function flushPendingRemoteCancels(
  hostId: string,
  transport: Transport,
  pending: PendingRemoteCancel[],
  signal: AbortSignal,
): Promise<{ remaining: PendingRemoteCancel[]; flushed: PendingRemoteCancel[] }> {
  const remaining: PendingRemoteCancel[] = [];
  const flushed: PendingRemoteCancel[] = [];
  for (const item of pending) {
    if (item.hostId !== hostId) {
      remaining.push(item);
      continue;
    }
    if (signal.aborted || !transport.cancelServerWait) {
      remaining.push(item);
      continue;
    }
    try {
      const result = await transport.cancelServerWait(item.task, item.configHash, signal, item);
      if (isConfirmed(result, item.armId, item.configHash)) {
        flushed.push(item);
      } else {
        remaining.push(item);
      }
    } catch {
      remaining.push(item);
    }
  }
  return { remaining, flushed };
}
