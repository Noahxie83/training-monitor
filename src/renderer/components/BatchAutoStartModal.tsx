import React, { useMemo, useState } from 'react';
import type { AutoStartConfig, Registry, TaskSnapshot } from '../../shared/contracts';
import { useI18n } from '../i18n';
import {
  BATCH_AUTOSTART_LIMITS,
  buildBatchPatchAutoStartRegistry,
  commonAutoStartValue,
  patchHasChanges,
  snapshotLookup,
  type BatchAutoStartPatch,
} from '../utils/batch-registry';
import type { BatchConfirmMeta } from './BatchActionBar';
import { BatchDialogShell, BatchTaskList, SkipSummary, registryHostLabel } from './BatchConfirmModal';

type NumericField = Exclude<keyof BatchAutoStartPatch, 'retryOnExit'>;

const FIELD_READERS: Record<NumericField, (config: AutoStartConfig) => number | undefined> = {
  minFreeMemoryMiB: (config) => config.minFreeMemoryMiB,
  minFreeDiskMiB: (config) => config.minFreeDiskMiB,
  idleSeconds: (config) => config.idleSeconds,
  maxDevices: (config) => config.gpuSharing?.maxDevices,
  maxWorkersPerDevice: (config) => config.gpuSharing?.maxWorkersPerDevice,
  maxRetries: (config) => config.maxRetries,
  retryBackoffSeconds: (config) => config.retryBackoffSeconds,
};

const FIELD_LABEL_KEYS: Record<NumericField, string> = {
  minFreeMemoryMiB: 'batch.fieldMinFreeMemory',
  minFreeDiskMiB: 'batch.fieldMinFreeDisk',
  idleSeconds: 'batch.fieldIdleSeconds',
  maxDevices: 'batch.fieldMaxDevices',
  maxWorkersPerDevice: 'batch.fieldMaxWorkers',
  maxRetries: 'batch.fieldMaxRetries',
  retryBackoffSeconds: 'batch.fieldRetryBackoff',
};

const SECTIONS: { key: string; fields: NumericField[] }[] = [
  { key: 'batch.sectionThresholds', fields: ['minFreeMemoryMiB', 'minFreeDiskMiB', 'idleSeconds'] },
  { key: 'batch.sectionSharing', fields: ['maxDevices', 'maxWorkersPerDevice'] },
  { key: 'batch.sectionRetry', fields: ['maxRetries', 'retryBackoffSeconds'] },
];

export interface BatchAutoStartModalProps {
  taskIds: string[];
  registry: Registry;
  /** Live task snapshots: running tasks are updated by live-attempt adoption (`guardRefreshTaskIds`). */
  snapshotTasks?: readonly TaskSnapshot[];
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (next: Registry, meta: BatchConfirmMeta) => void;
}

/**
 * Tri-state batch auto-start editor: every blank field keeps each task's current value.
 * The pure planner enforces the safety invariants; this view previews affected/skipped counts.
 */
export function BatchAutoStartModal({ taskIds, registry, snapshotTasks, busy, error, onCancel, onConfirm }: BatchAutoStartModalProps) {
  const { t } = useI18n();
  const [drafts, setDrafts] = useState<Record<NumericField, string>>({
    minFreeMemoryMiB: '',
    minFreeDiskMiB: '',
    idleSeconds: '',
    maxDevices: '',
    maxWorkersPerDevice: '',
    maxRetries: '',
    retryBackoffSeconds: '',
  });
  const [retryOnExit, setRetryOnExit] = useState<'keep' | 'on' | 'off'>('keep');

  const hostKinds = new Map(registry.hosts.map((host) => [host.hostId, host.target.kind]));
  const hostLabel = registryHostLabel(registry);
  const ids = taskIds.filter((id) => registry.tasks.some((task) => task.taskId === id));
  const eligible = registry.tasks.filter(
    (task) => ids.includes(task.taskId) && task.autoStart && hostKinds.get(task.hostId) === 'ssh',
  );

  const { patch, fieldErrors } = useMemo(() => {
    const nextPatch: BatchAutoStartPatch = {};
    const errors: Partial<Record<NumericField, string>> = {};
    for (const field of Object.keys(drafts) as NumericField[]) {
      const raw = drafts[field].trim();
      if (!raw) continue;
      const value = Number(raw);
      const { min, max } = BATCH_AUTOSTART_LIMITS[field];
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
        errors[field] = t('batch.invalidField', { field: t(FIELD_LABEL_KEYS[field]), min, max });
        continue;
      }
      nextPatch[field] = value;
    }
    if (retryOnExit !== 'keep') nextPatch.retryOnExit = retryOnExit === 'on';
    return { patch: nextPatch, fieldErrors: errors };
  }, [drafts, retryOnExit, t]);

  const hasErrors = Object.keys(fieldErrors).length > 0;
  const hasChanges = patchHasChanges(patch);
  // Re-planned on every snapshot, so a task that starts running while the dialog is open is adopted.
  const snapshots = useMemo(() => snapshotLookup(snapshotTasks), [snapshotTasks]);
  const plan = useMemo(
    () => (hasChanges && !hasErrors ? buildBatchPatchAutoStartRegistry(registry, ids, patch, snapshots) : null),
    [registry, taskIds, patch, hasChanges, hasErrors, snapshots], // ids derive from taskIds + registry
  );

  const describeCommon = (field: NumericField): string => {
    const common = commonAutoStartValue(eligible, FIELD_READERS[field]);
    if (common.kind === 'same') return t('batch.currentSame', { value: common.value });
    if (common.kind === 'mixed') return t('batch.currentMixed');
    return t('batch.currentNone');
  };
  const retryCommon = commonAutoStartValue(eligible, (config) => config.retryOnExit === true);
  const retryCommonLabel =
    retryCommon.kind === 'same'
      ? retryCommon.value
        ? t('batch.on')
        : t('batch.off')
      : retryCommon.kind === 'mixed'
        ? t('batch.currentMixed')
        : t('batch.currentNone');

  return (
    <BatchDialogShell
      titleId="batch-autostart-title"
      title={t('batch.autoStartTitle')}
      icon="sliders"
      iconClass="text-info"
      busy={busy}
      wide
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
            {t('app.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !plan || plan.updatedIds.length === 0}
            onClick={() =>
              plan && onConfirm(plan.registry, { updatedIds: plan.updatedIds, guardRefreshTaskIds: plan.guardRefreshTaskIds })
            }
          >
            {busy ? t('batch.saving') : t('batch.autoStartApply', { count: plan?.updatedIds.length ?? 0 })}
          </button>
        </>
      }
    >
      <p className="confirm-modal-copy">{t('batch.autoStartIntro', { count: ids.length, eligible: eligible.length })}</p>
      {SECTIONS.map((section) => (
        <fieldset key={section.key} className="batch-field-section" disabled={busy}>
          <legend className="modal-section-title">{t(section.key)}</legend>
          <div className="batch-field-grid">
            {section.fields.map((field) => {
              const { min, max } = BATCH_AUTOSTART_LIMITS[field];
              return (
                <label key={field} className="form-label">
                  {t(FIELD_LABEL_KEYS[field])}
                  <input
                    className={`form-input is-mono ${fieldErrors[field] ? 'is-invalid' : ''}`}
                    inputMode="numeric"
                    value={drafts[field]}
                    placeholder={describeCommon(field)}
                    aria-invalid={Boolean(fieldErrors[field])}
                    aria-describedby={`batch-field-${field}-hint`}
                    onChange={(event) => setDrafts((previous) => ({ ...previous, [field]: event.target.value }))}
                  />
                  <span id={`batch-field-${field}-hint`} className={fieldErrors[field] ? 'form-field-error' : 'form-hint'}>
                    {fieldErrors[field] ?? t('batch.fieldRange', { min, max })}
                  </span>
                </label>
              );
            })}
            {section.key === 'batch.sectionRetry' && (
              <label className="form-label">
                {t('batch.fieldRetryOnExit')}
                <select
                  className="form-select"
                  value={retryOnExit}
                  onChange={(event) => setRetryOnExit(event.target.value as 'keep' | 'on' | 'off')}
                >
                  <option value="keep">{`${t('batch.keep')} (${retryCommonLabel})`}</option>
                  <option value="on">{t('batch.on')}</option>
                  <option value="off">{t('batch.off')}</option>
                </select>
              </label>
            )}
          </div>
        </fieldset>
      ))}

      <section className="batch-preview" aria-label={t('batch.previewHeading')} aria-live="polite">
        <h3 className="modal-section-title">{t('batch.previewHeading')}</h3>
        {!hasChanges ? (
          <p className="form-hint">{t('batch.noChanges')}</p>
        ) : hasErrors ? (
          <p className="form-field-error">{t('batch.fixErrors')}</p>
        ) : plan ? (
          <ul className="batch-preview-list">
            <li className="is-strong">
              <span>{t('batch.previewUpdated', { count: plan.updatedIds.length })}</span>
              <BatchTaskList
                taskIds={plan.updatedIds}
                registry={registry}
                hostLabel={hostLabel}
                label={t('batch.affectedTasks')}
                defaultOpen={false}
              />
            </li>
            {plan.unchangedIds.length > 0 && (
              <li>
                <span>{t('batch.previewUnchanged', { count: plan.unchangedIds.length })}</span>
                <BatchTaskList
                  taskIds={plan.unchangedIds}
                  registry={registry}
                  hostLabel={hostLabel}
                  label={t('batch.unchangedTasks')}
                  defaultOpen={false}
                />
              </li>
            )}
            {plan.guardRefreshTaskIds.length > 0 && (
              <li className="is-info">
                <span>{t('batch.previewGuardRefresh', { count: plan.guardRefreshTaskIds.length })}</span>
                <BatchTaskList
                  taskIds={plan.guardRefreshTaskIds}
                  registry={registry}
                  hostLabel={hostLabel}
                  label={t('batch.guardRefreshTasks')}
                  defaultOpen={false}
                />
              </li>
            )}
            {plan.utilizationRaisedIds.length > 0 && (
              <li className="is-warning">
                <span>{t('batch.previewUtilRaised', { count: plan.utilizationRaisedIds.length })}</span>
                <BatchTaskList
                  taskIds={plan.utilizationRaisedIds}
                  registry={registry}
                  hostLabel={hostLabel}
                  label={t('batch.utilRaisedTasks')}
                  defaultOpen={false}
                />
              </li>
            )}
            {plan.sharingSkippedIds.length > 0 && (
              <li className="is-warning">
                <span>{t('batch.previewSharingPartial', { count: plan.sharingSkippedIds.length })}</span>
                <BatchTaskList
                  taskIds={plan.sharingSkippedIds}
                  registry={registry}
                  hostLabel={hostLabel}
                  label={t('batch.partialTasks')}
                  defaultOpen={false}
                />
              </li>
            )}
          </ul>
        ) : null}
        {plan && <SkipSummary skipped={plan.skipped} registry={registry} />}
        <p className="form-hint">{t('batch.previewEnabledPreserved')}</p>
      </section>

      {error && (
        <div className="alert alert-danger" role="alert">
          <span>{error}</span>
        </div>
      )}
    </BatchDialogShell>
  );
}
