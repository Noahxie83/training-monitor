import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { HostRegistration, HostSnapshot, SidebarViewMode, TaskRegistration, TaskSnapshot } from '../../shared/contracts';
import type { TaskGroupProjection } from '../../shared/groups';
import { formatScalarValue, formatTimestamp } from '../utils/format';
import { getLifecycleBadge } from '../utils/lifecycle';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

function TaskActions({
  label,
  onEdit,
  onRemove,
  disabled,
}: {
  label: string;
  onEdit: () => void;
  onRemove: () => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => {
    setPosition(null);
    trigger.current?.focus();
  };

  useEffect(() => {
    if (!position) return;
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (event: MouseEvent) => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) {
        setPosition(null);
      }
    };
    const scroll = () => setPosition(null);
    document.addEventListener('mousedown', outside);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', scroll);
    return () => {
      document.removeEventListener('mousedown', outside);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', scroll);
    };
  }, [position]);

  const open = () => {
    const box = trigger.current!.getBoundingClientRect();
    setPosition({
      top: Math.max(8, Math.min(box.bottom + 4, window.innerHeight - 94)),
      left: Math.max(8, box.right - 144),
    });
  };

  return (
    <div className="fleet-task-actions">
      <button
        ref={trigger}
        type="button"
        className="fleet-icon-button task-menu-trigger"
        aria-label={t('sidebar.taskMenuAria', { label })}
        title={t('sidebar.taskMenuTitle')}
        aria-haspopup="menu"
        aria-expanded={!!position}
        disabled={disabled}
        onClick={() => (position ? close() : open())}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            open();
          }
        }}
      >
        <Icon name="more" size={14} />
      </button>
      {position &&
        createPortal(
          <div
            ref={menu}
            role="menu"
            aria-label={t('sidebar.taskActionsAria', { label })}
            className="fleet-task-menu"
            style={{ position: 'fixed', ...position }}
            onBlur={(event) => {
              if (!menu.current?.contains(event.relatedTarget as Node) && event.relatedTarget !== trigger.current) {
                setPosition(null);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                close();
              }
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const items = [...menu.current!.querySelectorAll<HTMLElement>('[role="menuitem"]')];
                const next = items.indexOf(document.activeElement as HTMLElement) + (event.key === 'ArrowDown' ? 1 : -1);
                items[(next + items.length) % items.length]?.focus();
              }
            }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                onEdit();
              }}
            >
              <Icon name="sliders" size={13} />
              <span>{t('sidebar.editTask')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="task-remove"
              onClick={() => {
                close();
                onRemove();
              }}
            >
              <Icon name="trash" size={13} />
              <span>{t('sidebar.removeTask')}</span>
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}

function summarizeTaskMetric(task: TaskSnapshot, enabled: boolean, disabledLabel: string): string {
  if (!enabled) return disabledLabel;
  if (task.progress.global.fraction !== null) {
    return `${Math.round(task.progress.global.fraction * 100)}%`;
  }
  if (task.progress.session.fraction !== null) {
    return `${Math.round(task.progress.session.fraction * 100)}%`;
  }
  const loss = task.progress.scalars?.loss ?? task.progress.scalars?.train_loss;
  if (typeof loss === 'number' && Number.isFinite(loss)) {
    return `loss ${formatScalarValue('loss', loss)}`;
  }
  if (task.progress.global.completedCount !== null) {
    const c = task.progress.global.completedCount;
    return c >= 1000 ? `${Math.round(c / 1000)}k` : String(c);
  }
  if (task.progress.lastStepIndex !== null) {
    const s = task.progress.lastStepIndex;
    return s >= 1000 ? `${Math.round(s / 1000)}k` : `s${s}`;
  }
  return '';
}

export type QuickSelectPreset = 'completed' | 'failed' | 'group' | 'host' | 'clear';

type Translate = (key: string, params?: Record<string, string | number | boolean | null | undefined>) => string;

export interface WaitingBadgeInfo {
  phase: 'waiting' | 'countdown' | 'starting';
  text: string;
  tooltip: string;
}

/**
 * Orange auto-start sub-badge for non-running tasks whose server-hosted waiter is still queued,
 * so hot-standby workers are not mistaken for failed or idle tasks.
 */
export function getWaitingBadge(
  task: TaskSnapshot,
  registration: TaskRegistration | undefined,
  t: Translate,
): WaitingBadgeInfo | null {
  if (task.lifecycle === 'running') return null;
  if (registration && registration.autoStart?.enabled !== true) return null;
  const status = task.autoStart;
  const phase = status?.phase;
  if (!status || (phase !== 'waiting' && phase !== 'countdown' && phase !== 'starting')) return null;
  const remaining = Math.max(0, Math.ceil((status.requiredIdleSeconds ?? 0) - (status.idleElapsedSeconds ?? 0)));
  const text =
    phase === 'countdown'
      ? t('sidebar.countdownBadge', { seconds: remaining })
      : phase === 'starting'
        ? t('sidebar.startingBadge')
        : t('sidebar.waitingBadge');
  const message = status.errorCode
    ? t(`autoStart.errors.${status.errorCode}`, status.errorParams ?? undefined)
    : status.message ?? '';
  const resolvedMessage = message.startsWith('autoStart.errors.') ? status.message ?? status.errorCode ?? '' : message;
  const retries =
    status.maxRetries !== undefined || status.retryCount !== undefined
      ? t('sidebar.waitingRetries', { retry: status.retryCount ?? 0, max: status.maxRetries ?? 0 })
      : '';
  const tooltip = [text, retries, resolvedMessage].filter(Boolean).join(' · ');
  return { phase, text, tooltip };
}

interface FleetSection {
  key: string;
  kind: 'host' | 'group' | 'standalone';
  host?: HostSnapshot;
  group?: TaskGroupProjection;
  items: FleetItem[];
}

type FleetItem =
  | { kind: 'task'; task: TaskSnapshot }
  | { kind: 'cluster'; key: string; group: TaskGroupProjection; tasks: TaskSnapshot[] };

const EMPTY_SET: ReadonlySet<string> = new Set();

function placeholderHost(hostId: string): HostSnapshot {
  return {
    version: 1,
    hostId,
    kind: 'ssh',
    connection: 'unobserved',
    lastSuccessAt: null,
    lastProbeDurationMs: null,
    scanComplete: false,
    errorCode: null,
    observedAt: null,
    freshness: 'unobserved',
  };
}

function buildHostEntries(hosts: HostSnapshot[], tasks: TaskSnapshot[]) {
  const hostMap = new Map<string, { host: HostSnapshot; tasks: TaskSnapshot[] }>();
  for (const host of hosts) hostMap.set(host.hostId, { host, tasks: [] });
  for (const task of tasks) {
    const entry = hostMap.get(task.hostId);
    if (entry) entry.tasks.push(task);
    else hostMap.set(task.hostId, { host: placeholderHost(task.hostId), tasks: [task] });
  }
  return [...hostMap.values()];
}

function buildSections(
  viewMode: SidebarViewMode,
  hosts: HostSnapshot[],
  tasks: TaskSnapshot[],
  groups: readonly TaskGroupProjection[],
): FleetSection[] {
  const groupByTask = new Map<string, TaskGroupProjection>();
  for (const group of groups) for (const member of group.members) groupByTask.set(member.task.taskId, group);

  // Group mode always renders group sections plus the standalone section, even with zero named groups.
  if (viewMode === 'group') {
    const sections: FleetSection[] = groups.map((group) => ({
      key: `group:${group.groupId}`,
      kind: 'group',
      group,
      items: group.members.map((member) => ({ kind: 'task' as const, task: tasks.find((item) => item.taskId === member.task.taskId) ?? member.task })),
    }));
    const standalone = tasks.filter((task) => !groupByTask.has(task.taskId));
    if (standalone.length > 0) {
      sections.push({
        key: 'standalone',
        kind: 'standalone',
        items: standalone.map((task) => ({ kind: 'task' as const, task })),
      });
    }
    return sections;
  }

  return buildHostEntries(hosts, tasks).map(({ host, tasks: hostTasks }) => {
    const perGroup = new Map<string, TaskSnapshot[]>();
    for (const task of hostTasks) {
      const group = groupByTask.get(task.taskId);
      if (!group) continue;
      const list = perGroup.get(group.groupId) ?? [];
      list.push(task);
      perGroup.set(group.groupId, list);
    }
    const items: FleetItem[] = [];
    const emitted = new Set<string>();
    for (const task of hostTasks) {
      const group = groupByTask.get(task.taskId);
      const members = group ? perGroup.get(group.groupId) ?? [] : [];
      if (group && members.length >= 2) {
        if (emitted.has(group.groupId)) continue;
        emitted.add(group.groupId);
        items.push({ kind: 'cluster', key: `host:${host.hostId}::${group.groupId}`, group, tasks: members });
      } else {
        items.push({ kind: 'task', task });
      }
    }
    return { key: `host:${host.hostId}`, kind: 'host' as const, host, items };
  });
}

/** Sidebar mode actually rendered: group mode needs the view-mode switch (a loaded registry). */
export function effectiveFleetViewMode(viewMode: SidebarViewMode | undefined, canChangeViewMode: boolean): SidebarViewMode {
  return viewMode === 'group' && canChangeViewMode ? 'group' : 'host';
}

/**
 * Flattened task order exactly as rendered in the sidebar. With `collapsed` (the sidebar's collapsed
 * group/cluster keys) hidden tasks are skipped, so `Ctrl+1~9` targets, the shortcut hints and Shift
 * range selection all walk the same visible list.
 */
export function fleetTaskOrder(
  viewMode: SidebarViewMode,
  hosts: HostSnapshot[],
  tasks: TaskSnapshot[],
  groups: readonly TaskGroupProjection[] = [],
  collapsed: ReadonlySet<string> = EMPTY_SET,
): TaskSnapshot[] {
  return buildSections(viewMode, hosts, tasks, groups).flatMap((section) =>
    section.kind === 'group' && collapsed.has(section.key)
      ? []
      : section.items.flatMap((item) =>
          item.kind === 'task' ? [item.task] : collapsed.has(item.key) ? [] : item.tasks,
        ),
  );
}

interface TaskFleetTreeProps {
  hosts: HostSnapshot[];
  hostRegistrations?: HostRegistration[];
  tasks: TaskSnapshot[];
  activeTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  registrations?: TaskRegistration[];
  onAddTask?: (hostId?: string) => void;
  onEditTask?: (taskId: string) => void;
  onRemoveTask?: (taskId: string) => void;
  onOpenHostSettings?: () => void;
  isSaving?: boolean;
  activeHostId?: string | null;
  onSelectHost?: (hostId: string) => void;
  onConnectHost?: (hostId: string) => void;
  connectingHostIds?: string[];
  disabledHostIds?: string[];
  groups?: TaskGroupProjection[];
  ungroupedTaskIds?: string[];
  viewMode?: SidebarViewMode;
  onChangeViewMode?: (mode: SidebarViewMode) => void;
  activeGroupId?: string | null;
  onSelectGroup?: (groupId: string) => void;
  selectionMode?: boolean;
  selectedTaskIds?: ReadonlySet<string>;
  onToggleSelectionMode?: () => void;
  onToggleTaskSelection?: (taskId: string, opts?: { shiftKey?: boolean; orderedVisibleIds?: string[] }) => void;
  onQuickSelect?: (preset: QuickSelectPreset, scopeId?: string) => void;
  /** Controlled collapsed group/cluster keys (lets the window share the visible order). */
  collapsedKeys?: ReadonlySet<string>;
  onToggleCollapsed?: (key: string) => void;
}

function GroupChips({ group, compact = false }: { group: TaskGroupProjection; compact?: boolean }) {
  const { t } = useI18n();
  const fraction = group.progress.fraction;
  return (
    <span className="fleet-group-chips tabular-num">
      {!compact && (
        <span className="fleet-group-chip" title={group.hostIds.join(', ')}>
          {group.hostIds.length === 1 ? t('sidebar.groupHostOne') : t('sidebar.groupHosts', { count: group.hostIds.length })}
        </span>
      )}
      <span className="fleet-group-chip">{t('sidebar.groupGpus', { count: group.gpuSummary.activeGpuCount })}</span>
      <span className={`fleet-group-chip ${group.counts.running > 0 ? 'is-running' : ''}`}>
        {t('sidebar.groupRunning', { running: group.counts.running, total: group.counts.total })}
      </span>
      {fraction !== null && <span className="fleet-group-chip is-progress">{`${Math.round(fraction * 100)}%`}</span>}
      {group.attentionItems.length > 0 && (
        <span className="fleet-group-chip is-attention" title={t('campaign.attentionTitle', { count: group.attentionItems.length })}>
          <Icon name="warning" size={11} />
          {group.attentionItems.length}
        </span>
      )}
    </span>
  );
}

export function TaskFleetTree({
  hosts,
  hostRegistrations = [],
  tasks,
  activeTaskId,
  onSelectTask,
  registrations = [],
  onAddTask,
  onEditTask,
  onRemoveTask,
  onOpenHostSettings,
  isSaving = false,
  activeHostId,
  onSelectHost,
  onConnectHost,
  connectingHostIds = [],
  disabledHostIds = [],
  groups = [],
  viewMode = 'host',
  onChangeViewMode,
  activeGroupId = null,
  onSelectGroup,
  selectionMode = false,
  selectedTaskIds,
  onToggleSelectionMode,
  onToggleTaskSelection,
  onQuickSelect,
  collapsedKeys,
  onToggleCollapsed,
}: TaskFleetTreeProps) {
  const { locale, t } = useI18n();
  const [ownCollapsed, setOwnCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const collapsed = collapsedKeys ?? ownCollapsed;
  const effectiveMode = effectiveFleetViewMode(viewMode, Boolean(onChangeViewMode));
  const sections = useMemo(() => buildSections(effectiveMode, hosts, tasks, groups), [effectiveMode, hosts, tasks, groups]);
  const hostLabels = useMemo(() => new Map(hostRegistrations.map((host) => [host.hostId, host.label || host.hostId])), [hostRegistrations]);
  const registrationById = useMemo(() => new Map(registrations.map((item) => [item.taskId, item])), [registrations]);
  const selected = selectedTaskIds ?? EMPTY_SET;
  const canSelect = Boolean(onToggleTaskSelection);

  const toggleCollapsed = (key: string) => {
    if (onToggleCollapsed) {
      onToggleCollapsed(key);
      return;
    }
    setOwnCollapsed((previous) => toggleKey(previous, key));
  };

  // One visible order for Shift ranges and the Ctrl+1~9 hints (App derives its shortcut targets
  // from the same `fleetTaskOrder(..., collapsed)` call).
  const orderedVisibleIds = useMemo(
    () => fleetTaskOrder(effectiveMode, hosts, tasks, groups, collapsed).map((task) => task.taskId),
    [effectiveMode, hosts, tasks, groups, collapsed],
  );
  const shortcutIndexById = useMemo(
    () => new Map(orderedVisibleIds.slice(0, 9).map((taskId, index) => [taskId, index + 1])),
    [orderedVisibleIds],
  );

  const onlineCount = hosts.filter((h) => h.connection === 'connected').length;
  const runningCount = tasks.filter((item) => item.lifecycle === 'running').length;
  const activeTaskGroupId = activeTaskId
    ? groups.find((group) => group.members.some((member) => member.task.taskId === activeTaskId))?.groupId ?? null
    : null;
  const scopeGroupId = activeGroupId ?? activeTaskGroupId;

  const renderTask = (task: TaskSnapshot, options: { showHost?: boolean } = {}) => {
    const shortcutIndex = shortcutIndexById.get(task.taskId);
    const shortcutHint = shortcutIndex !== undefined ? `Ctrl+${shortcutIndex}` : null;
    const isActive = task.taskId === activeTaskId && !activeGroupId;
    const badge = getLifecycleBadge(task.lifecycle, locale);
    const isStale = task.freshness === 'stale';
    const registration = registrationById.get(task.taskId);
    const label = registration?.label || task.taskId;
    const rightMetric = summarizeTaskMetric(task, registration?.enabled !== false, t('sidebar.disabledTag'));
    const waiting = getWaitingBadge(task, registration, t);
    const isChecked = selected.has(task.taskId);
    const hostLabel = hostLabels.get(task.hostId) ?? task.hostId;

    const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
      const modifier = event.shiftKey || event.ctrlKey || event.metaKey;
      if (canSelect && (selectionMode || modifier)) {
        event.preventDefault();
        onToggleTaskSelection!(task.taskId, { shiftKey: event.shiftKey, orderedVisibleIds });
        return;
      }
      onSelectTask(task.taskId);
    };

    return (
      <div
        key={task.taskId}
        className={`fleet-task-row ${selectionMode && canSelect ? 'is-selectable' : ''} ${isChecked ? 'is-checked' : ''}`.trim()}
      >
        {selectionMode && canSelect && (
          <input
            type="checkbox"
            className="fleet-task-check"
            checked={isChecked}
            aria-label={t('sidebar.selectTaskAria', { label })}
            onChange={() => undefined}
            onClick={(event) => {
              event.stopPropagation();
              onToggleTaskSelection!(task.taskId, { shiftKey: event.shiftKey, orderedVisibleIds });
            }}
          />
        )}
        <button
          type="button"
          role="treeitem"
          aria-selected={isActive}
          className={`fleet-task-item ${isActive ? 'is-active' : ''}`}
          onClick={handleClick}
          title={shortcutHint ? `${label} (${shortcutHint})` : label}
        >
          <div className="task-item-main">
            <span className="task-item-name" title={label}>
              {label}
            </span>
            {rightMetric && <span className="task-item-right">{rightMetric}</span>}
          </div>

          <div className="task-item-meta">
            <span className={`task-badge ${badge.className}`}>
              <span className={`lifecycle-dot ${badge.pulse ? 'is-pulsing' : ''}`} />
              {badge.text}
            </span>
            {waiting && (
              <span className={`task-badge task-waiting-badge is-${waiting.phase}`} title={waiting.tooltip}>
                <Icon name={waiting.phase === 'countdown' ? 'timer' : waiting.phase === 'starting' ? 'play' : 'hourglass'} size={10} />
                <span className="tabular-num">{waiting.text}</span>
              </span>
            )}
            {options.showHost && <span className="task-host-tag" title={task.hostId}>{hostLabel}</span>}
            {isStale && (
              <span
                className="task-stale-tag"
                title={`${t('drawer.observedAtLabel')}: ${formatTimestamp(task.statusObservedAt)}`}
              >
                {t('app.stale')}
              </span>
            )}
          </div>
        </button>
        {registration && onEditTask && onRemoveTask && !selectionMode && (
          <TaskActions
            label={label}
            disabled={isSaving}
            onEdit={() => onEditTask(task.taskId)}
            onRemove={() => onRemoveTask(task.taskId)}
          />
        )}
      </div>
    );
  };

  const renderCluster = (item: Extract<FleetItem, { kind: 'cluster' }>) => {
    const isCollapsed = collapsed.has(item.key);
    const isGroupActive = activeGroupId === item.group.groupId;
    return (
      <div key={item.key} className={`fleet-cluster ${isCollapsed ? 'is-collapsed' : ''}`} role="group" aria-label={item.group.label}>
        <div className={`fleet-cluster-header ${isGroupActive ? 'is-active' : ''}`}>
          <button
            type="button"
            className="fleet-collapse-btn"
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? t('sidebar.groupExpandAria', { label: item.group.label }) : t('sidebar.groupCollapseAria', { label: item.group.label })}
            onClick={() => toggleCollapsed(item.key)}
          >
            <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} size={12} />
          </button>
          <button
            type="button"
            className="fleet-cluster-select"
            aria-pressed={isGroupActive}
            aria-label={t('sidebar.openGroupAria', { label: item.group.label })}
            title={item.group.label}
            disabled={!onSelectGroup}
            onClick={() => onSelectGroup?.(item.group.groupId)}
          >
            <Icon name="layers" size={12} />
            <span className="fleet-cluster-name">{item.group.label}</span>
            <span className="fleet-cluster-count tabular-num">{item.tasks.length}</span>
          </button>
        </div>
        {!isCollapsed && <div className="fleet-tasks-list fleet-cluster-tasks">{item.tasks.map((task) => renderTask(task))}</div>}
      </div>
    );
  };

  const renderHostSection = (section: FleetSection) => {
    const host = section.host!;
    const isConnected = host.connection === 'connected';
    const isDisconnected = host.connection === 'disconnected';
    const isConnecting = connectingHostIds.includes(host.hostId) || host.connection === 'connecting';
    const isDisabled = disabledHostIds.includes(host.hostId);
    const hostReg = hostRegistrations.find((r) => r.hostId === host.hostId);
    const displayName = hostReg?.label || host.hostId;
    const showSubId = displayName !== host.hostId;

    return (
      <div key={section.key} className="fleet-host-group" role="group" aria-label={displayName}>
        <div className="fleet-host-header">
          <button
            type="button"
            className="fleet-host-select"
            onClick={() => onSelectHost?.(host.hostId)}
            aria-label={t('sidebar.selectHost', { hostId: host.hostId })}
            aria-pressed={activeHostId === host.hostId}
            title={`${displayName} (${host.hostId})`}
          >
            <span className="platform-badge">{host.kind.toUpperCase()}</span>
            <strong className="host-name">{displayName}</strong>
            <span
              className={`host-status-dot ${
                isConnected
                  ? 'dot-connected'
                  : isDisconnected
                    ? 'dot-disconnected'
                    : isConnecting
                      ? 'dot-connecting'
                      : 'dot-unobserved'
              }`}
              title={host.connection}
            />
          </button>
          {onAddTask && (
            <button
              type="button"
              className="fleet-icon-button fleet-host-add"
              aria-label={t('sidebar.addTaskToHost', { hostId: host.hostId })}
              title={t('sidebar.addTask')}
              disabled={isSaving}
              onClick={() => onAddTask(host.hostId)}
            >
              <Icon name="plus" size={13} />
            </button>
          )}
        </div>

        {(showSubId || (onConnectHost && !isConnected && !isDisabled)) && (
          <div className="fleet-host-subrow">
            <button
              type="button"
              className="fleet-host-address"
              onClick={() => onSelectHost?.(host.hostId)}
              aria-label={t('sidebar.viewHost', { hostId: host.hostId })}
            >
              {host.hostId}
            </button>
            {onConnectHost && !isConnected && !isDisabled && (
              <button
                type="button"
                className="fleet-host-connect btn btn-ghost btn-xs"
                disabled={isConnecting}
                aria-label={t('sidebar.connectHost', { hostId: host.hostId })}
                onClick={() => onConnectHost(host.hostId)}
              >
                {isConnecting ? t('header.hostConnecting') : t('header.hostConnect')}
              </button>
            )}
          </div>
        )}

        {section.items.length === 0 ? (
          <div className="fleet-empty-host">{t('sidebar.emptyHost')}</div>
        ) : (
          <div className="fleet-tasks-list">
            {section.items.map((item) => (item.kind === 'task' ? renderTask(item.task) : renderCluster(item)))}
          </div>
        )}
      </div>
    );
  };

  const renderGroupSection = (section: FleetSection) => {
    const group = section.group!;
    const isCollapsed = collapsed.has(section.key);
    const isGroupActive = activeGroupId === group.groupId;
    return (
      <div key={section.key} className={`fleet-host-group fleet-group-section ${isCollapsed ? 'is-collapsed' : ''}`} role="group" aria-label={group.label}>
        <div className={`fleet-group-header ${isGroupActive ? 'is-active' : ''}`}>
          <button
            type="button"
            className="fleet-collapse-btn"
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? t('sidebar.groupExpandAria', { label: group.label }) : t('sidebar.groupCollapseAria', { label: group.label })}
            onClick={() => toggleCollapsed(section.key)}
          >
            <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} size={12} />
          </button>
          <button
            type="button"
            className="fleet-group-select"
            aria-pressed={isGroupActive}
            aria-label={t('sidebar.openGroupAria', { label: group.label })}
            title={group.label}
            disabled={!onSelectGroup}
            onClick={() => onSelectGroup?.(group.groupId)}
          >
            <span className="fleet-group-title">
              <Icon name="layers" size={12} />
              <strong className="host-name">{group.label}</strong>
            </span>
            <GroupChips group={group} />
          </button>
        </div>
        {!isCollapsed && (
          <div className="fleet-tasks-list">{section.items.map((item) => (item.kind === 'task' ? renderTask(item.task, { showHost: true }) : renderCluster(item)))}</div>
        )}
      </div>
    );
  };

  const renderStandaloneSection = (section: FleetSection) => (
    <div key={section.key} className="fleet-host-group fleet-standalone-section" role="group" aria-label={t('sidebar.standaloneTasks')}>
      <div className="fleet-standalone-header">
        <Icon name="boxes" size={12} />
        <span>{t('sidebar.standaloneTasks')}</span>
        <span className="tabular-num">{section.items.length}</span>
      </div>
      <div className="fleet-tasks-list">
        {section.items.map((item) => (item.kind === 'task' ? renderTask(item.task, { showHost: true }) : renderCluster(item)))}
      </div>
    </div>
  );

  const presets: { preset: QuickSelectPreset; label: string; scope?: string; disabled?: boolean }[] = [
    { preset: 'completed', label: t('batch.presetCompleted') },
    { preset: 'failed', label: t('batch.presetFailed') },
    { preset: 'group', label: t('batch.presetGroup'), scope: scopeGroupId ?? undefined, disabled: !scopeGroupId },
    { preset: 'host', label: t('batch.presetHost'), scope: activeHostId ?? undefined, disabled: !activeHostId },
    { preset: 'clear', label: t('batch.presetClear'), disabled: selected.size === 0 },
  ];

  return (
    <nav className={`task-fleet-panel${selectionMode ? ' is-selecting' : ''}`} aria-label={t('sidebar.ariaLabel')}>
      <div className="fleet-header">
        <span className="fleet-title">{t('sidebar.title')}</span>
        <div className="fleet-header-actions">
          {onToggleSelectionMode && (
            <button
              type="button"
              className={`fleet-icon-button fleet-select-toggle ${selectionMode ? 'is-active' : ''}`}
              aria-label={selectionMode ? t('sidebar.exitMultiSelect') : t('sidebar.multiSelectAria')}
              aria-pressed={selectionMode}
              title={selectionMode ? t('sidebar.exitMultiSelect') : t('sidebar.multiSelect')}
              onClick={onToggleSelectionMode}
            >
              <Icon name="listChecks" size={15} />
            </button>
          )}
          {onAddTask && (
            <button
              type="button"
              className="fleet-icon-button"
              aria-label={t('sidebar.addTask')}
              title={t('sidebar.addTask')}
              disabled={isSaving}
              onClick={() => onAddTask()}
            >
              <Icon name="plus" size={15} />
            </button>
          )}
        </div>
      </div>

      {onChangeViewMode && (
        <div className="fleet-view-switch">
          <div className="segmented-control" role="group" aria-label={t('sidebar.viewModeAria')}>
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={effectiveMode === 'host'}
              onClick={() => onChangeViewMode('host')}
            >
              <Icon name="server" size={12} />
              {t('sidebar.viewByHost')}
            </button>
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={effectiveMode === 'group'}
              onClick={() => onChangeViewMode('group')}
            >
              <Icon name="layers" size={12} />
              {t('sidebar.viewByGroup')}
            </button>
          </div>
        </div>
      )}

      {selectionMode && canSelect && (
        <div className="fleet-select-bar" role="toolbar" aria-label={t('sidebar.quickSelectLabel')}>
          <div className="fleet-select-head">
            <strong className="tabular-num">{t('sidebar.selectedCount', { count: selected.size })}</strong>
            {onToggleSelectionMode && (
              <button
                type="button"
                className="btn btn-ghost btn-icon-only btn-xs"
                aria-label={t('sidebar.exitMultiSelect')}
                title={t('sidebar.exitMultiSelect')}
                onClick={onToggleSelectionMode}
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
          {onQuickSelect && (
            <div className="fleet-select-presets">
              {presets.map(({ preset, label, scope, disabled }) => (
                <button
                  key={preset}
                  type="button"
                  className="fleet-preset-chip"
                  disabled={disabled}
                  onClick={() => onQuickSelect(preset, scope)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <span className="fleet-select-hint">{t('sidebar.selectHint')}</span>
        </div>
      )}

      <div className="fleet-tree" role="tree" aria-multiselectable={selectionMode || undefined}>
        {effectiveMode === 'group' && groups.length === 0 && (
          <div className="fleet-group-empty">
            <strong>{t('sidebar.groupEmpty')}</strong>
            <span>{t('sidebar.groupEmptyHint')}</span>
          </div>
        )}
        {sections.map((section) =>
          section.kind === 'host'
            ? renderHostSection(section)
            : section.kind === 'group'
              ? renderGroupSection(section)
              : renderStandaloneSection(section),
        )}
      </div>

      <div className="fleet-footer">
        <div className="fleet-footer-stats tabular-num">
          <strong>{t('sidebar.footerHostsOnline', { online: onlineCount, total: hosts.length })}</strong>
          <span>{t('sidebar.footerRunning', { count: runningCount })}</span>
        </div>
        {onOpenHostSettings && (
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            onClick={onOpenHostSettings}
            title={t('sidebar.addHostQuick')}
          >
            <Icon name="plus" size={12} />
            <span>{t('sidebar.addHostQuick')}</span>
          </button>
        )}
      </div>
    </nav>
  );
}

/** Toggles one collapsed key, returning a new set. */
export function toggleKey(previous: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(previous);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}
