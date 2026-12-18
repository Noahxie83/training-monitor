import type { GroupAttentionItem, GroupMemberView, TaskGroupProjection } from '../../shared/groups';

const FAILURE_KEY_PREFIX = 'failed-incident:';

type IncidentMember = Pick<GroupMemberView, 'task' | 'host'>;

/**
 * Stable identity of a task's current failure: its run (or, without a run ID, the stable terminal
 * `statusObservedAt`). Fresh polls of the same failure keep the key; a new failed run changes it.
 */
export function failureIncidentKey(task: IncidentMember['task']): string {
  const runId = task.currentRun?.runId ?? task.progress.runId ?? null;
  return `${FAILURE_KEY_PREFIX}${JSON.stringify([task.taskId, runId, runId === null ? task.statusObservedAt : null])}`;
}

/** Task ID of a failure incident key, or `null` for any other dismissal key. */
export function failureIncidentTaskId(key: string): string | null {
  if (!key.startsWith(FAILURE_KEY_PREFIX)) return null;
  try {
    const value = JSON.parse(key.slice(FAILURE_KEY_PREFIX.length)) as unknown;
    return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : null;
  } catch {
    return null;
  }
}

/**
 * Dismissal key for an attention item, keyed to the incident rather than to the poll:
 * - alerts use their `alertId` (also dismissed in the backend);
 * - failures use the failed run (`failureIncidentKey`);
 * - disconnects use the host's last successful contact (one key per outage);
 * - auto-start errors use the error code and the arm (a re-arm starts a new incident).
 * Without the member (e.g. it left the group) the observation time is the fallback.
 */
export function attentionDismissKey(item: GroupAttentionItem, member?: IncidentMember): string {
  if (item.kind === 'alert') return item.id;
  if (item.kind === 'failed' && member) return failureIncidentKey(member.task);
  if (item.kind === 'disconnected' && member?.host) return `${item.id}@outage:${member.host.lastSuccessAt ?? ''}`;
  if (item.kind === 'autostart_error' && member?.task.autoStart) return `${item.id}@arm:${member.task.autoStart.armId}`;
  return `${item.id}@${item.observedAt ?? ''}`;
}

/** Attention-key resolver for one group's members. */
export function groupAttentionKey(group: Pick<TaskGroupProjection, 'members'>): (item: GroupAttentionItem) => string {
  const members = new Map(group.members.map((member) => [member.task.taskId, member]));
  return (item) => attentionDismissKey(item, members.get(item.taskId));
}

export function visibleAttentionItems(
  items: readonly GroupAttentionItem[],
  dismissed: ReadonlySet<string> | undefined,
  keyOf: (item: GroupAttentionItem) => string = (item) => attentionDismissKey(item),
): GroupAttentionItem[] {
  if (!dismissed || dismissed.size === 0) return [...items];
  return items.filter((item) => !dismissed.has(keyOf(item)));
}

/** Applies session dismissals so the sidebar, cockpit, and popup agree on attention counts. */
export function applyAttentionDismissals(
  groups: readonly TaskGroupProjection[],
  dismissed: ReadonlySet<string> | undefined,
): TaskGroupProjection[] {
  if (!dismissed || dismissed.size === 0) return [...groups];
  return groups.map((group) => {
    const attentionItems = visibleAttentionItems(group.attentionItems, dismissed, groupAttentionKey(group));
    return attentionItems.length === group.attentionItems.length ? group : { ...group, attentionItems };
  });
}

/** Lifecycles that end a failure incident; observation gaps (unknown, unconfirmed…) do not. */
const RECOVERED_LIFECYCLES = new Set(['running', 'completed', 'queued', 'ready_not_training']);

/**
 * Failure dismissals whose task recovered (it is running, queued or completed again), so a later
 * failure always resurfaces. Tasks missing from the snapshot or merely unobserved keep theirs.
 */
export function recoveredFailureDismissals(
  dismissed: ReadonlySet<string>,
  tasks: readonly { taskId: string; lifecycle: string }[],
): string[] {
  const lifecycles = new Map(tasks.map((task) => [task.taskId, task.lifecycle]));
  return [...dismissed].filter((key) => {
    const taskId = failureIncidentTaskId(key);
    return taskId !== null && RECOVERED_LIFECYCLES.has(lifecycles.get(taskId) ?? '');
  });
}

/** Returns a null-prototype copy of the progress-mode map with one entry changed. */
export function withProgressMode<T extends string>(
  modes: Record<string, T> | undefined,
  groupId: string,
  mode: T,
): Record<string, T> {
  const next: Record<string, T> = Object.create(null);
  for (const [key, value] of Object.entries(modes ?? {})) next[key] = value;
  next[groupId] = mode;
  return next;
}

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

export interface QuickSelectContext {
  /** Candidate tasks (fleet-wide in the main window, group members in the pop-out window). */
  tasks: readonly { taskId: string; hostId: string; lifecycle: string }[];
  groups: readonly TaskGroupProjection[];
  groupId?: string | null;
  hostId?: string | null;
}

/** Resolves a quick-select preset into the exact task IDs to select (replacing the selection). */
export function quickSelectTaskIds(
  preset: 'completed' | 'failed' | 'group' | 'host' | 'clear',
  context: QuickSelectContext,
): string[] {
  const candidates = new Set(context.tasks.map((task) => task.taskId));
  switch (preset) {
    case 'completed':
      return context.tasks.filter((task) => task.lifecycle === 'completed').map((task) => task.taskId);
    case 'failed':
      return context.tasks.filter((task) => task.lifecycle === 'failed').map((task) => task.taskId);
    case 'group': {
      const group = context.groups.find((item) => item.groupId === context.groupId);
      return group ? group.members.map((member) => member.task.taskId).filter((id) => candidates.has(id)) : [];
    }
    case 'host':
      return context.hostId ? context.tasks.filter((task) => task.hostId === context.hostId).map((task) => task.taskId) : [];
    default:
      return [];
  }
}
