import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindowConstructorOptions, BrowserWindow } from 'electron';
import { CHANNELS } from '../../src/desktop/channels';
import { registerMonitorIpc } from '../../src/desktop/ipc';
import { createGroupWindowManager, createWindowGeometry } from '../../src/desktop/window';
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
