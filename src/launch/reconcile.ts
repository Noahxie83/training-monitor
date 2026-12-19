import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AutoStartLaunchSpec, HostRegistration, Registry, TaskRegistration } from '../shared/contracts';
import { effectiveLaunchMode, isWatcherWaitReason } from '../shared/auto-start';
import { SERVER_WAIT_CANCEL_BATCH_LIMIT, type ServerWaitCancelItem, type ServerWaitCancelScope, type ServerWaitResult, type Transport } from '../transport/types';
import { launchConfigHash } from './controller';

const CONFIRMED_SERVER_WAIT_STATES: ServerWaitResult['state'][] = ['cancelled', 'missing', 'started'];

export interface PendingRemoteCancel extends ServerWaitCancelScope {
  hostId: string;
  taskId: string;
  armId: string;
  configHash: string;
  task: TaskRegistration;
  queuedAt: string;
  targetRevision?: number;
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

function isConfirmed(result: ServerWaitResult | undefined, armId: string, configHash: string, cancelToken?: string): boolean {
  return !!result && !result.unconfirmed && !result.errorCode && result.armId === armId && result.configHash === configHash &&
    (!cancelToken || !result.cancelToken || result.cancelToken === cancelToken) &&
    CONFIRMED_SERVER_WAIT_STATES.includes(result.state);
}

function isConfirmedRefusal(result: ServerWaitResult | undefined, armId: string, configHash: string): boolean {
  return !!result && !result.unconfirmed && result.armId === armId && result.configHash === configHash &&
    result.state === 'blocked' && result.errorCode === 'GUARD_REFRESH_UNAVAILABLE';
}

export function targetsEnabledServerWait(registry: Registry, hostId: string, taskId: string, armId: string, configHash: string): boolean {
  const host = registry.hosts.find(item => item.hostId === hostId);
  const task = registry.tasks.find(item => item.taskId === taskId && item.hostId === hostId);
  return !!host?.enabled && !!task?.enabled && isServerWaitTask(task) && task.autoStart?.armId === armId &&
    launchConfigHash(host, task) === configHash;
}

export async function restoreServerWait(transport: Transport, item: Pick<ServerWaitRestore, 'task' | 'configHash' | 'cancelToken'> & ServerWaitCancelScope, signal: AbortSignal): Promise<boolean> {
  try {
    const result = await transport.restoreServerWait?.(item.task, item.configHash, item.cancelToken, signal, item);
    return !!result?.restoreAcknowledged && !result.unconfirmed && result.armId === item.task.autoStart?.armId &&
      result.configHash === item.configHash && result.state !== 'cancelled' && result.state !== 'failed' && !result.errorCode;
  } catch {
    return false;
  }
}

export async function resolveGuardTransfer(transport: Transport, item: PendingGuardTransfer, commit: boolean, signal: AbortSignal): Promise<boolean> {
  try {
    const result = await transport.resolveServerWaitGuard?.(item.previous, item.next, commit, signal, item);
    return !!result?.guardResolved && !result.unconfirmed && !result.restorePending && result.armId === item.next.task.autoStart?.armId &&
      result.configHash === item.next.configHash &&
      (!!result.watcherAcknowledged && isWatcherWaitReason(result.errorCode) || !!result.watcherNotNeeded && (!result.errorCode || result.errorCode === 'MAX_RETRIES_EXCEEDED'));
  } catch {
    return false;
  }
}

async function cancelHostWaits(
  transport: Transport,
  tasks: ServerWaitCancelItem[],
  signal: AbortSignal,
  attempted: Set<string>,
): Promise<Map<string, ServerWaitResult>> {
  const results = new Map<string, ServerWaitResult>();
  if (transport.cancelServerWaits) {
    for (let start = 0; start < tasks.length && !signal.aborted; start += SERVER_WAIT_CANCEL_BATCH_LIMIT) {
      const batch = tasks.slice(start, start + SERVER_WAIT_CANCEL_BATCH_LIMIT);
      try {
        for (const item of batch) attempted.add(item.task.taskId);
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
        const item = tasks[nextIndex++]!;
        const { task, configHash } = item;
        try {
          attempted.add(task.taskId);
          results.set(task.taskId, await transport.cancelServerWait!(task, configHash, signal, item));
        } catch {
          // Continue the queue so all other attempts can still be confirmed.
        }
      }
    }));
  }
  return results;
}

type RegistryTransportProvider = (host: HostRegistration, registry: Registry) => Transport | Promise<Transport>;

function effectiveLaunch(launch: AutoStartLaunchSpec) {
  return {
    ...launch,
    mode: effectiveLaunchMode(launch),
    pythonPath: launch.pythonPath,
    entryPath: launch.entryPath,
    moduleName: launch.moduleName || undefined,
    command: launch.command?.length ? launch.command : undefined,
    condaEnv: launch.condaEnv,
    venvPath: launch.venvPath,
    modules: launch.modules?.length ? launch.modules : undefined,
    env: launch.env && Object.keys(launch.env).length ? launch.env : undefined,
  };
}

function launchScope(host: HostRegistration, task: TaskRegistration) {
  return { hostId: task.hostId, target: host.target, roots: host.allowedRoots, stateDir: host.stateDir,
    directories: task.allowedDirectories, entries: task.entryPaths, sources: task.sources,
    launch: task.autoStart && effectiveLaunch(task.autoStart.launch) };
}

function restoreLaunchScope(original: TaskRegistration, previous: TaskRegistration): TaskRegistration {
  return { ...original, hostId: previous.hostId, allowedDirectories: previous.allowedDirectories,
    entryPaths: previous.entryPaths, sources: previous.sources, autoStart: previous.autoStart };
}

export async function cancelChangedServerWaits(
  current: Registry,
  next: Registry,
  transportProvider: RegistryTransportProvider,
  signal: AbortSignal,
  options: CancelChangedServerWaitsOptions = {},
  guardRefreshIds: ReadonlySet<string> = new Set(),
  idleMigrationIds: ReadonlySet<string> = new Set(),
  preserveAttemptIds: ReadonlySet<string> = new Set(),
): Promise<{
  pendingCancels: PendingRemoteCancel[];
  restores: ServerWaitRestore[];
  skippedMigrations: Set<string>;
  restoreCancelledWaits: () => Promise<ServerWaitRestore[]>;
}> {
  const oldHosts = new Map(current.hosts.map(host => [host.hostId, host]));
  const nextHosts = new Map(next.hosts.map(host => [host.hostId, host]));
  const nextTasks = new Map(next.tasks.map(task => [task.taskId, task]));
  const changedByHost = new Map<HostRegistration, ServerWaitRestore[]>();
  const nowIso = new Date((options.now ?? Date.now)()).toISOString();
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
      changed.push({
        hostId: oldHost.hostId, taskId: oldTask.taskId, armId: oldTask.autoStart!.armId, configHash,
        task: structuredClone(oldTask), queuedAt: nowIso, cancelToken: randomUUID(), targetRevision: current.revision + 1,
        ...(oldHost.stateDir ? { stateDir: oldHost.stateDir } : {}), hostAllowedRoots: [...oldHost.allowedRoots],
        ...(idleMigrationIds.has(oldTask.taskId) ? { requireIdle: true } : {}),
        ...(preserveAttemptIds.has(oldTask.taskId) ? { preserveAttempt: true } : {}),
      });
      changedByHost.set(oldHost, changed);
    }
  }

  // Stage every possible cancellation in one transaction before any host can
  // mutate a waiter. The caller's token identifies the write even if its reply is lost.
  const intents = [...changedByHost.values()].flat().map((item): WaitReconcileIntent => ({ kind: 'restore', item }));
  if (intents.length) {
    if (!options.persistIntents || !options.deleteIntent) throw new Error('RECONCILE_STORE_UNAVAILABLE');
    await options.persistIntents(intents);
  }

  const byHost = await Promise.all([...changedByHost].map(async ([host, items]) => {
    let transport: Transport | undefined;
    let results: Map<string, ServerWaitResult> | undefined;
    const attempted = new Set<string>();
    if (!signal.aborted) {
      try {
        transport = await transportProvider(host, current);
        results = await cancelHostWaits(transport, items, signal, attempted);
      } catch {
        // Failure to open the host leaves all of its changed tasks unconfirmed.
      }
    }
    const restores: ServerWaitRestore[] = [];
    const pending: PendingRemoteCancel[] = [];
    const discard: ServerWaitRestore[] = [];
    const skipped: string[] = [];
    for (const item of items) {
      const result = results?.get(item.taskId);
      if (item.requireIdle && isConfirmedRefusal(result, item.armId, item.configHash)) {
        skipped.push(item.taskId);
        discard.push(item);
        continue;
      }
      const ownsCancellation = result?.state === 'cancelled' && result.cancelToken === item.cancelToken;
      const confirmed = isConfirmed(result, item.armId, item.configHash, item.cancelToken) &&
        (!item.requireIdle || ownsCancellation || (!item.preserveAttempt && result?.state === 'started'));
      if (!confirmed) pending.push(item);
      if (attempted.has(item.taskId) && (!confirmed || ownsCancellation)) restores.push(item);
      else discard.push(item);
    }
    return { transport, pending, restores, discard, skipped };
  }));
  const restoreCancelledWaits = async (): Promise<ServerWaitRestore[]> => {
    const unresolved = await Promise.all(byHost.map(async ({ transport, restores }) => {
      const failures: ServerWaitRestore[] = [];
      for (const item of restores) {
        const intent: WaitReconcileIntent = { kind: 'restore', item };
        if (transport && await restoreServerWait(transport, item, AbortSignal.timeout(45_000))) {
          try {
            await options.deleteIntent!(intent);
            continue;
          } catch {
            // A failed deletion leaves the pre-staged token available for idempotent replay.
          }
        }
        failures.push(item);
      }
      return failures;
    }));
    return unresolved.flat();
  };
  const pendingCancels = byHost.flatMap(({ pending }) => pending);
  const restores = byHost.flatMap(result => result.restores);
  try {
    for (const item of byHost.flatMap(result => result.discard)) await options.deleteIntent!({ kind: 'restore', item });
  } catch (error) {
    throw withReconcileFailures(error, { unresolvedRestores: await restoreCancelledWaits(), unresolvedTransfers: [] });
  }
  const unresolvedMigrations = pendingCancels.filter(item => item.requireIdle);
  if (unresolvedMigrations.length) {
    throw guardTransferError({ unresolvedRestores: await restoreCancelledWaits(), unresolvedTransfers: [] }, unresolvedMigrations.length);
  }
  if (pendingCancels.length && !options.forceLocal) {
    throw unreachableReconcileError(pendingCancels, await restoreCancelledWaits());
  }
  try {
    for (const item of pendingCancels) await options.onPendingCancel?.(item);
  } catch (error) {
    throw withReconcileFailures(error, { unresolvedRestores: await restoreCancelledWaits(), unresolvedTransfers: [] });
  }
  return { pendingCancels, restores, skippedMigrations: new Set(byHost.flatMap(result => result.skipped)), restoreCancelledWaits };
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
  const migrations = new Map<string, { index: number; previous: TaskRegistration; configHash: string }>();
  const preserveAttempts = new Set<string>();
  const tasks = [...next.tasks];
  const oldTasks = new Map(current.tasks.map(task => [task.taskId, task]));
  const oldHosts = new Map(current.hosts.map(host => [host.hostId, host]));
  const nextHosts = new Map(next.hosts.map(host => [host.hostId, host]));
  for (const [index, candidate] of tasks.entries()) {
    const nextHost = nextHosts.get(candidate.hostId);
    const old = oldTasks.get(candidate.taskId);
    const host = old && oldHosts.get(old.hostId);
    // Preserve the registered launch spec when an editor only adds or removes
    // its effective defaults. Policy changes can then adopt the same attempt.
    const original = old?.autoStart && candidate.autoStart &&
      isDeepStrictEqual(effectiveLaunch(old.autoStart.launch), effectiveLaunch(candidate.autoStart.launch))
      ? { ...candidate, autoStart: { ...candidate.autoStart, launch: old.autoStart.launch } } : candidate;
    tasks[index] = original;
    const explicitRefresh = requestedGuards.has(original.taskId);
    const oldActive = !!old?.enabled && !!host?.enabled && host.target.kind === 'ssh' && isServerWaitTask(old);
    const replacingPolicy = oldActive && !isDeepStrictEqual(old?.autoStart, original.autoStart);
    if (oldActive && old?.autoStart && host && original.enabled && nextHost?.enabled &&
        nextHost.target.kind === 'ssh' && isServerWaitTask(original)) {
      const scopeChanged = !isDeepStrictEqual(launchScope(host, old), launchScope(nextHost, original));
      if (scopeChanged) {
        const configHash = launchConfigHash(host, old);
        if (explicitRefresh) {
          // Explicit adoption cannot change the running attempt's launch scope.
          const skipped = restoreLaunchScope(original, old);
          const skippedHost = nextHosts.get(skipped.hostId);
          if (skippedHost && host.stateDir !== skippedHost.stateDir) throw new Error('STATE_DIR_MIGRATION_UNAVAILABLE');
          if (!skippedHost || launchConfigHash(skippedHost, skipped) !== configHash) throw new Error('INVALID_GUARD_REFRESH_SCOPE');
          guardIds.add(original.taskId);
          tasks[index] = skipped;
        } else {
          // A scope change needs a locked idle check on the old registration and
          // a cancellation with a recoverable token, rather than a guard adoption.
          tasks[index] = original.autoStart!.armId === old.autoStart.armId
            ? { ...original, autoStart: { ...original.autoStart!, armId: randomUUID() } }
            : original;
          migrations.set(original.taskId, { index, previous: old, configHash });
          if (host.stateDir !== nextHost.stateDir) {
            const explicitlyRearmed = original.autoStart!.armId !== old.autoStart.armId &&
              isDeepStrictEqual({ ...original.autoStart, armId: old.autoStart.armId }, old.autoStart);
            if (!explicitlyRearmed) preserveAttempts.add(original.taskId);
          }
        }
        continue;
      }
    }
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
  const cancellations = await cancelChangedServerWaits(current, { ...next, tasks }, transportProvider, signal, options, guardIds,
    new Set(migrations.keys()), preserveAttempts);
  const attempted: { transport: Transport; item: PendingGuardTransfer }[] = [];
  const restoreCancelledWaits = async (): Promise<ReconcileFailures> => {
    const [unresolvedRestores, transfers] = await Promise.all([
      cancellations.restoreCancelledWaits(),
      Promise.all(attempted.map(async ({ transport, item }) => {
        if (!await resolveGuardTransfer(transport, item, false, AbortSignal.timeout(45_000))) return item;
        try {
          await options.deleteIntent?.({ kind: 'transfer', item });
          return null;
        } catch {
          return item;
        }
      })),
    ]);
    return { unresolvedRestores, unresolvedTransfers: transfers.filter((item): item is PendingGuardTransfer => item !== null) };
  };

  let knownUnknownOutcome = false;
  try {
    for (const taskId of cancellations.skippedMigrations) {
      const migration = migrations.get(taskId)!;
      const skipped = restoreLaunchScope(tasks[migration.index]!, migration.previous);
      const skippedHost = nextHosts.get(skipped.hostId);
      if (skippedHost && oldHosts.get(skipped.hostId)?.stateDir !== skippedHost.stateDir) throw new Error('STATE_DIR_MIGRATION_UNAVAILABLE');
      if (!skippedHost || launchConfigHash(skippedHost, skipped) !== migration.configHash) throw new Error('GUARD_REFRESH_UNAVAILABLE');
      tasks[migration.index] = skipped;
    }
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
      if (isConfirmedRefusal(result, item.next.task.autoStart!.armId, item.next.configHash)) {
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
      if (isConfirmed(result, item.armId, item.configHash, item.cancelToken)) {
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
