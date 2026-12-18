import type { GroupAttentionItem, TaskGroupProjection } from '../../shared/groups';

/**
 * Dismissal key for an attention item. Alert items use their `alertId` (filtered upstream by
 * `projectTaskGroups`); state-derived items (failed / disconnected / auto-start errors) include
 * their observation time so a *new* failure resurfaces after an earlier one was dismissed.
 */
export function attentionDismissKey(item: GroupAttentionItem): string {
  return item.kind === 'alert' ? item.id : `${item.id}@${item.observedAt ?? ''}`;
}

export function visibleAttentionItems(
  items: readonly GroupAttentionItem[],
  dismissed: ReadonlySet<string> | undefined,
): GroupAttentionItem[] {
  if (!dismissed || dismissed.size === 0) return [...items];
  return items.filter((item) => !dismissed.has(attentionDismissKey(item)));
}

/** Applies session dismissals so the sidebar, cockpit, and popup agree on attention counts. */
export function applyAttentionDismissals(
  groups: readonly TaskGroupProjection[],
  dismissed: ReadonlySet<string> | undefined,
): TaskGroupProjection[] {
  if (!dismissed || dismissed.size === 0) return [...groups];
  return groups.map((group) => {
    const attentionItems = visibleAttentionItems(group.attentionItems, dismissed);
    return attentionItems.length === group.attentionItems.length ? group : { ...group, attentionItems };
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
