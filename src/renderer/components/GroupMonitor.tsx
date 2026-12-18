import React, { useEffect, useState } from 'react';
import { useCampaignWorkspace } from '../hooks/useCampaignWorkspace';
import { useMonitor } from '../hooks/useMonitor';
import { I18nProvider, translate, useI18n } from '../i18n';
import { BatchActionBar, BatchModalHost } from './BatchActionBar';
import { CampaignCockpit } from './CampaignCockpit';
import { Icon } from './Icon';

function initialGroupId(): string | null {
  const value = new URLSearchParams(window.location.search).get('groupId');
  return value && value.trim() ? value : null;
}

/**
 * Stand-alone training-group window (`?view=group&groupId=...`). It reuses the Campaign Cockpit and
 * the batch layer; jumping to a single task's full cockpit stays in the main window.
 */
export function GroupMonitor() {
  const [batchOpen, setBatchOpen] = useState(false);
  const monitor = useMonitor({ pauseRegistrySync: batchOpen });
  const {
    snapshot,
    registry,
    preferences,
    locale,
    resolvedTheme,
    updatePreferences,
    updateRegistry,
    isSavingPreferences,
    error,
    retrySnapshotLoad,
    refresh,
    recentAlerts,
    dismissedAlertIds,
    dismissAlerts,
  } = monitor;
  const [groupId, setGroupId] = useState<string | null>(initialGroupId);

  useEffect(() => {
    if (window.desktop?.platform === 'darwin') document.documentElement.classList.add('platform-darwin');
    else document.documentElement.classList.remove('platform-darwin');
  }, []);
  useEffect(() => window.desktop?.onGroupSelected?.((next) => setGroupId(next)), []);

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
    scopeGroupId: groupId,
  });
  const { groups } = workspace;
  const group = groupId ? groups.find((item) => item.groupId === groupId) ?? null : null;
  useEffect(() => setBatchOpen(Boolean(workspace.batchRequest)), [workspace.batchRequest]);

  // Fall back to the first group when the window opened without (or lost) its group.
  useEffect(() => {
    if (!snapshot || !registry) return;
    if (!groupId && groups.length > 0) setGroupId(groups[0]!.groupId);
  }, [groupId, groups, snapshot, registry]);

  const title = group ? `${group.label} · ${translate(locale, 'groupWindow.title')}` : translate(locale, 'groupWindow.title');

  return (
    <I18nProvider
      locale={locale}
      documentTitle={title}
      onChangeLocale={(next) => {
        void updatePreferences({ ...preferences, locale: next }).catch(() => undefined);
      }}
    >
      <GroupMonitorContent
        resolvedTheme={resolvedTheme}
        isSavingPreferences={isSavingPreferences}
        onToggleLocale={() =>
          void updatePreferences({ ...preferences, locale: locale === 'zh-CN' ? 'en-US' : 'zh-CN' }).catch(() => undefined)
        }
        onToggleTheme={() =>
          void updatePreferences({ ...preferences, theme: resolvedTheme === 'light' ? 'dark' : 'light' }).catch(() => undefined)
        }
        error={error}
        onRetry={() => void retrySnapshotLoad()}
        demo={Boolean(snapshot?.demo)}
        loaded={Boolean(snapshot && registry)}
        groupId={groupId}
        groupOptions={groups.map((item) => ({ groupId: item.groupId, label: item.label }))}
        onChangeGroup={(next) => {
          workspace.selection.exitSelection();
          setGroupId(next);
        }}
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
                onExit={workspace.selection.exitSelection}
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
        onClose={workspace.closeBatch}
        onCompleted={(request) => {
          if (request.kind === 'delete' || request.kind === 'group') workspace.selection.exitSelection();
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
  demo,
  loaded,
  groupId,
  groupOptions,
  onChangeGroup,
  children,
}: {
  resolvedTheme: 'light' | 'dark';
  isSavingPreferences: boolean;
  onToggleLocale: () => void;
  onToggleTheme: () => void;
  error: string | null;
  onRetry: () => void;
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

      {children ??
        (loaded ? (
          <div className="group-monitor-empty empty-state-card">
            <Icon name="layers" size={22} />
            <h2>{groupId && !known ? t('groupWindow.missingTitle') : t('groupWindow.emptyTitle')}</h2>
            <p>{groupId && !known ? t('groupWindow.missingBody', { group: groupId }) : t('groupWindow.emptyBody')}</p>
          </div>
        ) : (
          <div className="group-monitor-empty">
            <Icon name="refresh" size={18} className="is-spinning" />
            <span>{t('groupWindow.loading')}</span>
          </div>
        ))}
    </div>
  );
}
