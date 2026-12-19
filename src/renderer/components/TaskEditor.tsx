import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AutoStartConfig,
  DiscoveredProcess,
  HostSnapshot,
  Registry,
  SaveRegistryOptions,
  TaskRegistration,
  TaskSourcePathMode,
} from '../../shared/contracts';
import { validateAutoStartConfig } from '../../shared/auto-start';
import { taskAlgorithmName, taskLogFormat } from '../../shared/task-profile';
import { isValidAbsolutePath } from '../../shared/validate';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { parseGuardTransferCommitted, parseHostUnreachableReconcileError } from '../hooks/useMonitor';
import { skippedAutoStartNotice, type RegistryMutationNotice } from '../hooks/useRegistryMutation';
import { labelReconcileTasks, unresolvedRestoresSentence, type ReconcileTaskRef } from '../utils/reconcile-errors';
import { slugifyTaskId } from '../utils/format';
import { useI18n } from '../i18n';
import { Icon } from './Icon';
import { ForceLocalReconcileModal } from './ForceLocalReconcileModal';
import {
  getWorkDirAllowedRootsWarning,
  parseAndValidateTaskForm,
  resolveTaskFormGroup,
  splitTaskFormList,
  type PreservedTaskLists,
  type TaskFormInputs,
} from './task-form';
import {
  AutoStartFields,
  autoStartScopeKey,
  buildAutoStartPayload,
  createAutoStartDraft,
  hostGpuCards,
  newAutoStartArmId,
  resolveAutoStartDraft,
  sameAutoStartPayload,
  sameLaunchDraft,
  type AutoStartContext,
  type AutoStartDraft,
} from './AutoStartFields';

interface TaskEditorProps {
  registry: Registry;
  task: TaskRegistration | null;
  hostId?: string;
  initialProcess?: DiscoveredProcess | null;
  hostSnapshots?: HostSnapshot[];
  focusAutoStart?: boolean;
  onClose: () => void;
  onSave: (registry: Registry, options?: SaveRegistryOptions) => Promise<Registry>;
  onSaved: (taskId: string, hostId: string) => void;
  /**
   * A save that was committed but left a remote guard transfer unresolved: the editor closes via
   * `onSaved` and hands the localized warning to the window.
   */
  onSaveWarning?: (message: string) => void;
  /**
   * A save the backend persisted while keeping the task's previous auto-start rule and arm (a
   * confirmed refusal of the requested auto-start change): the editor closes via `onSaved` and
   * hands the notice to the window. Without it the editor stays open and shows the warning itself.
   */
  onSaveNotice?: (notice: RegistryMutationNotice) => void;
  onReload: () => Promise<Registry>;
  onOpenSettings: () => void;
  onRequestDiscoverProcesses?: (hostId: string) => void;
  /** Existing training-group names offered as suggestions for the optional group field. */
  existingGroups?: readonly string[];
}

export function TaskEditor({
  registry,
  task,
  hostId,
  initialProcess,
  hostSnapshots,
  focusAutoStart = false,
  onClose,
  onSave,
  onSaved,
  onSaveWarning,
  onSaveNotice,
  onReload,
  onOpenSettings,
  onRequestDiscoverProcesses,
  existingGroups = [],
}: TaskEditorProps) {
  const { locale, t } = useI18n();
  const [taskIdTouched, setTaskIdTouched] = useState(Boolean(task));
  const [fields, setFields] = useState<TaskFormInputs>(() => {
    const primaryLog = task?.sources.find((s) => s.kind === 'log');
    if (!task && initialProcess) {
      const slug = slugifyTaskId(initialProcess.suggestedName) || `task-${initialProcess.pid}`;
      return {
        taskId: slug,
        hostId: hostId ?? registry.hosts[0]?.hostId ?? '',
        label: initialProcess.suggestedName,
        algorithm: '',
        logFormat: 'generic',
        logPathMode: 'exact',
        attributionMode: 'auto',
        allowCrossUidScan: false,
        progressRegex: '',
        lossRegex: '',
        allowedDirsStr: initialProcess.cwd ?? '',
        entryPathsStr: initialProcess.suggestedEntry ?? 'train.py',
        ckptDirsStr: '',
        logPath: initialProcess.openLogPaths[0] ?? '',
        statusPath: '',
        lockPath: '',
        groupText: '',
        groupStandalone: false,
      };
    }
    return {
      taskId: task?.taskId ?? '',
      hostId: task?.hostId ?? hostId ?? registry.hosts[0]?.hostId ?? '',
      label: task?.label ?? '',
      algorithm: task ? taskAlgorithmName(task) : '',
      logFormat: task ? (taskLogFormat(task).replace(/^legacy_/, '') as TaskFormInputs['logFormat']) : 'generic',
      logPathMode: primaryLog?.pathMode ?? 'exact',
      attributionMode: task?.attributionMode ?? 'auto',
      allowCrossUidScan: Boolean(task?.allowCrossUidScan),
      progressRegex: task?.customPatterns?.progressRegex ?? '',
      lossRegex: task?.customPatterns?.metricRegexes?.loss ?? '',
      allowedDirsStr: task?.allowedDirectories.join('; ') ?? '',
      entryPathsStr: task?.entryPaths.join('; ') ?? '',
      ckptDirsStr: task?.checkpointDirectories.join('; ') ?? '',
      logPath: primaryLog?.path ?? '',
      statusPath: task?.sources.find((s) => s.kind === 'status_json')?.path ?? '',
      lockPath: task?.sources.find((s) => s.kind === 'queue_lock')?.path ?? '',
      groupText: typeof task?.group === 'string' ? task.group : '',
      groupStandalone: task?.group === null,
    };
  });

  const [autoStartDraft, setAutoStartDraft] = useState<AutoStartDraft>(() =>
    createAutoStartDraft(task?.autoStart, {
      entryPaths: task?.entryPaths ?? [],
      allowedDirectories: task?.allowedDirectories ?? [],
      logSources: (task?.sources ?? [])
        .filter((source) => source.kind === 'log')
        .map((source) => ({ sourceId: source.sourceId, path: source.path })),
      hasStatusSource: task?.sources.some((source) => source.kind === 'status_json') ?? false,
    }),
  );
  // The draft as first derived from the stored rule: an equal draft means the user never edited it.
  const initialAutoStartDraft = useRef(autoStartDraft);
  // The form as first derived from the stored task: an unchanged field was never edited.
  const initialFields = useRef(fields);
  const initialEnabled = useRef(task?.enabled ?? true);
  const [enabled, setEnabled] = useState(task?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A persisted save whose auto-start change the backend refused, when no window notice is wired.
  const [skipWarning, setSkipWarning] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [pendingForceLocal, setPendingForceLocal] = useState<{
    registry: Registry;
    taskId: string;
    hostId: string;
    taskCount: number;
    unresolvedRestores: ReconcileTaskRef[];
  } | null>(null);
  const autoStartRef = useRef<HTMLElement>(null);
  const container = useFocusTrap(!pendingForceLocal, () => {
    if (!saving && !pendingForceLocal) onClose();
  });

  const change = (key: keyof TaskFormInputs, value: string) => {
    setFields((previous) => {
      const next = { ...previous, [key]: value };
      // Auto-generate taskId slug from label when creating a new task
      if (key === 'label' && !task && !taskIdTouched) {
        const slug = slugifyTaskId(value);
        if (slug) next.taskId = slug;
      }
      return next;
    });
  };

  const selectedHost = registry.hosts.find((host) => host.hostId === fields.hostId);
  const allowWin = selectedHost?.target.kind === 'local';

  /**
   * Stored list fields the user left untouched. They are reused verbatim instead of re-splitting
   * their `; `-joined text, which would break a path that contains a literal comma.
   */
  const preservedLists = (): PreservedTaskLists => {
    if (!task) return {};
    const initial = initialFields.current;
    return {
      ...(fields.allowedDirsStr === initial.allowedDirsStr ? { allowedDirectories: task.allowedDirectories } : {}),
      ...(fields.entryPathsStr === initial.entryPathsStr ? { entryPaths: task.entryPaths } : {}),
      ...(fields.ckptDirsStr === initial.ckptDirsStr ? { checkpointDirectories: task.checkpointDirectories } : {}),
    };
  };
  const preserved = preservedLists();

  // Inline field-level validation feedback
  const typedWorkDirs = preserved.allowedDirectories ? [...preserved.allowedDirectories] : splitTaskFormList(fields.allowedDirsStr);
  const inlineWorkDirInvalid =
    typedWorkDirs.length > 0 && typedWorkDirs.some((d) => !isValidAbsolutePath(d, allowWin));
  const inlineWorkDirRootsWarning = inlineWorkDirInvalid
    ? null
    : getWorkDirAllowedRootsWarning(typedWorkDirs, selectedHost, locale);

  const inlineLogInvalid =
    fields.logPath.trim().length > 0 && !isValidAbsolutePath(fields.logPath.trim(), allowWin);

  const preservedEntries = preserved.entryPaths;
  const preservedDirs = preserved.allowedDirectories;
  const context = useMemo<AutoStartContext>(() => {
    const entryPaths = preservedEntries ? [...preservedEntries] : splitTaskFormList(fields.entryPathsStr);
    const allowedDirectories = preservedDirs ? [...preservedDirs] : splitTaskFormList(fields.allowedDirsStr);
    const logPath = fields.logPath.trim();
    const existingLog = task?.sources.find((source) => source.kind === 'log');
    const logSources = logPath
      ? [{ sourceId: existingLog?.sourceId ?? `${fields.taskId.trim() || 'task'}-log`, path: logPath }]
      : [];
    const cards = hostGpuCards(hostSnapshots, fields.hostId);
    const defaultGpuText = cards.length > 0 ? cards[0]!.deviceId.replace(/^GPU[-\s]?/, '') : '';
    return {
      entryPaths,
      allowedDirectories,
      logSources,
      defaultGpuText,
      hasStatusSource: !!fields.statusPath?.trim(),
    };
  }, [fields.entryPathsStr, fields.allowedDirsStr, fields.logPath, fields.statusPath, fields.taskId, fields.hostId, task, hostSnapshots, preservedEntries, preservedDirs]);

  useEffect(() => {
    if (!focusAutoStart) return;
    const node = autoStartRef.current;
    if (!node) return;
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' });
    node.querySelector<HTMLElement>('input[type="checkbox"]')?.focus();
  }, [focusAutoStart]);

  function resolveAutoStartForTask(
    parsedTask: TaskRegistration,
    prior: AutoStartConfig | undefined,
    priorTask: TaskRegistration | null | undefined,
    draft: AutoStartDraft,
  ): { config?: AutoStartConfig; error: string | null } {
    const taskContext: AutoStartContext = {
      entryPaths: parsedTask.entryPaths,
      allowedDirectories: parsedTask.allowedDirectories,
      logSources: parsedTask.sources
        .filter((source) => source.kind === 'log')
        .map((source) => ({ sourceId: source.sourceId, path: source.path })),
      hasStatusSource: parsedTask.sources.some((source) => source.kind === 'status_json'),
    };
    const resolvedDraft = resolveAutoStartDraft(draft, taskContext);
    const priorScope = priorTask ? autoStartScopeKey(priorTask) : null;
    const sameScope = priorScope !== null && priorScope === autoStartScopeKey(parsedTask);
    // Keeps the stored rule byte-for-byte (armId, launch.mode, key order): any rewrite would change
    // the launch hash and cancel or re-arm a live remote waiter.
    const keepPrior = (): { config: AutoStartConfig } | null => {
      if (!prior || !sameScope) return null;
      try {
        return { config: validateAutoStartConfig(structuredClone(prior), parsedTask) };
      } catch {
        return null;
      }
    };
    // An untouched auto-start section on an unchanged launch scope (e.g. a label edit). An enabled
    // legacy desktop rule still goes through the explicit conversion below (fresh arm); a
    // group-only edit never reaches this point (it clones the stored registration instead).
    if (
      prior &&
      (prior.execution === 'server_tmux' || !prior.enabled) &&
      JSON.stringify(draft) === JSON.stringify(initialAutoStartDraft.current)
    ) {
      const kept = keepPrior();
      if (kept) return { ...kept, error: null };
    }
    if (!draft.enabled) {
      if (!prior) return { config: undefined, error: null };
      const entryPath =
        prior.launch.entryPath && taskContext.entryPaths.includes(prior.launch.entryPath)
          ? prior.launch.entryPath
          : taskContext.entryPaths[0];
      const cwd = taskContext.allowedDirectories.some(
        (dir) => prior.launch.cwd === dir || prior.launch.cwd.startsWith(dir.replace(/\/$/, '') + '/'),
      )
        ? prior.launch.cwd
        : taskContext.allowedDirectories[0];
      const logSourceId = taskContext.logSources.some((source) => source.sourceId === prior.launch.logSourceId)
        ? prior.launch.logSourceId
        : taskContext.logSources[0]?.sourceId;
      if (!entryPath || !cwd || !logSourceId) return { config: undefined, error: null };
      const candidate: AutoStartConfig = {
        ...prior,
        enabled: false,
        launch: { ...prior.launch, entryPath, cwd, logSourceId },
      };
      try {
        return { config: validateAutoStartConfig(candidate, parsedTask), error: null };
      } catch {
        return { config: undefined, error: null };
      }
    }
    // The stored rule decides whether free-memory mode is a transition (lift rule) or a kept cap.
    const built = buildAutoStartPayload(resolvedDraft, taskContext, locale, { prior });
    if (!built.payload) return { config: undefined, error: built.error };
    // Untouched launch fields on an unchanged scope keep the stored launch verbatim (explicit mode,
    // exact command elements): a policy-only edit such as the idle duration never rewrites it.
    const payload =
      prior && sameScope && sameLaunchDraft(draft, initialAutoStartDraft.current)
        ? { ...built.payload, launch: structuredClone(prior.launch) }
        : built.payload;
    const unchanged =
      prior?.execution === 'server_tmux' &&
      prior?.enabled === true &&
      sameScope &&
      sameAutoStartPayload(payload, {
        execution: prior.execution,
        gpuDeviceIds: prior.gpuDeviceIds,
        gpuExcludeIds: prior.gpuExcludeIds,
        requiredGpuCount: prior.requiredGpuCount,
        cudaVisibleDevicesMode: prior.cudaVisibleDevicesMode,
        idleSeconds: prior.idleSeconds,
        maxUtilizationPercent: prior.maxUtilizationPercent,
        maxMemoryMiB: prior.maxMemoryMiB,
        minFreeMemoryMiB: prior.minFreeMemoryMiB,
        minFreeDiskMiB: prior.minFreeDiskMiB,
        gpuSharing: prior.gpuSharing,
        retryOnExit: prior.retryOnExit,
        maxRetries: prior.maxRetries,
        retryBackoffSeconds: prior.retryBackoffSeconds,
        launch: prior.launch,
      });
    if (unchanged) {
      const kept = keepPrior();
      if (kept) return { ...kept, error: null };
    }
    const candidate: AutoStartConfig = {
      enabled: true,
      armId: unchanged ? prior.armId : newAutoStartArmId(),
      ...payload,
    };
    try {
      return { config: validateAutoStartConfig(candidate, parsedTask), error: null };
    } catch {
      return { config: undefined, error: t('taskEditor.validation.autoStartInvalid') };
    }
  }

  /**
   * True when the user changed the tri-state group and nothing else. This holds for every stored
   * rule, including an enabled legacy desktop rule: a group change never converts it to server
   * management. The explicit desktop -> server conversion is a save without a group-only change.
   */
  function isGroupOnlyEdit(): boolean {
    if (!task || enabled !== initialEnabled.current) return false;
    if (JSON.stringify(autoStartDraft) !== JSON.stringify(initialAutoStartDraft.current)) return false;
    const initial = initialFields.current;
    const isGroupKey = (key: keyof TaskFormInputs) => key === 'groupText' || key === 'groupStandalone';
    const keys = [...new Set([...Object.keys(initial), ...Object.keys(fields)] as (keyof TaskFormInputs)[])];
    return keys.some((key) => isGroupKey(key) && fields[key] !== initial[key])
      && keys.every((key) => isGroupKey(key) || fields[key] === initial[key]);
  }

  async function persist(nextTask: TaskRegistration) {
    const nextRegistry: Registry = {
      ...registry,
      tasks: task
        ? registry.tasks.map((item) => (item.taskId === task.taskId ? nextTask : item))
        : [...registry.tasks, nextTask],
    };
    setSaving(true);
    setError(null);
    setSkipWarning(null);
    setConflict(false);
    try {
      finishSave(await onSave(nextRegistry), nextRegistry, nextTask.taskId, nextTask.hostId);
    } catch (reason) {
      const reconcile = parseHostUnreachableReconcileError(reason);
      if (reconcile) {
        setPendingForceLocal({
          registry: nextRegistry,
          taskId: nextTask.taskId,
          hostId: nextTask.hostId,
          taskCount: reconcile.taskCount,
          unresolvedRestores: labelReconcileTasks(reconcile.unresolvedRestores, nextRegistry, registry),
        });
        return;
      }
      handleSaveFailure(reason, nextTask.taskId, nextTask.hostId);
    } finally {
      setSaving(false);
    }
  }

  /**
   * Closes after a persisted save, unless the backend kept the task's previous auto-start rule and
   * arm although this save asked to change it (a confirmed refusal): that is reported, never shown
   * as success.
   */
  function finishSave(saved: Registry | undefined, requested: Registry, savedTaskId: string, savedHostId: string) {
    const notice =
      task && saved && Array.isArray(saved.tasks)
        ? skippedAutoStartNotice(registry, requested, saved, { action: 'edit', checkedIds: [savedTaskId] })
        : null;
    if (notice && !onSaveNotice) {
      // Nowhere else to show it: stay open with the warning rather than closing as if it applied.
      const en = locale === 'en-US';
      const scopeKept = notice.kind === 'guard_refresh_skipped' && notice.scopeKept;
      setSkipWarning(
        `${t('batch.editSkippedTitle')}${en ? ': ' : '：'}${t('batch.editSkippedBody')}` +
          (scopeKept ? `${en ? ' ' : ''}${t('batch.editSkippedScopeKept')}` : ''),
      );
      return;
    }
    if (notice) onSaveNotice!(notice);
    onSaved(savedTaskId, savedHostId);
  }

  function handleSaveFailure(reason: unknown, savedTaskId: string, savedHostId: string) {
    const message = reason instanceof Error ? reason.message : String(reason);
    // Persisted, with a guard transfer still unresolved: close, and let the window show the warning.
    if (parseGuardTransferCommitted(reason) && onSaveWarning) {
      onSaveWarning(message);
      onSaved(savedTaskId, savedHostId);
      return;
    }
    setConflict(/revision|conflict|409/i.test(message) || message === t('errors.REVISION_CONFLICT'));
    setError(message);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    if (task && !registry.tasks.some((item) => item.taskId === task.taskId)) {
      setError(t('taskEditor.validation.taskRemoved'));
      return;
    }
    // A group-only edit copies the stored registration and changes nothing but `group`: paths,
    // sources and the auto-start rule stay byte-identical, so the launch hash and arm cannot change.
    if (task && isGroupOnlyEdit()) {
      const original = registry.tasks.find((item) => item.taskId === task.taskId)!;
      const group = resolveTaskFormGroup(fields, original);
      if (!group.ok) {
        setError(t('taskEditor.validation.groupInvalid'));
        return;
      }
      const nextTask = structuredClone(original);
      if (group.group === undefined) delete nextTask.group;
      else nextTask.group = group.group;
      await persist(nextTask);
      return;
    }
    const parsed = parseAndValidateTaskForm(fields, registry.hosts, registry.tasks, task?.taskId, locale, preservedLists());
    if (!parsed.task) {
      setError(parsed.error);
      return;
    }
    if (autoStartDraft.enabled && selectedHost?.target.kind !== 'ssh') {
      setError(t('taskEditor.validation.autoStartSshOnly'));
      return;
    }
    const autoStart = resolveAutoStartForTask(parsed.task, task?.autoStart, task, autoStartDraft);
    if (autoStart.error) {
      setError(autoStart.error);
      return;
    }
    const nextTask: TaskRegistration = { ...parsed.task, enabled };
    if (autoStart.config) nextTask.autoStart = autoStart.config;
    else delete nextTask.autoStart;
    await persist(nextTask);
  }

  async function confirmForceLocalSave() {
    if (!pendingForceLocal || saving) return;
    setSaving(true);
    setError(null);
    setSkipWarning(null);
    setConflict(false);
    const { registry: requested, taskId: savedTaskId, hostId: savedHostId } = pendingForceLocal;
    try {
      const saved = await onSave(requested, { forceLocal: true });
      setPendingForceLocal(null);
      finishSave(saved, requested, savedTaskId, savedHostId);
    } catch (reason) {
      setPendingForceLocal(null);
      handleSaveFailure(reason, savedTaskId, savedHostId);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={() => !saving && !pendingForceLocal && onClose()}>
      <div
        className="modal-container task-editor"
        ref={container}
        role="dialog"
        aria-modal="true"
        aria-labelledby="task-editor-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id="task-editor-title" className="modal-title">
            {task ? t('taskEditor.editTitle') : t('taskEditor.addTitle')}
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-icon-only"
            aria-label={t('taskEditor.closeAria')}
            disabled={saving}
            onClick={onClose}
          >
            <Icon name="close" size={15} />
          </button>
        </div>

        <form onSubmit={save}>
          <div className="modal-body">
            {skipWarning && (
              <div className="alert alert-warning" role="alert">
                <Icon name="warning" size={14} />
                <span>{skipWarning}</span>
              </div>
            )}
            {error && (
              <div className="alert alert-danger" role="alert">
                <span>{error}</span>
                {conflict && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={saving}
                    onClick={async () => {
                      try {
                        await onReload();
                        setConflict(false);
                        setError(null);
                      } catch (reason) {
                        setError(reason instanceof Error ? reason.message : String(reason));
                      }
                    }}
                  >
                    {t('app.reloadConfig')}
                  </button>
                )}
              </div>
            )}

            {registry.hosts.length === 0 ? (
              <div className="empty-state-card" style={{ alignSelf: 'center', width: '100%' }}>
                <p className="empty-text">{t('taskEditor.noHostsNotice')}</p>
                <button type="button" className="btn btn-primary" onClick={onOpenSettings}>
                  {t('taskEditor.goAddHost')}
                </button>
              </div>
            ) : (
              <fieldset disabled={saving} className="task-form-fields">
                {!task && onRequestDiscoverProcesses && fields.hostId && (
                  <div className="task-import-banner">
                    <span>{t('taskEditor.importRunningBanner')}</span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() => onRequestDiscoverProcesses(fields.hostId)}
                    >
                      <Icon name="radar" size={12} />
                      <span>{t('taskEditor.importRunningBtn')}</span>
                    </button>
                  </div>
                )}

                <div className="form-row">
                  <label className="form-label">
                    {t('taskEditor.fieldTaskLabel')}
                    <input
                      className="form-input"
                      placeholder={t('taskEditor.placeholderLabel')}
                      value={fields.label}
                      onChange={(e) => change('label', e.target.value)}
                    />
                  </label>
                  <label className="form-label">
                    {t('taskEditor.fieldTaskId')}
                    <input
                      className="form-input is-mono"
                      placeholder={t('taskEditor.placeholderTaskId')}
                      value={fields.taskId}
                      disabled={!!task}
                      onChange={(e) => {
                        setTaskIdTouched(true);
                        change('taskId', e.target.value);
                      }}
                    />
                  </label>
                </div>

                <div className="form-row">
                  <label className="form-label">
                    {t('taskEditor.fieldHost')}
                    <select
                      className="form-select"
                      value={fields.hostId}
                      onChange={(e) => change('hostId', e.target.value)}
                    >
                      {registry.hosts.map((host) => (
                        <option key={host.hostId} value={host.hostId}>
                          {host.label}
                          {host.enabled ? '' : ` (${t('settings.hostDisabled')})`}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="form-label">
                    {t('taskEditor.fieldAlgorithm')}
                    <input
                      className="form-input"
                      placeholder={t('taskEditor.placeholderAlgorithm')}
                      maxLength={120}
                      value={fields.algorithm}
                      onChange={(e) => change('algorithm', e.target.value)}
                    />
                  </label>
                </div>

                <div className="form-label task-group-field">
                  <label htmlFor="task-editor-group">{t('taskEditor.fieldGroup')}</label>
                  <div className="task-group-inputs">
                    <input
                      id="task-editor-group"
                      className="form-input"
                      list="task-editor-group-options"
                      maxLength={128}
                      placeholder={t('taskEditor.placeholderGroup')}
                      value={fields.groupText ?? ''}
                      disabled={Boolean(fields.groupStandalone)}
                      onChange={(e) => change('groupText', e.target.value)}
                    />
                    <datalist id="task-editor-group-options">
                      {existingGroups.map((name) => (
                        <option key={name} value={name} />
                      ))}
                    </datalist>
                    <label className="setting-check-row task-group-standalone">
                      <input
                        type="checkbox"
                        checked={Boolean(fields.groupStandalone)}
                        onChange={(e) => setFields((previous) => ({ ...previous, groupStandalone: e.target.checked }))}
                      />
                      <span>{t('taskEditor.groupStandalone')}</span>
                    </label>
                  </div>
                  <span className="form-hint">
                    {!fields.groupStandalone && !(fields.groupText ?? '').trim() && autoStartDraft.sharingGroup?.trim()
                      ? t('taskEditor.groupInheritHint', { group: autoStartDraft.sharingGroup.trim() })
                      : t('taskEditor.groupHint')}
                  </span>
                </div>

                {/* Full-width monospace path fields — ZERO narrow column truncation */}
                <label className="form-label">
                  {t('taskEditor.fieldWorkDir')}
                  <input
                    className={`form-input is-mono ${inlineWorkDirInvalid ? 'is-invalid' : ''}`}
                    placeholder={allowWin ? t('taskEditor.placeholderWorkDirLocal') : '/workspace/project'}
                    value={fields.allowedDirsStr}
                    onChange={(e) => change('allowedDirsStr', e.target.value)}
                  />
                  {inlineWorkDirInvalid && (
                    <span className="form-field-error">
                      {allowWin ? t('taskEditor.inlineWorkDirAbs') : t('taskEditor.inlineWorkDirSlash')}
                    </span>
                  )}
                  {inlineWorkDirRootsWarning && (
                    <div className="alert alert-warning" role="status">
                      <span>{inlineWorkDirRootsWarning}</span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={() => {
                          onClose();
                          onOpenSettings();
                        }}
                      >
                        {t('hostOverview.openSettingsBtn')}
                      </button>
                    </div>
                  )}
                </label>

                <label className="form-label">
                  {t('taskEditor.fieldEntry')}
                  <input
                    className="form-input is-mono"
                    placeholder={t('taskEditor.placeholderEntry')}
                    value={fields.entryPathsStr}
                    onChange={(e) => change('entryPathsStr', e.target.value)}
                  />
                </label>

                <label className="form-label">
                  {t('taskEditor.fieldLogPath')}
                  <input
                    className={`form-input is-mono ${inlineLogInvalid ? 'is-invalid' : ''}`}
                    placeholder={allowWin ? '/workspace/project/train.log' : '/workspace/project/logs/train*.log'}
                    value={fields.logPath}
                    onChange={(e) => change('logPath', e.target.value)}
                  />
                  {inlineLogInvalid && (
                    <span className="form-field-error">
                      {allowWin ? t('taskEditor.inlineLogAbs') : t('taskEditor.inlineLogSlash')}
                    </span>
                  )}
                </label>

                {/* Progressive Disclosure: Advanced Options */}
                <details className="task-extra-fields">
                  <summary>{t('taskEditor.advancedSummary')}</summary>
                  <div className="task-extra-body">
                    <div className="form-row">
                      <label className="form-label">
                        {t('taskEditor.fieldLogFormat')}
                        <select
                          className="form-select"
                          value={fields.logFormat}
                          aria-describedby="task-log-format-help"
                          onChange={(e) => change('logFormat', e.target.value)}
                        >
                          <option value="generic">{t('taskEditor.formatGeneric')}</option>
                          <option value="raw">{t('taskEditor.formatRaw')}</option>
                          <optgroup label={t('taskEditor.formatLegacyGroup')}>
                            <option value="flow">{t('taskEditor.formatFlow')}</option>
                            <option value="score">{t('taskEditor.formatScore')}</option>
                            <option value="reflow">{t('taskEditor.formatReflow')}</option>
                          </optgroup>
                        </select>
                      </label>

                      <label className="form-label">
                        {t('taskEditor.fieldLogPathMode')}
                        <select
                          className="form-select"
                          value={fields.logPathMode ?? 'exact'}
                          onChange={(e) => change('logPathMode', e.target.value as TaskSourcePathMode)}
                        >
                          <option value="exact">{t('taskEditor.pathModeExact')}</option>
                          <option value="glob_latest">{t('taskEditor.pathModeGlob')}</option>
                          <option value="dir_latest">{t('taskEditor.pathModeDir')}</option>
                        </select>
                      </label>
                    </div>
                    <p id="task-log-format-help" className="form-hint">
                      {t('taskEditor.logFormatHelp')}
                    </p>

                    <label className="form-label">
                      {t('taskEditor.fieldAttributionMode')}
                      <select
                        className="form-select"
                        value={fields.attributionMode ?? 'auto'}
                        onChange={(e) => change('attributionMode', e.target.value)}
                      >
                        <option value="auto">{t('taskEditor.attributionAuto')}</option>
                        <option value="log_only">{t('taskEditor.attributionLogOnly')}</option>
                      </select>
                    </label>

                    <label className="setting-check-row">
                      <input
                        type="checkbox"
                        checked={Boolean(fields.allowCrossUidScan)}
                        onChange={(e) =>
                          setFields((previous) => ({ ...previous, allowCrossUidScan: e.target.checked }))
                        }
                      />
                      <span>{t('taskEditor.fieldAllowCrossUidScan')}</span>
                    </label>
                    <p className="form-hint">{t('taskEditor.allowCrossUidScanHelp')}</p>

                    <label className="form-label">
                      {t('taskEditor.fieldProgressRegex')}
                      <input
                        className="form-input is-mono"
                        placeholder={t('taskEditor.placeholderProgressRegex')}
                        value={fields.progressRegex ?? ''}
                        onChange={(e) => change('progressRegex', e.target.value)}
                      />
                    </label>

                    <label className="form-label">
                      {t('taskEditor.fieldLossRegex')}
                      <input
                        className="form-input is-mono"
                        placeholder={t('taskEditor.placeholderLossRegex')}
                        value={fields.lossRegex ?? ''}
                        onChange={(e) => change('lossRegex', e.target.value)}
                      />
                    </label>

                    <label className="form-label">
                      {t('taskEditor.fieldCkptDirs')}
                      <input
                        className="form-input is-mono"
                        placeholder="/workspace/project/checkpoints"
                        value={fields.ckptDirsStr}
                        onChange={(e) => change('ckptDirsStr', e.target.value)}
                      />
                    </label>

                    <label className="form-label">
                      {t('taskEditor.fieldStatusPath')}
                      <input
                        className="form-input is-mono"
                        placeholder="/workspace/project/status.json"
                        value={fields.statusPath}
                        onChange={(e) => change('statusPath', e.target.value)}
                      />
                    </label>

                    <label className="form-label">
                      {t('taskEditor.fieldLockPath')}
                      <input
                        className="form-input is-mono"
                        placeholder="/workspace/project/queue.lock"
                        value={fields.lockPath}
                        onChange={(e) => change('lockPath', e.target.value)}
                      />
                    </label>
                  </div>
                </details>

                <AutoStartFields
                  draft={autoStartDraft}
                  onChange={setAutoStartDraft}
                  context={context}
                  hostSnapshots={hostSnapshots}
                  hostId={fields.hostId}
                  sectionRef={autoStartRef}
                  serverSupported={selectedHost?.target.kind === 'ssh'}
                />

                <label className="task-enabled">
                  <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                  {t('taskEditor.fieldEnabled')}
                </label>
              </fieldset>
            )}
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>
              {t('app.cancel')}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={saving || registry.hosts.length === 0}
            >
              {saving ? t('app.saving') : task ? t('taskEditor.submitEdit') : t('taskEditor.submitAdd')}
            </button>
          </div>
        </form>
      </div>

      {pendingForceLocal && (
        <ForceLocalReconcileModal
          taskCount={pendingForceLocal.taskCount}
          unresolvedRestores={pendingForceLocal.unresolvedRestores}
          busy={saving}
          onCancel={() => {
            if (saving) return;
            // Abandoning the save leaves the cancelled-but-unrestored waits: keep them visible.
            const restores = unresolvedRestoresSentence(locale, pendingForceLocal.unresolvedRestores);
            if (restores) setError(restores);
            setPendingForceLocal(null);
          }}
          onConfirm={() => void confirmForceLocalSave()}
        />
      )}
    </div>
  );
}
