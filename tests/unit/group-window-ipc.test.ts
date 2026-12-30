import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindowConstructorOptions, BrowserWindow } from 'electron';
import { CHANNELS } from '../../src/desktop/channels';
import { registerMonitorIpc } from '../../src/desktop/ipc';
import { createGroupWindowManager, createWindowGeometry } from '../../src/desktop/window';
import { createMockApi } from '../../src/mocks/api';
import { createPreferencesStore } from '../../src/registry/preferences';
import type { MonitorApi } from '../../src/shared/api';
import type { AlertEvent, WindowBounds } from '../../src/shared/contracts';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, request?: unknown) => Promise<unknown>>(),
  windows: [] as unknown[],
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: { isPackaged: false },
    BrowserWindow: class extends EventEmitter {
      static getAllWindows() { return mocks.windows; }
      constructor(readonly options: BrowserWindowConstructorOptions) {
        super();
        mocks.windows.push(this);
      }
      webContents = Object.assign(new EventEmitter(), {
        send: vi.fn(), setWindowOpenHandler: vi.fn(), isLoadingMainFrame: () => false,
      });
      loadURL = vi.fn(async (_url: string) => {});
      getNormalBounds = () => ({ x: this.options.x!, y: this.options.y!, width: this.options.width!, height: this.options.height! });
      show = vi.fn();
      focus = vi.fn();
      isDestroyed = () => false;
      isMinimized = () => false;
      isMaximized = () => false;
    },
    nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }],
    },
    clipboard: {}, dialog: {}, Notification: {},
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, request: unknown) => Promise<unknown>) => mocks.handlers.set(channel, handler),
      removeHandler: (channel: string) => mocks.handlers.delete(channel),
    },
  };
});

const trustedOrigin = 'http://127.0.0.1:3917/';
const sender = (url: string, authorizedFrame = true) => {
  const frame = { url, frameTreeNodeId: 1 };
  return { senderFrame: frame, sender: { mainFrame: authorizedFrame ? frame : { ...frame, frameTreeNodeId: 2 } } };
};
let dispose: (() => void) | undefined;
beforeEach(() => { vi.stubEnv('TRAINING_MONITOR_DEV_URL', trustedOrigin); });
afterEach(() => { dispose?.(); mocks.windows.length = 0; vi.unstubAllEnvs(); });

describe('group window IPC', () => {
  it('hydrates recent alerts only in an authorized main frame and validates the returned events', async () => {
    const alert: AlertEvent = {
      alertId: 'complete', kind: 'group_completed', groupId: 'Group A', hostIds: ['host-a', 'host-b'],
      hostId: 'host-a', taskId: null, severity: 'info', title: 'Complete', message: '2/2', observedAt: '2026-12-18T08:00:00Z',
    };
    const getRecentAlerts = vi.fn().mockResolvedValue([alert]);
    dispose = registerMonitorIpc({ getRecentAlerts } as unknown as MonitorApi);
    const recent = mocks.handlers.get(CHANNELS.recentAlerts)!;
    await expect(recent(sender(`${trustedOrigin}?view=group&groupId=Group+A`))).resolves.toEqual([alert]);
    await expect(recent(sender('http://127.0.0.1:3918/'))).rejects.toThrow('UNAUTHORIZED_SENDER');
    await expect(recent(sender(trustedOrigin, false))).rejects.toThrow('UNAUTHORIZED_SENDER');
    await expect(recent(sender(`${trustedOrigin}?view=group&groupId=Group+A&groupId=Group+B`))).rejects.toThrow('UNAUTHORIZED_SENDER');
    await expect(recent(sender(`${trustedOrigin}?review=same-document`))).resolves.toEqual([alert]);
    await expect(recent(sender(`${trustedOrigin}?view=admin`))).rejects.toThrow('UNAUTHORIZED_SENDER');
    await expect(recent(sender(`${trustedOrigin}?view=group`))).rejects.toThrow('UNAUTHORIZED_SENDER');
    getRecentAlerts.mockResolvedValueOnce([{ ...alert, hostId: '' }]);
    await expect(recent(sender(trustedOrigin))).rejects.toThrow('INVALID_ALERT');
  });

  it('normalizes a group ID before opening its window', async () => {
    const openGroupWindow = vi.fn();
    dispose = registerMonitorIpc({} as MonitorApi, { openGpuWindow: vi.fn(), openGroupWindow });
    const open = mocks.handlers.get(CHANNELS.openGroup)!;
    await expect(open(sender(trustedOrigin), '  Campaign 1  ')).resolves.toBeUndefined();
    expect(openGroupWindow).toHaveBeenCalledWith('Campaign 1');
    for (const invalid of [undefined, '', 'x'.repeat(129), 'Group\u0000A', { groupId: 'Campaign 1' }]) {
      await expect(open(sender(trustedOrigin), invalid)).rejects.toThrow('INVALID_GROUP_ID');
    }
    expect(openGroupWindow).toHaveBeenCalledTimes(1);
  });

  it('delivers focus to the main window after loading and rejects unregistered tasks and malformed requests', async () => {
    const api = createMockApi({ demo: true });
    let loading = true;
    const contents = Object.assign(new EventEmitter(), { send: vi.fn(), isLoadingMainFrame: () => loading });
    const showMainWindow = vi.fn(() => ({ webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow));
    dispose = registerMonitorIpc(api, { openGpuWindow: vi.fn(), showMainWindow });
    const focus = mocks.handlers.get(CHANNELS.focusTaskInMain)!;
    await expect(focus(sender(`${trustedOrigin}?view=group&groupId=Group+A`), 'demo-task')).resolves.toBeUndefined();
    expect(contents.send).not.toHaveBeenCalled();
    loading = false;
    contents.emit('did-finish-load');
    expect(contents.send).toHaveBeenCalledWith(CHANNELS.focusTask, { taskId: 'demo-task', hostId: 'demo-host' });
    await expect(focus(sender(trustedOrigin), 'demo-task')).resolves.toBeUndefined();
    expect(contents.send).toHaveBeenCalledTimes(2);
    await expect(focus(sender(trustedOrigin), 'missing')).rejects.toThrow('TASK_NOT_REGISTERED');
    for (const invalid of [null, '', '   ', 'x'.repeat(1025), 'task\0bad', { taskId: 'demo-task' }]) {
      await expect(focus(sender(trustedOrigin), invalid)).rejects.toThrow('INVALID_TASK_ID');
    }
    await expect(focus(sender(trustedOrigin, false), 'demo-task')).rejects.toThrow('UNAUTHORIZED_SENDER');
    expect(showMainWindow).toHaveBeenCalledTimes(2);
  });

  it('validates bounded guard refresh IDs and forwards the save options only from a trusted sender', async () => {
    const api = createMockApi();
    const registry = await api.getRegistry();
    const save = vi.spyOn(api, 'saveRegistry');
    dispose = registerMonitorIpc(api);
    const handler = mocks.handlers.get(CHANNELS.saveRegistry)!;
    for (const options of [{ forceLocal: 1 }, { guardRefreshTaskIds: 'id' }, { guardRefreshTaskIds: [42] },
      { guardRefreshTaskIds: ['id', 'id'] }, { guardRefreshTaskIds: ['x'.repeat(1025)] },
      { guardRefreshTaskIds: Array.from({ length: 1025 }, (_, i) => `task-${i}`) }, { unknown: true }]) {
      await expect(handler(sender(trustedOrigin), { registry, options })).rejects.toThrow('INVALID_SAVE_REGISTRY_OPTIONS');
    }
    const options = { forceLocal: true, guardRefreshTaskIds: ['worker'] };
    await expect(handler(sender(trustedOrigin, false), { registry, options })).rejects.toThrow('UNAUTHORIZED_SENDER');
    expect(save).not.toHaveBeenCalled();
    await expect(handler(sender(trustedOrigin), { registry, options })).resolves.toMatchObject({ revision: 1 });
    expect(save).toHaveBeenCalledWith(registry, options);
  });

  it('accepts already registered legacy task IDs for focus and save and rejects new ones at IPC', async () => {
    const registered = await createMockApi({ demo: true }).getRegistry();
    const legacyId = 'alias/./worker';
    registered.tasks[0]!.taskId = legacyId;
    const save = vi.fn(async () => registered);
    const contents = { send: vi.fn(), isLoadingMainFrame: () => false };
    dispose = registerMonitorIpc({ ...createMockApi(), getRegistry: async () => registered, saveRegistry: save }, {
      openGpuWindow: vi.fn(), showMainWindow: () => ({ webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow),
    });
    const focus = mocks.handlers.get(CHANNELS.focusTaskInMain)!;
    await focus(sender(trustedOrigin), legacyId);
    expect(contents.send).toHaveBeenCalledWith(CHANNELS.focusTask, { taskId: legacyId, hostId: registered.hosts[0]!.hostId });
    const saveRegistry = mocks.handlers.get(CHANNELS.saveRegistry)!;
    await saveRegistry(sender(trustedOrigin), { registry: registered, options: { guardRefreshTaskIds: [legacyId] } });
    expect(save).toHaveBeenCalledOnce();
    const newId = structuredClone(registered);
    newId.tasks[0]!.taskId = 'new/../worker';
    await expect(saveRegistry(sender(trustedOrigin), newId)).rejects.toThrow('INVALID_REGISTRY');
    expect(save).toHaveBeenCalledOnce();
  });

  it('serializes unresolved guard transfers across IPC and publishes the registry if already committed', async () => {
    const api = createMockApi({ demo: true });
    const before = await api.getRegistry();
    const after = { ...before, revision: before.revision + 1 };
    const original = '11111111-2222-4333-8444-555555555555';
    const replacement = '99999999-2222-4333-8444-555555555555';
    const { hostId, taskId } = before.tasks[0]!;
    const error = Object.assign(new Error('unresolved'), {
      errorCode: 'GUARD_TRANSFER_UNRESOLVED', errorParams: { taskCount: 1, committed: true }, unresolvedRestores: [],
      unresolvedTransfers: [{ hostId, taskId, previous: { task: { autoStart: { armId: original } } },
        next: { task: { autoStart: { armId: replacement } } } }],
    });
    const window = { webContents: { send: vi.fn() }, isDestroyed: () => false };
    mocks.windows.push(window);
    dispose = registerMonitorIpc({ ...api, getRegistry: async () => after, saveRegistry: vi.fn().mockRejectedValue(error) });
    await expect(mocks.handlers.get(CHANNELS.saveRegistry)!(sender(trustedOrigin), before)).rejects.toThrow(
      `GUARD_TRANSFER_UNRESOLVED:1:committed:${JSON.stringify({ unresolvedRestores: [], unresolvedTransfers: [
        { hostId, taskId, previousArmId: original, nextArmId: replacement },
      ] })}`,
    );
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.registryChanged, after);
  });

  it('merges field-level preference requests from two windows and broadcasts each persisted revision', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-patch-preferences-'));
    try {
      const store = createPreferencesStore(directory);
      await store.save({ theme: 'light', groupProgressModes: { Before: 'sum', Other: 'max' }, launchAtLogin: true });
      const api = createMockApi();
      const main = { webContents: { send: vi.fn() }, isDestroyed: () => false };
      mocks.windows.push(main);
      createGroupWindowManager().open('Before');
      const group = mocks.windows[1] as typeof main;
      dispose = registerMonitorIpc({ ...api, getPreferences: store.load, patchPreferences: store.patch });
      const patch = mocks.handlers.get(CHANNELS.patchPreferences)!;
      const groupSender = sender(`${trustedOrigin}?view=group&groupId=Before`);
      const rename = patch(groupSender, { groupProgressModesPatch: { Before: null, After: 'sum' } });
      const theme = patch(sender(trustedOrigin), { theme: 'dark' });
      const sidebar = patch(sender(trustedOrigin), { sidebarViewMode: 'group' });
      const modes = patch(groupSender, { groupProgressModesPatch: { New: 'tasks' } });
      const results = await Promise.all([rename, theme, sidebar, modes]);
      expect(results).toMatchObject([
        { revision: 2, theme: 'light', groupProgressModes: { After: 'sum', Other: 'max' } },
        { revision: 3, theme: 'dark' }, { revision: 4, theme: 'dark', sidebarViewMode: 'group' },
        { revision: 5, theme: 'dark', sidebarViewMode: 'group', groupProgressModes: { After: 'sum', Other: 'max', New: 'tasks' } },
      ]);
      const persisted = await createPreferencesStore(directory).load();
      expect(persisted).toEqual({ revision: 5, theme: 'dark', sidebarViewMode: 'group', launchAtLogin: true,
        groupProgressModes: { After: 'sum', Other: 'max', New: 'tasks' } });
      for (const window of [main, group]) {
        const broadcasts = window.webContents.send.mock.calls.filter(([channel]) => channel === CHANNELS.preferencesChanged);
        expect(broadcasts.map(([, preferences]) => preferences)).toEqual(results);
      }
      await expect(patch(sender(trustedOrigin, false), { theme: 'light' })).rejects.toThrow('UNAUTHORIZED_SENDER');
      for (const invalid of [{ revision: 1 }, { groupProgressModesPatch: { ' Before ': 'sum' } }, { groupProgressModesPatch: { After: true } }]) {
        await expect(patch(groupSender, invalid)).rejects.toThrow('INVALID_PREFERENCES');
      }
      expect(await store.load()).toEqual(persisted);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('broadcasts explicit alert dismissal and clear to all open windows', async () => {
    const first: AlertEvent = {
      alertId: 'first', kind: 'cuda_oom', hostId: 'demo-host', taskId: 'demo-task', severity: 'warning',
      title: 'Warning', message: 'CUDA out of memory', observedAt: '2026-12-18T08:00:00Z',
    };
    const second = { ...first, alertId: 'second' };
    const api = createMockApi({ recentAlerts: [first, second] });
    const main = { webContents: { send: vi.fn() }, isDestroyed: () => false };
    mocks.windows.push(main);
    createGroupWindowManager().open('Group A');
    const group = mocks.windows[1] as typeof main;
    dispose = registerMonitorIpc(api);
    const dismiss = mocks.handlers.get(CHANNELS.dismissAlert)!;
    const clear = mocks.handlers.get(CHANNELS.clearAlerts)!;
    const popout = sender(`${trustedOrigin}?view=group&groupId=Group+A`);
    await mocks.handlers.get(CHANNELS.markAlertsRead)!(sender(trustedOrigin));
    expect(await api.getRecentAlerts!()).toEqual([first, second]);
    for (const invalid of [undefined, 42, '', 'x'.repeat(129), 'id\0bad', 'malformed id']) {
      await expect(dismiss(popout, invalid)).rejects.toThrow('INVALID_ALERT_ID');
    }
    await expect(clear(popout, { all: true })).rejects.toThrow('INVALID_CLEAR_ALERTS_REQUEST');
    await expect(dismiss(sender(trustedOrigin, false), first.alertId)).rejects.toThrow('UNAUTHORIZED_SENDER');
    await expect(clear(sender(trustedOrigin, false))).rejects.toThrow('UNAUTHORIZED_SENDER');
    await dismiss(popout, first.alertId);
    expect(await api.getRecentAlerts!()).toEqual([second]);
    for (const window of [main, group]) expect(window.webContents.send).toHaveBeenCalledWith(CHANNELS.alertsChanged, [second]);
    await clear(sender(trustedOrigin));
    expect(await api.getRecentAlerts!()).toEqual([]);
    for (const window of [main, group]) expect(window.webContents.send).toHaveBeenLastCalledWith(CHANNELS.alertsChanged, []);
  });

  it('delivers an explicit reopen of the same group and the latest request made during a load', () => {
    const manager = createGroupWindowManager();
    manager.open('Campaign A');
    const [window] = mocks.windows as { webContents: EventEmitter & { send: ReturnType<typeof vi.fn>; isLoadingMainFrame(): boolean } }[];
    let loading = true;
    window!.webContents.isLoadingMainFrame = () => loading;
    manager.open('Campaign B');
    manager.open('Campaign A');
    expect(window!.webContents.send).not.toHaveBeenCalled();
    loading = false;
    window!.webContents.emit('did-finish-load');
    // The pop-out can navigate away locally between these requests.
    manager.open('Campaign A');
    expect(window!.webContents.send.mock.calls).toEqual([
      [CHANNELS.groupSelected, 'Campaign A'], [CHANNELS.groupSelected, 'Campaign A'],
    ]);
  });

  it('encodes the group as a single URL parameter and blocks navigation or redirects away from that URL', () => {
    const groupId = '研究组 & phase=2 #1';
    const manager = createGroupWindowManager();
    manager.open(groupId);
    const [window] = mocks.windows as {
      loadURL: ReturnType<typeof vi.fn>;
      webContents: EventEmitter & { send: ReturnType<typeof vi.fn> };
    }[];
    const url = new URL(window!.loadURL.mock.calls[0]![0]);
    expect(url.origin).toBe(new URL(trustedOrigin).origin);
    expect([...url.searchParams]).toEqual([['view', 'group'], ['groupId', groupId]]);
    expect(url.hash).toBe('');
    for (const eventName of ['will-navigate', 'will-redirect']) {
      for (const destination of [`${url.href}&view=gpu`, `${trustedOrigin}?view=group&groupId=Other`, 'http://127.0.0.1:3918/']) {
        const preventDefault = vi.fn();
        window!.webContents.emit(eventName, { preventDefault }, destination);
        expect(preventDefault).toHaveBeenCalledOnce();
      }
      const preventDefault = vi.fn();
      window!.webContents.emit(eventName, { preventDefault }, url.href);
      expect(preventDefault).not.toHaveBeenCalled();
    }
    manager.open('Campaign 2');
    expect(window!.webContents.send).toHaveBeenCalledWith(CHANNELS.groupSelected, 'Campaign 2');
    expect(mocks.windows).toHaveLength(1);
  });

  it('restores and saves group geometry independently', async () => {
    const main = { x: 10, y: 10, width: 1280, height: 800 };
    const gpu = { x: 20, y: 20, width: 900, height: 700 };
    const group = { x: 30, y: 30, width: 1120, height: 760, isMaximized: true };
    const save = vi.fn(async (_surface: string, _bounds: WindowBounds) => {});
    const geometry = createWindowGeometry({ main, gpu, group }, save);
    const manager = createGroupWindowManager(geometry);
    manager.open('Campaign 1');
    const window = mocks.windows[0] as BrowserWindow & { options: BrowserWindowConstructorOptions };
    expect(window.options).toMatchObject({ x: group.x, y: group.y, width: group.width, height: group.height });
    geometry.flush();
    expect(save).toHaveBeenCalledExactlyOnceWith('group', { ...group, isMaximized: false });
    expect(geometry.get('main')).toEqual(main);
    expect(geometry.get('gpu')).toEqual(gpu);
  });
});
