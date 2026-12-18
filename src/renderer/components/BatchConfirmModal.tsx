import React, { useMemo, useState } from 'react';
import type { Registry, TaskSnapshot } from '../../shared/contracts';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useI18n } from '../i18n';
import {
  buildBatchDisableAutoStartRegistry,
  buildBatchRearmRegistry,
  buildBatchRemoveRegistry,
  countLifecycleBuckets,
  snapshotLookup,
  type BatchSkippedTask,
  type LifecycleBucket,
} from '../utils/batch-registry';
import { Icon, type IconName } from './Icon';

export function BatchDialogShell({
  titleId,
  title,
  icon,
  iconClass,
  busy,
  wide = false,
  onClose,
  children,
  footer,
}: {
  titleId: string;
  title: string;
  icon: IconName;
  iconClass?: string;
  busy: boolean;
  wide?: boolean;
  onClose: () => void;
  children: React.ReactNode;
  footer: React.ReactNode;
}) {
  const { t } = useI18n();
  const ref = useFocusTrap(true, () => {
    if (!busy) onClose();
  });
  return (
    <div className="modal-overlay" onClick={() => !busy && onClose()}>
      <div
        ref={ref}
        className={`modal-container batch-modal ${wide ? 'is-wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id={titleId} className="modal-title confirm-modal-title">
            <Icon name={icon} size={16} className={iconClass} />
            <span>{title}</span>
          </h2>
          <button type="button" className="btn btn-ghost btn-icon-only" onClick={onClose} disabled={busy} aria-label={t('app.close')}>
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="modal-body batch-modal-body">{children}</div>
        <div className="modal-footer">{footer}</div>
      </div>
    </div>
  );
}

export function BatchTaskList({
  taskIds,
  registry,
  hostLabel,
  label,
  limit = 40,
}: {
  taskIds: readonly string[];
  registry: Registry;
  hostLabel: (hostId: string) => string;
  label: string;
  limit?: number;
}) {
  const { t } = useI18n();
  const byId = new Map(registry.tasks.map((task) => [task.taskId, task]));
  const shown = taskIds.slice(0, limit);
  return (
    <div className="batch-task-list-wrap">
      <span className="batch-task-list-label">{label}</span>
      <ul className="batch-task-list" aria-label={label}>
        {shown.map((id) => {
          const task = byId.get(id);
          return (
            <li key={id}>
              <span className="batch-task-name">{task?.label || id}</span>
              <span className="batch-task-host">{task ? hostLabel(task.hostId) : ''}</span>
            </li>
          );
        })}
      </ul>
      {taskIds.length > shown.length && <span className="batch-task-more">{t('batch.moreTasks', { count: taskIds.length - shown.length })}</span>}
    </div>
  );
}

export function SkipSummary({ skipped }: { skipped: readonly BatchSkippedTask[] }) {
  const { t } = useI18n();
  const counts = new Map<BatchSkippedTask['reason'], number>();
  for (const item of skipped) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
  if (counts.size === 0) return null;
  return (
    <ul className="batch-skip-list">
      {[...counts].map(([reason, count]) => (
        <li key={reason}>
          <Icon name="info" size={12} />
          <span>{t(`batch.skip_${reason}`, { count })}</span>
        </li>
      ))}
    </ul>
  );
}

const BUCKET_ORDER: LifecycleBucket[] = ['completed', 'failed', 'running', 'waiting', 'other'];

export type BatchConfirmKind = 'delete' | 'rearm' | 'disable_autostart';

export interface BatchConfirmModalProps {
  kind: BatchConfirmKind;
  taskIds: string[];
  registry: Registry;
  snapshotTasks: readonly TaskSnapshot[];
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  /** Receives the next registry to persist in one atomic save. */
  onConfirm: (next: Registry, meta: { updatedIds: string[] }) => void;
}

export function BatchConfirmModal({ kind, taskIds, registry, snapshotTasks, busy, error, onCancel, onConfirm }: BatchConfirmModalProps) {
  const { t } = useI18n();
  const [includeRunning, setIncludeRunning] = useState(false);
  const snapshots = useMemo(() => snapshotLookup(snapshotTasks as TaskSnapshot[]), [snapshotTasks]);
  const hostLabels = new Map(registry.hosts.map((host) => [host.hostId, host.label || host.hostId]));
  const hostLabel = (hostId: string) => hostLabels.get(hostId) ?? hostId;
  const existingIds = taskIds.filter((id) => registry.tasks.some((task) => task.taskId === id));

  if (kind === 'delete') {
    const buckets = countLifecycleBuckets(existingIds, snapshots);
    const next = buildBatchRemoveRegistry(registry, existingIds);
    return (
      <BatchDialogShell
        titleId="batch-delete-title"
        title={t('batch.deleteTitle', { count: existingIds.length })}
        icon="trash"
        iconClass="text-danger"
        busy={busy}
        onClose={onCancel}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
              {t('app.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy || existingIds.length === 0}
              onClick={() => onConfirm(next, { updatedIds: existingIds })}
            >
              {busy ? t('batch.saving') : t('batch.deleteConfirm', { count: existingIds.length })}
            </button>
          </>
        }
      >
        <p className="confirm-modal-copy">
          {t('batch.deleteSummary', { count: existingIds.length })}
          <span className="batch-bucket-row tabular-num">
            {BUCKET_ORDER.filter((bucket) => buckets[bucket] > 0).map((bucket) => (
              <span key={bucket} className={`batch-bucket is-${bucket}`}>
                {t(`batch.bucket_${bucket}`, { count: buckets[bucket] })}
              </span>
            ))}
          </span>
        </p>
        <div className="alert alert-info batch-safety-note" role="note">
          <Icon name="shield" size={14} />
          <span>{t('batch.deleteSafety')}</span>
        </div>
        {buckets.running > 0 && (
          <div className="alert alert-warning" role="alert">
            <Icon name="warning" size={14} />
            <span>{t('batch.deleteRunningWarning', { count: buckets.running })}</span>
          </div>
        )}
        <BatchTaskList taskIds={existingIds} registry={registry} hostLabel={hostLabel} label={t('batch.affectedTasks')} />
        {error && (
          <div className="alert alert-danger" role="alert">
            <span>{error}</span>
          </div>
        )}
      </BatchDialogShell>
    );
  }

  if (kind === 'rearm') {
    const plan = buildBatchRearmRegistry(registry, existingIds, snapshots, { includeRunning });
    const runningEligible = buildBatchRearmRegistry(registry, existingIds, snapshots, { includeRunning: true }).updatedIds.length - plan.updatedIds.length;
    return (
      <BatchDialogShell
        titleId="batch-rearm-title"
        title={t('batch.rearmTitle')}
        icon="restart"
        iconClass="text-warning"
        busy={busy}
        onClose={onCancel}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
              {t('app.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || plan.updatedIds.length === 0}
              onClick={() => onConfirm(plan.registry, { updatedIds: plan.updatedIds })}
            >
              {busy ? t('batch.saving') : t('batch.rearmConfirm', { count: plan.updatedIds.length })}
            </button>
          </>
        }
      >
        <p className="confirm-modal-copy">
          {plan.updatedIds.length > 0 ? t('batch.rearmSummary', { count: plan.updatedIds.length }) : t('batch.rearmNothing')}
        </p>
        {plan.skippedRunningIds.length > 0 && (
          <div className="alert alert-info" role="note">
            <span>{t('batch.rearmSkippedRunning', { count: plan.skippedRunningIds.length })}</span>
          </div>
        )}
        <SkipSummary skipped={plan.skipped.filter((item) => item.reason !== 'running')} />
        {plan.reenabledIds.length > 0 && (
          <div className="alert alert-warning" role="note">
            <span>{t('batch.rearmReenabled', { count: plan.reenabledIds.length })}</span>
          </div>
        )}
        {(runningEligible > 0 || includeRunning) && (
          <label className="setting-check-row batch-check-row">
            <input
              type="checkbox"
              checked={includeRunning}
              disabled={busy}
              onChange={(event) => setIncludeRunning(event.target.checked)}
            />
            <span>
              {t('batch.rearmIncludeRunning')}
              <span className="form-hint">{t('batch.rearmIncludeRunningHint')}</span>
            </span>
          </label>
        )}
        {plan.updatedIds.length > 0 && (
          <BatchTaskList taskIds={plan.updatedIds} registry={registry} hostLabel={hostLabel} label={t('batch.affectedTasks')} />
        )}
        {error && (
          <div className="alert alert-danger" role="alert">
            <span>{error}</span>
          </div>
        )}
      </BatchDialogShell>
    );
  }

  const plan = buildBatchDisableAutoStartRegistry(registry, existingIds);
  return (
    <BatchDialogShell
      titleId="batch-disable-title"
      title={t('batch.disableTitle')}
      icon="powerOff"
      iconClass="text-warning"
      busy={busy}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
            {t('app.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy || plan.updatedIds.length === 0}
            onClick={() => onConfirm(plan.registry, { updatedIds: plan.updatedIds })}
          >
            {busy ? t('batch.saving') : t('batch.disableConfirm', { count: plan.updatedIds.length })}
          </button>
        </>
      }
    >
      <p className="confirm-modal-copy">
        {plan.updatedIds.length > 0 ? t('batch.disableSummary', { count: plan.updatedIds.length }) : t('batch.disableNothing')}
      </p>
      <SkipSummary skipped={plan.skipped} />
      {plan.updatedIds.length > 0 && (
        <BatchTaskList taskIds={plan.updatedIds} registry={registry} hostLabel={hostLabel} label={t('batch.affectedTasks')} />
      )}
      {error && (
        <div className="alert alert-danger" role="alert">
          <span>{error}</span>
        </div>
      )}
    </BatchDialogShell>
  );
}
