import type {
  AutoStartConfig,
  HostRegistration,
  Lifecycle,
  Registry,
  TaskRegistration,
  TaskSnapshot,
} from '../../shared/contracts';
import { MAX_RETRY_BACKOFF_SECONDS, validateAutoStartConfig } from '../../shared/auto-start';
import { validateGroupId } from '../../shared/validate';
import { DEFAULT_IDLE_UTILIZATION_PERCENT, freeMemoryTransitionCap, newAutoStartArmId, usesFreeMemoryThreshold } from '../components/AutoStartFields';
import { effectiveAutoStartKey } from './auto-start-equality';

/**
 * Pure registry patchers for multi-task batch operations.
 *
 * Every builder returns a complete next registry so the caller can persist it with a single
 * atomic `saveRegistry` call. None of them touches `gpuSharing.groupId`, so grouping never
 * changes a task's launch configuration hash.
 */

export type BatchSkipReason =
  | 'missing'
  | 'no_autostart'
  | 'not_ssh'
  | 'running'
  | 'already_disabled'
  | 'no_sharing'
  | 'invalid';

export interface BatchSkippedTask {
  taskId: string;
  reason: BatchSkipReason;
}

export type TaskSnapshotLookup = ReadonlyMap<string, Pick<TaskSnapshot, 'lifecycle' | 'autoStart'>>;

export function snapshotLookup(tasks: readonly TaskSnapshot[] | undefined | null): TaskSnapshotLookup {
  return new Map((tasks ?? []).map((task) => [task.taskId, task]));
}

function hostById(registry: Registry): Map<string, HostRegistration> {
  return new Map(registry.hosts.map((host) => [host.hostId, host]));
}

function idSet(taskIds: Iterable<string>): Set<string> {
  return new Set(taskIds);
}

/** Removes every selected task from the registry in one pass (never kills remote processes). */
export function buildBatchRemoveRegistry(registry: Registry, taskIds: Iterable<string>): Registry {
  const ids = idSet(taskIds);
  return { ...registry, tasks: registry.tasks.filter((task) => !ids.has(task.taskId)) };
}

/**
 * Assigns `nextGroup` to every selected task. `null` explicitly ungroups the task (and does not
 * fall back to `gpuSharing.groupId`). An empty string is rejected; callers must pass `null`.
 */
export function buildBatchGroupRegistry(registry: Registry, taskIds: Iterable<string>, nextGroup: string | null): Registry {
  const ids = idSet(taskIds);
  const group = nextGroup === null ? null : validateGroupId(nextGroup);
  return {
    ...registry,
    tasks: registry.tasks.map((task) => (ids.has(task.taskId) ? { ...task, group } : task)),
  };
}

export interface BatchRearmPlan {
  registry: Registry;
  updatedIds: string[];
  /** Tasks whose auto-start was disabled and is re-enabled by this re-arm. */
  reenabledIds: string[];
  skippedRunningIds: string[];
  skippedIneligibleIds: string[];
  skipped: BatchSkippedTask[];
  /**
   * Running tasks whose remote guard is refreshed (`includeRunning`). They must be sent as
   * `SaveRegistryOptions.guardRefreshTaskIds` so the backend adopts the live attempt instead of
   * cancelling it; when adoption is unavailable it keeps the previous `armId`.
   */
  guardRefreshTaskIds: string[];
}

function rearmEligibility(task: TaskRegistration, hosts: Map<string, HostRegistration>): BatchSkipReason | null {
  if (!task.autoStart) return 'no_autostart';
  if (hosts.get(task.hostId)?.target.kind !== 'ssh') return 'not_ssh';
  return null;
}

/**
 * Re-arms server-hosted auto-start for the selected tasks with a fresh `armId`.
 * Running tasks are skipped unless `includeRunning` is set (which only refreshes the remote
 * guard and never interrupts the running process).
 */
export function buildBatchRearmRegistry(
  registry: Registry,
  taskIds: Iterable<string>,
  snapshots: TaskSnapshotLookup,
  opts: { includeRunning: boolean },
): BatchRearmPlan {
  const ids = idSet(taskIds);
  const hosts = hostById(registry);
  const present = new Set(registry.tasks.map((task) => task.taskId));
  const updatedIds: string[] = [];
  const reenabledIds: string[] = [];
  const skippedRunningIds: string[] = [];
  const guardRefreshTaskIds: string[] = [];
  const skipped: BatchSkippedTask[] = [...ids].filter((id) => !present.has(id)).map((taskId) => ({ taskId, reason: 'missing' as const }));
  const tasks = registry.tasks.map((task) => {
    if (!ids.has(task.taskId)) return task;
    const ineligible = rearmEligibility(task, hosts);
    if (ineligible) {
      skipped.push({ taskId: task.taskId, reason: ineligible });
      return task;
    }
    const running = snapshots.get(task.taskId)?.lifecycle === 'running';
    if (running && !opts.includeRunning) {
      skippedRunningIds.push(task.taskId);
      skipped.push({ taskId: task.taskId, reason: 'running' });
      return task;
    }
    const candidate: AutoStartConfig = {
      ...task.autoStart!,
      execution: 'server_tmux',
      enabled: true,
      armId: newAutoStartArmId(),
    };
    try {
      const autoStart = validateAutoStartConfig(candidate, task);
      if (!task.autoStart!.enabled) reenabledIds.push(task.taskId);
      updatedIds.push(task.taskId);
      if (running) guardRefreshTaskIds.push(task.taskId);
      return { ...task, autoStart };
    } catch {
      skipped.push({ taskId: task.taskId, reason: 'invalid' });
      return task;
    }
  });
  return {
    registry: { ...registry, tasks },
    updatedIds,
    reenabledIds,
    skippedRunningIds,
    skippedIneligibleIds: skipped.filter((item) => item.reason !== 'running').map((item) => item.taskId),
    skipped,
    guardRefreshTaskIds,
  };
}

/**
 * Tasks the backend did not re-arm: it keeps their previous `armId` in the saved registry instead
 * of the proposed one (a refused live-attempt adoption, including a task that started running
 * after the preview). Pass the guard-refresh IDs for re-arm, or every updated ID for a parameter
 * edit. Returns them in request order.
 */
export function guardRefreshSkippedIds(previous: Registry, saved: Registry, guardRefreshTaskIds: readonly string[]): string[] {
  const before = new Map(previous.tasks.map((task) => [task.taskId, task.autoStart?.armId]));
  const after = new Map(saved.tasks.map((task) => [task.taskId, task.autoStart?.armId]));
  return guardRefreshTaskIds.filter((taskId) => {
    const priorArm = before.get(taskId);
    return priorArm !== undefined && after.has(taskId) && after.get(taskId) === priorArm;
  });
}

/** Same stored rule: identical arm and on/off switch, and the same effective wait/launch settings. */
function sameAutoStartRule(a: AutoStartConfig, b: AutoStartConfig): boolean {
  return a.armId === b.armId && a.enabled === b.enabled && effectiveAutoStartKey(a) === effectiveAutoStartKey(b);
}

/**
 * Tasks among `taskIds` whose requested auto-start change the backend did not apply: the request
 * changed the stored rule, yet the saved registry still holds the previous rule and arm (a
 * confirmed refusal of an implicit replacement, idle migration or live-attempt adoption keeps it).
 * Unlike `guardRefreshSkippedIds` it also covers requests that keep the arm, so pass every task the
 * save touched. Returns them in request order.
 */
export function autoStartChangeSkippedIds(
  previous: Registry,
  requested: Registry,
  saved: Registry,
  taskIds: readonly string[],
): string[] {
  const rule = (registry: Registry) => new Map(registry.tasks.map((task) => [task.taskId, task.autoStart]));
  const [before, asked, after] = [rule(previous), rule(requested), rule(saved)];
  return taskIds.filter((taskId) => {
    const prior = before.get(taskId);
    const wanted = asked.get(taskId);
    const kept = after.get(taskId);
    if (!prior || !wanted || !kept || sameAutoStartRule(wanted, prior)) return false;
    return sameAutoStartRule(kept, prior) && !sameAutoStartRule(kept, wanted);
  });
}

export interface BatchDisablePlan {
  registry: Registry;
  updatedIds: string[];
  skipped: BatchSkippedTask[];
}

/**
 * Disables auto-start (`enabled: false`) on every selected SSH task that currently has it enabled.
 * Local/WSL registrations use the same eligibility gate as re-arm and patch: they stay untouched.
 */
export function buildBatchDisableAutoStartRegistry(registry: Registry, taskIds: Iterable<string>): BatchDisablePlan {
  const ids = idSet(taskIds);
  const hosts = hostById(registry);
  const present = new Set(registry.tasks.map((task) => task.taskId));
  const updatedIds: string[] = [];
  const skipped: BatchSkippedTask[] = [...ids].filter((id) => !present.has(id)).map((taskId) => ({ taskId, reason: 'missing' as const }));
  const tasks = registry.tasks.map((task) => {
    if (!ids.has(task.taskId)) return task;
    const ineligible = rearmEligibility(task, hosts);
    if (ineligible) {
      skipped.push({ taskId: task.taskId, reason: ineligible });
      return task;
    }
    // `rearmEligibility` already rejected tasks without auto-start.
    const autoStart = task.autoStart!;
    if (!autoStart.enabled) {
      skipped.push({ taskId: task.taskId, reason: 'already_disabled' });
      return task;
    }
    updatedIds.push(task.taskId);
    return { ...task, autoStart: { ...autoStart, enabled: false } };
  });
  return { registry: { ...registry, tasks }, updatedIds, skipped };
}

/** Tri-state patch: every omitted field keeps each task's current value. */
export interface BatchAutoStartPatch {
  minFreeMemoryMiB?: number;
  minFreeDiskMiB?: number;
  idleSeconds?: number;
  maxDevices?: number;
  maxWorkersPerDevice?: number;
  retryOnExit?: boolean;
  maxRetries?: number;
  retryBackoffSeconds?: number;
}

export type BatchAutoStartField = keyof BatchAutoStartPatch;

export const BATCH_AUTOSTART_LIMITS: Record<Exclude<BatchAutoStartField, 'retryOnExit'>, { min: number; max: number }> = {
  minFreeMemoryMiB: { min: 1, max: 1_048_576 },
  minFreeDiskMiB: { min: 0, max: 1_073_741_824 },
  idleSeconds: { min: 1, max: 86_400 },
  maxDevices: { min: 1, max: 64 },
  maxWorkersPerDevice: { min: 1, max: 16 },
  maxRetries: { min: 0, max: 100 },
  // Same inclusive integer range as the shared validator, transport and agent (0..86400 s).
  retryBackoffSeconds: { min: 0, max: MAX_RETRY_BACKOFF_SECONDS },
};

/** The single-task editor's default idle cap: only this inherited value is lifted to 100%. */
export { DEFAULT_IDLE_UTILIZATION_PERCENT };

export type BatchAutoStartWarning = 'utilization_raised' | 'sharing_fields_skipped';

export interface BatchAutoStartPlan {
  registry: Registry;
  /** Tasks whose auto-start payload actually changed (these receive a fresh `armId`). */
  updatedIds: string[];
  /** Eligible tasks whose payload already matched the patch. */
  unchangedIds: string[];
  skippedIneligibleIds: string[];
  skipped: BatchSkippedTask[];
  /** Idle-cap tasks switched to a free-memory gate whose `maxUtilizationPercent` was raised to 100. */
  utilizationRaisedIds: string[];
  /** Tasks that received the non-sharing fields but had no `gpuSharing` for the sharing fields. */
  sharingSkippedIds: string[];
  /**
   * Updated tasks that are running now. They must be sent as `SaveRegistryOptions.guardRefreshTaskIds`
   * so the backend adopts the live attempt under the new policy instead of cancelling it and arming
   * a fresh, unattached wait; when adoption is unavailable it keeps the previous rule and `armId`.
   */
  guardRefreshTaskIds: string[];
  warnings: BatchAutoStartWarning[];
}

const SHARING_FIELDS: readonly BatchAutoStartField[] = ['maxDevices', 'maxWorkersPerDevice'];

export function patchHasChanges(patch: BatchAutoStartPatch): boolean {
  return Object.values(patch).some((value) => value !== undefined);
}

/**
 * Applies a tri-state auto-start patch to every eligible selected task.
 *
 * Invariants (Review Focus #4):
 * - Setting `minFreeMemoryMiB` on an idle-cap task (no previous `minFreeMemoryMiB`) whose
 *   `maxUtilizationPercent` is still the inherited default idle cap (<= 5%) raises it to 100 so the
 *   old idle-cap threshold cannot deadlock the new free-memory gate on shared GPUs. An explicitly
 *   raised cap (e.g. 60%) and existing free-memory rules keep their `maxUtilizationPercent`.
 * - Updated tasks that are running (per `snapshots`) are listed in `guardRefreshTaskIds`.
 * - Non-SSH hosts and tasks without auto-start are skipped; sharing-only patches skip tasks
 *   without `gpuSharing` instead of failing the whole batch.
 * - `enabled` is preserved. A task whose *effective* config (defaults normalized) is unchanged is
 *   left byte-for-byte untouched; only real changes are written and receive a fresh `armId`.
 * - Every modified task is validated with `validateAutoStartConfig`; failures are skipped as `invalid`.
 */
export function buildBatchPatchAutoStartRegistry(
  registry: Registry,
  taskIds: Iterable<string>,
  patch: BatchAutoStartPatch,
  snapshots: TaskSnapshotLookup = new Map(),
): BatchAutoStartPlan {
  const ids = idSet(taskIds);
  const hosts = hostById(registry);
  const present = new Set(registry.tasks.map((task) => task.taskId));
  const touchesSharing = SHARING_FIELDS.some((field) => patch[field] !== undefined);
  const touchesOther = (Object.keys(patch) as BatchAutoStartField[]).some(
    (field) => !SHARING_FIELDS.includes(field) && patch[field] !== undefined,
  );
  const updatedIds: string[] = [];
  const unchangedIds: string[] = [];
  const utilizationRaisedIds: string[] = [];
  const sharingSkippedIds: string[] = [];
  const guardRefreshTaskIds: string[] = [];
  const skipped: BatchSkippedTask[] = [...ids].filter((id) => !present.has(id)).map((taskId) => ({ taskId, reason: 'missing' as const }));

  const tasks = registry.tasks.map((task) => {
    if (!ids.has(task.taskId)) return task;
    const prior = task.autoStart;
    if (!prior) {
      skipped.push({ taskId: task.taskId, reason: 'no_autostart' });
      return task;
    }
    if (hosts.get(task.hostId)?.target.kind !== 'ssh') {
      skipped.push({ taskId: task.taskId, reason: 'not_ssh' });
      return task;
    }
    const hasSharing = prior.gpuSharing !== undefined;
    if (touchesSharing && !touchesOther && !hasSharing) {
      skipped.push({ taskId: task.taskId, reason: 'no_sharing' });
      return task;
    }
    const next: AutoStartConfig = { ...prior };
    let raisesUtilization = false;
    if (patch.minFreeMemoryMiB !== undefined) {
      next.minFreeMemoryMiB = patch.minFreeMemoryMiB;
      // Only the idle_cap -> free_memory transition lifts the utilization cap, and only from the
      // inherited default idle cap: an explicitly raised limit (e.g. 60%) is the user's choice.
      // The single-task editor applies the same rule (`freeMemoryTransitionCap`).
      if (!usesFreeMemoryThreshold(prior)) {
        const cap = freeMemoryTransitionCap(prior.maxUtilizationPercent);
        if (cap !== prior.maxUtilizationPercent) {
          next.maxUtilizationPercent = cap;
          raisesUtilization = true;
        }
      }
    }
    if (patch.minFreeDiskMiB !== undefined) next.minFreeDiskMiB = patch.minFreeDiskMiB;
    if (patch.idleSeconds !== undefined) next.idleSeconds = patch.idleSeconds;
    if (patch.retryOnExit !== undefined) next.retryOnExit = patch.retryOnExit;
    if (patch.maxRetries !== undefined) next.maxRetries = patch.maxRetries;
    if (patch.retryBackoffSeconds !== undefined) next.retryBackoffSeconds = patch.retryBackoffSeconds;
    if (touchesSharing) {
      if (hasSharing) {
        next.gpuSharing = {
          ...prior.gpuSharing!,
          ...(patch.maxDevices !== undefined ? { maxDevices: patch.maxDevices } : {}),
          ...(patch.maxWorkersPerDevice !== undefined ? { maxWorkersPerDevice: patch.maxWorkersPerDevice } : {}),
        };
      } else {
        sharingSkippedIds.push(task.taskId);
      }
    }
    if (effectiveAutoStartKey(next) === effectiveAutoStartKey(prior)) {
      const sharing = sharingSkippedIds.indexOf(task.taskId);
      if (sharing >= 0) sharingSkippedIds.splice(sharing, 1);
      unchangedIds.push(task.taskId);
      return task;
    }
    try {
      const autoStart = validateAutoStartConfig({ ...next, armId: newAutoStartArmId() }, task);
      updatedIds.push(task.taskId);
      if (raisesUtilization) utilizationRaisedIds.push(task.taskId);
      // A running task's live attempt must be adopted under the new policy, never cancelled and
      // replaced by an unattached wait that could relaunch it after a successful exit.
      if (
        snapshots.get(task.taskId)?.lifecycle === 'running' &&
        task.enabled &&
        hosts.get(task.hostId)?.enabled !== false &&
        autoStart.enabled &&
        autoStart.execution === 'server_tmux'
      ) {
        guardRefreshTaskIds.push(task.taskId);
      }
      return { ...task, autoStart };
    } catch {
      const sharing = sharingSkippedIds.indexOf(task.taskId);
      if (sharing >= 0) sharingSkippedIds.splice(sharing, 1);
      skipped.push({ taskId: task.taskId, reason: 'invalid' });
      return task;
    }
  });

  const warnings: BatchAutoStartWarning[] = [];
  if (utilizationRaisedIds.length > 0) warnings.push('utilization_raised');
  if (sharingSkippedIds.length > 0) warnings.push('sharing_fields_skipped');
  return {
    registry: { ...registry, tasks },
    updatedIds,
    unchangedIds,
    skippedIneligibleIds: skipped.map((item) => item.taskId),
    skipped,
    utilizationRaisedIds,
    sharingSkippedIds,
    guardRefreshTaskIds,
    warnings,
  };
}

export type CommonValue<T> = { kind: 'none' } | { kind: 'same'; value: T } | { kind: 'mixed' };

/** Summarizes the current value of an auto-start field across the eligible tasks. */
export function commonAutoStartValue<T>(
  tasks: readonly TaskRegistration[],
  read: (config: AutoStartConfig) => T | undefined,
): CommonValue<T> {
  let seen = false;
  let value: T | undefined;
  for (const task of tasks) {
    if (!task.autoStart) continue;
    const next = read(task.autoStart);
    if (!seen) {
      seen = true;
      value = next;
    } else if (next !== value) {
      return { kind: 'mixed' };
    }
  }
  if (!seen || value === undefined) return { kind: 'none' };
  return { kind: 'same', value };
}

export type LifecycleBucket = 'completed' | 'failed' | 'running' | 'waiting' | 'other';

/**
 * Non-running task whose server-hosted waiter is queued (waiting / countdown / starting). This is
 * the same predicate as the campaign `counts.waiting` summary and is independent of the lifecycle:
 * a failed worker that is waiting to retry is both failed and waiting.
 */
export function isAutoStartWaiting(task: Pick<TaskSnapshot, 'lifecycle' | 'autoStart'> | undefined): boolean {
  if (!task || task.lifecycle === 'running') return false;
  const phase = task.autoStart?.phase;
  return phase === 'waiting' || phase === 'countdown' || phase === 'starting';
}

/** Exclusive status bucket used by batch previews (deletion summaries) and quick-select presets. */
export function lifecycleBucket(task: Pick<TaskSnapshot, 'lifecycle' | 'autoStart'> | undefined): LifecycleBucket {
  if (!task) return 'other';
  const lifecycle: Lifecycle = task.lifecycle;
  if (lifecycle === 'running') return 'running';
  if (lifecycle === 'completed') return 'completed';
  if (lifecycle === 'failed') return 'failed';
  return isAutoStartWaiting(task) ? 'waiting' : 'other';
}

export function countLifecycleBuckets(
  taskIds: Iterable<string>,
  snapshots: TaskSnapshotLookup,
): Record<LifecycleBucket, number> {
  const counts: Record<LifecycleBucket, number> = { completed: 0, failed: 0, running: 0, waiting: 0, other: 0 };
  for (const id of taskIds) counts[lifecycleBucket(snapshots.get(id))] += 1;
  return counts;
}

/** Ordered list of distinct explicit/inherited group names, for group pickers and datalists. */
export function existingGroupNames(registry: Registry | null | undefined): string[] {
  const names = new Set<string>();
  for (const task of registry?.tasks ?? []) {
    if (task.group === null) continue;
    const explicit = task.group?.trim();
    if (explicit) names.add(explicit);
    else if (task.autoStart?.gpuSharing?.groupId) names.add(task.autoStart.gpuSharing.groupId);
  }
  return [...names].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}
