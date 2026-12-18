import React, { useEffect, useRef, useState } from 'react';
import type { Registry, TaskSnapshot } from '../../shared/contracts';
import {
  skippedAutoStartNotice,
  type NoticeTask,
  type RegistryMutationController,
  type RegistryMutationNotice,
} from '../hooks/useRegistryMutation';
import { useI18n } from '../i18n';
import { reconcileFailureMessage, type ReconcileTaskRef } from '../utils/reconcile-errors';
import { BatchAutoStartModal } from './BatchAutoStartModal';
import { BatchConfirmModal } from './BatchConfirmModal';
import { BatchGroupModal } from './BatchGroupModal';
import { ForceLocalReconcileModal } from './ForceLocalReconcileModal';
import { Icon, type IconName } from './Icon';
import type { QuickSelectPreset } from './TaskFleetTree';

export type BatchActionKind = 'delete' | 'group' | 'rearm' | 'disable_autostart' | 'autostart';

export interface BatchRequest {
  kind: BatchActionKind;
  taskIds: string[];
  /**
   * Group the request was opened for (cockpit actions, pop-out window). `undefined` marks a
   * selection-scoped request. A scoped request is only submitted while that group is still shown.
   */
  sourceGroupId?: string | null;
}

/** Extra plan output a batch modal hands to the host along with the next registry. */
export interface BatchConfirmMeta {
  updatedIds: string[];
  /**
   * Running tasks whose live attempt the backend must adopt instead of cancelling and re-arming
   * (re-arm with "refresh running", and parameter edits of running tasks).
   */
  guardRefreshTaskIds?: string[];
}

export function batchRequestInScope(request: BatchRequest, scopeGroupId: string | null | undefined): boolean {
  return request.sourceGroupId === undefined || request.sourceGroupId === (scopeGroupId ?? null);
}

export interface BatchActionBarProps {
  count: number;
  busy?: boolean;
  onAction: (kind: BatchActionKind) => void;
  onQuickSelect: (preset: QuickSelectPreset) => void;
  canSelectGroup?: boolean;
  canSelectHost?: boolean;
  onExit: () => void;
}

/** Docked bottom batch toolbar: it shrinks the workspace instead of covering the log footer. */
export function BatchActionBar({
  count,
  busy = false,
  onAction,
  onQuickSelect,
  canSelectGroup = false,
  canSelectHost = false,
  onExit,
}: BatchActionBarProps) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [menuOpen]);

  const presets: { preset: QuickSelectPreset; label: string; disabled?: boolean }[] = [
    { preset: 'completed', label: t('batch.presetCompleted') },
    { preset: 'failed', label: t('batch.presetFailed') },
    { preset: 'group', label: t('batch.presetGroup'), disabled: !canSelectGroup },
    { preset: 'host', label: t('batch.presetHost'), disabled: !canSelectHost },
    { preset: 'clear', label: t('batch.presetClear'), disabled: count === 0 },
  ];
  const none = count === 0;
  const actions: { kind: BatchActionKind; icon: IconName; label: string; variant: string }[] = [
    { kind: 'delete', icon: 'trash', label: t('batch.actionDelete'), variant: 'btn-danger' },
    { kind: 'group', icon: 'group', label: t('batch.actionGroup'), variant: 'btn-secondary' },
    { kind: 'rearm', icon: 'restart', label: t('batch.actionRearm'), variant: 'btn-secondary' },
    { kind: 'disable_autostart', icon: 'powerOff', label: t('batch.actionDisable'), variant: 'btn-secondary' },
    { kind: 'autostart', icon: 'sliders', label: t('batch.actionAutoStart'), variant: 'btn-secondary' },
  ];

  return (
    <div className="batch-action-bar" role="toolbar" aria-label={t('batch.barAria')}>
      <div className="batch-bar-count tabular-num" aria-live="polite">
        <Icon name="listChecks" size={14} />
        <strong>{t('batch.selectedCount', { count })}</strong>
      </div>

      <div className="batch-quick-wrap" ref={menuRef}>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((value) => !value)}
        >
          <span>{t('batch.quickSelect')}</span>
          <Icon name={menuOpen ? 'chevronDown' : 'chevronUp'} size={12} />
        </button>
        {menuOpen && (
          <div
            role="menu"
            aria-label={t('batch.quickSelect')}
            className="fleet-task-menu batch-quick-menu"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                setMenuOpen(false);
              }
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
                const next = items.indexOf(document.activeElement as HTMLElement) + (event.key === 'ArrowDown' ? 1 : -1);
                items[(next + items.length) % items.length]?.focus();
              }
            }}
          >
            {presets.map(({ preset, label, disabled }) => (
              <button
                key={preset}
                type="button"
                role="menuitem"
                disabled={disabled}
                onClick={() => {
                  setMenuOpen(false);
                  onQuickSelect(preset);
                }}
              >
                <span>{label}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <span className="batch-bar-divider" aria-hidden="true" />

      <div className="batch-bar-actions">
        {actions.map(({ kind, icon, label, variant }) => (
          <button
            key={kind}
            type="button"
            className={`btn ${variant} btn-sm`}
            aria-label={label}
            title={label}
            disabled={busy || none}
            onClick={() => onAction(kind)}
          >
            <Icon name={icon} size={13} />
            <span className="batch-btn-label">{label}</span>
          </button>
        ))}
      </div>

      <button
        type="button"
        className="btn btn-ghost btn-icon-only batch-bar-exit"
        aria-label={t('batch.exit')}
        title={t('batch.exitHint')}
        onClick={onExit}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

export interface BatchModalHostProps {
  request: BatchRequest | null;
  registry: Registry | null;
  snapshotTasks: readonly TaskSnapshot[];
  mutation: RegistryMutationController;
  /** Group currently shown by the window; scoped requests are re-verified against it on submit. */
  scopeGroupId?: string | null;
  onClose: () => void;
  /** Runs after the registry was saved (directly or after the force-local confirmation). */
  onCompleted: (request: BatchRequest, meta: BatchConfirmMeta) => void;
}

/** Renders the batch modal for `request` plus the shared offline force-local confirmation. */
export function BatchModalHost({ request, registry, snapshotTasks, mutation, scopeGroupId, onClose, onCompleted }: BatchModalHostProps) {
  const { t } = useI18n();
  const { setError } = mutation;
  // The request whose save is parked behind the force-local confirmation.
  const forceLocalRequest = useRef<BatchRequest | null>(null);
  // A newly opened dialog starts clean; closing keeps a stale-scope message visible to the window.
  useEffect(() => {
    if (request) setError(null);
  }, [request, setError]);

  const rejectStale = () => {
    onClose();
    setError(t('batch.scopeChanged'));
  };

  const confirm = async (next: Registry, meta: BatchConfirmMeta) => {
    if (!request || !registry) return;
    const current = request;
    // Never apply a dialog opened for one group while another group is shown.
    if (!batchRequestInScope(current, scopeGroupId)) {
      rejectStale();
      return;
    }
    const previous = registry;
    const guardIds = meta.guardRefreshTaskIds ?? [];
    const action = current.kind === 'autostart' ? 'autostart' : 'rearm';
    // Every updated task is checked against the saved arms: a parameter edit may meet a task that
    // started running after the preview, and a re-arm of a non-running task can be refused too.
    const guarded = new Set(guardIds);
    const checkedIds = action === 'autostart' ? meta.updatedIds : guardIds;
    const idleIds = action === 'rearm' ? meta.updatedIds.filter((taskId) => !guarded.has(taskId)) : [];
    mutation.setNotice(null);
    const outcome = await mutation.mutate(next, {
      // Kept on the force-local retry as well (the mutation adds `forceLocal` to these options).
      saveOptions: guardIds.length > 0 ? { guardRefreshTaskIds: guardIds } : undefined,
      baseRegistry: previous,
      onSuccess: (saved) => {
        mutation.setNotice(skippedAutoStartNotice(previous, next, saved, { action, checkedIds, idleIds }));
        onCompleted(current, meta);
      },
      // Persisted, but a guard transfer is unresolved: the notice says so; the dialog is done.
      onCommitted: () => onCompleted(current, meta),
    });
    if (outcome === 'force_local_pending') forceLocalRequest.current = current;
    // A force-local prompt replaces the batch modal; it completes (or cancels) on its own.
    if (outcome !== 'failed') onClose();
  };

  const confirmForceLocal = () => {
    const parked = forceLocalRequest.current;
    if (parked && !batchRequestInScope(parked, scopeGroupId)) {
      mutation.cancelForceLocal();
      setError(t('batch.scopeChanged'));
      return;
    }
    void mutation.confirmForceLocal();
  };

  let modal: React.ReactNode = null;
  if (request && registry) {
    const common = {
      taskIds: request.taskIds,
      registry,
      busy: mutation.busy,
      error: mutation.error,
      onCancel: () => {
        setError(null);
        onClose();
      },
      onConfirm: (next: Registry, meta: BatchConfirmMeta) => void confirm(next, meta),
    };
    if (request.kind === 'group') modal = <BatchGroupModal {...common} />;
    else if (request.kind === 'autostart') modal = <BatchAutoStartModal {...common} snapshotTasks={snapshotTasks} />;
    else modal = <BatchConfirmModal {...common} kind={request.kind} snapshotTasks={snapshotTasks} />;
  }

  return (
    <>
      {modal}
      {mutation.pendingForceLocal && (
        <ForceLocalReconcileModal
          taskCount={mutation.pendingForceLocal.taskCount}
          unresolvedRestores={mutation.pendingForceLocal.unresolvedRestores}
          busy={mutation.forceLocalBusy}
          error={mutation.forceLocalError}
          onCancel={mutation.cancelForceLocal}
          onConfirm={confirmForceLocal}
        />
      )}
    </>
  );
}

/** Batch error shown at window level when no group cockpit is on screen to display it. */
export function BatchErrorBanner({ error, onDismiss }: { error: string | null; onDismiss: () => void }) {
  const { t } = useI18n();
  if (!error) return null;
  return (
    <div className="global-error-banner alert alert-danger" role="alert">
      <span>{error}</span>
      <button type="button" className="btn btn-secondary btn-xs" onClick={onDismiss}>
        {t('batch.noticeDismiss')}
      </button>
    </div>
  );
}

function NoticeTaskList({ tasks, label }: { tasks: readonly (NoticeTask | ReconcileTaskRef)[]; label: string }) {
  return (
    <ul className="batch-result-list" aria-label={label}>
      {tasks.map((task) => (
        <li key={task.taskId}>
          <span className="batch-task-name">{task.label}</span>
          {task.label !== task.taskId && <code className="batch-task-id">{task.taskId}</code>}
          {task.hostLabel && <span className="batch-task-host">{task.hostLabel}</span>}
        </li>
      ))}
    </ul>
  );
}

type SkippedNotice = Extract<RegistryMutationNotice, { kind: 'guard_refresh_skipped' }>;

/** One titled list per kind of skip: running guard refreshes, idle re-arms, parameter or editor edits. */
function skippedSections(notice: SkippedNotice): { key: string; tasks: NoticeTask[]; total: number }[] {
  const lead = notice.action === 'autostart' ? 'paramSkipped' : notice.action === 'edit' ? 'editSkipped' : 'guardSkipped';
  const sections = notice.tasks.length > 0 ? [{ key: lead, tasks: notice.tasks, total: notice.requestedCount }] : [];
  if (notice.idleSkipped && notice.idleSkipped.tasks.length > 0) {
    sections.push({ key: 'rearmSkipped', tasks: notice.idleSkipped.tasks, total: notice.idleSkipped.requestedCount });
  }
  return sections;
}

/**
 * Persistent banner for a save that did not fully apply: tasks whose previous rule and arm were
 * kept (a confirmed, harmless skip), or — never presented as a skip — guard transfers / restores
 * whose remote outcome is unresolved, stating whether the registry change was committed or aborted.
 */
export function BatchResultNotice({ notice, onDismiss }: { notice: RegistryMutationNotice | null; onDismiss: () => void }) {
  const { locale, t } = useI18n();
  if (!notice) return null;
  if (notice.kind === 'reconcile_unresolved') {
    const { report } = notice;
    return (
      <div
        className={`alert ${report.committed ? 'alert-warning' : 'alert-danger'} batch-result-notice is-reconcile`}
        role="alert"
        data-reconcile-code={report.code}
        data-reconcile-state={report.committed ? 'committed' : 'aborted'}
      >
        <Icon name="warning" size={14} />
        <div className="batch-result-copy">
          <strong>{t(report.committed ? 'batch.reconcileCommittedTitle' : 'batch.reconcileAbortedTitle')}</strong>
          <span>{reconcileFailureMessage(locale, report)}</span>
          {report.transfers.length > 0 && (
            <>
              <span className="batch-result-heading">{t('batch.reconcileTransfersHeading', { count: report.transfers.length })}</span>
              <NoticeTaskList tasks={report.transfers} label={t('batch.reconcileTransfersAria')} />
            </>
          )}
          {report.restores.length > 0 && (
            <>
              <span className="batch-result-heading">{t('batch.reconcileRestoresHeading', { count: report.restores.length })}</span>
              <NoticeTaskList tasks={report.restores} label={t('batch.reconcileRestoresAria')} />
            </>
          )}
        </div>
        <button type="button" className="btn btn-ghost btn-xs" onClick={onDismiss}>
          {t('batch.noticeDismiss')}
        </button>
      </div>
    );
  }
  const sections = skippedSections(notice);
  if (sections.length === 0) return null;
  return (
    <div className="alert alert-warning batch-result-notice" role="alert" data-notice-action={notice.action ?? 'rearm'}>
      <Icon name="warning" size={14} />
      <div className="batch-result-copy">
        {sections.map(({ key, tasks, total }, index) => (
          <React.Fragment key={key}>
            <strong className={index > 0 ? 'batch-result-subtitle' : undefined}>
              {t(`batch.${key}Title`, { count: tasks.length, total })}
            </strong>
            <span>
              {t(`batch.${key}Body`)}
              {key === 'editSkipped' && notice.scopeKept ? `${locale === 'en-US' ? ' ' : ''}${t('batch.editSkippedScopeKept')}` : ''}
            </span>
            <NoticeTaskList tasks={tasks} label={t(`batch.${key}ListAria`)} />
          </React.Fragment>
        ))}
      </div>
      <button type="button" className="btn btn-ghost btn-xs" onClick={onDismiss}>
        {t('batch.noticeDismiss')}
      </button>
    </div>
  );
}
