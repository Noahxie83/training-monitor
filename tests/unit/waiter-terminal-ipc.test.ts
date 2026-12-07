import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MonitorApi } from '../../src/shared/api';
import type { Registry } from '../../src/shared/contracts';
import { CHANNELS } from '../../src/desktop/channels';
import { registerMonitorIpc } from '../../src/desktop/ipc';
import { buildManagedTmuxAttachRemoteCommand } from '../../src/desktop/notifications';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, request: unknown) => Promise<unknown>>(),
  writeText: vi.fn(),
  openTerminal: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {}, dialog: {}, Notification: {},
  clipboard: { writeText: mocks.writeText },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, request: unknown) => Promise<unknown>) => mocks.handlers.set(channel, handler),
    removeHandler: (channel: string) => mocks.handlers.delete(channel),
  },
}));
vi.mock('../../src/desktop/window', () => ({ rendererEntryUrl: () => new URL('http://127.0.0.1:3000/'), syncWindowTheme: vi.fn() }));
vi.mock('../../src/desktop/notifications', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/desktop/notifications')>(),
  openLocalSshTerminal: mocks.openTerminal,
}));

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); vi.clearAllMocks(); });

describe('managed waiter terminal IPC', () => {
  it.each(['tmux', undefined, 'setsid', 'systemd_run'] as const)('builds copy and open commands for %s', async (backend) => {
    const registry: Registry = {
      version: 2, revision: 1,
      hosts: [{ hostId: 'h', label: 'Host', enabled: true, allowedRoots: ['/data'], target: { kind: 'ssh', alias: 'gpu-node' } }],
      tasks: [{ taskId: 't', hostId: 'h', label: 'Train', enabled: true, algorithm: '', allowedDirectories: ['/data'],
        entryPaths: ['train.py'], checkpointDirectories: [], sources: [{ sourceId: 'log', kind: 'log', path: '/data/train.log' }] }],
    };
    const name = 'tm-wait-' + '1'.repeat(40);
    const getSnapshot = vi.fn().mockResolvedValue({ tasks: [{ taskId: 't', hostId: 'h', autoStart: { backend, sessionName: name } }] });
    dispose = registerMonitorIpc({ getRegistry: async () => registry, getSnapshot } as unknown as MonitorApi);
    const frame = { url: 'http://127.0.0.1:3000/', frameTreeNodeId: 1 };
    const event = { senderFrame: frame, sender: { mainFrame: frame } };
    const request = { kind: 'tmux_attach', hostId: 'h', taskId: 't' };
    const copy = await mocks.handlers.get(CHANNELS.copyCommand)!(event, request);
    await mocks.handlers.get(CHANNELS.openSshTerminal)!(event, { ...request, command: 'echo renderer-command' });
    expect(mocks.writeText).toHaveBeenCalledWith(copy);
    if (backend === 'tmux' || backend === undefined) {
      expect(copy).toContain(name);
      expect(copy).toContain('has-session -t "=$1"');
      expect(copy).toContain('/tmp/training-monitor-');
      expect(copy).toContain('/run/user/');
      expect(copy).toContain('XDG_RUNTIME_DIR');
      expect(mocks.openTerminal).toHaveBeenCalledWith(registry.hosts[0], buildManagedTmuxAttachRemoteCommand(name));
    } else {
      expect(copy).toBe('ssh -t gpu-node');
      expect(mocks.openTerminal).toHaveBeenCalledWith(registry.hosts[0], undefined);
    }
  });
});
