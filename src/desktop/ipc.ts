import { BrowserWindow, clipboard, dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CopyCommandRequest, MonitorApi, OpenSshTerminalRequest } from '../shared/api';
import type { AlertEvent, Preferences, Registry, SaveRegistryOptions } from '../shared/contracts';
import { MONITOR_API_KEYS } from '../shared/api';
import type { GuardTransferReconcileError, HostUnreachableReconcileError, ReconcileFailures } from '../launch/reconcile';
import { CHANNELS } from './channels';
import { rendererEntryUrl, sendToWindowWhenLoaded, syncWindowTheme } from './window';
import { discoverSshHosts, discoverWslDistros } from '../transport/discovery';
import { buildHelperCommand, buildManagedTmuxAttachRemoteCommand, openLocalSshTerminal } from './notifications';
import {
  validateAlertId,
  validateControlTaskRequest,
  validateDiscoveredProcesses,
  validateDiscoveredSshHosts,
  validateDiscoveredWslDistros,
  validateExportLogsQuery,
  validateGpuSeriesQuery,
  validateGroupId,
  validateLogPage,
  validateLogQuery,
  validateLogSearchPage,
  validateLogSearchRequest,
  validateMetricSeriesQuery,
  validateMonitorSnapshot,
  validateMonitorUpdate,
  validatePreferences,
  validatePreferencesPatch,
  validateRecentAlerts,
  validateRegistry,
  validateSaveRegistryOptions,
  validateTaskId,
  validateWebhookChannelConfig,
} from '../shared/validate';

type Subscription = { sessionId: string; subscriptionId: string; contentsId: number; dispose: () => void };
const subscriptions = new Map<string, Subscription>();
const activeSessions = new Map<number, string>();
const lifecycleHooks = new Map<number, WebContents>();
const subscriptionKey = (contentsId: number, sessionId: string, subscriptionId: string) => `${contentsId}:${sessionId}:${subscriptionId}`;
const MAX_CONTENTS_SUBSCRIPTIONS = 8;

interface MonitorWindows {
  openGpuWindow: (hostId?: string) => void;
  openGroupWindow?: (groupId: string) => void;
  showMainWindow?: () => BrowserWindow | undefined;
  setActiveTask?: (taskId: string | null, source: WebContents) => void;
  markAlertsRead?: (source: WebContents) => void;
  onAlertsChanged?: (alerts: AlertEvent[]) => void;
  onPreferencesChanged?: (preferences: Preferences) => void;
}

function disposeContents(contentsId: number): void {
  for (const [key, subscription] of subscriptions) {
    if (subscription.contentsId === contentsId) { subscription.dispose(); subscriptions.delete(key); }
  }
  activeSessions.delete(contentsId);
}

function observeContents(contents: Electron.WebContents): void {
  if (lifecycleHooks.has(contents.id)) return;
  lifecycleHooks.set(contents.id, contents);
  contents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => { if (isMainFrame && !inPlace) disposeContents(contents.id); });
  contents.on('render-process-gone', () => disposeContents(contents.id));
  contents.once('destroyed', () => { disposeContents(contents.id); lifecycleHooks.delete(contents.id); });
}

export function registerMonitorIpc(api: MonitorApi, windows?: MonitorWindows): () => void {
  const publishAlertHistory = async () => {
    const alerts = api.getRecentAlerts ? validateRecentAlerts(await api.getRecentAlerts()) : [];
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(CHANNELS.alertsChanged, alerts);
    }
    windows?.onAlertsChanged?.(alerts);
  };
  const publishRegistry = (registry: Registry) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(CHANNELS.registryChanged, registry);
    }
    return registry;
  };
  const publishPreferences = (preferences: Preferences) => {
    syncWindowTheme(preferences.theme);
    windows?.onPreferencesChanged?.(preferences);
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(CHANNELS.preferencesChanged, preferences);
    }
    return preferences;
  };
  const managedSession = async (hostId: string, taskId?: string): Promise<string | undefined> => {
    if (!taskId) return undefined;
    const snapshot = await api.getSnapshot();
    const status = snapshot.tasks.find((task) => task.taskId === taskId && task.hostId === hostId)?.autoStart;
    if ((!status?.backend || status.backend === 'tmux') && status?.sessionName && /^tm-wait-[a-f0-9]{40}$/.test(status.sessionName)) {
      return status.sessionName;
    }
    return undefined;
  };
  const handlers: [string, (event: IpcMainInvokeEvent, arg?: unknown) => unknown][] = [
    [CHANNELS.snapshot, async (event) => { assertSender(event); return validateMonitorSnapshot(await api.getSnapshot()); }],
    [CHANNELS.recentAlerts, async (event) => {
      assertSender(event);
      return api.getRecentAlerts ? validateRecentAlerts(await api.getRecentAlerts()) : [];
    }],
    [CHANNELS.subscribe, (event, arg) => {
      assertSender(event);
      if (!arg || typeof arg !== 'object' || Array.isArray(arg) || Object.keys(arg).some((key) => !['sessionId', 'subscriptionId'].includes(key))) throw new TypeError('INVALID_SUBSCRIPTION');
      const request = arg as { sessionId?: unknown; subscriptionId?: unknown };
      if (typeof request.sessionId !== 'string' || !/^[0-9a-f-]{36}$/.test(request.sessionId) || typeof request.subscriptionId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(request.subscriptionId)) throw new TypeError('INVALID_SUBSCRIPTION');
      observeContents(event.sender);
      const previousSession = activeSessions.get(event.sender.id);
      if (previousSession && previousSession !== request.sessionId) disposeContents(event.sender.id);
      activeSessions.set(event.sender.id, request.sessionId);
      const key = subscriptionKey(event.sender.id, request.sessionId, request.subscriptionId);
      if (subscriptions.has(key)) throw new TypeError('INVALID_SUBSCRIPTION');
      let activeCount = 0;
      for (const subscription of subscriptions.values()) {
        if (subscription.contentsId === event.sender.id) activeCount += 1;
      }
      if (activeCount >= MAX_CONTENTS_SUBSCRIPTIONS) throw new Error('SUBSCRIPTION_LIMIT_REACHED');
      const { sessionId, subscriptionId } = request as { sessionId: string; subscriptionId: string };
      const dispose = api.subscribe((update) => {
        if (event.sender.isDestroyed() || activeSessions.get(event.sender.id) !== sessionId) return;
        try {
          const safe = validateMonitorUpdate(update);
          event.sender.send(CHANNELS.update, { sessionId, subscriptionId, update: safe });
        } catch (error) {
          console.warn('MONITOR_UPDATE_DELIVERY_FAILED', error);
        }
      });
      subscriptions.set(key, { contentsId: event.sender.id, sessionId, subscriptionId, dispose });
      return true;
    }],
    [CHANNELS.unsubscribe, (event, arg) => {
      assertSender(event);
      if (!arg || typeof arg !== 'object' || Array.isArray(arg) || Object.keys(arg).some((key) => !['sessionId', 'subscriptionId'].includes(key))) throw new TypeError('INVALID_SUBSCRIPTION');
      const request = arg as { sessionId?: unknown; subscriptionId?: unknown };
      if (typeof request.sessionId !== 'string' || typeof request.subscriptionId !== 'string') throw new TypeError('INVALID_SUBSCRIPTION');
      const key = subscriptionKey(event.sender.id, request.sessionId, request.subscriptionId);
      subscriptions.get(key)?.dispose(); subscriptions.delete(key); return true;
    }],
    [CHANNELS.refresh, async (event, arg) => { assertSender(event); const scope = exactScope(arg); await api.requestRefresh(scope); }],
    [CHANNELS.logs, async (event, arg) => { assertSender(event); return validateLogPage(await api.getLogs(validateLogQuery(arg))); }],
    [CHANNELS.search, async (event, arg) => { assertSender(event); return validateLogSearchPage(await api.searchLogs(validateLogSearchRequest(arg))); }],
    [CHANNELS.cancel, async (event, arg) => { assertSender(event); if (typeof arg !== 'string' || !arg) throw new TypeError('INVALID_REQUEST_ID'); await api.cancelRequest(arg); }],
    [CHANNELS.getRegistry, async (event) => { assertSender(event); return validateRegistry(await api.getRegistry(), true); }],
    [CHANNELS.saveRegistry, async (event, arg) => {
      assertSender(event);
      const existingIds = new Set((await api.getRegistry()).tasks.map(task => task.taskId));
      let rawRegistry: unknown = arg;
      let options: SaveRegistryOptions | undefined;
      if (arg && typeof arg === 'object' && !Array.isArray(arg) && Object.hasOwn(arg, 'registry') && !Object.hasOwn(arg, 'version')) {
        const wrapped = arg as { registry?: unknown; options?: unknown };
        if (Object.keys(wrapped).some((k) => k !== 'registry' && k !== 'options')) throw new TypeError('INVALID_REGISTRY');
        rawRegistry = wrapped.registry;
        if (wrapped.options !== undefined) options = validateSaveRegistryOptions(wrapped.options, existingIds);
      }
      const registry = await api.saveRegistry(validateRegistry(rawRegistry, existingIds), options).then(value => validateRegistry(value, true)).catch(async (error: unknown) => {
        const reconcile = error as Partial<HostUnreachableReconcileError | GuardTransferReconcileError> & Partial<ReconcileFailures>;
        const unresolvedRestores = reconcile?.unresolvedRestores?.map(({ hostId, taskId, armId }) => ({ hostId, taskId, armId })) ?? [];
        const unresolvedTransfers = reconcile?.unresolvedTransfers?.map(({ hostId, taskId, previous, next }) => ({
          hostId, taskId, previousArmId: previous.task.autoStart?.armId, nextArmId: next.task.autoStart?.armId,
        })) ?? [];
        const details = JSON.stringify({ unresolvedRestores, unresolvedTransfers });
        if (reconcile?.errorCode === 'HOST_UNREACHABLE_RECONCILE' && Number.isSafeInteger(reconcile.errorParams?.taskCount)) {
          // Electron serializes the invoke error message across the process boundary.
          throw new Error(`${reconcile.errorCode}:${reconcile.errorParams!.taskCount}${unresolvedRestores.length ? `:${details}` : ''}`);
        }
        if (reconcile?.errorCode === 'GUARD_TRANSFER_UNRESOLVED' || reconcile?.errorCode === 'GUARD_TRANSFER_ABORTED') {
          if (reconcile.errorParams?.committed) publishRegistry(validateRegistry(await api.getRegistry(), true));
          throw new Error(`${reconcile.errorCode}:${reconcile.errorParams?.taskCount ?? 1}:${reconcile.errorParams?.committed ? 'committed' : 'aborted'}:${details}`);
        }
        if (unresolvedRestores.length || unresolvedTransfers.length) throw new Error(`${(error as Error).message}:${details}`);
        throw error;
      });
      return publishRegistry(registry);
    }],
    [CHANNELS.getPrefs, async (event) => { assertSender(event); return validatePreferences(await api.getPreferences()); }],
    [CHANNELS.savePrefs, async (event, arg) => {
      assertSender(event);
      const requested = validatePreferences(arg);
      delete requested.windowBounds;
      return publishPreferences(validatePreferences(await api.savePreferences(requested)));
    }],
    [CHANNELS.patchPreferences, async (event, arg) => {
      assertSender(event);
      const patch = validatePreferencesPatch(arg);
      delete patch.windowBounds;
      if (!api.patchPreferences) throw new Error('PREFERENCES_PATCH_UNAVAILABLE');
      return publishPreferences(validatePreferences(await api.patchPreferences(patch)));
    }],
    [CHANNELS.metricSeries, async (event, arg) => {
      assertSender(event);
      const query = validateMetricSeriesQuery(arg);
      if (!api.getMetricSeries) return { taskId: query.taskId, series: {} };
      return api.getMetricSeries(query);
    }],
    [CHANNELS.gpuSeries, async (event, arg) => {
      assertSender(event);
      const query = validateGpuSeriesQuery(arg);
      if (!api.getGpuSeries) return { hostId: query.hostId, gpu: [], host: [] };
      return api.getGpuSeries(query);
    }],
    [CHANNELS.exportLogs, async (event, arg) => {
      assertSender(event);
      const query = validateExportLogsQuery(arg);
      if (!api.exportLogs) return { exportedCount: 0, path: null };
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (!parent || parent.isDestroyed()) throw new Error('EXPORT_WINDOW_UNAVAILABLE');
      const { canceled, filePath } = await dialog.showSaveDialog(parent, {
        defaultPath: 'training.log',
        filters: [{ name: 'Log files', extensions: ['log', 'txt'] }],
      });
      if (canceled || !filePath) return { exportedCount: 0, path: null, cancelled: true };
      return api.exportLogs({ ...query, destinationPath: filePath });
    }],
    [CHANNELS.discoverProcesses, async (event, arg) => {
      assertSender(event);
      if (typeof arg !== 'string' || !arg || arg.length > 256) throw new TypeError('INVALID_HOST_ID');
      if (!api.discoverProcesses) return [];
      return validateDiscoveredProcesses(await api.discoverProcesses(arg));
    }],
    [CHANNELS.controlTask, async (event, arg) => {
      assertSender(event);
      const request = validateControlTaskRequest(arg);
      if (!api.controlTask) {
        return { ok: false, taskId: request.taskId, action: request.action, errorCode: 'JOB_CONTROL_UNAVAILABLE', message: 'Job control not available' };
      }
      return api.controlTask(request);
    }],
    [CHANNELS.testWebhook, async (event, arg) => {
      assertSender(event);
      const webhook = validateWebhookChannelConfig(arg, 'INVALID_WEBHOOK');
      if (!api.testWebhook) return { ok: false, statusCode: null, error: 'WEBHOOK_UNAVAILABLE' };
      return api.testWebhook(webhook);
    }],
    [CHANNELS.openGpu, async (event, arg) => {
      assertSender(event);
      if (arg !== undefined && (typeof arg !== 'string' || !arg || arg.length > 256)) throw new TypeError('INVALID_HOST_ID');
      if (arg !== undefined && !(await api.getRegistry()).hosts.some(host => host.hostId === arg)) throw new Error('HOST_NOT_REGISTERED');
      if (!windows) throw new Error('GPU_WINDOW_UNAVAILABLE');
      windows.openGpuWindow(arg as string | undefined);
    }],
    [CHANNELS.openGroup, async (event, arg) => {
      assertSender(event);
      const groupId = validateGroupId(arg);
      if (!windows?.openGroupWindow) throw new Error('GROUP_WINDOW_UNAVAILABLE');
      windows.openGroupWindow(groupId);
    }],
    [CHANNELS.focusTaskInMain, async (event, arg) => {
      assertSender(event);
      const registration = validateRegistry(await api.getRegistry(), true);
      const taskId = validateTaskId(arg, 'INVALID_TASK_ID', new Set(registration.tasks.map(task => task.taskId)));
      const task = registration.tasks.find(item => item.taskId === taskId);
      if (!task) throw new Error('TASK_NOT_REGISTERED');
      const window = windows?.showMainWindow?.();
      if (window) sendToWindowWhenLoaded(window, CHANNELS.focusTask, { taskId, hostId: task.hostId });
    }],
    [CHANNELS.activeTask, async (event, arg) => {
      assertSender(event);
      const taskId = arg === null ? null : validateTaskId(arg, 'INVALID_TASK_ID', new Set((await api.getRegistry()).tasks.map(task => task.taskId)));
      windows?.setActiveTask?.(taskId, event.sender);
    }],
    [CHANNELS.dismissAlert, async (event, arg) => {
      assertSender(event);
      const alertId = validateAlertId(arg);
      await api.dismissAlert?.(alertId);
      await publishAlertHistory();
    }],
    [CHANNELS.clearAlerts, async (event, arg) => {
      assertSender(event);
      if (arg !== undefined) throw new TypeError('INVALID_CLEAR_ALERTS_REQUEST');
      await api.clearAlerts?.();
      await publishAlertHistory();
    }],
    [CHANNELS.markAlertsRead, (event, arg) => {
      assertSender(event);
      if (arg !== undefined) throw new TypeError('INVALID_MARK_ALERTS_READ_REQUEST');
      windows?.markAlertsRead?.(event.sender);
    }],
    [CHANNELS.copyDiagnostic, (event, arg) => {
      assertSender(event);
      if (typeof arg !== 'string' || !arg || Buffer.byteLength(arg) > 32 * 1024) throw new TypeError('INVALID_DIAGNOSTIC_TEXT');
      clipboard.writeText(arg);
    }],
    [CHANNELS.copy, async (event, arg) => { assertSender(event); if (!arg || typeof arg !== 'object' || Array.isArray(arg) || Object.keys(arg).some((k) => !['taskId', 'sourceId'].includes(k))) throw new TypeError('INVALID_COPY_REQUEST'); const req = arg as { taskId?: unknown; sourceId?: unknown }; if (typeof req.taskId !== 'string' || (req.sourceId !== undefined && typeof req.sourceId !== 'string')) throw new TypeError('INVALID_COPY_REQUEST'); const reg = validateRegistry(await api.getRegistry(), true); const task = reg.tasks.find((x) => x.taskId === req.taskId && x.enabled); const source = task?.sources.find((x) => req.sourceId === undefined || x.sourceId === req.sourceId); if (!source) throw new Error('PATH_NOT_REGISTERED'); clipboard.writeText(source.path); }],
    [CHANNELS.discoverSsh, async (event) => { assertSender(event); return validateDiscoveredSshHosts(await discoverSshHosts()); }],
    [CHANNELS.discoverWsl, async (event) => { assertSender(event); return validateDiscoveredWslDistros(await discoverWslDistros()); }],
    [CHANNELS.openSshTerminal, async (event, arg) => {
      assertSender(event);
      if (!arg || typeof arg !== 'object' || Array.isArray(arg) || Object.keys(arg).some((k) => !['hostId', 'command', 'taskId', 'kind'].includes(k))) {
        throw new TypeError('INVALID_TERMINAL_REQUEST');
      }
      const req = arg as OpenSshTerminalRequest;
      if (typeof req.hostId !== 'string' || !req.hostId || req.hostId.length > 256 ||
          (req.kind !== undefined && req.kind !== 'ssh' && req.kind !== 'tmux_attach') ||
          (req.command !== undefined && (typeof req.command !== 'string' || req.command.length > 1024 || /[\u0000-\u001f\u007f]/.test(req.command)))) {
        throw new TypeError('INVALID_TERMINAL_REQUEST');
      }
      const reg = validateRegistry(await api.getRegistry(), true);
      if (req.taskId !== undefined) validateTaskId(req.taskId, 'INVALID_TASK_ID', new Set(reg.tasks.map(task => task.taskId)));
      const host = reg.hosts.find((h) => h.hostId === req.hostId);
      if (!host) throw new Error('HOST_NOT_REGISTERED');
      if (req.kind === 'tmux_attach') {
        const session = await managedSession(req.hostId, req.taskId);
        return openLocalSshTerminal(host, session ? buildManagedTmuxAttachRemoteCommand(session) : undefined);
      }
      return openLocalSshTerminal(host, req.command);
    }],
    [CHANNELS.copyCommand, async (event, arg) => {
      assertSender(event);
      if (!arg || typeof arg !== 'object' || Array.isArray(arg) || Object.keys(arg).some((k) => !['kind', 'hostId', 'taskId', 'sourceId'].includes(k))) {
        throw new TypeError('INVALID_COPY_COMMAND_REQUEST');
      }
      const req = arg as CopyCommandRequest;
      if (!['ssh', 'tmux_attach', 'tail_log'].includes(req.kind) || typeof req.hostId !== 'string' || !req.hostId ||
          (req.taskId !== undefined && typeof req.taskId !== 'string') ||
          (req.sourceId !== undefined && typeof req.sourceId !== 'string')) {
        throw new TypeError('INVALID_COPY_COMMAND_REQUEST');
      }
      const reg = validateRegistry(await api.getRegistry(), true);
      if (req.taskId !== undefined) validateTaskId(req.taskId, 'INVALID_TASK_ID', new Set(reg.tasks.map(task => task.taskId)));
      const host = reg.hosts.find((h) => h.hostId === req.hostId);
      if (!host) throw new Error('HOST_NOT_REGISTERED');
      const task = req.taskId ? reg.tasks.find((t) => t.taskId === req.taskId) : undefined;
      const session = req.kind === 'tmux_attach' ? await managedSession(req.hostId, req.taskId) : undefined;
      const kind = req.kind === 'tmux_attach' && req.taskId && !session ? 'ssh' : req.kind;
      const cmd = buildHelperCommand(kind, host, task, req.sourceId, session);
      clipboard.writeText(cmd);
      return cmd;
    }],
  ];
  for (const [channel, handler] of handlers) ipcMain.handle(channel, handler);
  return () => { for (const [channel] of handlers) ipcMain.removeHandler(channel); for (const subscription of subscriptions.values()) subscription.dispose(); subscriptions.clear(); activeSessions.clear(); lifecycleHooks.clear(); };
}

function exactScope(arg: unknown): { hostId?: string; taskId?: string } {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) throw new TypeError('INVALID_SCOPE'); const s = arg as Record<string, unknown>;
  if (Object.keys(s).some((key) => !['hostId', 'taskId'].includes(key)) || (s.hostId !== undefined && (typeof s.hostId !== 'string' || !s.hostId)) || (s.taskId !== undefined && (typeof s.taskId !== 'string' || !s.taskId))) throw new TypeError('INVALID_SCOPE'); return s as { hostId?: string; taskId?: string };
}
function assertSender(event: IpcMainEvent | IpcMainInvokeEvent): void {
  const frame = event.senderFrame;
  const mainFrame = event.sender.mainFrame;
  if (!frame || !mainFrame || frame.frameTreeNodeId !== mainFrame.frameTreeNodeId || frame.url !== mainFrame.url) {
    throw new Error('UNAUTHORIZED_SENDER');
  }
  try {
    const actual = new URL(frame.url);
    const expected = rendererEntryUrl();
    if (actual.protocol === expected.protocol && !actual.username && !actual.password && validSurfaceParameters(actual)) {
      if (expected.protocol === 'file:') {
        const actualPath = path.resolve(fileURLToPath(actual));
        const expectedPath = path.resolve(fileURLToPath(expected));
        if (process.platform === 'win32'
          ? actualPath.toLowerCase() === expectedPath.toLowerCase()
          : actualPath === expectedPath) return;
      } else if (actual.origin === expected.origin && !actual.username && !actual.password &&
          (actual.pathname === expected.pathname || actual.pathname === '/index.html')) {
        return;
      }
    }
  } catch {
    // Malformed and untrusted URLs are denied by the same guard.
  }
  throw new Error('UNAUTHORIZED_SENDER');
}

function validSurfaceParameters(url: URL): boolean {
  if (!url.search) return true;
  const params = url.searchParams;
  const views = params.getAll('view');
  // The main window may change its query through same-document history updates.
  // Only URLs that claim a pop-out surface (`view=group` / `view=gpu`) are restricted.
  if (views.length === 0) return true;
  if (views.length !== 1) return false;
  const view = views[0];
  if (view === 'group') {
    const groupId = params.get('groupId');
    return params.size === 2 && groupId !== null && groupId === validateGroupId(groupId) &&
      url.search === '?' + new URLSearchParams({ view, groupId }).toString();
  }
  if (view === 'gpu') {
    const hostId = params.get('hostId');
    return params.size === 1 || (params.size === 2 && !!hostId && hostId.length <= 256);
  }
  return false;
}

export const monitorIpcChannels = CHANNELS;
export const monitorApiKeys = MONITOR_API_KEYS;
