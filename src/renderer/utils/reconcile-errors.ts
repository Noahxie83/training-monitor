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
 *
 * A structured code is recognized only as the leading token once the transport prefixes are
 * stripped (or as the error's declared code), and it decides the recovery action on its own: the
 * JSON payload and any localized display text are never searched for another code.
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
/**
 * Task references are opaque identifiers of up to 1024 code points: the bound `validateTaskId`
 * applies to new IDs and to the registered (legacy) identities every registry read returns.
 */
const MAX_ID_CODE_POINTS = 1024;
const MAX_ARM_CODE_POINTS = 128;
/** Start of the JSON details object main appends (`{"unresolvedRestores":…,"unresolvedTransfers":…}`). */
const DETAILS_MARKER = '{"unresolvedRestores":';

/** Structured codes, recognized only as the leading token of a message (after transport prefixes). */
const STRUCTURED_CODES = ['GUARD_TRANSFER_UNRESOLVED', 'GUARD_TRANSFER_ABORTED', 'HOST_UNREACHABLE_RECONCILE'] as const;
type StructuredCode = (typeof STRUCTURED_CODES)[number];

/** Electron's `ipcRenderer.invoke` wrapper: `Error invoking remote method '<channel>': `. */
const IPC_PREFIX_RE = /^Error invoking remote method '[^'\r\n]*': /;
/** The stringified error name that follows it (`Error: <message>`). */
const ERROR_NAME_PREFIX = 'Error: ';

/** Non-empty string of at most `max` Unicode code points (not UTF-16 code units). */
function shortText(value: unknown, max = MAX_ID_CODE_POINTS): string | null {
  return typeof value === 'string' && value.length > 0 && Array.from(value).length <= max ? value : null;
}

function nestedArm(value: unknown): string | null {
  const task = (value as { task?: { autoStart?: { armId?: unknown } } } | null | undefined)?.task;
  return shortText(task?.autoStart?.armId, MAX_ARM_CODE_POINTS);
}

function normalizeRestores(value: unknown): UnresolvedRestore[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_ITEMS).flatMap((item): UnresolvedRestore[] => {
    const row = item as Record<string, unknown> | null;
    const hostId = shortText(row?.hostId);
    const taskId = shortText(row?.taskId);
    return hostId && taskId ? [{ hostId, taskId, armId: shortText(row?.armId, MAX_ARM_CODE_POINTS) }] : [];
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
      previousArmId: shortText(row?.previousArmId, MAX_ARM_CODE_POINTS) ?? nestedArm(row?.previous),
      nextArmId: shortText(row?.nextArmId, MAX_ARM_CODE_POINTS) ?? nestedArm(row?.next),
    }];
  });
}

function messageOf(err: unknown): string {
  if (typeof err === 'string') return err;
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : String(err);
}

/** Parses `text` as exactly one JSON details object; anything else yields `null`. */
function parseDetails(text: string): ReconcileFailureLists | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    return {
      unresolvedRestores: normalizeRestores(record.unresolvedRestores),
      unresolvedTransfers: normalizeTransfers(record.unresolvedTransfers),
    };
  } catch {
    return null;
  }
}

/** Removes only the recognized transport wrappers: the Electron IPC prefix, then one `Error: `. */
export function stripTransportPrefix(message: string): string {
  let rest = message;
  const ipc = IPC_PREFIX_RE.exec(rest);
  if (ipc) rest = rest.slice(ipc[0].length);
  if (rest.startsWith(ERROR_NAME_PREFIX)) rest = rest.slice(ERROR_NAME_PREFIX.length);
  return rest;
}

/** A message whose leading token is a structured code, split into its header fields and payload. */
interface StructuredFrame {
  code: StructuredCode;
  /** `<taskCount>` header field (`null` when absent). */
  taskCount: number | null;
  /** Guard frames only: the `committed|aborted` header field (`null` when absent). */
  committed: boolean | null;
  /** The trailing JSON payload (`null` when absent or not exactly one details object). */
  details: ReconcileFailureLists | null;
}

/**
 * Reads `<CODE>[:<taskCount>][:<committed|aborted>][:<JSON>]` anchored at the start of the message.
 * The code is identified once; the header fields are read positionally and the payload is parsed
 * as one JSON value, so text inside it (e.g. a task ID that contains another code) is never scanned.
 */
function parseStructuredFrame(message: string): StructuredFrame | null {
  const text = stripTransportPrefix(message);
  const code = STRUCTURED_CODES.find((candidate) => text === candidate || text.startsWith(`${candidate}:`));
  if (!code) return null;
  let rest = text.slice(code.length);
  const field = (pattern: RegExp): string | null => {
    const match = pattern.exec(rest);
    if (!match) return null;
    rest = rest.slice(match[0].length);
    return match[1]!;
  };
  const count = field(/^:(\d{1,15})(?=:|$)/);
  const state = code === 'HOST_UNREACHABLE_RECONCILE' ? null : field(/^:(committed|aborted)(?=:|$)/);
  return {
    code,
    taskCount: count === null ? null : Number(count),
    committed: state === null ? null : state === 'committed',
    details: rest.startsWith(':{') ? parseDetails(rest.slice(1)) : null,
  };
}

function isStructuredCode(value: string): value is StructuredCode {
  return (STRUCTURED_CODES as readonly string[]).includes(value);
}

/** The code an error object declares itself (`errorCode`, `code`, or an attached report's code). */
function declaredCode(err: unknown): string | null {
  const obj = err as { errorCode?: unknown; code?: unknown; reconcileReport?: { code?: unknown } } | null;
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.errorCode === 'string') return obj.errorCode;
  if (typeof obj.code === 'string') return obj.code;
  const reportCode = obj.reconcileReport && typeof obj.reconcileReport === 'object' ? obj.reconcileReport.code : undefined;
  return typeof reportCode === 'string' ? reportCode : null;
}

/**
 * The error's structured code, decided once: a declared code is authoritative (its message, which
 * may be localized display text, only supplies header fields when it carries the same code);
 * otherwise only the leading token of the transport-stripped message counts.
 */
function classify(err: unknown): { code: StructuredCode; frame: StructuredFrame | null } | null {
  const frame = parseStructuredFrame(messageOf(err));
  const declared = declaredCode(err);
  if (declared !== null) {
    if (!isStructuredCode(declared)) return null;
    return { code: declared, frame: frame?.code === declared ? frame : null };
  }
  return frame ? { code: frame.code, frame } : null;
}

/** Lists carried by the error object itself (in-process) or by the frame's JSON payload. */
function failureLists(err: unknown, frame: StructuredFrame | null): ReconcileFailureLists {
  const obj = err as { unresolvedRestores?: unknown; unresolvedTransfers?: unknown } | null;
  if (obj && typeof obj === 'object' && (Array.isArray(obj.unresolvedRestores) || Array.isArray(obj.unresolvedTransfers))) {
    return {
      unresolvedRestores: normalizeRestores(obj.unresolvedRestores),
      unresolvedTransfers: normalizeTransfers(obj.unresolvedTransfers),
    };
  }
  return frame?.details ?? { unresolvedRestores: [], unresolvedTransfers: [] };
}

function positiveCount(value: unknown, fallback: number): number {
  const count = Number(value);
  return Number.isSafeInteger(count) && count > 0 ? count : fallback;
}

/** `GUARD_TRANSFER_UNRESOLVED` / `GUARD_TRANSFER_ABORTED`, never to be shown as a safe skip. */
export function parseGuardTransferError(err: unknown): GuardTransferFailure | null {
  if (!err) return null;
  const known = (err as { guardTransfer?: GuardTransferFailure }).guardTransfer;
  if (known && typeof known === 'object' && (known.code === 'GUARD_TRANSFER_UNRESOLVED' || known.code === 'GUARD_TRANSFER_ABORTED')) {
    return known;
  }
  const found = classify(err);
  if (!found || (found.code !== 'GUARD_TRANSFER_UNRESOLVED' && found.code !== 'GUARD_TRANSFER_ABORTED')) return null;
  const params = (err as { errorParams?: { taskCount?: unknown; committed?: unknown } } | null)?.errorParams;
  const lists = failureLists(err, found.frame);
  return {
    code: found.code,
    taskCount: positiveCount(params?.taskCount ?? found.frame?.taskCount, Math.max(1, lists.unresolvedTransfers.length)),
    committed: typeof params?.committed === 'boolean' ? params.committed : found.frame?.committed === true,
    ...lists,
  };
}

/**
 * `STATE_DIR_MIGRATION_UNAVAILABLE`: a host `stateDir` change refused because an enabled
 * auto-start rule on that host holds a running or finished training attempt. Nothing was saved.
 */
export function isStateDirMigrationUnavailable(err: unknown): boolean {
  return !!err && stripTransportPrefix(messageOf(err)) === 'STATE_DIR_MIGRATION_UNAVAILABLE';
}

/** `HOST_UNREACHABLE_RECONCILE[:<count>[:<JSON>]]`, including its optional unresolved restores. */
export function parseHostUnreachableFailure(err: unknown): HostUnreachableFailure | null {
  if (!err) return null;
  const found = classify(err);
  if (found?.code !== 'HOST_UNREACHABLE_RECONCILE') return null;
  const params = err as { errorParams?: { taskCount?: unknown }; taskCount?: unknown } | null;
  return {
    taskCount: positiveCount(params?.errorParams?.taskCount ?? params?.taskCount ?? found.frame?.taskCount, 1),
    unresolvedRestores: failureLists(err, found.frame).unresolvedRestores,
  };
}

/** Unresolved compensations attached to any other save failure (e.g. a storage error). */
export function parseReconcileFailureLists(err: unknown): (ReconcileFailureLists & { reason: string }) | null {
  if (!err) return null;
  const message = messageOf(err);
  // The details object is the message's suffix; its quotes are escaped inside JSON strings, so the
  // last unescaped marker is where it starts.
  const marker = message.lastIndexOf(DETAILS_MARKER);
  const obj = err as { unresolvedRestores?: unknown; unresolvedTransfers?: unknown } | null;
  const carried = obj && typeof obj === 'object' && (Array.isArray(obj.unresolvedRestores) || Array.isArray(obj.unresolvedTransfers));
  const lists = carried
    ? failureLists(err, null)
    : (marker < 0 ? null : parseDetails(message.slice(marker))) ?? { unresolvedRestores: [], unresolvedTransfers: [] };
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
