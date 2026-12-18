import React, { useEffect, useRef, useState } from 'react';
import type { Registry, TaskSnapshot } from '../../shared/contracts';
import type { RegistryMutationController } from '../hooks/useRegistryMutation';
import { useI18n } from '../i18n';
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
  onClose: () => void;
  /** Runs after the registry was saved (directly or after the force-local confirmation). */
  onCompleted: (request: BatchRequest, meta: { updatedIds: string[] }) => void;
}

/** Renders the batch modal for `request` plus the shared offline force-local confirmation. */
export function BatchModalHost({ request, registry, snapshotTasks, mutation, onClose, onCompleted }: BatchModalHostProps) {
  const { setError } = mutation;
  useEffect(() => {
    setError(null);
  }, [request, setError]);

  const confirm = async (next: Registry, meta: { updatedIds: string[] }) => {
    if (!request) return;
    const current = request;
    const outcome = await mutation.mutate(next, { onSuccess: () => onCompleted(current, meta) });
    // A force-local prompt replaces the batch modal; it completes (or cancels) on its own.
    if (outcome !== 'failed') onClose();
  };

  let modal: React.ReactNode = null;
  if (request && registry) {
    const common = {
      taskIds: request.taskIds,
      registry,
      busy: mutation.busy,
      error: mutation.error,
      onCancel: onClose,
      onConfirm: (next: Registry, meta: { updatedIds: string[] }) => void confirm(next, meta),
    };
    if (request.kind === 'group') modal = <BatchGroupModal {...common} />;
    else if (request.kind === 'autostart') modal = <BatchAutoStartModal {...common} />;
    else modal = <BatchConfirmModal {...common} kind={request.kind} snapshotTasks={snapshotTasks} />;
  }

  return (
    <>
      {modal}
      {mutation.pendingForceLocal && (
        <ForceLocalReconcileModal
          taskCount={mutation.pendingForceLocal.taskCount}
          busy={mutation.forceLocalBusy}
          error={mutation.forceLocalError}
          onCancel={mutation.cancelForceLocal}
          onConfirm={() => void mutation.confirmForceLocal()}
        />
      )}
    </>
  );
}
