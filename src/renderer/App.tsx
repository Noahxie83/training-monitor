import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { parseHostUnreachableReconcileError, useMonitor } from './hooks/useMonitor';
import { I18nProvider, translate } from './i18n';
import { Header } from './components/Header';
import { TaskFleetTree, effectiveFleetViewMode, fleetTaskOrder, toggleKey } from './components/TaskFleetTree';
import { CampaignCockpit } from './components/CampaignCockpit';
import { BatchActionBar, BatchErrorBanner, BatchModalHost, BatchResultNotice } from './components/BatchActionBar';
import { useCampaignWorkspace } from './hooks/useCampaignWorkspace';
import { skippedAutoStartNotice } from './hooks/useRegistryMutation';
import { useDeferredWhileBlocked } from './hooks/useDeferredWhileBlocked';
import { useSelectionEscape } from './hooks/useSelectionEscape';
import { existingGroupNames } from './utils/batch-registry';
import { labelReconcileTasks, unresolvedRestoresSentence, type ReconcileTaskRef } from './utils/reconcile-errors';
import { TaskCockpit } from './components/TaskCockpit';
import { EvidenceDrawer } from './components/EvidenceDrawer';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';
import { TaskEditor } from './components/TaskEditor';
import { HostConnectionPanel } from './components/HostConnectionPanel';
import { HostOverview } from './components/HostOverview';
import { ProcessDiscoveryModal } from './components/ProcessDiscoveryModal';
import { ForceLocalReconcileModal } from './components/ForceLocalReconcileModal';
import type { DiscoveredProcess, Registry, TaskRegistration, TaskSnapshot } from '../shared/contracts';
import { taskAlgorithmName } from '../shared/task-profile';
import { newAutoStartArmId } from './components/AutoStartFields';

interface PendingForceLocalAction {
  registry: Registry;
  taskCount: number;
  /** Waits this attempt cancelled on reachable hosts and could not restore. */
  unresolvedRestores: ReconcileTaskRef[];
  kind: 'autostart' | 'remove';
  /** Runs with the registry the backend persisted on the force-local retry. */
  afterSave?: (saved: Registry) => void;
}

export function App() {
  const [settingsModal, setSettingsModal] = useState<{ open: boolean; tab: SettingsTab }>({
    open: false,
    tab: 'appearance',
  });
  const [taskEditor, setTaskEditor] = useState<{
    task: TaskRegistration | null;
    hostId?: string;
    focusAutoStart?: boolean;
    initialProcess?: DiscoveredProcess | null;
  } | null>(null);
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  // Desktop focus-task events (notification click, pop-out "Open full details") take the same
  // navigation path as a sidebar click; the handler is bound below once the workspace exists.
  const focusTaskEventRef = useRef<(taskId: string, hostId?: string) => void>(() => undefined);
  const onFocusTaskEvent = useCallback((taskId: string, hostId?: string) => focusTaskEventRef.current(taskId, hostId), []);
  const {
    snapshot,
    activeTask,
    activeTaskId,
    setActiveTaskId,
    activeHost,
    activeHostId,
    selectHost,
    connectHost,
    connectingHostIds,
    hostConnectionErrors,
    preferences,
    locale,
    resolvedTheme,
    updatePreferences,
    registry,
    registryError,
    setRegistryError,
    updateRegistry,
    reloadRegistry,
    refresh,
    retrySnapshotLoad,
    retryPreferencesLoad,
    isLoadingSnapshot,
    isLoadingPreferences,
    isSavingPreferences,
    snapshotError,
    preferencesError,
    preferencesSaveError,
    refreshError,
    isRefreshing,
    announcement,
    lastSyncTime,
    alerts,
    recentAlerts,
    dismissedAlertIds,
    dismissAlerts,
    dismissAlert,
    restoreDismissals,
    unreadAlertCount,
    markAlertsRead,
    clearAlerts,
  } = useMonitor({
    pauseRegistrySync: Boolean(taskEditor) || settingsModal.open || batchModalOpen,
    onFocusTask: onFocusTaskEvent,
  });

  useEffect(() => {
    void window.desktop?.setActiveTask?.(activeTaskId).catch((error: unknown) => {
      console.warn('Failed to update taskbar progress', error);
    });
  }, [activeTaskId]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (window.desktop?.platform === 'darwin') {
      document.documentElement.classList.add('platform-darwin');
    } else {
      document.documentElement.classList.remove('platform-darwin');
    }
  }, []);

  const [isEvidenceOpen, setIsEvidenceOpen] = useState(false);
  const [discoveryHostId, setDiscoveryHostId] = useState<string | null>(null);
  const [removingTask, setRemovingTask] = useState(false);
  const [taskActionError, setTaskActionError] = useState<string | null>(null);
  const [autoStartBusy, setAutoStartBusy] = useState(false);
  const [autoStartError, setAutoStartError] = useState<string | null>(null);
  const [gpuWindowError, setGpuWindowError] = useState<string | null>(null);
  const [pendingForceLocal, setPendingForceLocal] = useState<PendingForceLocalAction | null>(null);
  const [forceLocalBusy, setForceLocalBusy] = useState(false);
  const [forceLocalError, setForceLocalError] = useState<string | null>(null);

  const t = (key: string, params?: Record<string, string | number | null | undefined>) =>
    translate(locale, key, params);

  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const workspace = useCampaignWorkspace({
    snapshot,
    registry,
    preferences,
    updatePreferences,
    updateRegistry,
    recentAlerts,
    dismissedAlertIds,
    dismissAlerts,
    restoreDismissals,
  });
  const { groups, selection, mutation, batchRequest } = workspace;
  const activeGroup = activeGroupId ? groups.find((group) => group.groupId === activeGroupId) ?? null : null;
  const sidebarViewMode = preferences.sidebarViewMode === 'group' ? 'group' : 'host';
  const batchBlocking = Boolean(batchRequest) || Boolean(mutation.pendingForceLocal);
  useEffect(() => {
    setBatchModalOpen(Boolean(batchRequest));
  }, [batchRequest]);

  /** The one task navigation path: leaves any group cockpit, even for the already-selected task. */
  const selectTask = useCallback(
    (taskId: string, hostId?: string) => {
      setActiveGroupId(null);
      setActiveTaskId(taskId, hostId);
    },
    [setActiveTaskId],
  );
  // External navigation waits while a batch / force-local dialog is open so the dialog keeps
  // applying to the group it was opened for (it runs right after the dialog closes).
  const deferWhileBatchOpen = useDeferredWhileBlocked(batchBlocking);
  focusTaskEventRef.current = (taskId, hostId) => deferWhileBatchOpen(() => selectTask(taskId, hostId));
  const selectHostView = useCallback(
    (hostId: string) => {
      setActiveGroupId(null);
      selectHost(hostId);
    },
    [selectHost],
  );
  const focusGroup = useCallback((groupId: string) => {
    setIsEvidenceOpen(false);
    setActiveGroupId(groupId);
  }, []);

  useEffect(
    () => window.desktop?.onFocusGroup?.((groupId) => deferWhileBatchOpen(() => focusGroup(groupId))),
    [focusGroup, deferWhileBatchOpen],
  );

  const activeTaskGroupId = activeTaskId
    ? groups.find((group) => group.members.some((member) => member.task.taskId === activeTaskId))?.groupId ?? null
    : null;
  const scopeGroupId = activeGroupId ?? activeTaskGroupId;
  const groupNames = useMemo(() => existingGroupNames(registry), [registry]);

  const [groupWindowError, setGroupWindowError] = useState<string | null>(null);
  const openGroupWindow = (groupId: string) => {
    setGroupWindowError(null);
    void window.desktop?.openGroupWindow?.(groupId).catch(() => setGroupWindowError(groupId));
  };

  const openGpu = () => {
    setGpuWindowError(null);
    void window.desktop
      ?.openGpuWindow(activeHostId ?? undefined)
      .catch(() => setGpuWindowError(t('app.openGpuFailed')));
  };

  const addTask = (hostId?: string, initialProcess?: DiscoveredProcess | null) => {
    setTaskActionError(null);
    setTaskEditor({ task: null, hostId: hostId ?? activeHostId ?? undefined, initialProcess: initialProcess ?? null });
  };

  const configureAutoStart = (taskId: string) => {
    const task = registry?.tasks.find((item) => item.taskId === taskId);
    if (!task) return;
    setTaskActionError(null);
    setAutoStartError(null);
    setTaskEditor({ task, focusAutoStart: true });
  };

  const rearmAutoStart = async (taskId: string) => {
    if (!registry || autoStartBusy) return;
    const task = registry.tasks.find((item) => item.taskId === taskId);
    if (!task?.autoStart) return;
    const nextRegistry: Registry = {
      ...registry,
      tasks: registry.tasks.map((item) =>
        item.taskId === taskId
          ? { ...item, autoStart: { ...item.autoStart!, execution: 'server_tmux' as const, armId: newAutoStartArmId() } }
          : item,
      ),
    };
    // A refused replacement keeps the previous arm: say so instead of reporting a silent success.
    const reportSkipped = (saved: Registry) =>
      mutation.setNotice(skippedAutoStartNotice(registry, nextRegistry, saved, { action: 'rearm', checkedIds: [], idleIds: [taskId] }));
    setAutoStartBusy(true);
    setAutoStartError(null);
    mutation.setNotice(null);
    try {
      reportSkipped(await updateRegistry(nextRegistry));
    } catch (reason) {
      const reconcile = parseHostUnreachableReconcileError(reason);
      if (reconcile) {
        setForceLocalError(null);
        setPendingForceLocal({
          registry: nextRegistry,
          taskCount: reconcile.taskCount,
          unresolvedRestores: labelReconcileTasks(reconcile.unresolvedRestores, nextRegistry, registry),
          kind: 'autostart',
          afterSave: reportSkipped,
        });
      } else {
        setAutoStartError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setAutoStartBusy(false);
    }
  };

  const disableAutoStart = async (taskId: string) => {
    if (!registry || autoStartBusy) return;
    const task = registry.tasks.find((item) => item.taskId === taskId);
    if (!task?.autoStart) return;
    const nextRegistry: Registry = {
      ...registry,
      tasks: registry.tasks.map((item) =>
        item.taskId === taskId ? { ...item, autoStart: { ...item.autoStart!, enabled: false } } : item,
      ),
    };
    setAutoStartBusy(true);
    setAutoStartError(null);
    try {
      await updateRegistry(nextRegistry);
    } catch (reason) {
      const reconcile = parseHostUnreachableReconcileError(reason);
      if (reconcile) {
        setForceLocalError(null);
        setPendingForceLocal({
          registry: nextRegistry,
          taskCount: reconcile.taskCount,
          unresolvedRestores: labelReconcileTasks(reconcile.unresolvedRestores, nextRegistry, registry),
          kind: 'autostart',
        });
      } else {
        setAutoStartError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setAutoStartBusy(false);
    }
  };

  const removeTask = async (taskId: string) => {
    if (!registry || removingTask) return;
    const nextRegistry: Registry = {
      ...registry,
      tasks: registry.tasks.filter((task) => task.taskId !== taskId),
    };
    setRemovingTask(true);
    setTaskActionError(null);
    try {
      await updateRegistry(nextRegistry);
      document.querySelector<HTMLButtonElement>('.fleet-header button')?.focus();
    } catch (reason) {
      const reconcile = parseHostUnreachableReconcileError(reason);
      if (reconcile) {
        setForceLocalError(null);
        setPendingForceLocal({
          registry: nextRegistry,
          taskCount: reconcile.taskCount,
          unresolvedRestores: labelReconcileTasks(reconcile.unresolvedRestores, nextRegistry, registry),
          kind: 'remove',
          afterSave: () => {
            document.querySelector<HTMLButtonElement>('.fleet-header button')?.focus();
          },
        });
      } else {
        setTaskActionError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setRemovingTask(false);
    }
  };

  const confirmForceLocal = async () => {
    if (!pendingForceLocal || forceLocalBusy) return;
    setForceLocalBusy(true);
    setForceLocalError(null);
    try {
      const saved = await updateRegistry(pendingForceLocal.registry, { forceLocal: true });
      const after = pendingForceLocal.afterSave;
      setPendingForceLocal(null);
      setAutoStartError(null);
      setTaskActionError(null);
      setRegistryError(null);
      after?.(saved);
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setForceLocalError(msg);
      if (pendingForceLocal.kind === 'autostart') setAutoStartError(msg);
      else setTaskActionError(msg);
    } finally {
      setForceLocalBusy(false);
    }
  };

  // Ctrl+1~9 targets: the exact visible sidebar order, honouring collapsed groups/clusters.
  const [fleetCollapsed, setFleetCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const fleetViewMode = effectiveFleetViewMode(sidebarViewMode, Boolean(registry));
  const orderedTasks: TaskSnapshot[] = snapshot
    ? fleetTaskOrder(fleetViewMode, snapshot.hosts, snapshot.tasks, groups, fleetCollapsed)
    : [];

  const shortcutState = {
    orderedTasks,
    refresh,
    setActiveTaskId: selectTask,
    isSettingsOpen: settingsModal.open,
    isEvidenceOpen,
    taskEditor,
    discoveryHostId,
    pendingForceLocal,
    forceLocalBusy,
    batchBlocking,
  };
  const shortcutStateRef = useRef(shortcutState);
  shortcutStateRef.current = shortcutState;

  useSelectionEscape({
    active: selection.selectionMode || selection.selectedTaskIds.size > 0,
    blocked:
      batchBlocking ||
      Boolean(taskEditor) ||
      Boolean(pendingForceLocal) ||
      Boolean(discoveryHostId) ||
      isEvidenceOpen ||
      settingsModal.open,
    onExit: selection.exitSelection,
  });

  useLayoutEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const state = shortcutStateRef.current;
      const activeEl = document.activeElement;
      const targetEl = e.target as HTMLElement | null;
      const isInput =
        activeEl instanceof HTMLInputElement ||
        activeEl instanceof HTMLTextAreaElement ||
        activeEl instanceof HTMLSelectElement ||
        (activeEl as HTMLElement)?.isContentEditable ||
        (activeEl as any)?.contentEditable === 'true' ||
        (activeEl as HTMLElement)?.getAttribute?.('contenteditable') === 'true' ||
        targetEl instanceof HTMLInputElement ||
        targetEl instanceof HTMLTextAreaElement ||
        targetEl instanceof HTMLSelectElement ||
        targetEl?.isContentEditable ||
        (targetEl as any)?.contentEditable === 'true' ||
        targetEl?.getAttribute?.('contenteditable') === 'true';
      const isComposing = (e as any).isComposing === true || e.keyCode === 229;

      if (e.key === 'Escape') {
        if (isComposing) return;
        if (state.pendingForceLocal) {
          if (!state.forceLocalBusy) setPendingForceLocal(null);
          return;
        }
        if (state.discoveryHostId) {
          setDiscoveryHostId(null);
          return;
        }
        if (state.isEvidenceOpen) {
          setIsEvidenceOpen(false);
          return;
        }
        if (state.isSettingsOpen) {
          setSettingsModal((prev) => ({ ...prev, open: false }));
          return;
        }
        // Leaving multi-select is handled by the shared useSelectionEscape hook.
      }

      if (
        state.pendingForceLocal ||
        state.batchBlocking ||
        state.isSettingsOpen ||
        state.isEvidenceOpen ||
        state.taskEditor ||
        state.discoveryHostId ||
        isInput ||
        isComposing
      ) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'R')) {
        e.preventDefault();
        void state.refresh();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && /^[1-9]$/.test(e.key)) {
        const index = parseInt(e.key, 10) - 1;
        if (index < state.orderedTasks.length && state.orderedTasks[index]) {
          e.preventDefault();
          state.setActiveTaskId(state.orderedTasks[index]!.taskId);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const activeTaskRegistration = registry?.tasks.find((item) => item.taskId === activeTaskId) ?? null;
  const activeHostRegistration = registry?.hosts.find((item) => item.hostId === activeHostId) ?? null;
  const activeHostTasks = snapshot?.tasks.filter((item) => item.hostId === activeHostId) ?? [];

  const handleToggleLocale = () => {
    const nextLocale = locale === 'zh-CN' ? 'en-US' : 'zh-CN';
    void updatePreferences({ locale: nextLocale }).catch(() => undefined);
  };

  return (
    <I18nProvider
      locale={locale}
      documentTitle={t('app.title')}
      onChangeLocale={(next) => {
        void updatePreferences({ locale: next }).catch(() => undefined);
      }}
    >
      <div className="app-shell" data-theme={resolvedTheme}>
        <Header
          theme={resolvedTheme}
          onToggleTheme={() => {
            const theme = resolvedTheme === 'light' ? 'dark' : 'light';
            void updatePreferences({ theme }).catch(() => undefined);
          }}
          isSavingTheme={isSavingPreferences}
          onToggleLocale={handleToggleLocale}
          hosts={snapshot?.hosts ?? []}
          hostRegistrations={registry?.hosts ?? []}
          activeHostId={activeHostId}
          activeTaskLabel={activeGroup ? null : activeTask ? activeTaskRegistration?.label || activeTask.taskId : null}
          activeGroupLabel={activeGroup?.label ?? null}
          onSelectActiveGroup={activeGroup ? () => focusGroup(activeGroup.groupId) : undefined}
          onSelectHost={selectHostView}
          onConnectHost={registry ? connectHost : undefined}
          connectingHostIds={connectingHostIds}
          hostConnectionErrors={hostConnectionErrors}
          isDemo={Boolean(snapshot?.demo)}
          lastSyncTime={lastSyncTime}
          onRefresh={() => void refresh()}
          isRefreshing={isRefreshing}
          onOpenSettings={() => setSettingsModal({ open: true, tab: 'appearance' })}
          onOpenHostSettings={() => setSettingsModal({ open: true, tab: 'hosts' })}
          onOpenGpu={window.desktop ? openGpu : undefined}
          onOpenDiscovery={activeHostId && window.monitor?.discoverProcesses ? () => setDiscoveryHostId(activeHostId) : undefined}
          announcement={announcement}
          alerts={alerts}
          unreadAlertCount={unreadAlertCount}
          onMarkAlertsRead={markAlertsRead}
          onClearAlerts={clearAlerts}
          onDismissAlert={dismissAlert}
          onSelectAlertTask={(taskId, hostId) => selectTask(taskId, hostId)}
          onSelectAlertGroup={focusGroup}
        />

        {(isLoadingSnapshot || isLoadingPreferences || isSavingPreferences) && (
          <div className="global-status-strip" role="status">
            {isLoadingSnapshot && <span>{t('app.loadingSnapshot')}</span>}
            {isLoadingPreferences && <span>{t('app.loadingPreferences')}</span>}
            {isSavingPreferences && <span>{t('app.savingPreferences')}</span>}
          </div>
        )}

        {[snapshotError, preferencesError, preferencesSaveError, refreshError].filter(Boolean).map((message) => (
          <div key={message} className="global-error-banner alert alert-danger" role="alert">
            <span>{message}</span>
            {message === snapshotError && (
              <button type="button" className="btn btn-secondary btn-xs" onClick={() => void retrySnapshotLoad()}>
                {t('app.retry')}
              </button>
            )}
            {message === preferencesError && (
              <button type="button" className="btn btn-secondary btn-xs" onClick={() => void retryPreferencesLoad()}>
                {t('app.retryPreferences')}
              </button>
            )}
            {message === refreshError && (
              <button type="button" className="btn btn-secondary btn-xs" onClick={() => void refresh()}>
                {t('app.retryRefresh')}
              </button>
            )}
          </div>
        ))}

        {(taskActionError || (registryError && !settingsModal.open && !taskEditor)) && (
          <div className="global-error-banner alert alert-danger" role="alert">
            <span>{taskActionError || registryError}</span>
            <button
              className="btn btn-secondary btn-xs"
              type="button"
              onClick={() => {
                void reloadRegistry()
                  .then(() => setTaskActionError(null))
                  .catch(() => undefined);
              }}
            >
              {t('app.reloadConfig')}
            </button>
          </div>
        )}

        <BatchResultNotice notice={mutation.notice} onDismiss={() => mutation.setNotice(null)} />
        {!activeGroup && !batchRequest && (
          <BatchErrorBanner error={mutation.error} onDismiss={() => mutation.setError(null)} />
        )}

        {groupWindowError && (
          <div className="global-error-banner alert alert-danger" role="alert">
            <span>{t('campaign.popoutFailed')}</span>
            <button type="button" className="btn btn-secondary btn-xs" onClick={() => openGroupWindow(groupWindowError)}>
              {t('campaign.popout')}
            </button>
          </div>
        )}

        {gpuWindowError && (
          <div className="global-error-banner alert alert-danger" role="alert">
            <span>{gpuWindowError}</span>
            <button type="button" className="btn btn-secondary btn-xs" onClick={openGpu}>
              {t('app.retryOpenGpu')}
            </button>
          </div>
        )}

        <div className="app-body">
          <TaskFleetTree
            hosts={snapshot?.hosts ?? []}
            hostRegistrations={registry?.hosts ?? []}
            tasks={snapshot?.tasks ?? []}
            activeTaskId={activeTaskId}
            activeHostId={activeHostId}
            onSelectHost={selectHostView}
            onConnectHost={registry ? connectHost : undefined}
            connectingHostIds={connectingHostIds}
            disabledHostIds={registry?.hosts.filter((host) => !host.enabled).map((host) => host.hostId)}
            onSelectTask={(taskId) => selectTask(taskId)}
            registrations={registry?.tasks}
            onAddTask={registry ? addTask : undefined}
            onEditTask={(taskId) => {
              const found = registry?.tasks.find((item) => item.taskId === taskId);
              if (found) {
                setTaskActionError(null);
                setTaskEditor({ task: found });
              }
            }}
            onRemoveTask={(taskId) => void removeTask(taskId)}
            onOpenHostSettings={() => setSettingsModal({ open: true, tab: 'hosts' })}
            isSaving={removingTask || mutation.busy}
            groups={groups}
            ungroupedTaskIds={workspace.ungroupedTaskIds}
            viewMode={sidebarViewMode}
            onChangeViewMode={registry ? workspace.changeSidebarViewMode : undefined}
            activeGroupId={activeGroup?.groupId ?? null}
            onSelectGroup={focusGroup}
            selectionMode={selection.selectionMode}
            selectedTaskIds={selection.selectedTaskIds}
            onToggleSelectionMode={registry ? selection.toggleSelectionMode : undefined}
            onToggleTaskSelection={registry ? selection.toggleTask : undefined}
            onQuickSelect={(preset, scopeId) =>
              workspace.quickSelect(preset, {
                groupId: preset === 'group' ? scopeId ?? scopeGroupId : null,
                hostId: preset === 'host' ? scopeId ?? activeHostId : null,
              })
            }
            collapsedKeys={fleetCollapsed}
            onToggleCollapsed={(key) => setFleetCollapsed((previous) => toggleKey(previous, key))}
          />

          <div className="host-workspace">
            {activeHost && !activeGroup && (
              <HostConnectionPanel
                host={activeHost}
                registration={activeHostRegistration ?? undefined}
                connecting={connectingHostIds.includes(activeHost.hostId)}
                error={hostConnectionErrors[activeHost.hostId]}
                onConnect={() => {
                  void connectHost(activeHost.hostId);
                }}
                onOpenSettings={() => setSettingsModal({ open: true, tab: 'hosts' })}
              />
            )}

            {activeGroup ? (
              <CampaignCockpit
                group={activeGroup}
                hostRegistrations={registry?.hosts ?? []}
                sources={snapshot?.sources ?? []}
                progressMode={workspace.progressModeFor(activeGroup.groupId)}
                onChangeProgressMode={(mode) => workspace.changeProgressMode(activeGroup.groupId, mode)}
                selectedTaskIds={selection.selectedTaskIds}
                onToggleTaskSelection={selection.toggleTask}
                onSetTasksSelected={selection.setMany}
                onSelectGroupMembers={(taskIds) => selection.setSelection(taskIds)}
                onSelectTask={(taskId, hostId) => selectTask(taskId, hostId)}
                onSelectHost={selectHostView}
                onRenameGroup={(label) => workspace.renameGroup(activeGroup, label, (next) => setActiveGroupId(next))}
                onUngroupTasks={(taskIds) => workspace.ungroupTasks(taskIds, () => setActiveGroupId(null))}
                onOpenBatchAutoStart={(taskIds) =>
                  workspace.openBatch({ kind: 'autostart', taskIds, sourceGroupId: activeGroup.groupId })
                }
                onOpenPopout={window.desktop?.openGroupWindow ? () => openGroupWindow(activeGroup.groupId) : undefined}
                onRearmTasks={workspace.rearmTasks}
                onCleanupCompleted={(taskIds) =>
                  workspace.openBatch({ kind: 'delete', taskIds, sourceGroupId: activeGroup.groupId })
                }
                dismissedAttentionIds={dismissedAlertIds}
                onDismissAttention={workspace.dismissAttention}
                onRefresh={() => void refresh()}
                busy={mutation.busy}
                actionError={batchRequest ? null : mutation.error}
              />
            ) : activeTask ? (
              <TaskCockpit
                task={activeTask}
                host={activeHost}
                hostRegistration={activeHostRegistration}
                taskRegistration={activeTaskRegistration}
                sources={snapshot?.sources ?? []}
                onOpenEvidence={() => setIsEvidenceOpen(true)}
                onRefresh={() => void refresh()}
                onOpenSettings={registry ? () => addTask() : undefined}
                algorithm={activeTaskRegistration?.algorithm}
                algorithmName={activeTaskRegistration ? taskAlgorithmName(activeTaskRegistration) : undefined}
                taskLabel={activeTaskRegistration?.label}
                autoStartConfig={activeTaskRegistration?.autoStart ?? null}
                hostSnapshots={snapshot?.hosts ?? []}
                onConfigureAutoStart={
                  activeTaskRegistration ? () => configureAutoStart(activeTaskRegistration.taskId) : undefined
                }
                onRearmAutoStart={
                  activeTaskRegistration
                    ? () => {
                        void rearmAutoStart(activeTaskRegistration.taskId);
                      }
                    : undefined
                }
                onDisableAutoStart={
                  activeTaskRegistration
                    ? () => {
                        void disableAutoStart(activeTaskRegistration.taskId);
                      }
                    : undefined
                }
                autoStartBusy={autoStartBusy}
                autoStartError={autoStartError}
              />
            ) : (
              <HostOverview
                host={activeHost}
                label={activeHostRegistration?.label}
                taskCount={activeHostTasks.length}
                hostTasks={activeHostTasks}
                taskRegistrations={registry?.tasks ?? []}
                onSelectTask={(taskId) => selectTask(taskId, activeHostId ?? undefined)}
                onAddTask={registry?.hosts.length ? () => addTask() : undefined}
                onDiscoverProcesses={
                  activeHostId && window.monitor?.discoverProcesses
                    ? () => setDiscoveryHostId(activeHostId)
                    : undefined
                }
                onOpenSettings={() => setSettingsModal({ open: true, tab: 'hosts' })}
              />
            )}

            {registry && (selection.selectionMode || selection.selectedTaskIds.size > 0) && (
              <BatchActionBar
                count={selection.selectedTaskIds.size}
                busy={mutation.busy}
                onAction={(kind) => workspace.openBatch({ kind, taskIds: [...selection.selectedTaskIds] })}
                onQuickSelect={(preset) => workspace.quickSelect(preset, { groupId: scopeGroupId, hostId: activeHostId })}
                canSelectGroup={Boolean(scopeGroupId)}
                canSelectHost={Boolean(activeHostId)}
                onExit={selection.exitSelection}
              />
            )}
          </div>
        </div>

        <EvidenceDrawer
          task={activeTask}
          sources={snapshot?.sources ?? []}
          isOpen={isEvidenceOpen}
          onClose={() => setIsEvidenceOpen(false)}
        />

        <SettingsModal
          isOpen={settingsModal.open}
          initialTab={settingsModal.tab}
          onClose={() => setSettingsModal((prev) => ({ ...prev, open: false }))}
          preferences={preferences}
          onUpdatePreferences={updatePreferences}
          isSavingPreferences={isSavingPreferences}
          registry={registry}
          onUpdateRegistry={updateRegistry}
          onReloadRegistry={reloadRegistry}
          registryError={registryError}
        />

        <BatchModalHost
          request={batchRequest}
          registry={registry}
          snapshotTasks={snapshot?.tasks ?? []}
          mutation={mutation}
          scopeGroupId={activeGroup?.groupId ?? null}
          onClose={workspace.closeBatch}
          onCompleted={(request) => {
            if (request.kind === 'delete' || request.kind === 'group') selection.exitSelection();
          }}
        />

        {taskEditor && registry && (
          <TaskEditor
            registry={registry}
            existingGroups={groupNames}
            task={taskEditor.task}
            hostId={taskEditor.hostId}
            initialProcess={taskEditor.initialProcess}
            hostSnapshots={snapshot?.hosts ?? []}
            focusAutoStart={taskEditor.focusAutoStart}
            onClose={() => setTaskEditor(null)}
            onSave={updateRegistry}
            onReload={reloadRegistry}
            onSaveWarning={setTaskActionError}
            onSaveNotice={mutation.setNotice}
            onSaved={(taskId, savedHostId) => {
              selectTask(taskId, savedHostId);
              setTaskEditor(null);
            }}
            onOpenSettings={() => {
              setTaskEditor(null);
              setSettingsModal({ open: true, tab: 'hosts' });
            }}
            onRequestDiscoverProcesses={
              window.monitor?.discoverProcesses
                ? (targetHostId) => {
                    setTaskEditor(null);
                    setDiscoveryHostId(targetHostId);
                  }
                : undefined
            }
          />
        )}

        {discoveryHostId && (
          <ProcessDiscoveryModal
            hostId={discoveryHostId}
            hostLabel={registry?.hosts.find((h) => h.hostId === discoveryHostId)?.label}
            onClose={() => setDiscoveryHostId(null)}
            onImport={(proc) => {
              const targetHostId = discoveryHostId;
              setDiscoveryHostId(null);
              addTask(targetHostId, proc);
            }}
          />
        )}

        {pendingForceLocal && (
          <ForceLocalReconcileModal
            taskCount={pendingForceLocal.taskCount}
            unresolvedRestores={pendingForceLocal.unresolvedRestores}
            busy={forceLocalBusy}
            error={forceLocalError}
            onCancel={() => {
              if (!forceLocalBusy) {
                // The abandoned save leaves cancelled-but-unrestored waits behind: keep them visible.
                const restores = unresolvedRestoresSentence(locale, pendingForceLocal.unresolvedRestores);
                if (restores) {
                  if (pendingForceLocal.kind === 'autostart') setAutoStartError(restores);
                  else setTaskActionError(restores);
                }
                setPendingForceLocal(null);
                setForceLocalError(null);
              }
            }}
            onConfirm={() => void confirmForceLocal()}
          />
        )}
      </div>
    </I18nProvider>
  );
}
