import React, { useEffect, useState } from 'react';
import { useCampaignWorkspace } from '../hooks/useCampaignWorkspace';
import { useDeferredWhileBlocked } from '../hooks/useDeferredWhileBlocked';
import { useMonitor } from '../hooks/useMonitor';
import { useSelectionEscape } from '../hooks/useSelectionEscape';
import { I18nProvider, translate, useI18n } from '../i18n';
import { BatchActionBar, BatchErrorBanner, BatchModalHost, BatchResultNotice } from './BatchActionBar';
import { CampaignCockpit } from './CampaignCockpit';
import { Icon } from './Icon';

function initialGroupId(): string | null {
  const value = new URLSearchParams(window.location.search).get('groupId');
  return value && value.trim() ? value : null;
}

/**
 * Stand-alone training-group window (`?view=group&groupId=...`). It reuses the Campaign Cockpit and
 * the batch layer; "Open full details" hands the task to the main window (`focusTaskInMain`).
 */
export function GroupMonitor() {
  const [batchOpen, setBatchOpen] = useState(false);
  const monitor = useMonitor({ pauseRegistrySync: batchOpen });
  const {
    snapshot,
    registry,
    registryError,
    reloadRegistry,
    preferences,
    locale,
    resolvedTheme,
    updatePreferences,
    updateRegistry,
    isSavingPreferences,
    error,
    snapshotError,
    retrySnapshotLoad,
    refresh,
    recentAlerts,
    dismissedAlertIds,
    dismissAlerts,
    restoreDismissals,
  } = monitor;
  const [groupId, setGroupId] = useState<string | null>(initialGroupId);

  // Scope selection to the shown group so batch actions never reach outside this window.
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
    scopeGroupId: groupId,
  });
  const { groups } = workspace;
  const group = groupId ? groups.find((item) => item.groupId === groupId) ?? null : null;
  const batchBlocking = Boolean(workspace.batchRequest) || Boolean(workspace.mutation.pendingForceLocal);
  useEffect(() => setBatchOpen(Boolean(workspace.batchRequest)), [workspace.batchRequest]);

  useEffect(() => {
    if (window.desktop?.platform === 'darwin') document.documentElement.classList.add('platform-darwin');
    else document.documentElement.classList.remove('platform-darwin');
  }, []);
  // The main window may retarget this window to another group; while a batch / force-local dialog
  // is open the switch waits, so the dialog can never act on a group that is no longer displayed.
  const deferWhileBatchOpen = useDeferredWhileBlocked(batchBlocking);
  const exitSelection = workspace.selection.exitSelection;
  useEffect(
    () =>
      window.desktop?.onGroupSelected?.((next) =>
        deferWhileBatchOpen(() => {
          exitSelection();
          setGroupId(next);
        }),
      ),
    [deferWhileBatchOpen, exitSelection],
  );

  useSelectionEscape({
    active: workspace.selection.selectionMode || workspace.selection.selectedTaskIds.size > 0,
    blocked: batchBlocking,
    onExit: exitSelection,
  });

  // Fall back to the first group when the window opened without (or lost) its group.
  useEffect(() => {
    if (!snapshot || !registry) return;
    if (!groupId && groups.length > 0) setGroupId(groups[0]!.groupId);
  }, [groupId, groups, snapshot, registry]);

  const title = group ? `${group.label} · ${translate(locale, 'groupWindow.title')}` : translate(locale, 'groupWindow.title');
  const focusTaskInMain = window.desktop?.focusTaskInMain;
  const retryRegistry = () => {
    void reloadRegistry().catch(() => undefined);
    if (snapshotError) void retrySnapshotLoad();
    else void refresh();
  };

  return (
    <I18nProvider
      locale={locale}
      documentTitle={title}
      onChangeLocale={(next) => {
        void updatePreferences((current) => ({ ...current, locale: next })).catch(() => undefined);
      }}
    >
      <GroupMonitorContent
        resolvedTheme={resolvedTheme}
        isSavingPreferences={isSavingPreferences}
        onToggleLocale={() => {
          const nextLocale = locale === 'zh-CN' ? 'en-US' : 'zh-CN';
          void updatePreferences((current) => ({ ...current, locale: nextLocale })).catch(() => undefined);
        }}
        onToggleTheme={() => {
          const theme = resolvedTheme === 'light' ? 'dark' : 'light';
          void updatePreferences((current) => ({ ...current, theme })).catch(() => undefined);
        }}
        error={error}
        onRetry={() => void retrySnapshotLoad()}
        registryError={registry ? null : registryError}
        onRetryRegistry={retryRegistry}
        demo={Boolean(snapshot?.demo)}
        loaded={Boolean(snapshot && registry)}
        groupId={groupId}
        groupOptions={groups.map((item) => ({ groupId: item.groupId, label: item.label }))}
        onChangeGroup={(next) => {
          exitSelection();
          setGroupId(next);
        }}
        notice={
          <>
            <BatchResultNotice notice={workspace.mutation.notice} onDismiss={() => workspace.mutation.setNotice(null)} />
            {!group && !workspace.batchRequest && (
              <BatchErrorBanner error={workspace.mutation.error} onDismiss={() => workspace.mutation.setError(null)} />
            )}
          </>
        }
      >
        {group && registry ? (
          <>
            <div className="group-monitor-body">
              <CampaignCockpit
                group={group}
                hostRegistrations={registry.hosts}
                sources={snapshot?.sources ?? []}
                progressMode={workspace.progressModeFor(group.groupId)}
                onChangeProgressMode={(mode) => workspace.changeProgressMode(group.groupId, mode)}
                selectedTaskIds={workspace.selection.selectedTaskIds}
                onToggleTaskSelection={workspace.selection.toggleTask}
                onSetTasksSelected={workspace.selection.setMany}
                onSelectGroupMembers={(taskIds) => workspace.selection.setSelection(taskIds)}
                onSelectTask={
                  focusTaskInMain
                    ? (taskId) => {
                        void Promise.resolve(focusTaskInMain(taskId)).catch(() => undefined);
                      }
                    : undefined
                }
                onRenameGroup={(label) => workspace.renameGroup(group, label, (next) => setGroupId(next))}
                onUngroupTasks={(taskIds) => workspace.ungroupTasks(taskIds, () => setGroupId(null))}
                onOpenBatchAutoStart={(taskIds) => workspace.openBatch({ kind: 'autostart', taskIds })}
                onRearmTasks={workspace.rearmTasks}
                onCleanupCompleted={(taskIds) => workspace.openBatch({ kind: 'delete', taskIds })}
                dismissedAttentionIds={dismissedAlertIds}
                onDismissAttention={workspace.dismissAttention}
                onRefresh={() => void refresh()}
                busy={workspace.mutation.busy}
                actionError={workspace.batchRequest ? null : workspace.mutation.error}
                isPopup
              />
            </div>
            {workspace.selection.selectedTaskIds.size > 0 && (
              <BatchActionBar
                count={workspace.selection.selectedTaskIds.size}
                busy={workspace.mutation.busy}
                onAction={(kind) => workspace.openBatch({ kind, taskIds: [...workspace.selection.selectedTaskIds] })}
                onQuickSelect={(preset) => workspace.quickSelect(preset, { groupId: group.groupId })}
                canSelectGroup
                onExit={exitSelection}
              />
            )}
          </>
        ) : null}
      </GroupMonitorContent>
      <BatchModalHost
        request={workspace.batchRequest}
        registry={registry}
        snapshotTasks={snapshot?.tasks ?? []}
        mutation={workspace.mutation}
        scopeGroupId={groupId}
        onClose={workspace.closeBatch}
        onCompleted={(request) => {
          if (request.kind === 'delete' || request.kind === 'group') exitSelection();
        }}
      />
    </I18nProvider>
  );
}

function GroupMonitorContent({
  resolvedTheme,
  isSavingPreferences,
  onToggleLocale,
  onToggleTheme,
  error,
  onRetry,
  registryError,
  onRetryRegistry,
  demo,
  loaded,
  groupId,
  groupOptions,
  onChangeGroup,
  notice,
  children,
}: {
  resolvedTheme: 'light' | 'dark';
  isSavingPreferences: boolean;
  onToggleLocale: () => void;
  onToggleTheme: () => void;
  error: string | null;
  onRetry: () => void;
  /** Registry load failure while no registry is available: shown instead of an endless spinner. */
  registryError: string | null;
  onRetryRegistry: () => void;
  notice?: React.ReactNode;
  demo: boolean;
  loaded: boolean;
  groupId: string | null;
  groupOptions: { groupId: string; label: string }[];
  onChangeGroup: (groupId: string) => void;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const known = groupId !== null && groupOptions.some((option) => option.groupId === groupId);

  return (
    <div className="app-shell group-monitor-page" data-theme={resolvedTheme}>
      <header className="gpu-monitor-toolbar group-monitor-toolbar">
        <div className="gpu-monitor-title">
          <span className="brand-mark">
            <Icon name="layers" size={15} />
          </span>
          <h1>{t('groupWindow.title')}</h1>
          {demo && <span className="badge-demo">{t('app.demoBadge')}</span>}
          {groupOptions.length > 0 && (
            <select
              className="form-select form-select-sm group-monitor-switcher"
              aria-label={t('groupWindow.switcherAria')}
              value={known ? groupId! : ''}
              onChange={(event) => event.target.value && onChangeGroup(event.target.value)}
            >
              {!known && <option value="">{t('groupWindow.pickGroup')}</option>}
              {groupOptions.map((option) => (
                <option key={option.groupId} value={option.groupId}>
                  {option.label}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-ghost header-lang-btn"
            disabled={isSavingPreferences}
            aria-label={t('header.switchLanguage')}
            title={t('header.switchLanguage')}
            onClick={onToggleLocale}
          >
            {t('header.langShort')}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon-only"
            disabled={isSavingPreferences}
            aria-label={resolvedTheme === 'light' ? t('header.switchToDark') : t('header.switchToLight')}
            onClick={onToggleTheme}
          >
            <Icon name={resolvedTheme === 'light' ? 'moon' : 'sun'} size={14} />
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => window.setTimeout(() => window.close(), 0)}>
            <Icon name="close" size={13} />
            <span>{t('gpuWindow.closeWindow')}</span>
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="alert alert-danger global-error-banner">
          <span>{error}</span>
          <button type="button" className="btn btn-secondary btn-xs" onClick={onRetry}>
            {t('gpuWindow.retryRead')}
          </button>
        </div>
      )}

      {notice}

      {children ??
        (loaded ? (
          <div className="group-monitor-empty empty-state-card">
            <Icon name="layers" size={22} />
            <h2>{groupId && !known ? t('groupWindow.missingTitle') : t('groupWindow.emptyTitle')}</h2>
            <p>{groupId && !known ? t('groupWindow.missingBody', { group: groupId }) : t('groupWindow.emptyBody')}</p>
          </div>
        ) : registryError ? (
          <div className="group-monitor-empty empty-state-card is-error" role="alert">
            <Icon name="warning" size={22} />
            <h2>{t('groupWindow.registryErrorTitle')}</h2>
            <p>{registryError}</p>
            <button type="button" className="btn btn-primary btn-sm" onClick={onRetryRegistry}>
              <Icon name="refresh" size={13} />
              <span>{t('groupWindow.retry')}</span>
            </button>
          </div>
        ) : (
          <div className="group-monitor-empty" role="status">
            <Icon name="refresh" size={18} className="is-spinning" />
            <span>{t('groupWindow.loading')}</span>
          </div>
        ))}
    </div>
  );
}
