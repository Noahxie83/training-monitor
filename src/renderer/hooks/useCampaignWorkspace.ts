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
import { applyAttentionDismissals, quickSelectTaskIds, recoveredFailureDismissals } from '../utils/campaign';
import type { PreferencesUpdate } from './useMonitor';
import { skippedAutoStartNotice, useRegistryMutation, type RegistryMutationController } from './useRegistryMutation';
import { useTaskSelection, type TaskSelectionController } from './useTaskSelection';

const ATTENTION_TICK_MS = 60_000;

export interface CampaignWorkspaceInput {
  snapshot: MonitorSnapshot | null;
  registry: Registry | null;
  preferences: Preferences;
  /**
   * Field-level preference patches (`patchPreferences`); updaters see the newest requested
   * preferences, so a delayed patch never re-sends a stale theme or sidebar mode.
   */
  updatePreferences: (update: PreferencesUpdate) => Promise<void>;
  updateRegistry: (registry: Registry, options?: SaveRegistryOptions) => Promise<Registry>;
  recentAlerts: AlertEvent[];
  dismissedAlertIds: ReadonlySet<string>;
  dismissAlerts: (ids: readonly string[]) => void;
  /** Re-shows dismissed attention items whose incident ended. */
  restoreDismissals?: (ids: readonly string[]) => void;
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
    restoreDismissals,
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

  // A dismissed failure stays hidden across fresh polls; once the task recovers the dismissal is
  // dropped so its next failure resurfaces.
  useEffect(() => {
    if (!restoreDismissals || !snapshot || dismissedAlertIds.size === 0) return;
    const recovered = recoveredFailureDismissals(dismissedAlertIds, snapshot.tasks);
    if (recovered.length > 0) restoreDismissals(recovered);
  }, [snapshot, dismissedAlertIds, restoreDismissals]);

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

  const openBatch = useCallback(
    (request: BatchRequest) => {
      if (request.taskIds.length === 0) return;
      mutation.setNotice(null);
      // A group-scoped window binds every request to the group it shows.
      setBatchRequest(
        scopeGroupId !== undefined && request.sourceGroupId === undefined ? { ...request, sourceGroupId: scopeGroupId } : request,
      );
    },
    [scopeGroupId, mutation.setNotice],
  );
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
      void updatePreferences({ groupProgressModesPatch: { [groupId]: mode } }).catch(() => undefined);
    },
    [updatePreferences],
  );

  const changeSidebarViewMode = useCallback(
    (mode: SidebarViewMode) => {
      void updatePreferences({ sidebarViewMode: mode }).catch(() => undefined);
    },
    [updatePreferences],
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
      const moveProgressMode = () => {
        if (label === group.groupId) return;
        // Move the chosen progress-aggregation mode to the renamed group as one patch that touches
        // only these two keys: the mode is read from the newest requested preferences at that
        // moment, and a theme / locale / sidebar change made while the rename was saving is never
        // re-sent (main merges the patch into the latest persisted preferences).
        void updatePreferences((current) => {
          const modes = current.groupProgressModes;
          const mode = modes && Object.hasOwn(modes, group.groupId) ? modes[group.groupId] : undefined;
          if (!mode) return {};
          return { groupProgressModesPatch: { [group.groupId]: null, ...(mode === 'auto' ? {} : { [label]: mode }) } };
        }).catch(() => undefined);
      };
      void mutation.mutate(next, {
        baseRegistry: registry,
        onSuccess: () => {
          onRenamed?.(label);
          moveProgressMode();
        },
        onCommitted: () => {
          onRenamed?.(label);
          moveProgressMode();
        },
      });
    },
    [registry, mutation, updatePreferences],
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
      mutation.setNotice(null);
      void mutation.mutate(plan.registry, {
        baseRegistry: registry,
        // A refused replacement keeps a task's previous arm: list it instead of reporting success.
        onSuccess: (saved) =>
          mutation.setNotice(
            skippedAutoStartNotice(registry, plan.registry, saved, { action: 'rearm', checkedIds: [], idleIds: plan.updatedIds }),
          ),
      });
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
