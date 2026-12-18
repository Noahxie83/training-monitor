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

export interface HostUnreachableReconcileError extends Error {
  code: 'HOST_UNREACHABLE_RECONCILE';
  errorCode: 'HOST_UNREACHABLE_RECONCILE';
  errorParams: { taskCount: number };
  affectedTasks: PendingRemoteCancel[];
}

export interface ServerWaitRestore extends ServerWaitCancelItem {
  cancelToken: string;
}

export interface CancelChangedServerWaitsOptions {
  forceLocal?: boolean;
  now?: () => number;
  onPendingCancel?: (pending: PendingRemoteCancel) => void | Promise<void>;
  onRestoreNeeded?: (restore: ServerWaitRestore) => void;
}

function isServerWaitTask(task: TaskRegistration | undefined): boolean {
  return task?.autoStart?.enabled === true && task.autoStart.execution === 'server_tmux';
}

function unreachableReconcileError(affectedTasks: PendingRemoteCancel[]): HostUnreachableReconcileError {
  const err = new Error(
    'HOST_UNREACHABLE_RECONCILE: 无法确认服务器取消等待，原规则仍可能运行，请重新连接后再修改。',
  ) as HostUnreachableReconcileError;
  err.code = 'HOST_UNREACHABLE_RECONCILE';
  err.errorCode = err.code;
  err.errorParams = { taskCount: affectedTasks.length };
  err.affectedTasks = affectedTasks;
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

export async function restoreServerWait(transport: Transport, item: ServerWaitRestore, signal: AbortSignal): Promise<boolean> {
  try {
    const result = await transport.restoreServerWait?.(item.task, item.configHash, item.cancelToken, signal);
    return !!result && result.armId === item.task.autoStart?.armId && result.configHash === item.configHash &&
      result.state !== 'cancelled' && result.errorCode !== 'CONFIG_CHANGED' && (!result.unconfirmed || result.restorePending === true);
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
): Promise<{ pendingCancels: PendingRemoteCancel[]; restoreCancelledWaits: () => Promise<void> }> {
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
    const cancelled: ServerWaitRestore[] = [];
    const fences: ServerWaitRestore[] = [];
    const pending = items.flatMap(({ task, configHash }): PendingRemoteCancel[] => {
      const armId = task.autoStart!.armId;
      const result = results?.get(task.taskId);
      if (isConfirmed(result, armId, configHash)) {
        if (result?.state === 'cancelled' && result.cancelToken) {
          (result.cancelledWait ? cancelled : fences).push({ task, configHash, cancelToken: result.cancelToken });
        }
        return [];
      }
      return [{
        hostId: host.hostId, taskId: task.taskId, armId, configHash, task: structuredClone(task), queuedAt: nowIso,
        targetRevision: next.revision + 1,
        ...(host.stateDir ? { stateDir: host.stateDir } : {}), hostAllowedRoots: [...host.allowedRoots],
      }];
    });
    return { transport, pending, cancelled, fences };
  }));
  const restoreCancelledWaits = async () => {
    await Promise.all(byHost.map(async ({ transport, cancelled, fences }) => {
      if (!transport) return;
      for (const item of [...cancelled, ...fences]) {
        if (!await restoreServerWait(transport, item, AbortSignal.timeout(45_000))) options.onRestoreNeeded?.(item);
      }
    }));
  };
  const pendingCancels = byHost.flatMap(({ pending }) => pending);
  if (pendingCancels.length && !options.forceLocal) {
    await restoreCancelledWaits();
    throw unreachableReconcileError(pendingCancels);
  }
  for (const item of pendingCancels) {
    await options.onPendingCancel?.(item);
  }
  return { pendingCancels, restoreCancelledWaits };
}

export async function reconcileServerWaitsForRegistryChange(
  current: Registry,
  next: Registry,
  transportProvider: RegistryTransportProvider,
  signal: AbortSignal,
  options: CancelChangedServerWaitsOptions & { guardRefreshTaskIds?: string[] },
): Promise<{ registry: Registry; pendingCancels: PendingRemoteCancel[]; restoreCancelledWaits: () => Promise<void> }> {
  const requestedGuards = new Set(options.guardRefreshTaskIds);
  const guardIds = new Set<string>();
  const renewals = new Map<HostRegistration, { previous: ServerWaitCancelItem; next: ServerWaitCancelItem; index: number }[]>();
  const tasks = [...next.tasks];
  const oldTasks = new Map(current.tasks.map(task => [task.taskId, task]));
  const oldHosts = new Map(current.hosts.map(host => [host.hostId, host]));
  const nextHosts = new Map(next.hosts.map(host => [host.hostId, host]));
  for (const [index, proposed] of tasks.entries()) {
    const nextHost = nextHosts.get(proposed.hostId);
    if (!requestedGuards.has(proposed.taskId) || !proposed.enabled || !nextHost?.enabled || !isServerWaitTask(proposed)) continue;
    guardIds.add(proposed.taskId);
    const old = oldTasks.get(proposed.taskId);
    const host = old && oldHosts.get(old.hostId);
    const { autoStart: _discard, ...task } = proposed;
    const skipped = old?.autoStart ? { ...task, autoStart: old.autoStart } : task;
    tasks[index] = skipped;
    if (!old?.autoStart || !host) continue;
    const configHash = launchConfigHash(host, old);
    // Retaining the old arm also requires retaining the launch scope used to address it.
    if (launchConfigHash(nextHost, skipped) !== configHash) throw new Error('INVALID_GUARD_REFRESH_SCOPE');
    if (!old.enabled || !host.enabled || host.target.kind !== 'ssh' || old.autoStart.execution !== 'server_tmux' ||
        proposed.autoStart?.armId === old.autoStart.armId) continue;
    const items = renewals.get(host) ?? [];
    items.push({ previous: { task: old, configHash }, next: { task: proposed, configHash: launchConfigHash(nextHost, proposed) }, index });
    renewals.set(host, items);
  }
  const { pendingCancels, restoreCancelledWaits } = await cancelChangedServerWaits(current, next, transportProvider, signal, options, guardIds);
  const adopted = await Promise.all([...renewals].map(async ([host, items]) => {
    const restores: { transport: Transport; item: ServerWaitRestore }[] = [];
    let transport: Transport;
    try { transport = await transportProvider(host, current); } catch { return restores; }
    for (const { previous, next: proposed, index } of items) {
      if (!transport.refreshServerWaitGuard || signal.aborted) break;
      try {
        const result = await transport.refreshServerWaitGuard(previous, proposed, signal);
        if (result.guardAdopted && !result.unconfirmed && result.state === 'started' && result.pid !== null && result.startedAt !== null &&
            result.armId === proposed.task.autoStart?.armId && result.configHash === proposed.configHash && result.cancelToken) {
          tasks[index] = proposed.task;
          restores.push({ transport, item: { ...previous, cancelToken: result.cancelToken } });
        }
      } catch {
        // Unsupported or unavailable guard transfers retain their existing arm.
      }
    }
    return restores;
  }));
  return { registry: { ...next, tasks }, pendingCancels, restoreCancelledWaits: async () => {
    await Promise.all([restoreCancelledWaits(), ...adopted.flat().map(async ({ transport, item }) => {
      if (!await restoreServerWait(transport, item, AbortSignal.timeout(45_000))) options.onRestoreNeeded?.(item);
    })]);
  } };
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
