import { vi } from 'vitest';
import { demoHost, demoTask } from '../../src/mocks/fixtures';
import type { DesktopApi, MonitorSnapshot } from '../../src/shared/api';
import type { AutoStartConfig, GpuDeviceDetail, Registry, TaskSnapshot } from '../../src/shared/contracts';

export const CAMPAIGN_GROUP = 'Paper Table 1';
export const HOST_A = 'lab-campus';
export const HOST_B = 'xjtu-a100';

const COMPLETED = [
  [10976, 10977, 10979, 10981, 10982, 10983, 10984, 10985],
  [3584, 3585, 3586, 3587, 3588, 3590, 3592, 3595],
];

export const ORIGINAL_ARM_ID = '11111111-1111-4111-8111-111111111111';

/** A valid server_tmux auto-start config for a campaign task (see `validateAutoStartConfig`). */
export function sshAutoStart(registry: Registry, taskId: string, overrides: Partial<AutoStartConfig> = {}): AutoStartConfig {
  const task = registry.tasks.find((item) => item.taskId === taskId)!;
  return {
    execution: 'server_tmux',
    enabled: true,
    armId: ORIGINAL_ARM_ID,
    gpuDeviceIds: [],
    idleSeconds: 60,
    maxUtilizationPercent: 10,
    maxMemoryMiB: 2048,
    launch: {
      mode: 'python_script',
      pythonPath: '/usr/bin/python3',
      entryPath: task.entryPaths[0]!,
      cwd: task.allowedDirectories[1]!,
      arguments: '',
      logSourceId: task.sources[0]!.sourceId,
    },
    ...overrides,
  };
}

/**
 * 16-worker, two-host campaign mirroring the unit-test projection fixture:
 * auto progress deduplicates same-host queues to 14,580 / 16,200.
 */
export function buildCampaign(nowMs = Date.now()): { registry: Registry; snapshot: MonitorSnapshot } {
  const hosts: Registry['hosts'] = [
    { hostId: HOST_A, label: 'Lab Campus', enabled: true, allowedRoots: ['/data2', '/var/tmp'], target: { kind: 'ssh', alias: HOST_A } },
    { hostId: HOST_B, label: 'XJTU A100', enabled: true, allowedRoots: ['/var/tmp'], target: { kind: 'ssh', alias: HOST_B } },
  ];
  const registry: Registry = { version: 2, revision: 1, hosts, tasks: [] };
  const snapshot: MonitorSnapshot = {
    version: 1,
    demo: false,
    sources: [],
    tasks: [],
    hosts: hosts.map(({ hostId }) => ({ ...structuredClone(demoHost), hostId, kind: 'ssh' as const, connection: 'connected' as const })),
  };
  for (const [hostIndex, host] of hosts.entries()) {
    const targetCount = hostIndex === 0 ? 11200 : 5000;
    const runDir = hostIndex === 0 ? '/data2/runs/div2k' : '/var/tmp/runs/ffhq';
    for (const [index, completedCount] of COMPLETED[hostIndex]!.entries()) {
      const taskId = `${host.hostId}-${index + 1}`;
      registry.tasks.push({
        taskId,
        hostId: host.hostId,
        label: `${hostIndex === 0 ? 'A' : 'B'} Worker ${index + 1}`,
        enabled: true,
        algorithm: 'generic',
        group: CAMPAIGN_GROUP,
        allowedDirectories: ['/var/tmp', runDir],
        entryPaths: ['train.py'],
        sources: [{ sourceId: `${taskId}-log`, path: `${runDir}/${taskId}.log`, kind: 'log' }],
        checkpointDirectories: [],
      });
      const task: TaskSnapshot = {
        ...structuredClone(demoTask),
        taskId,
        hostId: host.hostId,
        lifecycle: 'running',
        freshness: 'fresh',
        processes: { main: null, queue: null, workers: [] },
        autoStart: undefined,
        progress: {
          ...structuredClone(demoTask.progress),
          freshness: 'fresh',
          observedAt: new Date(nowMs).toISOString(),
          runId: taskId,
          iterationsPerSecond: hostIndex === 0 ? 10 : 5,
          global: { ...structuredClone(demoTask.progress.global), completedCount, targetCount, unit: 'step' },
        },
      };
      snapshot.tasks.push(task);
    }
  }
  return { registry, snapshot };
}

/** Puts worker 1 of host A on GPU 0 (PID 4242, 9,544 MiB) of a 24,564 MiB card that has 22,860 MiB in use. */
export function withGpu(snapshot: MonitorSnapshot, nowMs = Date.now()): MonitorSnapshot {
  const process = {
    pid: 4242,
    key: { hostBootId: 'boot', pid: 4242, startTicks: '1' },
    parentKey: null,
    cwd: '/data2/runs/div2k',
    scriptEntry: 'train.py',
    role: 'trainer' as const,
    observedAt: new Date(nowMs).toISOString(),
  };
  const task = snapshot.tasks.find((item) => item.taskId === `${HOST_A}-1`)!;
  task.processes = { main: process, queue: null, workers: [process] };
  const devices: GpuDeviceDetail[] = [
    {
      deviceId: 'GPU 0',
      index: 0,
      uuid: 'gpu-0',
      name: 'NVIDIA GeForce RTX 4090',
      memoryTotalMiB: 24564,
      memoryUsedMiB: 22860,
      activeProcesses: [{ pid: 4242, command: 'python', memoryMiB: 9544 }],
    } as GpuDeviceDetail,
    {
      deviceId: 'GPU 1',
      index: 1,
      uuid: 'gpu-1',
      name: 'NVIDIA GeForce RTX 4090',
      memoryTotalMiB: 24564,
      memoryUsedMiB: 1024,
      activeProcesses: [{ pid: 999, command: 'python', memoryMiB: 1024 }],
    } as GpuDeviceDetail,
  ];
  const host = snapshot.hosts.find((item) => item.hostId === HOST_A)!;
  host.gpu = { observedAt: new Date(nowMs).toISOString(), state: 'available', errorCode: null, metrics: [], devices };
  return snapshot;
}

/** Full desktop bridge mock (the app subscribes to several channels on mount). */
export function mockDesktop(overrides: Partial<DesktopApi> = {}): DesktopApi {
  const noop = () => () => undefined;
  return {
    platform: 'linux',
    openGpuWindow: vi.fn().mockResolvedValue(undefined),
    openGroupWindow: vi.fn().mockResolvedValue(undefined),
    clearAlerts: vi.fn().mockResolvedValue(undefined),
    dismissAlert: vi.fn().mockResolvedValue(undefined),
    markAlertsRead: vi.fn().mockResolvedValue(undefined),
    onAlertsChanged: vi.fn(noop),
    setActiveTask: vi.fn().mockResolvedValue(undefined),
    copyDiagnosticText: vi.fn().mockResolvedValue(undefined),
    onGpuHostSelected: vi.fn(noop),
    onGroupSelected: vi.fn(noop),
    onFocusGroup: vi.fn(noop),
    onPreferencesChanged: vi.fn(noop),
    onRegistryChanged: vi.fn(noop),
    discoverSshHosts: vi.fn().mockResolvedValue([]),
    discoverWslDistros: vi.fn().mockResolvedValue([]),
    openSshTerminal: vi.fn().mockResolvedValue({ ok: true, command: 'ssh test', error: null }),
    copyCommand: vi.fn().mockResolvedValue('ssh test'),
    onFocusTask: vi.fn(noop),
    ...overrides,
  } as DesktopApi;
}
