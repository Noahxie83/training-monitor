import React, { useState } from 'react';
import type { Registry } from '../../shared/contracts';
import { validateGroupId } from '../../shared/validate';
import { useI18n } from '../i18n';
import { buildBatchGroupRegistry, existingGroupNames } from '../utils/batch-registry';
import { BatchDialogShell, BatchTaskList } from './BatchConfirmModal';
import { Icon } from './Icon';

export interface BatchGroupModalProps {
  taskIds: string[];
  registry: Registry;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (next: Registry, meta: { updatedIds: string[]; group: string | null }) => void;
}

/**
 * Assigns the selected tasks to an existing or new training group, or explicitly ungroups them
 * (`group: null`). Only `task.group` changes, so remote waiters are never rebuilt.
 */
export function BatchGroupModal({ taskIds, registry, busy, error, onCancel, onConfirm }: BatchGroupModalProps) {
  const { t } = useI18n();
  const groups = existingGroupNames(registry);
  const [existing, setExisting] = useState('');
  const [draft, setDraft] = useState('');
  const [validation, setValidation] = useState<string | null>(null);
  const ids = taskIds.filter((id) => registry.tasks.some((task) => task.taskId === id));
  const hostLabels = new Map(registry.hosts.map((host) => [host.hostId, host.label || host.hostId]));

  const assign = () => {
    const raw = draft.trim() || existing;
    if (!raw.trim()) {
      setValidation(t('batch.groupNameRequired'));
      return;
    }
    let name: string;
    try {
      name = validateGroupId(raw);
    } catch {
      setValidation(t('batch.groupNameInvalid'));
      return;
    }
    setValidation(null);
    onConfirm(buildBatchGroupRegistry(registry, ids, name), { updatedIds: ids, group: name });
  };

  return (
    <BatchDialogShell
      titleId="batch-group-title"
      title={t('batch.groupTitle')}
      icon="group"
      iconClass="text-info"
      busy={busy}
      onClose={onCancel}
      footer={
        <>
          <button
            type="button"
            className="btn btn-secondary batch-ungroup-btn"
            disabled={busy || ids.length === 0}
            onClick={() => onConfirm(buildBatchGroupRegistry(registry, ids, null), { updatedIds: ids, group: null })}
          >
            <Icon name="ungroup" size={13} />
            <span>{t('batch.groupUngroup')}</span>
          </button>
          <span className="modal-footer-spacer" />
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
            {t('app.cancel')}
          </button>
          <button type="button" className="btn btn-primary" disabled={busy || ids.length === 0} onClick={assign}>
            {busy ? t('batch.saving') : t('batch.groupAssign')}
          </button>
        </>
      }
    >
      <p className="confirm-modal-copy">{t('batch.groupSummary', { count: ids.length })}</p>
      <div className="form-row">
        <label className="form-label">
          {t('batch.groupExisting')}
          <select
            className="form-select"
            value={existing}
            disabled={busy || groups.length === 0}
            onChange={(event) => {
              setExisting(event.target.value);
              setDraft('');
              setValidation(null);
            }}
          >
            <option value="">{groups.length === 0 ? t('batch.groupNoExisting') : t('batch.groupExistingPlaceholder')}</option>
            {groups.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="form-label">
          {t('batch.groupNew')}
          <input
            className="form-input"
            value={draft}
            maxLength={128}
            disabled={busy}
            placeholder={t('batch.groupNewPlaceholder')}
            onChange={(event) => {
              setDraft(event.target.value);
              if (event.target.value.trim()) setExisting('');
              setValidation(null);
            }}
          />
        </label>
      </div>
      {validation && <span className="form-field-error">{validation}</span>}
      <span className="form-hint">{t('batch.groupUngroupHint')}</span>
      <BatchTaskList
        taskIds={ids}
        registry={registry}
        hostLabel={(hostId) => hostLabels.get(hostId) ?? hostId}
        label={t('batch.affectedTasks')}
      />
      {error && (
        <div className="alert alert-danger" role="alert">
          <span>{error}</span>
        </div>
      )}
    </BatchDialogShell>
  );
}
