import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MonitorSnapshot } from '../../shared/api';
import type {
  AlertEvent,
  GroupProgressMode,
  Preferences,
  Registry,
  SaveRegistryOptions,
  SidebarViewMode,
} from '../../shared/contracts';
import { projectTaskGroups, type TaskGroupProjection } from '../../shared/groups';
import type { BatchRequest } from '../components/BatchActionBar';
import type { QuickSelectPreset } from '../components/TaskFleetTree';
import { buildBatchGroupRegistry, buildBatchRearmRegistry, snapshotLookup } from '../utils/batch-registry';
import { applyAttentionDismissals, quickSelectTaskIds, withProgressMode } from '../utils/campaign';
import { useRegistryMutation, type RegistryMutationController } from './useRegistryMutation';
import { useTaskSelection, type TaskSelectionController } from './useTaskSelection';

const ATTENTION_TICK_MS = 60_000;

export interface CampaignWorkspaceInput {
  snapshot: MonitorSnapshot | null;
  registry: Registry | null;
  preferences: Preferences;
  updatePreferences: (next: Preferences) => Promise<void>;
  updateRegistry: (registry: Registry, options?: SaveRegistryOptions) => Promise<Registry>;
  recentAlerts: AlertEvent[];
  dismissedAlertIds: ReadonlySet<string>;
  dismissAlerts: (ids: readonly string[]) => void;
  /**
   * When defined, only members of this group are selectable (the pop-out window manages just the
   * group it shows; `null` there means no group is shown, so nothing is selectable).
   */
  scopeGroupId?: string | null;
}

export interface CampaignWorkspace {
  groups: TaskGroupProjection[];
  ungroupedTaskIds: string[];
  selection: TaskSelectionController;
  mutation: RegistryMutationController;
  batchRequest: BatchRequest | null;
  openBatch: (request: BatchRequest) => void;
  closeBatch: () => void;
  quickSelect: (preset: QuickSelectPreset, scope?: { groupId?: string | null; hostId?: string | null }) => void;
  progressModeFor: (groupId: string) => GroupProgressMode;
  changeProgressMode: (groupId: string, mode: GroupProgressMode) => void;
  changeSidebarViewMode: (mode: SidebarViewMode) => void;
  renameGroup: (group: TaskGroupProjection, nextLabel: string, onRenamed?: (label: string) => void) => void;
  ungroupTasks: (taskIds: string[], onDone?: () => void) => void;
  rearmTasks: (taskIds: string[]) => void;
  dismissAttention: (keys: string[]) => void;
}

/**
 * Shared campaign/batch state used identically by the main window and the pop-out group window:
 * group projection, multi-selection, batch requests, and atomic registry mutations.
 */
export function useCampaignWorkspace(input: CampaignWorkspaceInput): CampaignWorkspace {
  const {
    snapshot,
    registry,
    preferences,
    updatePreferences,
    updateRegistry,
    recentAlerts,
    dismissedAlertIds,
    dismissAlerts,
    scopeGroupId,
  } = input;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), ATTENTION_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const projection = useMemo(() => {
    if (!snapshot || !registry) return { groups: [] as TaskGroupProjection[], ungroupedTaskIds: [] as string[] };
    return projectTaskGroups({
      snapshot,
      registry,
      progressModes: preferences.groupProgressModes,
      recentAlerts,
      dismissedAlertIds,
      nowMs: Date.now(),
    });
    // `tick` re-evaluates alert ageing (30-minute attention window) without new snapshots.
  }, [snapshot, registry, preferences.groupProgressModes, recentAlerts, dismissedAlertIds, tick]);

  const groups = useMemo(
    () => applyAttentionDismissals(projection.groups, dismissedAlertIds),
    [projection.groups, dismissedAlertIds],
  );

  const allTaskIds = useMemo(() => {
    const ids = snapshot?.tasks.map((task) => task.taskId) ?? [];
    if (scopeGroupId === undefined) return ids;
    const scoped = groups.find((group) => group.groupId === scopeGroupId);
    const scope = new Set(scoped?.members.map((member) => member.task.taskId) ?? []);
    return ids.filter((id) => scope.has(id));
  }, [snapshot, groups, scopeGroupId]);

  const selection = useTaskSelection(allTaskIds);
  const mutation = useRegistryMutation(updateRegistry);
  const [batchRequest, setBatchRequest] = useState<BatchRequest | null>(null);

  const openBatch = useCallback((request: BatchRequest) => {
    if (request.taskIds.length === 0) return;
    setBatchRequest(request);
  }, []);
  const closeBatch = useCallback(() => setBatchRequest(null), []);

  const quickSelect = useCallback(
    (preset: QuickSelectPreset, scope: { groupId?: string | null; hostId?: string | null } = {}) => {
      if (preset === 'clear') {
        selection.clearSelection();
        return;
      }
      const allowed = new Set(allTaskIds);
      const tasks = (snapshot?.tasks ?? []).filter((task) => allowed.has(task.taskId));
      const ids = quickSelectTaskIds(preset, { tasks, groups, groupId: scope.groupId, hostId: scope.hostId });
      selection.setSelectionMode(true);
      selection.setSelection(ids);
    },
    [allTaskIds, snapshot, groups, selection],
  );

  const progressModeFor = useCallback(
    (groupId: string): GroupProgressMode => {
      const modes = preferences.groupProgressModes;
      return modes && Object.hasOwn(modes, groupId) ? modes[groupId]! : 'auto';
    },
    [preferences.groupProgressModes],
  );

  const changeProgressMode = useCallback(
    (groupId: string, mode: GroupProgressMode) => {
      void updatePreferences({
        ...preferences,
        groupProgressModes: withProgressMode(preferences.groupProgressModes, groupId, mode),
      }).catch(() => undefined);
    },
    [preferences, updatePreferences],
  );

  const changeSidebarViewMode = useCallback(
    (mode: SidebarViewMode) => {
      void updatePreferences({ ...preferences, sidebarViewMode: mode }).catch(() => undefined);
    },
    [preferences, updatePreferences],
  );

  const renameGroup = useCallback(
    (group: TaskGroupProjection, nextLabel: string, onRenamed?: (label: string) => void) => {
      if (!registry) return;
      const memberIds = group.members.map((member) => member.task.taskId);
      let next: Registry;
      try {
        next = buildBatchGroupRegistry(registry, memberIds, nextLabel);
      } catch (reason) {
        mutation.setError(reason instanceof Error ? reason.message : String(reason));
        return;
      }
      const label = nextLabel.trim();
      // Keep the chosen progress-aggregation mode attached to the renamed group.
      const previousMode = preferences.groupProgressModes && Object.hasOwn(preferences.groupProgressModes, group.groupId)
        ? preferences.groupProgressModes[group.groupId]
        : undefined;
      void mutation.mutate(next, {
        onSuccess: () => {
          onRenamed?.(label);
          if (previousMode && previousMode !== 'auto') {
            void updatePreferences({
              ...preferences,
              groupProgressModes: withProgressMode(preferences.groupProgressModes, label, previousMode),
            }).catch(() => undefined);
          }
        },
      });
    },
    [registry, mutation, preferences, updatePreferences],
  );

  const ungroupTasks = useCallback(
    (taskIds: string[], onDone?: () => void) => {
      if (!registry || taskIds.length === 0) return;
      void mutation.mutate(buildBatchGroupRegistry(registry, taskIds, null), { onSuccess: onDone });
    },
    [registry, mutation],
  );

  const rearmTasks = useCallback(
    (taskIds: string[]) => {
      if (!registry || taskIds.length === 0) return;
      const plan = buildBatchRearmRegistry(registry, taskIds, snapshotLookup(snapshot?.tasks), { includeRunning: false });
      if (plan.updatedIds.length === 0) return;
      void mutation.mutate(plan.registry);
    },
    [registry, snapshot, mutation],
  );

  const dismissAttention = useCallback((keys: string[]) => dismissAlerts(keys), [dismissAlerts]);

  return {
    groups,
    ungroupedTaskIds: projection.ungroupedTaskIds,
    selection,
    mutation,
    batchRequest,
    openBatch,
    closeBatch,
    quickSelect,
    progressModeFor,
    changeProgressMode,
    changeSidebarViewMode,
    renameGroup,
    ungroupTasks,
    rearmTasks,
    dismissAttention,
  };
}
