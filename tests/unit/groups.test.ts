import { describe, expect, it } from 'vitest';
import { projectTaskGroups, resolveTaskDisplayProgress, resolveTaskGroup } from '../../src/shared/groups';
import { demoHost, demoTask } from '../../src/mocks/fixtures';
import type { MonitorSnapshot } from '../../src/shared/api';
import type { AlertEvent, GpuDeviceDetail, Registry } from '../../src/shared/contracts';

const groupId = 'Paper Table 1';
const now = Date.parse('2026-12-18T08:00:00Z');
const mib = 1024 ** 2;

function campaign() {
  const hosts: Registry['hosts'] = ['lab-campus', 'xjtu-a100'].map(hostId => ({
    hostId, label: hostId, enabled: true, allowedRoots: [], target: { kind: 'ssh', alias: hostId },
  }));
  const registry: Registry = { version: 2, revision: 0, hosts, tasks: [] };
  const snapshot: MonitorSnapshot = {
    version: 1, demo: false, sources: [], tasks: [],
    hosts: hosts.map(({ hostId }) => ({ ...demoHost, hostId, connection: 'connected' })),
  };
  const counts = [[10976, 10977, 10979, 10981, 10982, 10983, 10984, 10985],
    [3584, 3585, 3586, 3587, 3588, 3590, 3592, 3595]];
  for (const [hostIndex, host] of hosts.entries()) {
    const targetCount = hostIndex === 0 ? 11200 : 5000;
    const runDir = hostIndex === 0 ? '/data2/runs/div2k' : '/var/tmp/runs/ffhq';
    for (const [index, completedCount] of counts[hostIndex]!.entries()) {
      const taskId = `${host.hostId}-${index + 1}`;
      registry.tasks.push({
        taskId, hostId: host.hostId, label: `Worker ${index + 1}`, enabled: true, algorithm: 'generic',
        group: groupId, allowedDirectories: ['/var/tmp', runDir], entryPaths: [], sources: [], checkpointDirectories: [],
      });
      snapshot.tasks.push({
        ...demoTask, taskId, hostId: host.hostId, lifecycle: 'running', freshness: 'fresh',
        progress: {
          ...demoTask.progress, freshness: 'fresh', observedAt: new Date(now).toISOString(),
          runId: taskId, iterationsPerSecond: hostIndex === 0 ? 10 : 5,
          global: { ...demoTask.progress.global, completedCount, targetCount, unit: 'step' },
        },
      });
    }
  }
  return { snapshot, registry };
}

describe('task group projection', () => {
  it('resolves explicit, inherited, and explicitly disbanded membership', () => {
    const autoStart = { gpuSharing: { groupId: 'shared' } } as Registry['tasks'][number]['autoStart'];
    expect(resolveTaskGroup({ autoStart, group: ' separate ' })).toEqual({ groupKey: 'separate', source: 'explicit' });
    expect(resolveTaskGroup({ autoStart })).toEqual({ groupKey: 'shared', source: 'gpu_sharing' });
    expect(resolveTaskGroup({ autoStart, group: null })).toEqual({ groupKey: null, source: 'ungrouped' });
  });

  it('deduplicates same-host queues in auto mode and applies each explicit override', () => {
    const input = campaign();
    const { groups } = projectTaskGroups(input);
    const [group] = groups;
    expect(group).toMatchObject({ isCrossHost: true, hostIds: ['lab-campus', 'xjtu-a100'], counts: { total: 16, running: 16 } });
    expect(group?.progress).toMatchObject({ mode: 'auto', completedCount: 14580, targetCount: 16200, iterationsPerSecond: 15, etaSeconds: 108 });
    expect(group?.progress.buckets).toMatchObject([
      { hostId: 'lab-campus', completedCount: 10985, targetCount: 11200 },
      { hostId: 'xjtu-a100', completedCount: 3595, targetCount: 5000 },
    ]);
    expect(projectTaskGroups({ ...input, progressModes: { [groupId]: 'sum' } }).groups[0]?.progress)
      .toMatchObject({ mode: 'sum', targetCount: 129600, completedCount: 116554 });
    expect(projectTaskGroups({ ...input, progressModes: { [groupId]: 'max' } }).groups[0]?.progress)
      .toMatchObject({ mode: 'max', targetCount: 11200, completedCount: 10985 });
    input.snapshot.tasks[0]!.lifecycle = 'completed';
    expect(projectTaskGroups({ ...input, progressModes: { [groupId]: 'tasks' } }).groups[0]?.progress)
      .toMatchObject({ mode: 'tasks', targetCount: 16, completedCount: 1, fraction: 1 / 16, etaSeconds: null });
  });

  it('prioritizes queue locks and GPU sharing before common directories', () => {
    const input = campaign();
    input.registry.tasks.splice(6);
    input.snapshot.tasks.splice(6);
    for (const [index, member] of input.registry.tasks.entries()) {
      if (index < 2) member.sources.push({ sourceId: `lock-${index}`, path: '/data2/one.lock', kind: 'queue_lock' });
      if (index < 4) {
        member.autoStart = { gpuSharing: { groupId: 'same-gpu-share' } } as Registry['tasks'][number]['autoStart'];
        member.allowedDirectories = [`/different/${index}`];
      }
    }
    expect(projectTaskGroups(input).groups[0]?.progress.buckets.map(bucket => bucket.taskIds.length)).toEqual([2, 2, 2]);
  });

  it('uses measured session and current progress when a global baseline is absent', () => {
    const input = campaign();
    input.registry.tasks.splice(2);
    input.snapshot.tasks.splice(2);
    for (const task of input.snapshot.tasks) {
      const { progress } = task;
      progress.unit = 'step';
      progress.global = { ...progress.global, completedCount: null, targetCount: null };
      progress.session = { ...progress.session, completedCount: 5, targetCount: 10, unit: 'completed_iterations' };
      progress.current = 7;
      progress.total = 10;
    }
    const progress = input.snapshot.tasks[0]!.progress;
    expect(resolveTaskDisplayProgress(progress)).toEqual({ current: 5, total: 10, unit: 'step', ratio: 0.5, scope: 'session', rawCurrent: 5 });
    expect(projectTaskGroups(input).groups[0]?.progress).toMatchObject({ completedCount: 5, targetCount: 10, progressScope: 'session', unit: 'step' });
    progress.session.targetCount = null;
    expect(resolveTaskDisplayProgress(progress)).toMatchObject({ current: 7, total: 10, ratio: 0.7, scope: 'current' });
    expect(projectTaskGroups(input).groups[0]?.progress).toMatchObject({ compatible: false, completedCount: null, iterationsPerSecond: null });
  });

  it('keeps epochs and steps in separate buckets and suppresses mixed-unit totals and rates', () => {
    const input = campaign();
    input.registry.tasks.splice(2);
    input.snapshot.tasks.splice(2);
    const [first, second] = input.snapshot.tasks;
    first!.progress.global.unit = 'epoch';
    second!.progress.global.unit = 'step';
    for (const mode of ['auto', 'sum', 'max'] as const) {
      const progress = projectTaskGroups({ ...input, progressModes: { [groupId]: mode } }).groups[0]!.progress;
      expect(progress).toMatchObject({ compatible: false, completedCount: null, targetCount: null, fraction: null, iterationsPerSecond: null });
      expect(progress.buckets.map(bucket => [bucket.unit, bucket.taskIds.length])).toEqual([['epoch', 1], ['step', 1]]);
    }
  });

  it('clamps over-target work before summing without hiding the raw count', () => {
    const input = campaign();
    input.registry.tasks.splice(2);
    input.snapshot.tasks.splice(2);
    const [first, second] = input.snapshot.tasks;
    first!.progress.global = { ...first!.progress.global, completedCount: 20, targetCount: 10 };
    second!.progress.global = { ...second!.progress.global, completedCount: 0, targetCount: 10 };
    expect(resolveTaskDisplayProgress(first!.progress)).toMatchObject({ current: 10, rawCurrent: 20, ratio: 1 });
    const { progress } = projectTaskGroups({ ...input, progressModes: { [groupId]: 'sum' } }).groups[0]!;
    expect(progress).toMatchObject({ completedCount: 10, targetCount: 20, fraction: 0.5, progressScope: 'global' });
  });

  it('handles arbitrary group labels safely and drives natural sorting from task state', () => {
    const input = campaign();
    const names = ['group 10', 'group 2', '__proto__', 'constructor', 'prototype', 'failed', 'active', null];
    for (const [index, member] of input.registry.tasks.entries()) {
      member.group = names[index] ?? null;
      input.snapshot.tasks[index]!.lifecycle = index === 5 ? 'failed' : index === 6 ? 'running' : 'completed';
    }
    const modes = JSON.parse('{"__proto__":"tasks","constructor":"max","prototype":"sum"}');
    const { groups, ungroupedTaskIds } = projectTaskGroups({ ...input, progressModes: modes });
    expect(groups.slice(0, 2).map(group => group.groupId)).toEqual(['active', 'failed']);
    expect(groups.filter(group => group.label.startsWith('group')).map(group => group.groupId)).toEqual(['group 2', 'group 10']);
    expect(groups.find(group => group.groupId === '__proto__')?.progress.mode).toBe('tasks');
    expect(groups.find(group => group.groupId === 'constructor')?.progress.mode).toBe('max');
    expect(groups.find(group => group.groupId === 'prototype')?.progress.mode).toBe('sum');
    expect(ungroupedTaskIds).toContain('lab-campus-8');
  });

  it('deduplicates per-card PIDs and attributes three exact VRAM segments', () => {
    const input = campaign();
    const process = { pid: 42, key: { hostBootId: 'boot', pid: 42, startTicks: '1' }, parentKey: null, cwd: '/run',
      scriptEntry: 'train.py', role: 'trainer' as const, observedAt: new Date(now).toISOString() };
    input.snapshot.tasks[0]!.processes = { main: process, queue: null, workers: [process] };
    const device: GpuDeviceDetail = {
      deviceId: 'GPU 0', index: 0, uuid: 'card', memoryTotalMiB: 24564, memoryUsedMiB: 22860,
      activeProcesses: [{ pid: 42, command: 'python', memoryMiB: 9544 }],
    };
    input.snapshot.hosts[0]!.gpu = { observedAt: null, state: 'available', errorCode: null, metrics: [], devices: [device] };
    const projection = () => projectTaskGroups(input).groups[0]!;
    const card = () => projection().gpuHosts[0]?.cards[0];
    expect(card()).toMatchObject({
      groupUsedBytes: 9544 * mib, otherUsedBytes: 13316 * mib, freeBytes: 1704 * mib, estimatedByCard: false,
    });
    expect(projection().members[0]?.processVramBytes).toBe(9544 * mib);
    device.activeProcesses![0]!.memoryMiB = 30000;
    expect(card()).toMatchObject({ groupUsedBytes: 22860 * mib, otherUsedBytes: 0, freeBytes: 1704 * mib });
    device.activeProcesses![0]!.memoryMiB = null;
    expect(card()).toMatchObject({ groupUsedBytes: 22860 * mib, estimatedByCard: true, workers: [{ pid: 42, memoryBytes: null }] });
    expect(projection().members[0]?.processVramBytes).toBeNull();
    device.memoryUsedMiB = 27000;
    expect(card()).toMatchObject({ groupUsedBytes: 24564 * mib, otherUsedBytes: 0, freeBytes: 0 });
  });

  it('omits capacity on partial telemetry and keeps unknown card usage and free memory unavailable', () => {
    const input = campaign();
    const process = { pid: 42, key: { hostBootId: 'boot', pid: 42, startTicks: '1' }, parentKey: null, cwd: '/run',
      scriptEntry: 'train.py', role: 'trainer' as const, observedAt: new Date(now).toISOString() };
    input.snapshot.tasks[0]!.processes = { main: process, queue: null, workers: [] };
    const card: GpuDeviceDetail = { deviceId: 'GPU 0', index: 0, uuid: 'first', memoryTotalMiB: 10 * 1024,
      memoryUsedMiB: 8 * 1024, activeProcesses: [{ pid: 42, command: 'python', memoryMiB: 8 * 1024 }] };
    const unknownCapacity = { ...card, deviceId: 'GPU 1', uuid: 'second', index: 1, memoryTotalMiB: null };
    const unknownUsage = { ...card, deviceId: 'GPU 2', uuid: 'third', index: 2, memoryUsedMiB: null, activeProcesses: [] };
    input.snapshot.hosts[0]!.gpu = { observedAt: null, state: 'available', errorCode: null, metrics: [], devices: [card, unknownCapacity, unknownUsage] };
    const group = projectTaskGroups(input).groups[0]!;
    expect(group.gpuSummary).toMatchObject({ activeGpuCount: 2, groupVramUsedBytes: 16 * 1024 * mib,
      involvedCardsTotalBytes: null, capacityComplete: false, memoryUsageFraction: null });
    expect(group.gpuHosts[0]?.cards[2]).toMatchObject({ totalBytes: 10 * 1024 * mib, cardUsedBytes: null, freeBytes: null });
  });

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])('projects %s as an ordinary host and group ID', id => {
    const input = campaign();
    input.registry.hosts[0]!.hostId = id;
    input.snapshot.hosts[0]!.hostId = id;
    const task = input.registry.tasks[0]!;
    task.hostId = id;
    task.group = id;
    input.snapshot.tasks[0]!.hostId = id;
    const group = projectTaskGroups({ ...input, progressModes: {} }).groups.find(group => group.groupId === id);
    expect(group).toMatchObject({ hostIds: [id], progress: { mode: 'auto' } });
  });

  it('includes waiting workers and only recent, current-run, undismissed alerts', () => {
    const input = campaign();
    const running = input.snapshot.tasks[0]!;
    const waiting = input.snapshot.tasks[1]!;
    waiting.lifecycle = 'failed';
    waiting.autoStart = {
      phase: 'waiting', armId: 'arm', errorCode: 'DISK_SPACE_LOW', message: 'Low disk space', retryCount: 2,
      idleElapsedSeconds: 0, requiredIdleSeconds: 10, lastCheckedAt: null, startedAt: null, pid: null,
    };
    input.snapshot.hosts[1]!.connection = 'disconnected';
    const alert: AlertEvent = {
      hostId: running.hostId, taskId: running.taskId, alertId: 'oom', kind: 'cuda_oom', severity: 'critical',
      title: 'CUDA OOM', message: 'Out of memory', observedAt: new Date(now - 60_000).toISOString(),
      details: { runId: running.progress.runId, completedCount: 10976 },
    };
    const recentAlerts: AlertEvent[] = [
      alert, { ...alert, alertId: 'dismissed' },
      { ...alert, alertId: 'old-run', details: { runId: 'earlier-run' } },
      { ...alert, alertId: 'old-time', observedAt: new Date(now - 31 * 60_000).toISOString() },
    ];
    const opts = { ...input, nowMs: now, recentAlerts, dismissedAlertIds: new Set(['dismissed']) };
    const [group] = projectTaskGroups(opts).groups;
    expect(group?.waitingMembers).toMatchObject([{ taskId: waiting.taskId, phase: 'waiting', retryCount: 2, errorCode: 'DISK_SPACE_LOW' }]);
    expect(group?.attentionItems.filter(item => item.kind === 'alert').map(item => item.id)).toEqual(['oom']);
    expect(group?.attentionItems.map(item => item.kind)).toEqual(expect.arrayContaining(['failed', 'autostart_error', 'disconnected']));
    running.progress.global.completedCount = 10977;
    expect(projectTaskGroups(opts).groups[0]?.attentionItems.some(item => item.kind === 'alert')).toBe(false);
  });
});
