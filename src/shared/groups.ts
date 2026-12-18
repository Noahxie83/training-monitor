import type { MonitorSnapshot } from './api';
import type { AlertEvent, GpuDeviceDetail, GroupProgressMode, HostSnapshot, Progress, ProgressUnit, Registry, TaskRegistration, TaskSnapshot } from './contracts';

export type { GroupProgressMode } from './contracts';

export interface ResolvedTaskGroup {
  groupKey: string | null;
  source: 'explicit' | 'gpu_sharing' | 'ungrouped';
}

export interface GroupProgressBucket {
  bucketKey: string;
  hostId: string;
  label: string;
  completedCount: number | null;
  targetCount: number | null;
  fraction: number | null;
  unit: ProgressUnit | null;
  progressScope: TaskProgressScope | null;
  taskIds: string[];
}

export interface GroupProgressSummary {
  mode: GroupProgressMode;
  completedCount: number | null;
  targetCount: number | null;
  fraction: number | null;
  unit: ProgressUnit | null;
  progressScope: TaskProgressScope | 'tasks' | null;
  compatible: boolean;
  buckets: GroupProgressBucket[];
  iterationsPerSecond: number | null;
  etaSeconds: number | null;
}

export type TaskProgressScope = 'global' | 'session' | 'current';

export interface TaskDisplayProgress {
  current: number | null;
  total: number | null;
  unit: ProgressUnit;
  ratio: number | null;
  scope: TaskProgressScope;
  rawCurrent: number | null;
}

export interface GroupGpuCardAttribution {
  hostId: string;
  deviceId: string;
  name: string | null;
  utilPct: number | null;
  tempC: number | null;
  powerDrawW: number | null;
  powerLimitW: number | null;
  totalBytes: number | null;
  cardUsedBytes: number | null;
  groupUsedBytes: number;
  otherUsedBytes: number;
  freeBytes: number | null;
  estimatedByCard: boolean;
  isGroupActive: boolean;
  workers: { taskId: string; label: string; pid: number | null; memoryBytes: number | null; status: 'running' | 'countdown' }[];
}

export interface GroupHostGpuSection {
  hostId: string;
  hostLabel: string;
  connection: HostSnapshot['connection'];
  errorCode: string | null;
  cards: GroupGpuCardAttribution[];
  activeCardCount: number;
  totalCardCount: number;
}

export interface GroupAttentionItem {
  id: string;
  taskId: string;
  taskLabel: string;
  hostId: string;
  severity: 'critical' | 'warning';
  kind: 'failed' | 'disconnected' | 'autostart_error' | 'alert';
  summary: string;
  observedAt: string | null;
  canRearm: boolean;
}

export interface GroupMemberView {
  task: TaskSnapshot;
  registration: TaskRegistration;
  host: HostSnapshot | null;
  assignedDeviceIds: string[];
  processVramBytes: number | null;
}

interface WaitingMember {
  taskId: string;
  label: string;
  hostId: string;
  phase: 'waiting' | 'countdown' | 'starting';
  errorCode: string | null;
  message: string | null;
  selectedDeviceId: string | null;
  retryCount?: number;
  maxRetries?: number;
}

export interface TaskGroupProjection {
  groupId: string;
  label: string;
  hostIds: string[];
  isCrossHost: boolean;
  members: GroupMemberView[];
  counts: { total: number; running: number; waiting: number; completed: number; failed: number; stopped: number; disconnected: number };
  gpuSummary: {
    activeGpuCount: number;
    totalHostsWithGpus: number;
    groupVramUsedBytes: number;
    involvedCardsTotalBytes: number | null;
    capacityComplete: boolean;
    memoryUsageFraction: number | null;
  };
  progress: GroupProgressSummary;
  gpuHosts: GroupHostGpuSection[];
  waitingMembers: WaitingMember[];
  attentionItems: GroupAttentionItem[];
  isAllCompleted: boolean;
}

const MEBIBYTE = 1024 ** 2;
const ATTENTION_AGE_MS = 30 * 60_000;
const ATTENTION_ALERTS = new Set(['cuda_oom', 'loss_nan_inf', 'training_stalled']);
const AUTOSTART_ERRORS = new Set(['DISK_SPACE_LOW', 'STATE_DISK_SPACE_LOW', 'MAX_RETRIES_EXCEEDED', 'LAUNCH_OUTCOME_AMBIGUOUS']);

function natural(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);
}

function indexGroups<T>(items: readonly T[], keyFor: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFor(item);
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

export function resolveTaskGroup(reg: Pick<TaskRegistration, 'group' | 'autoStart'>): ResolvedTaskGroup {
  if (reg.group !== null) {
    const explicit = reg.group?.trim();
    if (explicit) return { groupKey: explicit, source: 'explicit' };
    const inherited = reg.autoStart?.gpuSharing?.groupId;
    if (inherited) return { groupKey: inherited, source: 'gpu_sharing' };
  }
  return { groupKey: null, source: 'ungrouped' };
}

function finiteNonnegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function sumKnown(values: readonly (number | null)[]): number | null {
  let sum: number | null = null;
  for (const value of values) {
    if (value !== null) sum = (sum ?? 0) + value;
  }
  return finiteNonnegative(sum);
}

function fraction(completed: number | null, target: number | null): number | null {
  return completed !== null && target !== null && target > 0 ? Math.min(1, completed / target) : null;
}

function normalizedUnit(unit: ProgressUnit | undefined, reportedUnit?: ProgressUnit): ProgressUnit {
  const value = unit === 'unknown' || unit === 'completed_iterations' ? reportedUnit ?? unit : unit;
  if (value === 'completed_iterations' || (value === 'unknown' && unit === 'completed_iterations')) return 'step';
  return value ?? 'unknown';
}

export function resolveTaskDisplayProgress(progress: Progress): TaskDisplayProgress | null {
  const tracks = [
    { scope: 'global', current: progress.global.completedCount, total: progress.global.targetCount, unit: progress.global.unit },
    { scope: 'session', current: progress.session.completedCount, total: progress.session.targetCount, unit: progress.session.unit },
    { scope: 'current', current: progress.current, total: progress.total, unit: progress.unit },
  ] as const;
  const samples = tracks.map(track => {
    const rawCurrent = finiteNonnegative(track.current);
    const total = finiteNonnegative(track.total) || null;
    const current = rawCurrent !== null && total !== null ? Math.min(rawCurrent, total) : rawCurrent;
    return { current, total, rawCurrent, ratio: fraction(current, total), scope: track.scope,
      unit: normalizedUnit(track.unit, progress.unit) };
  });
  return samples.find(sample => sample.ratio !== null) ?? samples.find(sample => sample.current !== null) ??
    samples.find(sample => sample.total !== null) ?? null;
}

type MemberProgress = {
  task: TaskSnapshot;
  individualKey: string;
  lockKey: string | null;
  sharingKey: string | null;
  directoryKey: string | null;
  completedCount: number | null;
  targetCount: number | null;
  unit: ProgressUnit | null;
  progressScope: TaskProgressScope | null;
  rate: number | null;
};

function memberProgress({ task, registration }: GroupMemberView): MemberProgress {
  const { progressFreshness, freshness, iterationsPerSecond } = task.progress;
  const display = resolveTaskDisplayProgress(task.progress);
  const targetCount = display?.total ?? null;
  const unit = display?.unit ?? null;
  const progressScope = display?.scope ?? null;
  const lock = registration.sources.find(source => source.kind === 'queue_lock');
  const sharing = registration.autoStart?.gpuSharing?.groupId;
  const directory = registration.allowedDirectories.reduce<string | null>((longest, path) =>
    !longest || path.length > longest.length || (path.length === longest.length && path < longest) ? path : longest, null);
  // Escape host separators so a host ID cannot collide with another host's bucket.
  const host = task.hostId.replace(/%/g, '%25').replace(/:/g, '%3A');
  return {
    task, targetCount, unit, progressScope,
    completedCount: display?.current ?? null,
    rate: task.lifecycle === 'running' && (progressFreshness ?? freshness) === 'fresh' &&
        (task.progress.unit === undefined || task.progress.unit === 'unknown' || normalizedUnit(task.progress.unit) === unit)
      ? finiteNonnegative(iterationsPerSecond) || null : null,
    individualKey: `${host}::task::${task.taskId}`,
    lockKey: lock ? `${host}::lock::${JSON.stringify([lock.path, unit, progressScope])}` : null,
    sharingKey: sharing && targetCount !== null ? `${host}::share::${JSON.stringify([sharing, targetCount, unit, progressScope])}` : null,
    directoryKey: directory && targetCount !== null ? `${host}::dir::${JSON.stringify([directory, targetCount, unit, progressScope])}` : null,
  };
}

export function aggregateGroupProgress(
  members: readonly GroupMemberView[],
  mode: GroupProgressMode = 'auto',
  hostLabels: ReadonlyMap<string, string> = new Map(),
): GroupProgressSummary {
  if (mode === 'tasks') {
    const completedCount = members.filter(({ task }) => task.lifecycle === 'completed').length;
    return { mode, completedCount, targetCount: members.length, fraction: fraction(completedCount, members.length),
      unit: null, progressScope: 'tasks', compatible: true, buckets: [], iterationsPerSecond: null, etaSeconds: null };
  }

  const samples = members.map(memberProgress);
  let grouped: Map<string, MemberProgress[]>;
  if (mode === 'auto') {
    const unlocked = samples.filter(sample => !sample.lockKey);
    const sharing = indexGroups(unlocked.filter(sample => sample.sharingKey), sample => sample.sharingKey!);
    const sharesQueue = (sample: MemberProgress) => !!sample.sharingKey && (sharing.get(sample.sharingKey)?.length ?? 0) > 1;
    const directories = indexGroups(unlocked.filter(sample => !sharesQueue(sample) && sample.directoryKey), sample => sample.directoryKey!);
    grouped = indexGroups(samples, sample => {
      if (sample.lockKey) return sample.lockKey;
      if (sharesQueue(sample)) return sample.sharingKey!;
      if (sample.directoryKey && (directories.get(sample.directoryKey)?.length ?? 0) > 1) return sample.directoryKey;
      return sample.individualKey;
    });
  } else {
    grouped = indexGroups(samples, sample => sample.individualKey);
  }

  const queues = [...grouped].map(([bucketKey, queue]) => {
    const first = queue[0]!;
    const hostId = first.task.hostId;
    const completedCount = queue.reduce<number | null>((max, sample) =>
      sample.completedCount === null ? max : Math.max(max ?? 0, sample.completedCount), null);
    const targetCount = queue.reduce<number | null>((max, sample) =>
      sample.targetCount === null ? max : Math.max(max ?? 0, sample.targetCount), null);
    // A shared queue's samples already measure the same throughput. Use one recent valid rate.
    const latestRated = queue.filter(sample => sample.rate !== null).sort((a, b) =>
      Date.parse(b.task.progress.observedAt ?? '') - Date.parse(a.task.progress.observedAt ?? '') ||
      (b.completedCount ?? -1) - (a.completedCount ?? -1))[0];
    const bucket: GroupProgressBucket = { bucketKey, hostId, label: hostLabels.get(hostId) ?? hostId,
      completedCount: completedCount !== null && targetCount !== null ? Math.min(completedCount, targetCount) : completedCount,
      targetCount, fraction: fraction(completedCount, targetCount), unit: first.unit, progressScope: first.progressScope,
      taskIds: queue.map(sample => sample.task.taskId) };
    return { bucket, rate: latestRated?.rate ?? null };
  });
  const measured = queues.filter(({ bucket }) => bucket.targetCount !== null);
  const firstMeasured = measured[0]?.bucket;
  const compatible = firstMeasured === undefined || measured.every(({ bucket }) =>
    bucket.unit === firstMeasured.unit && bucket.progressScope === firstMeasured.progressScope);
  if (!compatible) {
    return { mode, completedCount: null, targetCount: null, fraction: null, unit: null, progressScope: null, compatible,
      buckets: queues.map(({ bucket }) => bucket), iterationsPerSecond: null, etaSeconds: null };
  }
  const winner = mode === 'max' ? measured.sort((a, b) =>
    (b.bucket.completedCount ?? -1) - (a.bucket.completedCount ?? -1) || (b.bucket.fraction ?? -1) - (a.bucket.fraction ?? -1))[0] : undefined;
  const counted = mode === 'max' ? (winner ? [winner] : []) : measured;
  const completedCount = sumKnown(counted.map(({ bucket }) => bucket.completedCount));
  const targetCount = sumKnown(counted.map(({ bucket }) => bucket.targetCount));
  const iterationsPerSecond = sumKnown(counted.map(({ rate }) => rate));
  const etaSeconds = completedCount !== null && targetCount !== null && iterationsPerSecond
    ? finiteNonnegative(Math.max(0, targetCount - completedCount) / iterationsPerSecond) : null;
  return { mode, completedCount, targetCount, fraction: fraction(completedCount, targetCount),
    unit: firstMeasured?.unit ?? null, progressScope: firstMeasured?.progressScope ?? null, compatible,
    buckets: (mode === 'max' ? counted : queues).map(({ bucket }) => bucket), iterationsPerSecond, etaSeconds };
}

function waitingPhase(task: TaskSnapshot): WaitingMember['phase'] | null {
  const phase = task.autoStart?.phase;
  return task.lifecycle !== 'running' && (phase === 'waiting' || phase === 'countdown' || phase === 'starting') ? phase : null;
}

function mebibytesToBytes(value: unknown): number | null {
  const count = finiteNonnegative(value);
  return count === null ? null : finiteNonnegative(Math.round(count * MEBIBYTE));
}

function projectGpuCard(hostId: string, device: GpuDeviceDetail, members: readonly GroupMemberView[]): GroupGpuCardAttribution {
  const pidBytes = new Map<number, number | null>();
  for (const process of device.activeProcesses ?? []) {
    const bytes = mebibytesToBytes(process.memoryMiB);
    if (bytes !== null) pidBytes.set(process.pid, Math.max(bytes, pidBytes.get(process.pid) ?? 0));
    else if (!pidBytes.has(process.pid)) pidBytes.set(process.pid, null);
  }
  const groupPids = new Map<number, number | null>();
  const workers: GroupGpuCardAttribution['workers'] = [];
  for (const { task, registration } of members) {
    const processes = new Map([task.processes.main, task.processes.queue, ...task.processes.workers]
      .filter(process => process !== null && process.pid > 0).map(process => [process!.pid, process!]));
    const onCard = new Map<number, number | null>();
    for (const pid of processes.keys()) {
      if (pidBytes.has(pid)) onCard.set(pid, pidBytes.get(pid) ?? null);
    }
    for (const metric of task.resources) {
      if (metric.scope !== 'process' || metric.name !== 'gpu_memory_used' || metric.deviceId !== device.deviceId || metric.freshness !== 'fresh') continue;
      const process = processes.get(metric.processKey.pid)?.key;
      if (process?.hostBootId !== metric.processKey.hostBootId || process.startTicks !== metric.processKey.startTicks) continue;
      if (onCard.get(process.pid) == null) onCard.set(process.pid, finiteNonnegative(metric.value));
    }
    const autoStart = task.autoStart;
    const selected = autoStart?.selectedDeviceId === device.deviceId || autoStart?.selectedDeviceIds?.includes(device.deviceId);
    if (onCard.size === 0 && pidBytes.size === 0 && selected && task.lifecycle === 'running' && task.processes.main) {
      onCard.set(task.processes.main.pid, null);
    }
    for (const [pid, memoryBytes] of onCard) {
      if (groupPids.get(pid) == null) groupPids.set(pid, memoryBytes);
      workers.push({ taskId: task.taskId, label: registration.label, pid, memoryBytes, status: 'running' });
    }
    if (onCard.size === 0 && selected && (waitingPhase(task) === 'countdown' || waitingPhase(task) === 'starting')) {
      workers.push({ taskId: task.taskId, label: registration.label, pid: null, memoryBytes: null, status: 'countdown' });
    }
  }

  const totalBytes = mebibytesToBytes(device.memoryTotalMiB);
  const reportedFree = mebibytesToBytes(device.memoryFreeMiB);
  const reportedUsed = mebibytesToBytes(device.memoryUsedMiB);
  const knownGroupBytes = sumKnown([...groupPids.values()]) ?? 0;
  const knownUsedBytes = sumKnown([...pidBytes.values()]) ?? 0;
  const measuredUsed = reportedUsed ?? (totalBytes !== null && reportedFree !== null
    ? Math.max(0, totalBytes - reportedFree) : null);
  const usedBytes = Math.min(totalBytes ?? Infinity, measuredUsed ?? Math.max(knownUsedBytes, knownGroupBytes));
  const estimatedByCard = [...groupPids.values()].some(bytes => bytes === null);
  const groupUsedBytes = estimatedByCard ? usedBytes : Math.min(usedBytes, knownGroupBytes);
  return {
    hostId, deviceId: device.deviceId, name: device.name ?? null,
    utilPct: finiteNonnegative(device.utilizationPct), tempC: finiteNonnegative(device.temperatureC),
    powerDrawW: finiteNonnegative(device.powerDrawW), powerLimitW: finiteNonnegative(device.powerLimitW),
    totalBytes, cardUsedBytes: measuredUsed === null ? null : usedBytes, groupUsedBytes,
    otherUsedBytes: usedBytes - groupUsedBytes,
    freeBytes: totalBytes !== null && measuredUsed !== null ? totalBytes - usedBytes : reportedFree,
    estimatedByCard, isGroupActive: workers.length > 0, workers,
  };
}

export function projectGroupGpuHosts(members: readonly GroupMemberView[], hostLabels: ReadonlyMap<string, string> = new Map()): GroupHostGpuSection[] {
  return [...indexGroups(members, member => member.task.hostId)].sort(([a], [b]) => natural(a, b)).map(([hostId, onHost]) => {
    const host = onHost[0]!.host;
    const cards = [...(host?.gpu?.devices ?? [])]
      .sort((a, b) => a.index - b.index || natural(a.deviceId, b.deviceId))
      .map(device => projectGpuCard(hostId, device, onHost));
    return {
      hostId, hostLabel: hostLabels.get(hostId) ?? hostId, connection: host?.connection ?? 'unobserved',
      errorCode: host?.gpu?.errorCode ?? host?.errorCode ?? null, cards,
      activeCardCount: cards.filter(card => card.isGroupActive).length, totalCardCount: cards.length,
    };
  });
}

function attentionFor(member: GroupMemberView, alerts: readonly AlertEvent[]): GroupAttentionItem[] {
  const { task, registration, host } = member;
  const base = { taskId: task.taskId, taskLabel: registration.label, hostId: task.hostId,
    canRearm: task.lifecycle === 'failed' && registration.autoStart !== undefined && host?.kind === 'ssh' };
  const items: GroupAttentionItem[] = [];
  if (task.lifecycle === 'failed') {
    items.push({ ...base, id: `failed:${task.taskId}`, kind: 'failed', severity: 'critical',
      summary: task.terminalSummary || task.reason, observedAt: task.statusObservedAt });
  }
  if (host?.connection === 'disconnected') {
    items.push({ ...base, id: `disconnected:${task.taskId}`, kind: 'disconnected', severity: 'warning',
      summary: host.errorCode || task.reason, observedAt: host.observedAt });
  }
  const autoStart = task.autoStart;
  if (autoStart?.errorCode && AUTOSTART_ERRORS.has(autoStart.errorCode)) {
    items.push({ ...base, id: `autostart:${task.taskId}:${autoStart.errorCode}`, kind: 'autostart_error', severity: 'warning',
      summary: autoStart.message || autoStart.errorCode, observedAt: autoStart.lastCheckedAt });
  }
  const runId = task.currentRun?.runId ?? task.progress.runId;
  for (const alert of alerts) {
    if (!runId || alert.hostId !== task.hostId || alert.details?.runId !== runId) continue;
    const previousCount = finiteNonnegative(alert.details.completedCount);
    const previousStep = finiteNonnegative(alert.details.lastStepIndex);
    const count = task.progress.global.completedCount;
    const step = task.progress.lastStepIndex;
    if ((previousCount !== null && count !== null && count > previousCount) ||
        (previousStep !== null && step !== null && step > previousStep)) continue;
    items.push({ ...base, id: alert.alertId, kind: 'alert', severity: alert.severity === 'critical' ? 'critical' : 'warning',
      summary: alert.message, observedAt: alert.observedAt });
  }
  return items;
}

export function projectTaskGroups(input: {
  snapshot: MonitorSnapshot;
  registry: Registry;
  progressModes?: Record<string, GroupProgressMode>;
  recentAlerts?: AlertEvent[];
  dismissedAlertIds?: ReadonlySet<string>;
  nowMs?: number;
}): { groups: TaskGroupProjection[]; ungroupedTaskIds: string[] } {
  const { snapshot, registry, progressModes, recentAlerts = [], dismissedAlertIds, nowMs = Date.now() } = input;
  const tasks = new Map(snapshot.tasks.map(task => [task.taskId, task]));
  const hosts = new Map(snapshot.hosts.map(host => [host.hostId, host]));
  const hostLabels = new Map(registry.hosts.map(host => [host.hostId, host.label]));
  const membersByGroup = new Map<string, GroupMemberView[]>();
  const ungroupedTaskIds: string[] = [];
  for (const registration of registry.tasks) {
    const task = tasks.get(registration.taskId);
    if (!task || task.hostId !== registration.hostId) continue;
    const { groupKey } = resolveTaskGroup(registration);
    if (groupKey === null) {
      ungroupedTaskIds.push(task.taskId);
      continue;
    }
    const members = membersByGroup.get(groupKey) ?? [];
    members.push({ task, registration, host: hosts.get(task.hostId) ?? null, assignedDeviceIds: [], processVramBytes: null });
    membersByGroup.set(groupKey, members);
  }
  const alertsByTask = indexGroups(recentAlerts.filter(alert => {
    const age = nowMs - Date.parse(alert.observedAt);
    return alert.taskId !== null && age >= 0 && age <= ATTENTION_AGE_MS && ATTENTION_ALERTS.has(alert.kind) &&
      !dismissedAlertIds?.has(alert.alertId);
  }), alert => alert.taskId!);

  const groups = [...membersByGroup].map(([groupId, members]): TaskGroupProjection => {
    members.sort((a, b) => natural(a.task.hostId, b.task.hostId) || natural(a.registration.label, b.registration.label) || natural(a.task.taskId, b.task.taskId));
    const gpuHosts = projectGroupGpuHosts(members, hostLabels);
    const hostIds = gpuHosts.map(host => host.hostId);
    const activeCards = gpuHosts.flatMap(host => host.cards.filter(card => card.isGroupActive));
    const memberById = new Map(members.map(member => [member.task.taskId, member]));
    const perTaskMemory = new Map<string, (number | null)[]>();
    for (const card of activeCards) {
      for (const [taskId, workers] of indexGroups(card.workers, worker => worker.taskId)) {
        memberById.get(taskId)!.assignedDeviceIds.push(card.deviceId);
        for (const worker of workers) {
          if (worker.status !== 'running') continue;
          const amounts = perTaskMemory.get(taskId) ?? [];
          amounts.push(worker.memoryBytes);
          perTaskMemory.set(taskId, amounts);
        }
      }
    }
    for (const member of members) {
      const amounts = perTaskMemory.get(member.task.taskId);
      if (amounts && !amounts.includes(null)) member.processVramBytes = sumKnown(amounts);
    }

    const waiting = members.filter(({ task }) => waitingPhase(task) !== null);
    const counts = {
      total: members.length,
      running: members.filter(({ task }) => task.lifecycle === 'running').length,
      waiting: waiting.length,
      completed: members.filter(({ task }) => task.lifecycle === 'completed').length,
      failed: members.filter(({ task }) => task.lifecycle === 'failed').length,
      stopped: members.filter(({ task }) => task.lifecycle === 'stopped_unconfirmed').length,
      disconnected: members.filter(({ host }) => host?.connection === 'disconnected').length,
    };
    const waitingMembers = waiting.filter(({ task }) => !perTaskMemory.has(task.taskId)).map(({ task, registration }) => {
      const status = task.autoStart!;
      return { taskId: task.taskId, label: registration.label, hostId: task.hostId, phase: waitingPhase(task)!,
        errorCode: status.errorCode, message: status.message, selectedDeviceId: status.selectedDeviceId ?? null,
        retryCount: status.retryCount, maxRetries: status.maxRetries };
    });
    const attentionItems = members.flatMap(member => attentionFor(member, alertsByTask.get(member.task.taskId) ?? []))
      .sort((a, b) => Number(b.severity === 'critical') - Number(a.severity === 'critical') ||
        (b.observedAt ?? '').localeCompare(a.observedAt ?? '') || natural(a.id, b.id));
    const mode = progressModes && Object.hasOwn(progressModes, groupId) ? progressModes[groupId] : undefined;
    const capacityComplete = activeCards.every(card => card.totalBytes !== null && card.cardUsedBytes !== null);
    const groupVramUsedBytes = sumKnown(activeCards.map(card => card.groupUsedBytes)) ?? 0;
    const involvedCardsTotalBytes = capacityComplete ? sumKnown(activeCards.map(card => card.totalBytes)) ?? 0 : null;
    return {
      groupId, label: groupId, hostIds, isCrossHost: hostIds.length > 1, members, counts, gpuHosts, waitingMembers, attentionItems,
      isAllCompleted: counts.completed === counts.total,
      gpuSummary: {
        activeGpuCount: activeCards.length, totalHostsWithGpus: gpuHosts.filter(host => host.activeCardCount > 0).length,
        groupVramUsedBytes, involvedCardsTotalBytes, capacityComplete,
        memoryUsageFraction: fraction(groupVramUsedBytes, involvedCardsTotalBytes),
      },
      progress: aggregateGroupProgress(members, mode, hostLabels),
    };
  });
  groups.sort((a, b) => Number(b.counts.running > 0) - Number(a.counts.running > 0) ||
    Number(b.attentionItems.length > 0) - Number(a.attentionItems.length > 0) || natural(a.label, b.label));
  return { groups, ungroupedTaskIds };
}
