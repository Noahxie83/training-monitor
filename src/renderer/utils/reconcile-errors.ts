import type { Registry } from '../../shared/contracts';
import { translate, type Locale } from '../i18n';

/**
 * Parsing and wording for remote-wait reconciliation failures reported by `saveRegistry`.
 *
 * Main serializes them across the IPC boundary as a message (Electron prefixes it with
 * `Error invoking remote method …: Error: `):
 * - `HOST_UNREACHABLE_RECONCILE:<taskCount>[:<JSON>]`
 * - `<GUARD_TRANSFER_UNRESOLVED|GUARD_TRANSFER_ABORTED>:<taskCount>:<committed|aborted>:<JSON>`
 * - `<other message>:<JSON>` when another failure left unresolved compensations behind
 *
 * `<JSON>` is `{ unresolvedRestores: { hostId, taskId, armId }[], unresolvedTransfers: { hostId,
 * taskId, previousArmId, nextArmId }[] }`. In-process errors carry the same lists as properties.
 */

export interface UnresolvedRestore {
  hostId: string;
  taskId: string;
  armId: string | null;
}

export interface UnresolvedTransfer {
  hostId: string;
  taskId: string;
  previousArmId: string | null;
  nextArmId: string | null;
}

export interface ReconcileFailureLists {
  /** Remote waits that were cancelled for this save and could not be restored. */
  unresolvedRestores: UnresolvedRestore[];
  /** Guard transfers (old arm → new arm) whose remote outcome is still unknown. */
  unresolvedTransfers: UnresolvedTransfer[];
}

export type GuardTransferErrorCode = 'GUARD_TRANSFER_UNRESOLVED' | 'GUARD_TRANSFER_ABORTED';

export interface GuardTransferFailure extends ReconcileFailureLists {
  code: GuardTransferErrorCode;
  taskCount: number;
  /** True when the registry change was persisted before the transfer could be finalized. */
  committed: boolean;
}

export interface HostUnreachableFailure {
  taskCount: number;
  unresolvedRestores: UnresolvedRestore[];
}

/** A task named in a reconciliation report, with display labels resolved from the registry. */
export interface ReconcileTaskRef {
  taskId: string;
  hostId: string;
  label: string;
  hostLabel: string;
}

export type ReconcileReportCode = GuardTransferErrorCode | 'HOST_UNREACHABLE_RECONCILE' | 'RECONCILE_FAILED';

/** Everything the UI needs to explain a reconciliation failure, with task labels resolved. */
export interface ReconcileFailureReport {
  code: ReconcileReportCode;
  committed: boolean;
  taskCount: number;
  transfers: ReconcileTaskRef[];
  restores: ReconcileTaskRef[];
  /** Original failure text (without the JSON details) for `RECONCILE_FAILED`. */
  reason?: string;
}

const MAX_ITEMS = 1024;
const GUARD_RE = /(GUARD_TRANSFER_UNRESOLVED|GUARD_TRANSFER_ABORTED)(?::(\d+))?(?::(committed|aborted))?/;
const HOST_RE = /HOST_UNREACHABLE_RECONCILE(?::(\d+))?/;
const DETAILS_MARKER = '{"unresolved';

function shortText(value: unknown, max = 1024): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function nestedArm(value: unknown): string | null {
  const task = (value as { task?: { autoStart?: { armId?: unknown } } } | null | undefined)?.task;
  return shortText(task?.autoStart?.armId, 128);
}

function normalizeRestores(value: unknown): UnresolvedRestore[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_ITEMS).flatMap((item): UnresolvedRestore[] => {
    const row = item as Record<string, unknown> | null;
    const hostId = shortText(row?.hostId);
    const taskId = shortText(row?.taskId);
    return hostId && taskId ? [{ hostId, taskId, armId: shortText(row?.armId, 128) }] : [];
  });
}

function normalizeTransfers(value: unknown): UnresolvedTransfer[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_ITEMS).flatMap((item): UnresolvedTransfer[] => {
    const row = item as Record<string, unknown> | null;
    const hostId = shortText(row?.hostId);
    const taskId = shortText(row?.taskId);
    if (!hostId || !taskId) return [];
    return [{
      hostId,
      taskId,
      previousArmId: shortText(row?.previousArmId, 128) ?? nestedArm(row?.previous),
      nextArmId: shortText(row?.nextArmId, 128) ?? nestedArm(row?.next),
    }];
  });
}

function messageOf(err: unknown): string {
  if (typeof err === 'string') return err;
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : String(err);
}

/** Parses the JSON details object that starts at `start` (the rest of the message). */
function detailsAt(message: string, start: number): ReconcileFailureLists | null {
  const open = message.indexOf('{', start);
  const close = message.lastIndexOf('}');
  if (open < 0 || close < open) return null;
  try {
    const parsed = JSON.parse(message.slice(open, close + 1)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      unresolvedRestores: normalizeRestores(parsed.unresolvedRestores),
      unresolvedTransfers: normalizeTransfers(parsed.unresolvedTransfers),
    };
  } catch {
    return null;
  }
}

/** Lists carried by the error object itself (in-process) or serialized after its message. */
function failureLists(err: unknown, message: string, from: number): ReconcileFailureLists {
  const obj = err as { unresolvedRestores?: unknown; unresolvedTransfers?: unknown } | null;
  if (obj && typeof obj === 'object' && (Array.isArray(obj.unresolvedRestores) || Array.isArray(obj.unresolvedTransfers))) {
    return {
      unresolvedRestores: normalizeRestores(obj.unresolvedRestores),
      unresolvedTransfers: normalizeTransfers(obj.unresolvedTransfers),
    };
  }
  return detailsAt(message, from) ?? { unresolvedRestores: [], unresolvedTransfers: [] };
}

function positiveCount(value: unknown, fallback: number): number {
  const count = Number(value);
  return Number.isSafeInteger(count) && count > 0 ? count : fallback;
}

function errorCode(err: unknown): string | null {
  const obj = err as { errorCode?: unknown; code?: unknown } | null;
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.errorCode === 'string') return obj.errorCode;
  return typeof obj.code === 'string' ? obj.code : null;
}

/** `GUARD_TRANSFER_UNRESOLVED` / `GUARD_TRANSFER_ABORTED`, never to be shown as a safe skip. */
export function parseGuardTransferError(err: unknown): GuardTransferFailure | null {
  if (!err) return null;
  const known = (err as { guardTransfer?: GuardTransferFailure }).guardTransfer;
  if (known && typeof known === 'object' && (known.code === 'GUARD_TRANSFER_UNRESOLVED' || known.code === 'GUARD_TRANSFER_ABORTED')) {
    return known;
  }
  const message = messageOf(err);
  const code = errorCode(err);
  const params = (err as { errorParams?: { taskCount?: unknown; committed?: unknown } } | null)?.errorParams;
  if (code === 'GUARD_TRANSFER_UNRESOLVED' || code === 'GUARD_TRANSFER_ABORTED') {
    const match = GUARD_RE.exec(message);
    const lists = failureLists(err, message, match ? match.index + match[0].length : 0);
    return {
      code,
      taskCount: positiveCount(params?.taskCount ?? match?.[2], Math.max(1, lists.unresolvedTransfers.length)),
      committed: params?.committed === true || match?.[3] === 'committed',
      ...lists,
    };
  }
  const match = GUARD_RE.exec(message);
  if (!match) return null;
  const lists = failureLists(err, message, match.index + match[0].length);
  return {
    code: match[1] as GuardTransferErrorCode,
    taskCount: positiveCount(match[2], Math.max(1, lists.unresolvedTransfers.length)),
    committed: match[3] === 'committed',
    ...lists,
  };
}

/** `HOST_UNREACHABLE_RECONCILE[:<count>[:<JSON>]]`, including its optional unresolved restores. */
export function parseHostUnreachableFailure(err: unknown): HostUnreachableFailure | null {
  if (!err) return null;
  const message = messageOf(err);
  const code = errorCode(err);
  const params = (err as { errorParams?: { taskCount?: unknown }; taskCount?: unknown } | null);
  if (code === 'HOST_UNREACHABLE_RECONCILE') {
    const match = HOST_RE.exec(message);
    const lists = failureLists(err, message, match ? match.index + match[0].length : message.length);
    return {
      taskCount: positiveCount(params?.errorParams?.taskCount ?? params?.taskCount ?? match?.[1], 1),
      unresolvedRestores: lists.unresolvedRestores,
    };
  }
  const match = HOST_RE.exec(message);
  if (!match) return null;
  return {
    taskCount: positiveCount(match[1], 1),
    unresolvedRestores: failureLists(err, message, match.index + match[0].length).unresolvedRestores,
  };
}

/** Unresolved compensations attached to any other save failure (e.g. a storage error). */
export function parseReconcileFailureLists(err: unknown): (ReconcileFailureLists & { reason: string }) | null {
  if (!err) return null;
  const message = messageOf(err);
  const marker = message.indexOf(DETAILS_MARKER);
  const lists = failureLists(err, message, marker < 0 ? message.length : marker);
  if (lists.unresolvedRestores.length === 0 && lists.unresolvedTransfers.length === 0) return null;
  const reason = (marker < 0 ? message : message.slice(0, marker)).replace(/[:\s]+$/, '');
  return { ...lists, reason };
}

/** Resolves task and host labels, preferring the first registry that still knows the task. */
export function labelReconcileTasks(
  items: readonly { hostId: string; taskId: string }[],
  ...registries: (Registry | null | undefined)[]
): ReconcileTaskRef[] {
  const seen = new Set<string>();
  return items.flatMap((item) => {
    if (seen.has(item.taskId)) return [];
    seen.add(item.taskId);
    let label = item.taskId;
    let hostLabel = item.hostId;
    for (const registry of registries) {
      const task = registry?.tasks.find((candidate) => candidate.taskId === item.taskId);
      if (task) {
        label = task.label || task.taskId;
        break;
      }
    }
    for (const registry of registries) {
      const host = registry?.hosts.find((candidate) => candidate.hostId === item.hostId);
      if (host) {
        hostLabel = host.label || host.hostId;
        break;
      }
    }
    return [{ taskId: item.taskId, hostId: item.hostId, label, hostLabel }];
  });
}

/** Builds the report for any save failure that carries reconciliation state, else `null`. */
export function reconcileFailureReport(
  err: unknown,
  ...registries: (Registry | null | undefined)[]
): ReconcileFailureReport | null {
  const known = (err as { reconcileReport?: ReconcileFailureReport } | null)?.reconcileReport;
  if (known && typeof known === 'object' && Array.isArray(known.transfers)) return known;
  const guard = parseGuardTransferError(err);
  if (guard) {
    return {
      code: guard.code,
      committed: guard.committed,
      taskCount: guard.taskCount,
      transfers: labelReconcileTasks(guard.unresolvedTransfers, ...registries),
      restores: labelReconcileTasks(guard.unresolvedRestores, ...registries),
    };
  }
  const host = parseHostUnreachableFailure(err);
  if (host) {
    return {
      code: 'HOST_UNREACHABLE_RECONCILE',
      committed: false,
      taskCount: host.taskCount,
      transfers: [],
      restores: labelReconcileTasks(host.unresolvedRestores, ...registries),
    };
  }
  const other = parseReconcileFailureLists(err);
  if (!other) return null;
  return {
    code: 'RECONCILE_FAILED',
    committed: false,
    taskCount: other.unresolvedTransfers.length + other.unresolvedRestores.length,
    transfers: labelReconcileTasks(other.unresolvedTransfers, ...registries),
    restores: labelReconcileTasks(other.unresolvedRestores, ...registries),
    reason: other.reason,
  };
}

const INLINE_TASK_LIMIT = 5;

/** Compact inline task list: `A Worker 3 (host-a-3)、…` plus a count of the rest. */
export function formatReconcileTasks(locale: Locale, tasks: readonly ReconcileTaskRef[]): string {
  const separator = locale === 'en-US' ? ', ' : '、';
  const shown = tasks.slice(0, INLINE_TASK_LIMIT).map((task) => (task.label === task.taskId ? task.taskId : `${task.label} (${task.taskId})`));
  const rest = tasks.length - shown.length;
  return rest > 0
    ? `${shown.join(separator)}${translate(locale, 'reconcile.moreTasks', { count: rest })}`
    : shown.join(separator);
}

/** Restores sentence appended to every message whose report lists unresolved restores. */
export function unresolvedRestoresSentence(locale: Locale, restores: readonly ReconcileTaskRef[]): string {
  if (restores.length === 0) return '';
  return translate(locale, 'reconcile.unresolvedRestoresSentence', {
    count: restores.length,
    tasks: formatReconcileTasks(locale, restores),
  });
}

/** One localized sentence set describing the report (used for banners and inline errors). */
export function reconcileFailureMessage(locale: Locale, report: ReconcileFailureReport): string {
  const restores = unresolvedRestoresSentence(locale, report.restores);
  const join = (head: string) => (restores ? `${head}${locale === 'en-US' ? ' ' : ''}${restores}` : head);
  if (report.code === 'GUARD_TRANSFER_UNRESOLVED' || report.code === 'GUARD_TRANSFER_ABORTED') {
    const state = report.committed ? 'committed' : 'aborted';
    const key = `errors.${report.code}_${state}`;
    return join(
      translate(locale, key, {
        count: report.transfers.length || report.taskCount,
        tasks: formatReconcileTasks(locale, report.transfers),
      }),
    );
  }
  if (report.code === 'HOST_UNREACHABLE_RECONCILE') {
    return join(translate(locale, 'errors.HOST_UNREACHABLE_RECONCILE', { taskCount: report.taskCount }));
  }
  const transfers = report.transfers.length
    ? translate(locale, 'reconcile.unresolvedTransfersSentence', {
        count: report.transfers.length,
        tasks: formatReconcileTasks(locale, report.transfers),
      })
    : '';
  const head = translate(locale, 'errors.RECONCILE_FAILED', { reason: report.reason ?? '' });
  return join([head, transfers].filter(Boolean).join(locale === 'en-US' ? ' ' : ''));
}
