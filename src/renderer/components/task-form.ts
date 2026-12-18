import type {
  CustomPatternConfig,
  HostRegistration,
  LogFormat,
  TaskRegistration,
  TaskSourcePathMode,
} from '../../shared/contracts';
import { normalizeLogFormat, taskAlgorithmName, taskLogFormat } from '../../shared/task-profile';
import { isSafeRegexPattern, isValidAbsolutePath, validateGroupId } from '../../shared/validate';
import { translate, type Locale } from '../i18n';

export interface TaskFormInputs {
  taskId: string;
  hostId: string;
  label: string;
  algorithm: string;
  logFormat?: LogFormat;
  logPathMode?: TaskSourcePathMode;
  attributionMode?: 'auto' | 'log_only';
  allowCrossUidScan?: boolean;
  progressRegex?: string;
  lossRegex?: string;
  allowedDirsStr: string;
  entryPathsStr: string;
  ckptDirsStr: string;
  logPath: string;
  statusPath?: string;
  lockPath?: string;
  /**
   * Training group. Leaving both group inputs undefined keeps the registered value untouched;
   * `groupStandalone` writes an explicit `group: null`; empty text omits the field (inherits gpuSharing).
   */
  groupText?: string;
  groupStandalone?: boolean;
}

/**
 * List fields the user did not edit, taken verbatim from the stored registration. The editor shows
 * lists joined with `; ` and parses them back by splitting on `;` and `,`, which would split a
 * literal comma inside a valid path (e.g. `runs/set,a/train.py`) and change the launch scope.
 */
export interface PreservedTaskLists {
  allowedDirectories?: readonly string[];
  entryPaths?: readonly string[];
  checkpointDirectories?: readonly string[];
}

/** Splits an edited list field (`;` or `,` separated). */
export function splitTaskFormList(text: string): string[] {
  return text
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Resolves the tri-state task group: undefined (inherit), null (explicit standalone) or a name. */
export function resolveTaskFormGroup(
  fields: Pick<TaskFormInputs, 'groupText' | 'groupStandalone'>,
  existing: TaskRegistration | null | undefined,
): { ok: true; group: string | null | undefined } | { ok: false } {
  if (fields.groupText === undefined && fields.groupStandalone === undefined) return { ok: true, group: existing?.group };
  if (fields.groupStandalone) return { ok: true, group: null };
  const raw = (fields.groupText ?? '').trim();
  if (!raw) return { ok: true, group: undefined };
  try {
    return { ok: true, group: validateGroupId(raw) };
  } catch {
    return { ok: false };
  }
}

export function isWithinAllowedRoots(dir: string, allowedRoots: string[], allowWinPath: boolean): boolean {
  if (allowedRoots.length === 0) return true;
  const normalize = (p: string) => {
    const unified = allowWinPath ? p.replace(/\\/g, '/').toLowerCase() : p;
    return unified.length > 1 ? unified.replace(/\/+$/, '') : unified;
  };
  const target = normalize(dir);
  return allowedRoots.some((root) => {
    const base = normalize(root);
    if (base === '/') return target.startsWith('/');
    return target === base || target.startsWith(`${base}/`);
  });
}

export function getWorkDirAllowedRootsWarning(
  dirs: string[],
  selectedHost: HostRegistration | undefined,
  locale: Locale = 'zh-CN',
): string | null {
  if (!selectedHost || selectedHost.allowedRoots.length === 0 || dirs.length === 0) return null;
  const allowWinPath = selectedHost.target.kind === 'local';
  const outside = dirs.some((d) => !isWithinAllowedRoots(d, selectedHost.allowedRoots, allowWinPath));
  if (!outside) return null;
  return translate(locale, 'taskEditor.validation.workDirOutsideRoots', {
    roots: selectedHost.allowedRoots.join('; '),
  });
}

export function parseAndValidateTaskForm(
  fields: TaskFormInputs,
  availableHosts: HostRegistration[],
  existingTasks: TaskRegistration[],
  isEditingTaskId?: string | null,
  locale: Locale = 'zh-CN',
  preserved: PreservedTaskLists = {},
): { task: TaskRegistration | null; error: string | null; warning?: string | null } {
  const tr = (key: string, params?: Record<string, string | number | null | undefined>) =>
    translate(locale, `taskEditor.validation.${key}`, params);

  const id = fields.taskId.trim();
  if (!id) {
    return { task: null, error: tr('taskIdRequired') };
  }
  if (!isEditingTaskId || isEditingTaskId !== id) {
    if (existingTasks.some((t) => t.taskId === id)) {
      return { task: null, error: tr('taskIdExists') };
    }
  }
  const selectedHost = availableHosts.find((h) => h.hostId === fields.hostId);
  if (!fields.hostId || !selectedHost) {
    return { task: null, error: tr('hostMissing') };
  }
  const allowWinPath = selectedHost.target.kind === 'local';
  const algorithmName = fields.algorithm.trim();
  if (algorithmName.length > 120 || /[\u0000-\u001f\u007f]/.test(algorithmName)) {
    return { task: null, error: tr('algorithmInvalid') };
  }
  const format = fields.logFormat ?? 'generic';
  if (!['generic', 'legacy_flow', 'legacy_score', 'legacy_reflow', 'flow', 'score', 'reflow', 'raw'].includes(format)) {
    return { task: null, error: tr('logFormatInvalid') };
  }

  const dirs = preserved.allowedDirectories ? [...preserved.allowedDirectories] : splitTaskFormList(fields.allowedDirsStr);
  if (dirs.length === 0) {
    return { task: null, error: allowWinPath ? tr('workDirRequiredWin') : tr('workDirRequiredPosix') };
  }
  for (const d of dirs) {
    if (!isValidAbsolutePath(d, allowWinPath)) {
      return { task: null, error: allowWinPath ? tr('workDirAbsWin') : tr('workDirAbsPosix') };
    }
  }
  const warning = getWorkDirAllowedRootsWarning(dirs, selectedHost, locale);

  const entries = preserved.entryPaths ? [...preserved.entryPaths] : splitTaskFormList(fields.entryPathsStr);
  if (entries.length === 0) {
    return { task: null, error: tr('entryRequired') };
  }

  const ckpts = preserved.checkpointDirectories
    ? [...preserved.checkpointDirectories]
    : splitTaskFormList(fields.ckptDirsStr);
  for (const c of ckpts) {
    if (!isValidAbsolutePath(c, allowWinPath)) {
      return { task: null, error: allowWinPath ? tr('ckptAbsWin') : tr('ckptAbsPosix') };
    }
  }

  const existingTask = isEditingTaskId ? existingTasks.find((t) => t.taskId === isEditingTaskId) : null;

  const progressRe = fields.progressRegex?.trim();
  const lossRe = fields.lossRegex?.trim();
  if (progressRe && !isSafeRegexPattern(progressRe)) {
    return { task: null, error: tr('progressRegexInvalid') };
  }
  if (lossRe && !isSafeRegexPattern(lossRe)) {
    return { task: null, error: tr('lossRegexInvalid') };
  }

  const mergedPatterns: CustomPatternConfig = existingTask?.customPatterns
    ? structuredClone(existingTask.customPatterns)
    : {};
  if (progressRe) {
    mergedPatterns.progressRegex = progressRe;
  } else {
    delete mergedPatterns.progressRegex;
  }
  if (lossRe) {
    mergedPatterns.metricRegexes = { ...(mergedPatterns.metricRegexes ?? {}), loss: lossRe };
  } else if (mergedPatterns.metricRegexes) {
    delete mergedPatterns.metricRegexes.loss;
    if (Object.keys(mergedPatterns.metricRegexes).length === 0) {
      delete mergedPatterns.metricRegexes;
    }
  }
  if (mergedPatterns.jsonFields && Object.keys(mergedPatterns.jsonFields).length === 0) {
    delete mergedPatterns.jsonFields;
  }
  const customPatterns = Object.keys(mergedPatterns).length > 0 ? mergedPatterns : undefined;

  const retainLegacyProfile =
    existingTask &&
    existingTask.logFormat === undefined &&
    algorithmName === taskAlgorithmName(existingTask) &&
    normalizeLogFormat(format) === taskLogFormat(existingTask);
  let sources: TaskRegistration['sources'] = [];
  const logPathMode = fields.logPathMode && fields.logPathMode !== 'exact' ? fields.logPathMode : undefined;

  if (existingTask) {
    sources = structuredClone(existingTask.sources);
    const logP = fields.logPath.trim();
    const logIdx = sources.findIndex((s) => s.kind === 'log');
    if (logP) {
      if (logIdx !== -1) {
        const updated = { ...sources[logIdx]!, path: logP };
        if (logPathMode) updated.pathMode = logPathMode;
        // An explicit stored 'exact' stays as-is: rewriting it would change the launch scope hash.
        else if (updated.pathMode !== 'exact') delete updated.pathMode;
        sources[logIdx] = updated;
      } else {
        sources.push({ sourceId: `${id}-log`, path: logP, kind: 'log', ...(logPathMode ? { pathMode: logPathMode } : {}) });
      }
    } else if (logIdx !== -1) {
      sources.splice(logIdx, 1);
    }

    const statusP = (fields.statusPath || '').trim();
    const statusIdx = sources.findIndex((s) => s.kind === 'status_json');
    if (statusP) {
      if (statusIdx !== -1) sources[statusIdx] = { ...sources[statusIdx]!, path: statusP };
      else sources.push({ sourceId: `${id}-status`, path: statusP, kind: 'status_json' });
    } else if (statusIdx !== -1) {
      sources.splice(statusIdx, 1);
    }

    const lockP = (fields.lockPath || '').trim();
    const lockIdx = sources.findIndex((s) => s.kind === 'queue_lock');
    if (lockP) {
      if (lockIdx !== -1) sources[lockIdx] = { ...sources[lockIdx]!, path: lockP };
      else sources.push({ sourceId: `${id}-lock`, path: lockP, kind: 'queue_lock' });
    } else if (lockIdx !== -1) {
      sources.splice(lockIdx, 1);
    }
  } else {
    const logP = fields.logPath.trim();
    if (logP) {
      sources.push({ sourceId: `${id}-log`, path: logP, kind: 'log', ...(logPathMode ? { pathMode: logPathMode } : {}) });
    }
    const statusP = (fields.statusPath || '').trim();
    if (statusP) sources.push({ sourceId: `${id}-status`, path: statusP, kind: 'status_json' });
    const lockP = (fields.lockPath || '').trim();
    if (lockP) sources.push({ sourceId: `${id}-lock`, path: lockP, kind: 'queue_lock' });
  }

  if (sources.length === 0) {
    return { task: null, error: tr('sourceRequired') };
  }

  const groupResult = resolveTaskFormGroup(fields, existingTask);
  if (!groupResult.ok) {
    return { task: null, error: tr('groupInvalid') };
  }

  const task: TaskRegistration = {
    taskId: id,
    hostId: fields.hostId,
    label: fields.label.trim() || id,
    enabled: existingTask ? existingTask.enabled : true,
    algorithm: retainLegacyProfile ? existingTask.algorithm : algorithmName,
    ...(retainLegacyProfile ? {} : { logFormat: format }),
    ...(customPatterns ? { customPatterns } : {}),
    ...(fields.attributionMode && fields.attributionMode !== 'auto' ? { attributionMode: fields.attributionMode } : {}),
    ...(fields.allowCrossUidScan ? { allowCrossUidScan: true } : {}),
    allowedDirectories: dirs,
    entryPaths: entries,
    sources,
    checkpointDirectories: ckpts,
    ...(groupResult.group !== undefined ? { group: groupResult.group } : {}),
  };

  return { task, error: null, warning };
}
