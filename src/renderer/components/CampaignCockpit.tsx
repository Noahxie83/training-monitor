import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { GroupProgressMode, HostRegistration, LogSourceSnapshot, ProgressUnit } from '../../shared/contracts';
import {
  resolveTaskDisplayProgress,
  type GroupAttentionItem,
  type GroupMemberView,
  type GroupProgressBucket,
  type TaskGroupProjection,
  type TaskProgressScope,
} from '../../shared/groups';
import { validateGroupId } from '../../shared/validate';
import { useLogBuffer } from '../hooks/useLogBuffer';
import type { ToggleSelectionOptions } from '../hooks/useTaskSelection';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useI18n } from '../i18n';
import { isAutoStartWaiting, lifecycleBucket, type LifecycleBucket } from '../utils/batch-registry';
import { formatCount, groupAttentionKey, visibleAttentionItems } from '../utils/campaign';
import { formatEta, formatRate } from '../utils/format';
import { getLifecycleBadge } from '../utils/lifecycle';
import { CampaignGpuMatrix, formatGiB } from './CampaignGpuMatrix';
import { hasManagedTmuxSession } from './AutoStartPanel';
import { Icon } from './Icon';
import { LogConsole } from './LogConsole';
import { getWaitingBadge } from './TaskFleetTree';

export interface CampaignCockpitProps {
  group: TaskGroupProjection;
  hostRegistrations: HostRegistration[];
  sources: LogSourceSnapshot[];
  progressMode: GroupProgressMode;
  onChangeProgressMode: (mode: GroupProgressMode) => void;
  selectedTaskIds: ReadonlySet<string>;
  onToggleTaskSelection: (taskId: string, opts?: ToggleSelectionOptions) => void;
  onSetTasksSelected: (taskIds: string[], selected: boolean) => void;
  onSelectGroupMembers: (taskIds: string[]) => void;
  /** Jump to the full single-task cockpit. Hidden when not provided (e.g. inside the pop-out window). */
  onSelectTask?: (taskId: string, hostId: string) => void;
  onSelectHost?: (hostId: string) => void;
  onRenameGroup: (nextLabel: string) => void;
  /** Disbands the group by writing `group: null` to every member. */
  onUngroupTasks: (taskIds: string[]) => void;
  onOpenBatchAutoStart: (taskIds: string[]) => void;
  onOpenPopout?: () => void;
  onRearmTasks: (taskIds: string[]) => void;
  onCleanupCompleted: (taskIds: string[]) => void;
  dismissedAttentionIds?: ReadonlySet<string>;
  onDismissAttention: (keys: string[]) => void;
  onRefresh: () => void;
  busy?: boolean;
  actionError?: string | null;
  isPopup?: boolean;
}

type WorkerFilter = 'all' | 'running' | 'waiting' | 'completed' | 'failed';

const PROGRESS_MODES: GroupProgressMode[] = ['auto', 'sum', 'max', 'tasks'];

function progressModeLabel(mode: GroupProgressMode, t: (key: string) => string): string {
  if (mode === 'sum') return t('campaign.modeSum');
  if (mode === 'max') return t('campaign.modeMax');
  if (mode === 'tasks') return t('campaign.modeTasks');
  return t('campaign.modeAuto');
}

type Translate = (key: string, params?: Record<string, string | number | null | undefined>) => string;

const UNIT_KEYS: Partial<Record<ProgressUnit, string>> = {
  step: 'campaign.unit_step',
  epoch: 'campaign.unit_epoch',
  token: 'campaign.unit_token',
  sample: 'campaign.unit_sample',
};

/** Unit suffix for a progress count (`steps`, `epochs`…); empty when the unit is unknown. */
function unitLabel(unit: ProgressUnit | null | undefined, t: Translate): string {
  if (unit === 'percent') return '%';
  const key = unit ? UNIT_KEYS[unit] : undefined;
  return key ? t(key) : '';
}

function scopeLabel(scope: TaskProgressScope | 'tasks' | null | undefined, t: Translate): string | null {
  if (scope === 'session') return t('campaign.scope_session');
  if (scope === 'current') return t('campaign.scope_current');
  return null;
}

function countPair(current: number | null, total: number | null, unit: ProgressUnit | null | undefined, t: Translate): string {
  const suffix = unitLabel(unit, t);
  const pair = `${formatCount(current)}${total !== null ? ` / ${formatCount(total)}` : ''}`;
  return suffix ? `${pair} ${suffix}` : pair;
}

function attentionKindLabel(kind: GroupAttentionItem['kind'], t: (key: string) => string): string {
  if (kind === 'failed') return t('campaign.attentionKindFailed');
  if (kind === 'disconnected') return t('campaign.attentionKindDisconnected');
  if (kind === 'autostart_error') return t('campaign.attentionKindAutoStart');
  return t('campaign.attentionKindAlert');
}

function LogPreviewDrawer({
  member,
  hostLabel,
  sources,
  onClose,
  onOpenDetail,
  onRefresh,
}: {
  member: GroupMemberView;
  hostLabel: string;
  sources: LogSourceSnapshot[];
  onClose: () => void;
  onOpenDetail?: () => void;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const logBuffer = useLogBuffer(member.task.taskId, sources);
  const sourcePathById: Record<string, string> = {};
  for (const source of member.registration.sources) sourcePathById[source.sourceId] = source.path;
  const label = member.registration.label || member.task.taskId;
  const failure = member.task.lifecycle === 'failed' ? member.task.terminalSummary || member.task.reason : null;

  return (
    <section className="campaign-log-drawer" aria-label={t('campaign.logDrawerTitle', { label })}>
      <div className="campaign-log-drawer-head">
        <div className="campaign-log-drawer-title">
          <Icon name="logs" size={14} />
          <strong>{t('campaign.logDrawerTitle', { label })}</strong>
          <span className="campaign-log-drawer-host">{hostLabel}</span>
        </div>
        <div className="campaign-log-drawer-actions">
          {onOpenDetail && (
            <button type="button" className="btn btn-secondary btn-xs" onClick={onOpenDetail}>
              <Icon name="external" size={12} />
              <span>{t('campaign.openFullDetail')}</span>
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-xs" onClick={onClose} aria-label={t('campaign.closeLogDrawer')}>
            <Icon name="chevronDown" size={12} />
            <span>{t('campaign.closeLogDrawer')}</span>
          </button>
        </div>
      </div>
      {failure && (
        <div className="alert alert-danger campaign-log-failure" role="note">
          <span>{failure}</span>
        </div>
      )}
      <div className="campaign-log-console">
        <LogConsole
          sources={logBuffer.sources}
          sourcePathById={sourcePathById}
          activeSource={logBuffer.activeSource}
          activeSourceId={logBuffer.activeSourceId}
          onSelectSource={logBuffer.setActiveSourceId}
          events={logBuffer.events}
          totalBufferedCount={logBuffer.totalBufferedCount}
          totalBufferedBytes={logBuffer.totalBufferedBytes}
          isScrollLocked={logBuffer.isScrollLocked}
          setIsScrollLocked={logBuffer.setIsScrollLocked}
          unreadCount={logBuffer.unreadCount}
          onResumeAutoScroll={logBuffer.resumeAutoScroll}
          onToggleScrollLock={logBuffer.toggleScrollLock}
          searchQuery={logBuffer.searchQuery}
          searchMode={logBuffer.searchMode}
          searchCaseSensitive={logBuffer.searchCaseSensitive}
          levelFilter={logBuffer.levelFilter}
          onSearchChange={logBuffer.executeSearch}
          onSearchModeChange={logBuffer.setSearchMode}
          onSearchCaseSensitiveChange={logBuffer.setSearchCaseSensitive}
          onLevelFilterChange={logBuffer.setLevelFilter}
          onClearSearch={logBuffer.clearSearch}
          isSearching={logBuffer.isSearching}
          isWrapLines={logBuffer.isWrapLines}
          onToggleWrapLines={() => logBuffer.setIsWrapLines((v) => !v)}
          onRefresh={onRefresh}
          nextBefore={logBuffer.nextBefore}
          truncatedByBudget={logBuffer.truncatedByBudget}
          onLoadEarlier={logBuffer.loadEarlierLogs}
          searchContinuation={logBuffer.searchContinuation}
          onLoadMoreSearch={logBuffer.loadMoreSearchResults}
          isLoadingEarlier={logBuffer.isLoadingEarlier}
          onCancelEarlier={logBuffer.cancelEarlierLogs}
          activeGeneration={logBuffer.activeSource?.generation ?? null}
          pagingError={logBuffer.pagingError}
          searchError={logBuffer.searchError}
          onRestartSearch={logBuffer.restartSearch}
          isLoadingInitial={logBuffer.isLoadingInitial}
          residentEvicted={logBuffer.residentEvicted}
          initialFetchError={logBuffer.initialFetchError}
          onReloadFromLatest={logBuffer.reloadFromLatest}
        />
      </div>
    </section>
  );
}

function DisbandConfirm({
  label,
  count,
  onCancel,
  onConfirm,
}: {
  label: string;
  count: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const ref = useFocusTrap(true, onCancel);
  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div
        ref={ref}
        className="modal-container confirm-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="campaign-disband-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id="campaign-disband-title" className="modal-title confirm-modal-title">
            <Icon name="ungroup" size={16} className="text-warning" />
            <span>{t('campaign.disbandTitle', { label })}</span>
          </h2>
          <button type="button" className="btn btn-ghost btn-icon-only" onClick={onCancel} aria-label={t('app.close')}>
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="modal-body">
          <p className="confirm-modal-copy">{t('campaign.disbandBody', { count })}</p>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            {t('app.cancel')}
          </button>
          <button type="button" className="btn btn-primary" onClick={onConfirm}>
            {t('campaign.disbandConfirm')}
          </button>
        </div>
      </div>
    </div>
  );
}

function GroupMenu({
  onRename,
  onDisband,
  onSelectAll,
}: {
  onRename: () => void;
  onDisband: () => void;
  onSelectAll: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    wrap.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (event: MouseEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);

  const run = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <div className="campaign-menu-wrap" ref={wrap}>
      <button
        ref={trigger}
        type="button"
        className="btn btn-ghost btn-icon-only"
        aria-label={t('campaign.menuAria')}
        title={t('campaign.menuAria')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="more" size={15} />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={t('campaign.menuAria')}
          className="fleet-task-menu campaign-menu"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setOpen(false);
              trigger.current?.focus();
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const items = [...(wrap.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
              const next = items.indexOf(document.activeElement as HTMLElement) + (event.key === 'ArrowDown' ? 1 : -1);
              items[(next + items.length) % items.length]?.focus();
            }
          }}
        >
          <button type="button" role="menuitem" onClick={() => run(onRename)}>
            <Icon name="pencil" size={13} />
            <span>{t('campaign.menuRename')}</span>
          </button>
          <button type="button" role="menuitem" onClick={() => run(onSelectAll)}>
            <Icon name="listChecks" size={13} />
            <span>{t('campaign.menuSelectGroup')}</span>
          </button>
          <button type="button" role="menuitem" className="task-remove" onClick={() => run(onDisband)}>
            <Icon name="ungroup" size={13} />
            <span>{t('campaign.menuDisband')}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function CampaignCockpit({
  group,
  hostRegistrations,
  sources,
  progressMode,
  onChangeProgressMode,
  selectedTaskIds,
  onToggleTaskSelection,
  onSetTasksSelected,
  onSelectGroupMembers,
  onSelectTask,
  onSelectHost,
  onRenameGroup,
  onUngroupTasks,
  onOpenBatchAutoStart,
  onOpenPopout,
  onRearmTasks,
  onCleanupCompleted,
  dismissedAttentionIds,
  onDismissAttention,
  onRefresh,
  busy = false,
  actionError,
  isPopup = false,
}: CampaignCockpitProps) {
  const { locale, t } = useI18n();
  const [filter, setFilter] = useState<WorkerFilter>('all');
  const [previewTaskId, setPreviewTaskId] = useState<string | null>(null);
  const [highlightedTaskId, setHighlightedTaskId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(group.label);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [confirmDisband, setConfirmDisband] = useState(false);
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());
  const drawerRef = useRef<HTMLDivElement>(null);

  const hostLabels = useMemo(
    () => new Map(hostRegistrations.map((host) => [host.hostId, host.label || host.hostId])),
    [hostRegistrations],
  );
  const hostLabel = (hostId: string) => hostLabels.get(hostId) ?? hostId;

  useEffect(() => {
    setRenaming(false);
    setRenameError(null);
    setRenameDraft(group.label);
    setPreviewTaskId(null);
    setHighlightedTaskId(null);
    setFilter('all');
    setConfirmDisband(false);
  }, [group.groupId, group.label]);

  useEffect(() => {
    if (previewTaskId && !group.members.some((member) => member.task.taskId === previewTaskId)) setPreviewTaskId(null);
  }, [group.members, previewTaskId]);

  const memberIds = group.members.map((member) => member.task.taskId);
  const buckets = useMemo(() => {
    const map = new Map<string, LifecycleBucket>();
    for (const member of group.members) map.set(member.task.taskId, lifecycleBucket(member.task));
    return map;
  }, [group.members]);
  // Lifecycle filters are exclusive; "waiting" is the shared non-running waiter predicate (the same
  // one behind the KPI waiting count), so a failed worker waiting to retry shows under both.
  const matchesFilter = (member: GroupMemberView, key: WorkerFilter): boolean =>
    key === 'all' || (key === 'waiting' ? isAutoStartWaiting(member.task) : buckets.get(member.task.taskId) === key);
  const filterCounts: Record<WorkerFilter, number> = {
    all: group.members.length,
    running: group.members.filter((m) => matchesFilter(m, 'running')).length,
    waiting: group.members.filter((m) => matchesFilter(m, 'waiting')).length,
    completed: group.members.filter((m) => matchesFilter(m, 'completed')).length,
    failed: group.members.filter((m) => matchesFilter(m, 'failed')).length,
  };
  const visibleMembers = group.members.filter((member) => matchesFilter(member, filter));
  const visibleIds = visibleMembers.map((member) => member.task.taskId);
  const selectedVisible = visibleIds.filter((id) => selectedTaskIds.has(id)).length;
  const allVisibleSelected = visibleIds.length > 0 && selectedVisible === visibleIds.length;

  const attentionKey = groupAttentionKey(group);
  const attention = visibleAttentionItems(group.attentionItems, dismissedAttentionIds, attentionKey);
  const rearmIds = [...new Set(attention.filter((item) => item.canRearm).map((item) => item.taskId))];
  const completedIds = group.members.filter((m) => m.task.lifecycle === 'completed').map((m) => m.task.taskId);
  const previewMember = previewTaskId ? group.members.find((member) => member.task.taskId === previewTaskId) ?? null : null;

  const focusWorker = (taskId: string) => {
    setHighlightedTaskId(taskId);
    if (!visibleIds.includes(taskId)) setFilter('all');
    requestAnimationFrame(() => rowRefs.current.get(taskId)?.scrollIntoView?.({ block: 'nearest' }));
  };

  const openPreview = (taskId: string) => {
    setPreviewTaskId(taskId);
    setHighlightedTaskId(taskId);
    requestAnimationFrame(() => drawerRef.current?.scrollIntoView?.({ block: 'nearest' }));
  };

  const submitRename = () => {
    let next: string;
    try {
      next = validateGroupId(renameDraft);
    } catch {
      setRenameError(t('campaign.renameInvalid'));
      return;
    }
    setRenaming(false);
    setRenameError(null);
    if (next !== group.label) onRenameGroup(next);
  };

  const openTerminal = async (member: GroupMemberView) => {
    const hostId = member.task.hostId;
    const useTmux = hasManagedTmuxSession(member.task.autoStart);
    try {
      if (window.desktop?.openSshTerminal) {
        const res = await window.desktop.openSshTerminal(
          useTmux ? { hostId, taskId: member.task.taskId, kind: 'tmux_attach' } : { hostId, kind: 'ssh' },
        );
        if (!res.ok && window.desktop.copyCommand) {
          await window.desktop.copyCommand({ kind: useTmux ? 'tmux_attach' : 'ssh', hostId, taskId: member.task.taskId });
        }
      } else if (window.desktop?.copyCommand) {
        await window.desktop.copyCommand({ kind: useTmux ? 'tmux_attach' : 'ssh', hostId, taskId: member.task.taskId });
      }
    } catch {
      // Terminal helpers are best-effort; failures leave the cockpit untouched.
    }
  };
  const hasTerminal = Boolean(window.desktop?.openSshTerminal || window.desktop?.copyCommand);

  const progress = group.progress;
  // Workers report incompatible units/scopes (e.g. epochs and steps): summing them would mislead,
  // so the overview falls back to completed tasks and lists each bucket with its own unit.
  const mixedUnits = progress.mode !== 'tasks' && !progress.compatible;
  const taskFraction = group.counts.total > 0 ? group.counts.completed / group.counts.total : null;
  const fraction = mixedUnits ? taskFraction : progress.fraction;
  const measuredBuckets = progress.buckets.filter((bucket) => bucket.targetCount !== null && bucket.targetCount > 0);
  // Each distinct unit/scope pair, e.g. "steps, epochs" or "steps, steps · session".
  const mixedUnitNames = [
    ...new Set(
      measuredBuckets.map((bucket) => {
        const scope = scopeLabel(bucket.progressScope, t);
        return `${unitLabel(bucket.unit, t) || t('campaign.unit_unknown')}${scope ? ` · ${scope}` : ''}`;
      }),
    ),
  ].join(', ');
  const memberLabel = new Map(group.members.map((m) => [m.task.taskId, m.registration.label || m.task.taskId]));
  const bucketLabel = (bucket: GroupProgressBucket) =>
    bucket.taskIds.length === 1
      ? `${memberLabel.get(bucket.taskIds[0]!) ?? bucket.taskIds[0]} (${bucket.label})`
      : t('campaign.bucketLabel', { host: bucket.label, count: bucket.taskIds.length });
  const bucketCounts = (bucket: GroupProgressBucket) => {
    const scope = scopeLabel(bucket.progressScope, t);
    return `${countPair(bucket.completedCount, bucket.targetCount, bucket.unit, t)}${scope ? ` · ${scope}` : ''}`;
  };
  const overviewScope = mixedUnits ? null : scopeLabel(progress.progressScope, t);
  const showSegments = progress.mode !== 'tasks' && !mixedUnits && measuredBuckets.length > 1 && measuredBuckets.length <= 24;
  // Only a complete capacity reading yields a percentage (never >100% from partial telemetry).
  const { gpuSummary } = group;
  const vramCapacityKnown =
    gpuSummary.capacityComplete && gpuSummary.involvedCardsTotalBytes !== null && gpuSummary.memoryUsageFraction !== null;
  const vramPct = vramCapacityKnown ? Math.round(Math.min(1, gpuSummary.memoryUsageFraction!) * 100) : null;
  const vramPartial = gpuSummary.activeGpuCount > 0 && !vramCapacityKnown;

  return (
    <main className={`campaign-container ${isPopup ? 'is-popup' : ''}`} role="main" aria-label={t('campaign.mainAria', { label: group.label })}>
      <header className="campaign-header">
        <div className="campaign-ident">
          <div className="campaign-title-line">
            <span className="campaign-kicker">
              <Icon name="layers" size={13} />
              {group.isCrossHost ? t('campaign.kickerCrossHost') : t('campaign.kicker')}
            </span>
            {renaming ? (
              <form
                className="campaign-rename-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  submitRename();
                }}
              >
                <input
                  className="form-input form-input-sm"
                  aria-label={t('campaign.renameAria')}
                  value={renameDraft}
                  maxLength={128}
                  autoFocus
                  onChange={(event) => {
                    setRenameDraft(event.target.value);
                    setRenameError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.stopPropagation();
                      setRenaming(false);
                      setRenameDraft(group.label);
                      setRenameError(null);
                    }
                  }}
                />
                <button type="submit" className="btn btn-primary btn-xs" disabled={busy}>
                  {t('campaign.renameSave')}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => {
                    setRenaming(false);
                    setRenameDraft(group.label);
                    setRenameError(null);
                  }}
                >
                  {t('app.cancel')}
                </button>
              </form>
            ) : (
              <>
                <h2 className="campaign-title" title={group.label}>
                  {group.label}
                </h2>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon-only campaign-rename-trigger"
                  aria-label={t('campaign.renameAria')}
                  title={t('campaign.renameAria')}
                  disabled={busy}
                  onClick={() => {
                    setRenameDraft(group.label);
                    setRenaming(true);
                  }}
                >
                  <Icon name="pencil" size={13} />
                </button>
              </>
            )}
          </div>
          {renameError && <span className="form-field-error">{renameError}</span>}
          <div className="campaign-host-pills">
            {group.hostIds.map((hostId) => {
              const connection = group.gpuHosts.find((host) => host.hostId === hostId)?.connection ?? 'unobserved';
              const dot =
                connection === 'connected'
                  ? 'dot-connected'
                  : connection === 'disconnected'
                    ? 'dot-disconnected'
                    : connection === 'connecting'
                      ? 'dot-connecting'
                      : 'dot-unobserved';
              const content = (
                <>
                  <span className={`host-status-dot ${dot}`} />
                  <span className="campaign-host-pill-label">{hostLabel(hostId)}</span>
                  <span className="tabular-num campaign-host-pill-count">
                    {group.members.filter((member) => member.task.hostId === hostId).length}
                  </span>
                </>
              );
              return onSelectHost ? (
                <button
                  key={hostId}
                  type="button"
                  className="campaign-host-pill"
                  aria-label={t('campaign.hostPillAria', { host: hostLabel(hostId) })}
                  title={`${hostLabel(hostId)} (${hostId}) · ${connection}`}
                  onClick={() => onSelectHost(hostId)}
                >
                  {content}
                </button>
              ) : (
                <span key={hostId} className="campaign-host-pill" title={`${hostId} · ${connection}`}>
                  {content}
                </span>
              );
            })}
          </div>
        </div>

        <div className="campaign-actions">
          <label className="campaign-mode-select">
            <span>{t('campaign.progressModeLabel')}</span>
            <select
              className="form-select form-select-sm"
              aria-label={t('campaign.progressModeLabel')}
              value={progressMode}
              onChange={(event) => onChangeProgressMode(event.target.value as GroupProgressMode)}
            >
              {PROGRESS_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {progressModeLabel(mode, t)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onOpenBatchAutoStart(memberIds)}
            title={t('campaign.batchAutoStart')}
          >
            <Icon name="sliders" size={13} />
            <span className="btn-label">{t('campaign.batchAutoStart')}</span>
          </button>
          {!isPopup && onOpenPopout && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenPopout} title={t('campaign.popout')}>
              <Icon name="external" size={13} />
              <span className="btn-label">{t('campaign.popout')}</span>
            </button>
          )}
          <GroupMenu
            onRename={() => {
              setRenameDraft(group.label);
              setRenaming(true);
            }}
            onDisband={() => setConfirmDisband(true)}
            onSelectAll={() => onSelectGroupMembers(memberIds)}
          />
        </div>
      </header>

      {actionError && (
        <div className="alert alert-danger" role="alert">
          <span>{actionError}</span>
        </div>
      )}

      {attention.length > 0 && (
        <section className="campaign-attention" aria-label={t('campaign.attentionTitle', { count: attention.length })}>
          <div className="campaign-attention-head">
            <strong className="campaign-attention-title">
              <Icon name="warning" size={14} />
              {t('campaign.attentionTitle', { count: attention.length })}
            </strong>
            <div className="campaign-attention-actions">
              {rearmIds.length > 0 && (
                <button type="button" className="btn btn-warning btn-xs" disabled={busy} onClick={() => onRearmTasks(rearmIds)}>
                  <Icon name="restart" size={12} />
                  <span>{t('campaign.attentionRearm', { count: rearmIds.length })}</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => onDismissAttention(attention.map(attentionKey))}
              >
                {t('campaign.attentionDismissAll')}
              </button>
            </div>
          </div>
          <ul className="campaign-attention-list">
            {attention.slice(0, 12).map((item) => (
              <li key={`${item.id}:${item.taskId}`} className={`campaign-attention-item is-${item.severity}`}>
                <span className="campaign-attention-kind">{attentionKindLabel(item.kind, t)}</span>
                <strong className="campaign-attention-label">{item.taskLabel}</strong>
                <span className="campaign-attention-host">({hostLabel(item.hostId)})</span>
                <span className="campaign-attention-summary" title={item.summary}>
                  {item.summary}
                </span>
                <span className="campaign-attention-item-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    aria-label={t('campaign.attentionLogAria', { label: item.taskLabel })}
                    onClick={() => openPreview(item.taskId)}
                  >
                    <Icon name="logs" size={12} />
                    <span>{t('campaign.attentionLog')}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon-only btn-xs"
                    aria-label={t('campaign.attentionDismissAria', { label: item.taskLabel })}
                    title={t('campaign.attentionDismiss')}
                    onClick={() => onDismissAttention([attentionKey(item)])}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </span>
              </li>
            ))}
          </ul>
          {attention.length > 12 && (
            <span className="campaign-attention-more">{t('campaign.attentionMore', { count: attention.length - 12 })}</span>
          )}
        </section>
      )}

      {group.isAllCompleted && group.counts.total > 0 && (
        <section className="alert alert-success campaign-complete-banner" aria-label={t('campaign.completedTitle', { count: group.counts.total })}>
          <span className="campaign-complete-copy">
            <Icon name="checkCircle" size={15} />
            {t('campaign.completedTitle', { count: group.counts.total })}
          </span>
          <button type="button" className="btn btn-success btn-xs" disabled={busy} onClick={() => onCleanupCompleted(completedIds)}>
            <Icon name="trash" size={12} />
            <span>{t('campaign.completedCleanup')}</span>
          </button>
        </section>
      )}

      <section className="campaign-kpis" aria-label={t('campaign.kpiAria')}>
        <div className="campaign-kpi">
          <span className="campaign-kpi-label">{t('campaign.kpiTasks')}</span>
          <strong className="campaign-kpi-value tabular-num">{group.counts.total}</strong>
          <span className="campaign-kpi-breakdown tabular-num">
            <span className="is-running">{t('campaign.kpiRunning', { count: group.counts.running })}</span>
            <span className="is-waiting">{t('campaign.kpiWaiting', { count: group.counts.waiting })}</span>
            <span className="is-completed">{t('campaign.kpiCompleted', { count: group.counts.completed })}</span>
            <span className="is-failed">{t('campaign.kpiFailed', { count: group.counts.failed })}</span>
          </span>
        </div>
        <div className="campaign-kpi">
          <span className="campaign-kpi-label">{t('campaign.kpiGpus')}</span>
          <strong className="campaign-kpi-value tabular-num">{group.gpuSummary.activeGpuCount}</strong>
          <span className="campaign-kpi-breakdown tabular-num">
            {t('campaign.kpiGpusDetail', { gpus: group.gpuSummary.activeGpuCount, hosts: group.hostIds.length })}
          </span>
        </div>
        <div className="campaign-kpi">
          <span className="campaign-kpi-label">{t('campaign.kpiVram')}</span>
          <strong className="campaign-kpi-value tabular-num">{formatGiB(gpuSummary.groupVramUsedBytes)}</strong>
          <span className="campaign-kpi-breakdown tabular-num">
            {vramPartial ? (
              <span className="campaign-kpi-partial" title={t('campaign.kpiVramPartialHint')}>
                {t('campaign.kpiVramPartial')}
              </span>
            ) : (
              <>
                {`/ ${formatGiB(gpuSummary.involvedCardsTotalBytes)}`}
                {vramPct !== null ? ` · ${vramPct}%` : ''}
              </>
            )}
          </span>
        </div>
        <div className="campaign-kpi">
          <span className="campaign-kpi-label">
            {t('campaign.kpiProgress')}
            <span className="campaign-kpi-mode">
              {mixedUnits ? t('campaign.modeTasksFallback') : progressModeLabel(progress.mode, t)}
            </span>
            {overviewScope && <span className="campaign-kpi-mode is-scope">{overviewScope}</span>}
          </span>
          <strong className="campaign-kpi-value tabular-num">
            {fraction !== null ? `${(fraction * 100).toFixed(1)}%` : '—'}
          </strong>
          <span className="campaign-kpi-breakdown tabular-num">
            {mixedUnits
              ? `${formatCount(group.counts.completed)} / ${formatCount(group.counts.total)} ${t('campaign.kpiTasksUnit')}`
              : progress.completedCount !== null && progress.targetCount !== null
                ? progress.mode === 'tasks'
                  ? `${formatCount(progress.completedCount)} / ${formatCount(progress.targetCount)} ${t('campaign.kpiTasksUnit')}`
                  : countPair(progress.completedCount, progress.targetCount, progress.unit, t)
                : t('campaign.noProgress')}
          </span>
          {mixedUnits ? (
            <span className="campaign-kpi-breakdown campaign-kpi-warning" role="note">
              <Icon name="warning" size={11} />
              {t('campaign.progressMixedUnits', { units: mixedUnitNames })}
            </span>
          ) : (
            progress.mode !== 'tasks' && (
              <span className="campaign-kpi-breakdown tabular-num">
                {progress.iterationsPerSecond !== null
                  ? `${t('campaign.kpiRate', { rate: formatRate(progress.iterationsPerSecond) })} · ${t('campaign.kpiEta', { eta: formatEta(progress.etaSeconds, locale) })}`
                  : t('campaign.kpiEtaPending')}
              </span>
            )
          )}
        </div>
      </section>

      <section className="campaign-progress" aria-label={t('campaign.progressAria')}>
        {showSegments ? (
          <div className="campaign-progress-track is-segmented" role="group" aria-label={t('campaign.progressBucketsAria')}>
            {measuredBuckets.map((bucket) => (
              <span
                key={bucket.bucketKey}
                className="campaign-progress-segment"
                style={{ flexGrow: bucket.targetCount ?? 1 }}
                title={`${bucketLabel(bucket)}: ${bucketCounts(bucket)}`}
              >
                <span className="campaign-progress-fill" style={{ width: `${Math.round((bucket.fraction ?? 0) * 1000) / 10}%` }} />
              </span>
            ))}
          </div>
        ) : (
          <div
            className="campaign-progress-track"
            role="progressbar"
            aria-label={t('campaign.progressAria')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={fraction !== null ? Math.round(fraction * 100) : undefined}
          >
            <span className="campaign-progress-fill" style={{ width: `${Math.round((fraction ?? 0) * 1000) / 10}%` }} />
          </div>
        )}
        {(measuredBuckets.length > 1 || (mixedUnits && measuredBuckets.length > 0)) && progress.mode !== 'tasks' && (
          <div className="campaign-progress-buckets tabular-num">
            {measuredBuckets.slice(0, 6).map((bucket) => (
              <span key={bucket.bucketKey} className="campaign-progress-bucket">
                <span className="campaign-progress-bucket-label">{bucketLabel(bucket)}</span>
                {`: ${bucketCounts(bucket)}`}
              </span>
            ))}
            {measuredBuckets.length > 6 && (
              <span className="campaign-progress-bucket text-muted">{t('campaign.bucketMore', { count: measuredBuckets.length - 6 })}</span>
            )}
          </div>
        )}
      </section>

      <CampaignGpuMatrix
        sections={group.gpuHosts}
        waitingMembers={group.waitingMembers}
        hostLabels={hostLabels}
        highlightedTaskId={highlightedTaskId}
        onFocusWorker={focusWorker}
      />

      <section className="campaign-section campaign-workers" aria-labelledby="campaign-workers-title">
        <div className="campaign-section-head">
          <h3 id="campaign-workers-title" className="campaign-section-title">
            <Icon name="listChecks" size={14} />
            {t('campaign.tableTitle')}
          </h3>
          <div className="segmented-control campaign-filter" role="group" aria-label={t('campaign.filterAria')}>
            {(['all', 'running', 'waiting', 'completed', 'failed'] as WorkerFilter[]).map((key) => (
              <button
                key={key}
                type="button"
                className="segmented-btn tabular-num"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {t(`campaign.filter_${key}`, { count: filterCounts[key] })}
              </button>
            ))}
          </div>
        </div>

        <div className="campaign-table-wrap">
          <table className="campaign-table">
            <thead>
              <tr>
                <th className="col-check">
                  <input
                    type="checkbox"
                    aria-label={t('campaign.selectAllAria')}
                    checked={allVisibleSelected}
                    ref={(node) => {
                      if (node) node.indeterminate = selectedVisible > 0 && !allVisibleSelected;
                    }}
                    disabled={visibleIds.length === 0}
                    onChange={() => onSetTasksSelected(visibleIds, !allVisibleSelected)}
                  />
                </th>
                <th>{t('campaign.colWorker')}</th>
                <th className="col-host">{t('campaign.colHost')}</th>
                <th>{t('campaign.colGpu')}</th>
                <th>{t('campaign.colStatus')}</th>
                <th>{t('campaign.colProgress')}</th>
                <th className="col-retries">{t('campaign.colRetries')}</th>
                <th className="col-actions">{t('campaign.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {visibleMembers.length === 0 ? (
                <tr>
                  <td colSpan={8} className="campaign-table-empty">
                    {t('campaign.emptyFilter')}
                  </td>
                </tr>
              ) : (
                visibleMembers.map((member) => {
                  const { task, registration } = member;
                  const label = registration.label || task.taskId;
                  const badge = getLifecycleBadge(task.lifecycle, locale);
                  const waiting = getWaitingBadge(task, registration, t);
                  const checked = selectedTaskIds.has(task.taskId);
                  // Global progress when known, else the resumed session / current segment (labelled).
                  const display = resolveTaskDisplayProgress(task.progress);
                  const rowFraction = display?.ratio ?? null;
                  const rowScope = display ? scopeLabel(display.scope, t) : null;
                  const status = task.autoStart;
                  const retries =
                    status && (status.retryCount !== undefined || status.maxRetries !== undefined)
                      ? `${status.retryCount ?? 0}/${status.maxRetries ?? registration.autoStart?.maxRetries ?? 0}`
                      : '—';
                  const devices = member.assignedDeviceIds.length > 0
                    ? member.assignedDeviceIds.join(', ')
                    : status?.selectedDeviceId && waiting
                      ? status.selectedDeviceId
                      : '—';
                  const isPreview = previewTaskId === task.taskId;
                  return (
                    <tr
                      key={task.taskId}
                      ref={(node) => {
                        if (node) rowRefs.current.set(task.taskId, node);
                        else rowRefs.current.delete(task.taskId);
                      }}
                      className={`${checked ? 'is-checked' : ''} ${isPreview ? 'is-preview' : ''} ${highlightedTaskId === task.taskId ? 'is-highlighted' : ''}`.trim() || undefined}
                      onClick={() => (isPreview ? setPreviewTaskId(null) : openPreview(task.taskId))}
                    >
                      <td className="col-check" onClick={(event) => event.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={t('campaign.selectRowAria', { label })}
                          checked={checked}
                          onChange={() => undefined}
                          onClick={(event) => {
                            event.stopPropagation();
                            onToggleTaskSelection(task.taskId, { shiftKey: event.shiftKey, orderedVisibleIds: visibleIds });
                          }}
                        />
                      </td>
                      <td>
                        <span className="campaign-worker-name" title={label}>
                          {label}
                        </span>
                      </td>
                      <td className="col-host">
                        <span className="campaign-cell-host" title={task.hostId}>
                          {hostLabel(task.hostId)}
                        </span>
                      </td>
                      <td>
                        <span className="campaign-cell-gpu tabular-num">
                          <span>{devices}</span>
                          {member.processVramBytes !== null && <span className="text-muted">{formatGiB(member.processVramBytes)}</span>}
                        </span>
                      </td>
                      <td>
                        <span className="campaign-cell-status">
                          <span className={`task-badge ${badge.className}`}>
                            <span className={`lifecycle-dot ${badge.pulse ? 'is-pulsing' : ''}`} />
                            {badge.text}
                          </span>
                          {waiting && (
                            <span className={`task-badge task-waiting-badge is-${waiting.phase}`} title={waiting.tooltip}>
                              <span className="tabular-num">{waiting.text}</span>
                            </span>
                          )}
                        </span>
                      </td>
                      <td>
                        <span className="campaign-cell-progress tabular-num">
                          <span>
                            {display && display.current !== null ? countPair(display.current, display.total, display.unit, t) : '—'}
                          </span>
                          {rowScope && (
                            <span className="campaign-progress-scope" title={t('campaign.scopeHint')}>
                              {rowScope}
                            </span>
                          )}
                          {rowFraction !== null && (
                            <span className="campaign-mini-bar" aria-hidden="true">
                              <span style={{ width: `${Math.round(rowFraction * 100)}%` }} />
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="col-retries tabular-num">{retries}</td>
                      <td className="col-actions" onClick={(event) => event.stopPropagation()}>
                        <span className="campaign-row-actions">
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon-only btn-xs"
                            aria-label={t('campaign.actionLogAria', { label })}
                            title={t('campaign.actionLog')}
                            onClick={() => openPreview(task.taskId)}
                          >
                            <Icon name="logs" size={13} />
                          </button>
                          {onSelectTask && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon-only btn-xs"
                              aria-label={t('campaign.actionDetailAria', { label })}
                              title={t('campaign.actionDetail')}
                              onClick={() => onSelectTask(task.taskId, task.hostId)}
                            >
                              <Icon name="external" size={13} />
                            </button>
                          )}
                          {hasTerminal && member.host?.kind === 'ssh' && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon-only btn-xs"
                              aria-label={t('campaign.actionTerminalAria', { label })}
                              title={t('campaign.actionTerminal')}
                              onClick={() => void openTerminal(member)}
                            >
                              <Icon name="terminal" size={13} />
                            </button>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div ref={drawerRef}>
          {previewMember ? (
            <LogPreviewDrawer
              key={previewMember.task.taskId}
              member={previewMember}
              hostLabel={hostLabel(previewMember.task.hostId)}
              sources={sources}
              onClose={() => setPreviewTaskId(null)}
              onOpenDetail={onSelectTask ? () => onSelectTask(previewMember.task.taskId, previewMember.task.hostId) : undefined}
              onRefresh={onRefresh}
            />
          ) : (
            <div className="campaign-log-hint">
              <Icon name="logs" size={13} />
              {t('campaign.logDrawerHint')}
            </div>
          )}
        </div>
      </section>

      {confirmDisband && (
        <DisbandConfirm
          label={group.label}
          count={group.members.length}
          onCancel={() => setConfirmDisband(false)}
          onConfirm={() => {
            setConfirmDisband(false);
            onUngroupTasks(memberIds);
          }}
        />
      )}
    </main>
  );
}
