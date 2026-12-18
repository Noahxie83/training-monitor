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
  stateDir?: string;
  hostAllowedRoots?: string[];
}

export interface HostUnreachableReconcileError extends Error {
  code: 'HOST_UNREACHABLE_RECONCILE';
  errorCode: 'HOST_UNREACHABLE_RECONCILE';
  errorParams: { taskCount: number };
  affectedTasks: PendingRemoteCancel[];
}

export interface CancelChangedServerWaitsOptions {
  forceLocal?: boolean;
  now?: () => number;
  onPendingCancel?: (pending: PendingRemoteCancel) => void | Promise<void>;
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

export async function cancelChangedServerWaits(
  current: Registry,
  next: Registry,
  transportProvider: (host: HostRegistration, registry: Registry) => Transport | Promise<Transport>,
  signal: AbortSignal,
  options: CancelChangedServerWaitsOptions = {},
): Promise<{ pendingCancels: PendingRemoteCancel[] }> {
  const oldHosts = new Map(current.hosts.map(host => [host.hostId, host]));
  const nextHosts = new Map(next.hosts.map(host => [host.hostId, host]));
  const nextTasks = new Map(next.tasks.map(task => [task.taskId, task]));
  const changedByHost = new Map<HostRegistration, ServerWaitCancelItem[]>();
  for (const oldTask of current.tasks) {
    const oldHost = oldHosts.get(oldTask.hostId);
    if (!isServerWaitTask(oldTask) || !oldHost || oldHost.target.kind !== 'ssh') continue;

    const nextTask = nextTasks.get(oldTask.taskId);
    const nextHost = nextTask && nextHosts.get(nextTask.hostId);
    const configHash = launchConfigHash(oldHost, oldTask);
    const requiresCancellation = !nextTask
      || !nextTask.enabled
      || !nextTask.autoStart?.enabled
      || !nextHost
      || !nextHost.enabled
      || configHash !== launchConfigHash(nextHost, nextTask);
    if (requiresCancellation) {
      const changed = changedByHost.get(oldHost) ?? [];
      changed.push({ task: oldTask, configHash });
      changedByHost.set(oldHost, changed);
    }
  }

  const nowIso = new Date((options.now ?? Date.now)()).toISOString();
  const byHost = await Promise.all([...changedByHost].map(async ([host, items]) => {
    let results: Map<string, ServerWaitResult> | undefined;
    if (!signal.aborted) {
      try {
        const transport = await transportProvider(host, current);
        results = await cancelHostWaits(transport, items, signal);
      } catch {
        // Failure to open the host leaves all of its changed tasks unconfirmed.
      }
    }
    return items.flatMap(({ task, configHash }): PendingRemoteCancel[] => {
      const armId = task.autoStart!.armId;
      if (isConfirmed(results?.get(task.taskId), armId, configHash)) return [];
      return [{
        hostId: host.hostId, taskId: task.taskId, armId, configHash, task: structuredClone(task), queuedAt: nowIso,
        ...(host.stateDir ? { stateDir: host.stateDir } : {}), hostAllowedRoots: [...host.allowedRoots],
      }];
    });
  }));
  const pendingCancels = byHost.flat();
  if (pendingCancels.length && !options.forceLocal) throw unreachableReconcileError(pendingCancels);
  for (const item of pendingCancels) {
    await options.onPendingCancel?.(item);
  }
  return { pendingCancels };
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
