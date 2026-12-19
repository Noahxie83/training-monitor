import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { projectRegistrySnapshot } from '../../shared/registry-snapshot';
import { RECENT_ALERT_LIMIT, type MonitorSnapshot, type MonitorUpdate } from '../../shared/api';
import type { AlertEvent, GroupProgressMode, Preferences, PreferencesPatch, Registry, SaveRegistryOptions } from '../../shared/contracts';
import { translate, type Locale } from '../i18n';
import {
  isStateDirMigrationUnavailable,
  parseGuardTransferError,
  parseHostUnreachableFailure,
  reconcileFailureMessage,
  reconcileFailureReport,
  type GuardTransferErrorCode,
  type GuardTransferFailure,
  type ReconcileFailureReport,
  type UnresolvedRestore,
} from '../utils/reconcile-errors';

const MAX_RECENT_ALERTS = 50;

function alertTime(alert: AlertEvent): number {
  const value = Date.parse(alert.observedAt);
  return Number.isFinite(value) ? value : 0;
}

/** Merges alert lists newest-first, deduplicated by `alertId` (first occurrence wins). */
export function mergeAlerts(primary: readonly AlertEvent[], secondary: readonly AlertEvent[], limit: number): AlertEvent[] {
  const seen = new Set<string>();
  const merged: AlertEvent[] = [];
  for (const alert of [...primary, ...secondary]) {
    if (seen.has(alert.alertId)) continue;
    seen.add(alert.alertId);
    merged.push(alert);
  }
  merged.sort((a, b) => alertTime(b) - alertTime(a));
  return merged.slice(0, limit);
}

export interface UseMonitorOptions {
  /**
   * While true (an editing modal is open), external `registryChanged` events are buffered instead
   * of replacing the registry under the editor; the newest buffered revision is applied on resume.
   */
  pauseRegistrySync?: boolean;
  /**
   * Receives desktop `focusTask` requests (notification clicks, pop-out "Open full details") so the
   * window can route them through its own task navigation. Without it the task is focused directly.
   */
  onFocusTask?: (taskId: string, hostId?: string) => void;
}

/**
 * A preferences change: a field-level patch (a full value is reduced to the fields it changes), or
 * an updater that builds one from the newest *requested* preferences.
 */
export type PreferencesUpdate =
  | PreferencesPatch
  | Preferences
  | ((current: Preferences) => PreferencesPatch | Preferences);

function ownProgressMode(modes: Preferences['groupProgressModes'], groupId: string): GroupProgressMode | undefined {
  return modes && Object.hasOwn(modes, groupId) ? modes[groupId] : undefined;
}

/** Applies a patch locally exactly like main's `mergePreferences` (a `null` group mode deletes the key). */
export function applyPreferencesPatch(base: Preferences, patch: PreferencesPatch): Preferences {
  const { groupProgressModesPatch, ...fields } = patch;
  const next: Preferences = { ...base, ...fields };
  if (groupProgressModesPatch) {
    const modes: Record<string, GroupProgressMode> = Object.create(null);
    for (const [groupId, mode] of Object.entries(base.groupProgressModes ?? {})) modes[groupId] = mode;
    for (const [groupId, mode] of Object.entries(groupProgressModesPatch)) {
      if (mode === null) delete modes[groupId];
      else modes[groupId] = mode;
    }
    next.groupProgressModes = modes;
  }
  return next;
}

function samePreferenceValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The minimal patch that turns `base` into `requested`: unchanged fields are dropped (so a stale
 * whole object never re-sends another window's or another request's field), whole group-mode maps
 * become per-key `groupProgressModesPatch` edits, and `revision` / `windowBounds` are never sent.
 */
export function preferencesPatchFrom(base: Preferences, requested: PreferencesPatch | Preferences): PreferencesPatch {
  const patch: PreferencesPatch = {};
  const modes: Record<string, GroupProgressMode | null> = Object.create(null);
  const setMode = (groupId: string, mode: GroupProgressMode | null) => {
    const current = ownProgressMode(base.groupProgressModes, groupId);
    if (mode === null ? current === undefined : current === mode) delete modes[groupId];
    else modes[groupId] = mode;
  };
  for (const [key, value] of Object.entries(requested)) {
    if (value === undefined || key === 'revision' || key === 'windowBounds') continue;
    if (key === 'groupProgressModesPatch') {
      for (const [groupId, mode] of Object.entries(value as Record<string, GroupProgressMode | null>)) setMode(groupId, mode);
    } else if (key === 'groupProgressModes') {
      const next = value as Record<string, GroupProgressMode>;
      for (const groupId of Object.keys(base.groupProgressModes ?? {})) if (!Object.hasOwn(next, groupId)) setMode(groupId, null);
      for (const [groupId, mode] of Object.entries(next)) setMode(groupId, mode);
    } else if (!samePreferenceValue(value, (base as unknown as Record<string, unknown>)[key])) {
      (patch as Record<string, unknown>)[key] = value;
    }
  }
  if (Object.keys(modes).length > 0) patch.groupProgressModesPatch = modes;
  return patch;
}

export function isEmptyPreferencesPatch(patch: PreferencesPatch): boolean {
  return Object.entries(patch).every(
    ([key, value]) => key === 'groupProgressModesPatch' && Object.keys(value ?? {}).length === 0,
  );
}

/** Drops from an older in-flight patch every field a newer patch overrides. */
function withoutOverridden(older: PreferencesPatch, newer: PreferencesPatch): PreferencesPatch {
  const kept: PreferencesPatch = {};
  for (const [key, value] of Object.entries(older)) {
    if (key === 'groupProgressModesPatch') {
      const modes: Record<string, GroupProgressMode | null> = Object.create(null);
      for (const [groupId, mode] of Object.entries(value as Record<string, GroupProgressMode | null>)) {
        if (!newer.groupProgressModesPatch || !Object.hasOwn(newer.groupProgressModesPatch, groupId)) modes[groupId] = mode;
      }
      if (Object.keys(modes).length > 0) kept.groupProgressModesPatch = modes;
    } else if (!Object.hasOwn(newer, key)) {
      (kept as Record<string, unknown>)[key] = value;
    }
  }
  return kept;
}

/**
 * Sends a field-level patch: main merges it into the latest persisted preferences under its write
 * lock. Older bridges without `patchPreferences` get the full requested value instead.
 */
function sendPreferencesPatch(patch: PreferencesPatch, whole: Preferences): Promise<Preferences> {
  if (typeof window.desktop?.patchPreferences === 'function') return window.desktop.patchPreferences(patch);
  if (typeof window.monitor.patchPreferences === 'function') return window.monitor.patchPreferences(patch);
  const { revision: _revision, ...value } = whole;
  return window.monitor.savePreferences(value);
}

interface PendingPreferencesPatch {
  seq: number;
  /** Fields this request still owns: a newer request removes the fields it overrides. */
  patch: PreferencesPatch;
}

/** Explicit alert dismissal / clear go through the desktop bridge (it re-broadcasts to every window). */
function dismissAlertRemotely(alertId: string): void {
  const call = window.desktop?.dismissAlert
    ? window.desktop.dismissAlert(alertId)
    : window.monitor?.dismissAlert?.(alertId);
  void Promise.resolve(call).catch((err: unknown) => console.warn('MONITOR_DISMISS_ALERT_FAILED', err));
}

function clearAlertsRemotely(): void {
  const call = window.desktop?.clearAlerts ? window.desktop.clearAlerts() : window.monitor?.clearAlerts?.();
  void Promise.resolve(call).catch((err: unknown) => console.warn('MONITOR_CLEAR_ALERTS_FAILED', err));
}

export class HostUnreachableReconcileClientError extends Error {
  readonly code = 'HOST_UNREACHABLE_RECONCILE' as const;
  readonly errorCode = 'HOST_UNREACHABLE_RECONCILE' as const;
  readonly taskCount: number;
  /** Waits on reachable hosts that this save cancelled and could not restore. */
  readonly unresolvedRestores: UnresolvedRestore[];
  readonly reconcileReport?: ReconcileFailureReport;

  constructor(
    taskCount: number,
    message: string,
    details: { unresolvedRestores?: UnresolvedRestore[]; report?: ReconcileFailureReport } = {},
  ) {
    super(message);
    this.name = 'HostUnreachableReconcileClientError';
    this.taskCount = taskCount;
    this.unresolvedRestores = details.unresolvedRestores ?? [];
    if (details.report) this.reconcileReport = details.report;
  }
}

/**
 * A guard transfer whose remote outcome is unknown (`GUARD_TRANSFER_UNRESOLVED`) or that was rolled
 * back (`GUARD_TRANSFER_ABORTED`). Unlike a confirmed refusal it is never a harmless skip:
 * `committed` says whether the registry change was persisted.
 */
export class GuardTransferClientError extends Error {
  readonly code: GuardTransferErrorCode;
  readonly errorCode: GuardTransferErrorCode;
  readonly committed: boolean;
  readonly guardTransfer: GuardTransferFailure;
  readonly reconcileReport: ReconcileFailureReport;

  constructor(failure: GuardTransferFailure, report: ReconcileFailureReport, message: string) {
    super(message);
    this.name = 'GuardTransferClientError';
    this.code = failure.code;
    this.errorCode = failure.code;
    this.committed = failure.committed;
    this.guardTransfer = failure;
    this.reconcileReport = report;
  }
}

/** True for a guard-transfer failure whose registry change was nevertheless committed. */
export function parseGuardTransferCommitted(err: unknown): boolean {
  return parseGuardTransferError(err)?.committed === true;
}

export function parseHostUnreachableReconcileError(
  err: unknown,
): { taskCount: number; unresolvedRestores: UnresolvedRestore[] } | null {
  if (!err) return null;
  if (err instanceof HostUnreachableReconcileClientError) {
    return { taskCount: err.taskCount, unresolvedRestores: err.unresolvedRestores };
  }
  return parseHostUnreachableFailure(err);
}

function applyDocumentTheme(nextTheme: 'light' | 'dark'): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const current = root.getAttribute('data-theme');
  if (current === nextTheme) return;
  // Disable transitions for 1 frame to guarantee zero button/surface flash on theme switch
  root.classList.add('theme-switching');
  root.setAttribute('data-theme', nextTheme);
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        root.classList.remove('theme-switching');
      });
    });
  } else {
    root.classList.remove('theme-switching');
  }
}

export function useMonitor(options: UseMonitorOptions = {}) {
  const pauseRegistrySync = options.pauseRegistrySync === true;
  const onFocusTaskRef = useRef(options.onFocusTask);
  onFocusTaskRef.current = options.onFocusTask;
  const [cachedSnapshot, setSnapshot] = useState<MonitorSnapshot | null>(null);
  const [selection, setSelection] = useState<{ hostId: string | null; taskId: string | null; view: 'host' | 'task' }>({
    hostId: null,
    taskId: null,
    view: 'task',
  });
  const rememberedTasks = useRef(new Map<string, string>());
  const pendingFocusRef = useRef<{ taskId: string; hostId?: string } | null>(null);
  const connecting = useRef(new Set<string>());
  const [connectingHostIds, setConnectingHostIds] = useState<string[]>([]);
  const [hostConnectionErrors, setHostConnectionErrors] = useState<Record<string, string>>({});
  const [preferences, setPreferences] = useState<Preferences>({ theme: 'system' });
  // Latest acknowledged (persisted) preferences. Requested-but-unacknowledged changes live in
  // `pendingPreferencePatchesRef` and are rebased on top of every newer acknowledgment.
  const preferencesRef = useRef<Preferences>(preferences);
  const pendingPreferencePatchesRef = useRef<PendingPreferencesPatch[]>([]);
  const preferenceSeqRef = useRef(0);
  // Newest request whose reply (or a broadcast issued after it) was applied; orders revisionless replies.
  const acknowledgedPreferenceSeqRef = useRef(0);
  const preferencesRevisionRef = useRef(Number.NEGATIVE_INFINITY);
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>('dark');
  const [registry, setRegistry] = useState<Registry | null>(null);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  // Alert history feeding campaign attention items. Opening the bell ("mark read") never touches it;
  // explicit dismissals and the bell's Clear remove alerts here and, via the backend, in every window.
  const [recentAlerts, setRecentAlerts] = useState<AlertEvent[]>([]);
  const recentAlertsRef = useRef<AlertEvent[]>(recentAlerts);
  recentAlertsRef.current = recentAlerts;
  // Session dismissals of attention items (alert IDs and state-derived incident keys).
  const [dismissedAlertIds, setDismissedAlertIds] = useState<ReadonlySet<string>>(() => new Set());
  // Unread alerts by identity (mirrors main's tray): a dismissal removes exactly the dismissed IDs.
  const [unreadAlertIds, setUnreadAlertIds] = useState<ReadonlySet<string>>(() => new Set());
  const unreadAlertCount = unreadAlertIds.size;
  // Bumped by every authoritative alert list (cross-window broadcast or local clear) so a slower
  // hydration can never resurrect alerts that were dismissed or cleared meanwhile.
  const alertsEpochRef = useRef(0);
  const removedAlertIdsRef = useRef(new Set<string>());
  const pauseRegistrySyncRef = useRef(pauseRegistrySync);
  pauseRegistrySyncRef.current = pauseRegistrySync;
  const pendingExternalRegistryRef = useRef<Registry | null>(null);

  const snapshot = useMemo(
    () =>
      registry
        ? projectRegistrySnapshot(
            cachedSnapshot ?? {
              version: 1,
              demo: false,
              hosts: [],
              tasks: [],
              sources: [],
            },
            registry,
          )
        : cachedSnapshot,
    [cachedSnapshot, registry],
  );

  const snapshotRef = useRef<MonitorSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;

  const [registryError, setRegistryError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<string>('');
  const [lastSyncTime, setLastSyncTime] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [preferencesError, setPreferencesError] = useState<string | null>(null);
  const [preferencesSaveError, setPreferencesSaveError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [isLoadingSnapshot, setIsLoadingSnapshot] = useState(false);
  const [isLoadingPreferences, setIsLoadingPreferences] = useState(false);
  const [isSavingPreferences, setIsSavingPreferences] = useState(false);
  // Invalidates an in-flight preferences *load* once a save or broadcast happened meanwhile.
  const preferencesRequest = useRef(0);
  const snapshotRequest = useRef(0);
  const refreshRequest = useRef(0);
  const mountedRef = useRef(true);
  const error = snapshotError ?? preferencesError ?? preferencesSaveError ?? refreshError;
  const prevHostsRef = useRef<Map<string, string>>(new Map());

  const locale: Locale = preferences.locale === 'en-US' ? 'en-US' : 'zh-CN';
  const localeRef = useRef<Locale>(locale);
  localeRef.current = locale;
  const themePreferenceRef = useRef<Preferences['theme']>(preferences.theme);
  themePreferenceRef.current = preferences.theme;

  // Apply theme to document with 1-frame anti-flash protection
  const applyTheme = useCallback((theme: 'system' | 'light' | 'dark') => {
    if (theme === 'system') {
      const isDark =
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? window.matchMedia('(prefers-color-scheme: dark)').matches
          : true;
      const next = isDark ? 'dark' : 'light';
      applyDocumentTheme(next);
      setResolvedTheme(next);
    } else {
      applyDocumentTheme(theme);
      setResolvedTheme(theme);
    }
  }, []);

  // Dynamic listener for system theme changes (I12)
  useEffect(() => {
    if (preferences.theme !== 'system') return;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (e: MediaQueryListEvent) => {
      if (themePreferenceRef.current !== 'system') return;
      const nextTheme = e.matches ? 'dark' : 'light';
      applyDocumentTheme(nextTheme);
      setResolvedTheme(nextTheme);
    };

    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleChange);
      return () => mql.removeEventListener('change', handleChange);
    } else if (typeof (mql as any).addListener === 'function') {
      (mql as any).addListener(handleChange);
      return () => (mql as any).removeListener(handleChange);
    }
  }, [preferences.theme]);

  const retrySnapshotLoad = useCallback(async () => {
    const request = ++snapshotRequest.current;
    setIsLoadingSnapshot(true);
    setSnapshotError(null);
    try {
      const s = await window.monitor.getSnapshot();
      if (!mountedRef.current || request !== snapshotRequest.current) return;
      setSnapshot((prev) => prev ?? s);
      setLastSyncTime(new Date().toISOString());
    } catch (err: any) {
      if (mountedRef.current && request === snapshotRequest.current) {
        const loc = localeRef.current;
        setSnapshotError(
          translate(loc, 'monitor.loadSnapshotFailed', {
            reason: err?.message || translate(loc, 'app.unknownError'),
          }),
        );
      }
    } finally {
      if (mountedRef.current && request === snapshotRequest.current) setIsLoadingSnapshot(false);
    }
  }, []);

  const commitPreferences = useCallback(
    (value: Preferences) => {
      preferencesRef.current = value;
      localeRef.current = value.locale === 'en-US' ? 'en-US' : 'zh-CN';
      themePreferenceRef.current = value.theme;
      setPreferences(value);
      applyTheme(value.theme);
    },
    [applyTheme],
  );

  /** The acknowledged preferences with every still-in-flight local patch rebased on top. */
  const desiredPreferences = useCallback(
    () =>
      pendingPreferencePatchesRef.current.reduce(
        (current, entry) => applyPreferencesPatch(current, entry.patch),
        preferencesRef.current,
      ),
    [],
  );

  /** Saving lasts while any request still owns a field (superseded requests no longer count). */
  const syncSavingPreferences = useCallback(() => {
    if (!mountedRef.current) return;
    setIsSavingPreferences(pendingPreferencePatchesRef.current.some((entry) => !isEmptyPreferencesPatch(entry.patch)));
  }, []);

  /**
   * Applies an acknowledged snapshot (reply, broadcast or load) monotonically by `revision`, so an
   * older echo can never replace a newer write. Revisionless values (older bridges) are ordered by
   * request sequence; a broadcast or load without `seq` supersedes every reply issued before it.
   */
  const acceptPreferences = useCallback(
    (value: Preferences, seq?: number): boolean => {
      if (typeof value.revision === 'number') {
        if (value.revision < preferencesRevisionRef.current) return false;
        preferencesRevisionRef.current = value.revision;
      } else if (seq !== undefined && seq < acknowledgedPreferenceSeqRef.current) {
        return false;
      }
      acknowledgedPreferenceSeqRef.current = Math.max(acknowledgedPreferenceSeqRef.current, seq ?? preferenceSeqRef.current);
      commitPreferences(value);
      return true;
    },
    [commitPreferences],
  );

  const retryPreferencesLoad = useCallback(async () => {
    const request = ++preferencesRequest.current;
    setIsLoadingPreferences(true);
    syncSavingPreferences();
    setPreferencesError(null);
    try {
      const prefs = await window.monitor.getPreferences();
      if (!mountedRef.current || request !== preferencesRequest.current) return;
      acceptPreferences(prefs);
    } catch (err: any) {
      if (mountedRef.current && request === preferencesRequest.current) {
        const loc = localeRef.current;
        setPreferencesError(
          translate(loc, 'monitor.loadPreferencesFailed', {
            reason: err?.message || translate(loc, 'app.unknownError'),
          }),
        );
      }
    } finally {
      if (mountedRef.current && request === preferencesRequest.current) setIsLoadingPreferences(false);
    }
  }, [acceptPreferences, syncSavingPreferences]);

  const registryRef = useRef<Registry | null>(registry);
  const latestRevisionRef = useRef(Number.NEGATIVE_INFINITY);
  /**
   * The single monotonic gate for every registry result (initial load, reload, save, cross-window
   * broadcast): a response older than the newest revision seen is dropped, whatever its arrival order.
   */
  const applyRegistryIfNewer = useCallback((incoming: Registry): boolean => {
    if (incoming.revision < latestRevisionRef.current) return false;
    latestRevisionRef.current = incoming.revision;
    registryRef.current = incoming;
    setRegistry((previous) => (previous && previous.revision > incoming.revision ? previous : incoming));
    return true;
  }, []);
  const applyExternalRegistry = useCallback(
    (value: Registry) => {
      // A newer registry from another window resolves a stale REVISION_CONFLICT banner.
      if (applyRegistryIfNewer(value)) setRegistryError(null);
    },
    [applyRegistryIfNewer],
  );

  const applyAlertHistory = useCallback((history: readonly AlertEvent[]) => {
    alertsEpochRef.current += 1;
    const sorted = mergeAlerts(history, [], RECENT_ALERT_LIMIT);
    setRecentAlerts(sorted);
    setAlerts(sorted.slice(0, MAX_RECENT_ALERTS));
    // Keep exactly the unread alerts that survived (a dismissal elsewhere removes its own ID only).
    const surviving = new Set(history.map((alert) => alert.alertId));
    setUnreadAlertIds((previous) => {
      if ([...previous].every((alertId) => surviving.has(alertId))) return previous;
      return new Set([...previous].filter((alertId) => surviving.has(alertId)));
    });
  }, []);

  const focusTask = useCallback((taskId: string, explicitHostId?: string) => {
    const latest = snapshotRef.current;
    const foundTask = latest?.tasks.find((item) => item.taskId === taskId);
    const resolvedHostId = foundTask?.hostId ?? explicitHostId ?? null;
    if (resolvedHostId) {
      rememberedTasks.current.set(resolvedHostId, taskId);
      // Not observed yet: keep the request and apply it as soon as the task appears.
      pendingFocusRef.current = foundTask ? null : { taskId, hostId: resolvedHostId };
      setSelection({ hostId: resolvedHostId, taskId, view: 'task' });
    } else {
      pendingFocusRef.current = { taskId };
      setSelection((current) => ({ ...current, taskId, view: 'task' }));
    }
  }, []);

  // Apply the newest registry buffered while an editing modal was open.
  useEffect(() => {
    if (pauseRegistrySync) return;
    const pending = pendingExternalRegistryRef.current;
    if (!pending) return;
    pendingExternalRegistryRef.current = null;
    applyExternalRegistry(pending);
  }, [pauseRegistrySync, applyExternalRegistry]);

  // Load initial data and subscribe
  useEffect(() => {
    let mounted = true;
    mountedRef.current = true;
    void retryPreferencesLoad();
    void retrySnapshotLoad();

    const stopPreferenceUpdates = window.desktop?.onPreferencesChanged((value) => {
      if (!mounted) return;
      preferencesRequest.current++;
      // An older echo is dropped; a newer one becomes the base under the still-pending patches,
      // which keep both their fields and the saving state until their own replies arrive.
      if (!acceptPreferences(value)) return;
      setIsLoadingPreferences(false);
      syncSavingPreferences();
      setPreferencesError(null);
      setPreferencesSaveError(null);
    });
    const stopRegistryUpdates = window.desktop?.onRegistryChanged((value) => {
      if (!mounted) return;
      if (pauseRegistrySyncRef.current) {
        const pending = pendingExternalRegistryRef.current;
        if (!pending || pending.revision <= value.revision) pendingExternalRegistryRef.current = value;
        return;
      }
      applyExternalRegistry(value);
    });
    const stopFocusTask = window.desktop?.onFocusTask?.((taskId, explicitHostId) => {
      if (!mounted) return;
      const handler = onFocusTaskRef.current;
      if (handler) handler(taskId, explicitHostId);
      else focusTask(taskId, explicitHostId);
    });
    const stopAlertUpdates = window.desktop?.onAlertsChanged?.((history) => {
      if (mounted) applyAlertHistory(history);
    });

    window.monitor
      .getRegistry()
      .then((reg) => {
        if (mounted) applyRegistryIfNewer(reg);
      })
      .catch((err) => {
        if (mounted) {
          const loc = localeRef.current;
          setRegistryError(
            translate(loc, 'monitor.loadRegistryFailed', {
              reason: err?.message || translate(loc, 'app.unknownError'),
            }),
          );
        }
      });

    const hydrateEpoch = alertsEpochRef.current;
    const hydrate = window.monitor.getRecentAlerts?.();
    if (hydrate) {
      void hydrate
        .then((history) => {
          // A broadcast or clear that arrived meanwhile is newer than this history.
          if (!mounted || !Array.isArray(history) || hydrateEpoch !== alertsEpochRef.current) return;
          const kept = history.filter((alert) => !removedAlertIdsRef.current.has(alert.alertId));
          setAlerts((prev) => mergeAlerts(prev, kept, MAX_RECENT_ALERTS));
          setRecentAlerts((prev) => mergeAlerts(prev, kept, RECENT_ALERT_LIMIT));
        })
        .catch((err: unknown) => {
          console.warn('MONITOR_RECENT_ALERTS_UNAVAILABLE', err);
        });
    }

    const unsubscribe = window.monitor.subscribe((update: MonitorUpdate) => {
      if (update.kind === 'snapshot') {
        setSnapshot(update.snapshot);
        setLastSyncTime(new Date().toISOString());
        setHostConnectionErrors((previous) => {
          const next = { ...previous };
          let changed = false;
          for (const host of update.snapshot.hosts) {
            if (host.connection === 'connected' && host.freshness === 'fresh' && next[host.hostId]) {
              delete next[host.hostId];
              changed = true;
            }
          }
          return changed ? next : previous;
        });

        const prevHosts = prevHostsRef.current;
        for (const host of update.snapshot.hosts) {
          const prevConn = prevHosts.get(host.hostId);
          if (prevConn && prevConn !== host.connection) {
            setAnnouncement(
              translate(localeRef.current, 'monitor.hostStatusChanged', {
                hostId: host.hostId,
                status: host.connection,
              }),
            );
          }
          prevHosts.set(host.hostId, host.connection);
        }
      } else if (update.kind === 'alert') {
        setAlerts((prev) => [update.alert, ...prev.filter((a) => a.alertId !== update.alert.alertId)].slice(0, MAX_RECENT_ALERTS));
        setRecentAlerts((prev) => mergeAlerts([update.alert], prev, RECENT_ALERT_LIMIT));
        const alertId = update.alert.alertId;
        setUnreadAlertIds((previous) => {
          if (previous.has(alertId)) return previous;
          const next = new Set(previous);
          next.add(alertId);
          // Same bound as main's tray: the oldest unread falls out first.
          while (next.size > RECENT_ALERT_LIMIT) next.delete(next.values().next().value!);
          return next;
        });
      }
    });

    return () => {
      mounted = false;
      mountedRef.current = false;
      preferencesRequest.current++;
      snapshotRequest.current++;
      refreshRequest.current++;
      unsubscribe();
      stopPreferenceUpdates?.();
      stopRegistryUpdates?.();
      stopFocusTask?.();
      stopAlertUpdates?.();
    };
  }, [
    acceptPreferences,
    syncSavingPreferences,
    retryPreferencesLoad,
    retrySnapshotLoad,
    applyExternalRegistry,
    applyRegistryIfNewer,
    applyAlertHistory,
    focusTask,
  ]);

  const activeHost = snapshot?.hosts.find((host) => host.hostId === selection.hostId) ?? snapshot?.hosts[0] ?? null;
  const hostTasks = snapshot?.tasks.filter((task) => task.hostId === activeHost?.hostId) ?? [];
  const activeTask =
    selection.view === 'host'
      ? null
      : (hostTasks.find((task) => task.taskId === selection.taskId) ?? hostTasks[0] ?? null);

  useEffect(() => {
    if (!snapshot) return;
    setSelection((current) => {
      const pending = pendingFocusRef.current;
      if (pending) {
        const focusedTask = snapshot.tasks.find((item) => item.taskId === pending.taskId);
        if (focusedTask) {
          pendingFocusRef.current = null;
          rememberedTasks.current.set(focusedTask.hostId, focusedTask.taskId);
          return current.hostId === focusedTask.hostId && current.taskId === focusedTask.taskId && current.view === 'task'
            ? current
            : { hostId: focusedTask.hostId, taskId: focusedTask.taskId, view: 'task' };
        }
      }

      const host = snapshot.hosts.find((item) => item.hostId === current.hostId) ?? snapshot.hosts[0];
      if (current.view === 'host') {
        return current.hostId === (host?.hostId ?? null)
          ? current
          : { hostId: host?.hostId ?? null, taskId: null, view: 'host' };
      }
      const tasks = host ? snapshot.tasks.filter((task) => task.hostId === host.hostId) : [];
      const taskId =
        tasks.find((task) => task.taskId === rememberedTasks.current.get(host?.hostId ?? ''))?.taskId ??
        tasks.find((task) => task.taskId === current.taskId)?.taskId ??
        tasks[0]?.taskId ??
        null;
      const hostId = host?.hostId ?? null;
      return current.hostId === hostId && current.taskId === taskId ? current : { hostId, taskId, view: 'task' };
    });
  }, [snapshot]);

  const selectHost = useCallback(
    (hostId: string) => {
      if (!snapshot?.hosts.some((host) => host.hostId === hostId)) return;
      pendingFocusRef.current = null;
      setSelection({ hostId, taskId: null, view: 'host' });
    },
    [snapshot],
  );

  const connectHost = useCallback(
    async (hostId: string) => {
      if (connecting.current.has(hostId)) return;
      const host = registry?.hosts.find((item) => item.hostId === hostId);
      if (!host?.enabled) return;
      connecting.current.add(hostId);
      setConnectingHostIds([...connecting.current]);
      setHostConnectionErrors((previous) => ({ ...previous, [hostId]: '' }));
      try {
        await window.monitor.requestRefresh({ hostId });
        if (mountedRef.current) {
          setAnnouncement(translate(localeRef.current, 'monitor.hostCheckDone', { hostId }));
        }
      } catch (reason) {
        if (mountedRef.current) {
          setHostConnectionErrors((previous) => ({
            ...previous,
            [hostId]: reason instanceof Error ? reason.message : String(reason),
          }));
        }
      } finally {
        connecting.current.delete(hostId);
        if (mountedRef.current) setConnectingHostIds([...connecting.current]);
      }
    },
    [registry],
  );

  /**
   * Saves a preferences change as a field-level patch. An updater sees the newest *requested*
   * preferences (acknowledged + every in-flight patch), so a delayed partial update — e.g. a group
   * rename carrying its progress mode — never drops a theme, locale or sidebar change requested
   * meanwhile. Requests stay concurrent (no queueing behind registry saves); a newer request takes
   * over the fields it overrides, and only a request that still owns a field reports its failure.
   */
  const updatePreferences = useCallback(
    async (update: PreferencesUpdate): Promise<void> => {
      const base = desiredPreferences();
      const patch = preferencesPatchFrom(base, typeof update === 'function' ? update(base) : update);
      if (isEmptyPreferencesPatch(patch)) return;
      const seq = ++preferenceSeqRef.current;
      preferencesRequest.current++;
      for (const pending of pendingPreferencePatchesRef.current) pending.patch = withoutOverridden(pending.patch, patch);
      const entry: PendingPreferencesPatch = { seq, patch };
      pendingPreferencePatchesRef.current.push(entry);
      const settle = () => {
        pendingPreferencePatchesRef.current = pendingPreferencePatchesRef.current.filter((item) => item !== entry);
      };
      setIsLoadingPreferences(false);
      setIsSavingPreferences(true);
      setPreferencesSaveError(null);
      let saved: Preferences;
      try {
        saved = await sendPreferencesPatch(patch, desiredPreferences());
      } catch (err: any) {
        settle();
        if (!mountedRef.current) return;
        syncSavingPreferences();
        // Every field of this request was overridden by a newer one: that request reports instead.
        if (isEmptyPreferencesPatch(entry.patch)) return;
        const loc = localeRef.current;
        setPreferencesSaveError(
          translate(loc, 'monitor.savePreferencesFailed', {
            reason: err?.message || translate(loc, 'app.unknownError'),
          }),
        );
        throw err;
      }
      settle();
      if (!mountedRef.current) return;
      acceptPreferences(saved, seq);
      syncSavingPreferences();
      setPreferencesError(null);
      setAnnouncement(translate(localeRef.current, 'monitor.preferencesSaved'));
    },
    [acceptPreferences, desiredPreferences, syncSavingPreferences],
  );

  const updateRegistry = useCallback(async (newRegistry: Registry, options?: SaveRegistryOptions) => {
    setRegistryError(null);
    try {
      const saved = options
        ? await window.monitor.saveRegistry(newRegistry, options)
        : await window.monitor.saveRegistry(newRegistry);
      applyRegistryIfNewer(saved);
      setAnnouncement(translate(localeRef.current, 'monitor.registrySaved'));
      // The persisted result (guard-refresh adoption is decided per task by the backend).
      return saved;
    } catch (err: any) {
      const loc = localeRef.current;
      // Labels come from the requested registry, else the one before the save (removed tasks).
      const labelSources = [newRegistry, registryRef.current];
      const reconcile = parseHostUnreachableReconcileError(err);
      if (reconcile) {
        const report = reconcileFailureReport(err, ...labelSources) ?? {
          code: 'HOST_UNREACHABLE_RECONCILE' as const,
          committed: false,
          taskCount: reconcile.taskCount,
          transfers: [],
          restores: [],
        };
        throw new HostUnreachableReconcileClientError(reconcile.taskCount, reconcileFailureMessage(loc, report), {
          unresolvedRestores: reconcile.unresolvedRestores,
          report,
        });
      }
      // Unknown or rolled-back guard transfers are reported as such, never as a safe skip; the
      // caller decides where to show them (`committed` means the registry change is persisted).
      const guard = parseGuardTransferError(err);
      if (guard) {
        const report = reconcileFailureReport(err, ...labelSources)!;
        throw new GuardTransferClientError(guard, report, reconcileFailureMessage(loc, report));
      }
      const report = reconcileFailureReport(err, ...labelSources);
      if (report) {
        const localized = Object.assign(new Error(reconcileFailureMessage(loc, report)), { reconcileReport: report, cause: err });
        setRegistryError(localized.message);
        throw localized;
      }
      const raw = typeof err?.message === 'string' ? err.message : '';
      if (raw.includes('INVALID_AUTO_START')) {
        const localized = Object.assign(new Error(translate(loc, 'errors.INVALID_AUTO_START')), { code: 'INVALID_AUTO_START', cause: err });
        setRegistryError(localized.message);
        throw localized;
      }
      if (isStateDirMigrationUnavailable(err)) {
        const localized = Object.assign(new Error(translate(loc, 'errors.STATE_DIR_MIGRATION_UNAVAILABLE')), {
          code: 'STATE_DIR_MIGRATION_UNAVAILABLE',
          cause: err,
        });
        setRegistryError(localized.message);
        throw localized;
      }
      const message = raw || translate(loc, 'monitor.saveRegistryFailed');
      setRegistryError(message);
      throw err;
    }
  }, [applyRegistryIfNewer]);

  const reloadRegistry = useCallback(async () => {
    setRegistryError(null);
    try {
      const reg = await window.monitor.getRegistry();
      // A slower reload never rolls back a newer revision that arrived meanwhile.
      return applyRegistryIfNewer(reg) ? reg : registryRef.current ?? reg;
    } catch (err: any) {
      const msg = err?.message || translate(localeRef.current, 'monitor.reloadRegistryFailed');
      setRegistryError(msg);
      throw err;
    }
  }, [applyRegistryIfNewer]);

  const refresh = useCallback(async () => {
    const request = ++refreshRequest.current;
    setIsRefreshing(true);
    setRefreshError(null);
    try {
      await window.monitor.requestRefresh({});
      if (mountedRef.current && request === refreshRequest.current) {
        setAnnouncement(translate(localeRef.current, 'monitor.refreshed'));
      }
    } catch (err: any) {
      if (mountedRef.current && request === refreshRequest.current) {
        const loc = localeRef.current;
        setRefreshError(
          translate(loc, 'monitor.refreshFailed', {
            reason: err?.message || translate(loc, 'app.unknownError'),
          }),
        );
      }
    } finally {
      if (mountedRef.current && request === refreshRequest.current) setIsRefreshing(false);
    }
  }, []);

  /** Opening the bell only resets the unread badge; it never removes alerts. */
  const markAlertsRead = useCallback(() => {
    setUnreadAlertIds((previous) => (previous.size === 0 ? previous : new Set()));
    void Promise.resolve(window.desktop?.markAlertsRead?.()).catch(() => undefined);
  }, []);
  /** Bell "Clear": removes every alert (bell and attention strip) in every window. */
  const clearAlerts = useCallback(() => {
    alertsEpochRef.current += 1;
    for (const alert of recentAlertsRef.current) removedAlertIdsRef.current.add(alert.alertId);
    setAlerts((previous) => {
      for (const alert of previous) removedAlertIdsRef.current.add(alert.alertId);
      return [];
    });
    setRecentAlerts([]);
    setUnreadAlertIds(new Set());
    clearAlertsRemotely();
  }, []);
  /**
   * Explicit dismissal of attention items / bell entries. Every key is hidden for this session;
   * keys that are real alert IDs are also dismissed in the backend, which syncs all windows.
   */
  const dismissAlerts = useCallback((keys: readonly string[]) => {
    if (keys.length === 0) return;
    setDismissedAlertIds((previous) => {
      const next = new Set(previous);
      for (const key of keys) next.add(key);
      return next;
    });
    const known = new Set(recentAlertsRef.current.map((alert) => alert.alertId));
    const alertIds = new Set(keys.filter((key) => known.has(key)));
    if (alertIds.size === 0) return;
    for (const id of alertIds) removedAlertIdsRef.current.add(id);
    setUnreadAlertIds((previous) =>
      [...alertIds].some((alertId) => previous.has(alertId))
        ? new Set([...previous].filter((alertId) => !alertIds.has(alertId)))
        : previous,
    );
    setAlerts((previous) => previous.filter((alert) => !alertIds.has(alert.alertId)));
    setRecentAlerts((previous) => previous.filter((alert) => !alertIds.has(alert.alertId)));
    for (const id of alertIds) dismissAlertRemotely(id);
  }, []);
  const dismissAlert = useCallback((alertId: string) => dismissAlerts([alertId]), [dismissAlerts]);
  /** Re-shows session dismissals whose incident ended (e.g. a failed task recovered). */
  const restoreDismissals = useCallback((keys: readonly string[]) => {
    if (keys.length === 0) return;
    setDismissedAlertIds((previous) => {
      if (!keys.some((key) => previous.has(key))) return previous;
      const next = new Set(previous);
      for (const key of keys) next.delete(key);
      return next;
    });
  }, []);

  return {
    snapshot,
    activeTask,
    activeTaskId: activeTask?.taskId ?? null,
    setActiveTaskId: focusTask,
    activeHost,
    activeHostId: activeHost?.hostId ?? null,
    selectHost,
    connectHost,
    connectingHostIds,
    hostConnectionErrors,
    preferences,
    locale,
    resolvedTheme,
    updatePreferences,
    registry,
    registryError,
    setRegistryError,
    updateRegistry,
    reloadRegistry,
    refresh,
    retrySnapshotLoad,
    retryPreferencesLoad,
    isLoadingSnapshot,
    isLoadingPreferences,
    isSavingPreferences,
    snapshotError,
    preferencesError,
    preferencesSaveError,
    refreshError,
    isRefreshing,
    error,
    announcement,
    lastSyncTime,
    alerts,
    recentAlerts,
    dismissedAlertIds,
    dismissAlert,
    dismissAlerts,
    restoreDismissals,
    unreadAlertCount,
    unreadAlertIds,
    markAlertsRead,
    clearAlerts,
  };
}
