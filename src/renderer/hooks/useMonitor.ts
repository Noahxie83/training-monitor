import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { projectRegistrySnapshot } from '../../shared/registry-snapshot';
import { RECENT_ALERT_LIMIT, type MonitorSnapshot, type MonitorUpdate } from '../../shared/api';
import type { AlertEvent, Preferences, Registry, SaveRegistryOptions } from '../../shared/contracts';
import { translate, type Locale } from '../i18n';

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

/** A full preferences value, or an updater applied to the latest saved preferences. */
export type PreferencesUpdate = Preferences | ((current: Preferences) => Preferences);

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

  constructor(taskCount: number, message: string) {
    super(message);
    this.name = 'HostUnreachableReconcileClientError';
    this.taskCount = taskCount;
  }
}

export function parseHostUnreachableReconcileError(err: unknown): { taskCount: number } | null {
  if (!err) return null;
  if (err instanceof HostUnreachableReconcileClientError) {
    return { taskCount: err.taskCount };
  }
  const obj = err as {
    code?: unknown;
    errorCode?: unknown;
    errorParams?: { taskCount?: unknown };
    message?: unknown;
  };
  if (obj.errorCode === 'HOST_UNREACHABLE_RECONCILE' || obj.code === 'HOST_UNREACHABLE_RECONCILE') {
    const count = Number(obj.errorParams?.taskCount);
    return { taskCount: Number.isSafeInteger(count) && count > 0 ? count : 1 };
  }
  const msg = typeof obj.message === 'string' ? obj.message : String(err);
  const match = /HOST_UNREACHABLE_RECONCILE(?::(\d+))?/.exec(msg);
  if (match) {
    const count = match[1] ? Number(match[1]) : 1;
    return { taskCount: Number.isSafeInteger(count) && count > 0 ? count : 1 };
  }
  return null;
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
  // Latest committed preferences, and the newest requested ones that functional updates build on.
  const preferencesRef = useRef<Preferences>(preferences);
  const desiredPreferencesRef = useRef<Preferences>(preferences);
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
  const [unreadAlertCount, setUnreadAlertCount] = useState<number>(0);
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
      desiredPreferencesRef.current = value;
      localeRef.current = value.locale === 'en-US' ? 'en-US' : 'zh-CN';
      themePreferenceRef.current = value.theme;
      setPreferences(value);
      applyTheme(value.theme);
    },
    [applyTheme],
  );

  const retryPreferencesLoad = useCallback(async () => {
    const request = ++preferencesRequest.current;
    setIsLoadingPreferences(true);
    setIsSavingPreferences(false);
    setPreferencesError(null);
    try {
      const prefs = await window.monitor.getPreferences();
      if (!mountedRef.current || request !== preferencesRequest.current) return;
      commitPreferences(prefs);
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
  }, [commitPreferences]);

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
    setUnreadAlertCount((count) => Math.min(count, sorted.length));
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
      commitPreferences(value);
      setIsLoadingPreferences(false);
      setIsSavingPreferences(false);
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
        setUnreadAlertCount((c) => c + 1);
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
    commitPreferences,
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
   * Saves preferences. An updater is applied to the newest *requested* preferences (not to a render
   * snapshot), so a delayed partial update — e.g. a group rename carrying its progress mode — keeps
   * a theme or locale change requested meanwhile, even while that save is still in flight. Saves
   * stay concurrent; only the newest request may commit, report errors or clear the saving state.
   */
  const updatePreferences = useCallback(
    async (update: PreferencesUpdate) => {
      const newPrefs = typeof update === 'function' ? update(desiredPreferencesRef.current) : update;
      desiredPreferencesRef.current = newPrefs;
      const request = ++preferencesRequest.current;
      setIsLoadingPreferences(false);
      setIsSavingPreferences(true);
      setPreferencesSaveError(null);
      try {
        const saved = await window.monitor.savePreferences(newPrefs);
        if (!mountedRef.current || request !== preferencesRequest.current) return;
        commitPreferences(saved);
        setPreferencesError(null);
        setAnnouncement(translate(localeRef.current, 'monitor.preferencesSaved'));
      } catch (err: any) {
        if (!mountedRef.current || request !== preferencesRequest.current) return;
        // The newest request failed: later updaters build on what is actually saved.
        desiredPreferencesRef.current = preferencesRef.current;
        const loc = localeRef.current;
        setPreferencesSaveError(
          translate(loc, 'monitor.savePreferencesFailed', {
            reason: err?.message || translate(loc, 'app.unknownError'),
          }),
        );
        throw err;
      } finally {
        if (mountedRef.current && request === preferencesRequest.current) setIsSavingPreferences(false);
      }
    },
    [commitPreferences],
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
      const reconcile = parseHostUnreachableReconcileError(err);
      if (reconcile) {
        const localized = translate(loc, 'errors.HOST_UNREACHABLE_RECONCILE', {
          taskCount: reconcile.taskCount,
        });
        throw new HostUnreachableReconcileClientError(reconcile.taskCount, localized);
      }
      const message = err?.message || translate(loc, 'monitor.saveRegistryFailed');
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
    setUnreadAlertCount(0);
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
    setUnreadAlertCount(0);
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
    markAlertsRead,
    clearAlerts,
  };
}
