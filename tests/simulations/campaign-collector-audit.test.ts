import { afterEach, describe, expect, it, vi } from 'vitest';
import { demoTask } from '../../src/mocks/fixtures';
import type { Registry, TaskRegistration } from '../../src/shared/contracts';
import { projectTaskGroups } from '../../src/shared/groups';
import type { ServerWaitResult, Transport } from '../../src/transport/types';
import { createLiveMonitor, liveRegistry } from './live-monitor-fixture';

const initialArm = '11111111-2222-4333-8444-555555555555';
const refreshedArm = '99999999-2222-4333-8444-555555555555';
const cancelToken = '81111111-2222-4333-8444-555555555555';
const processKey = { hostBootId: 'boot-a', pid: 42, startTicks: '100' };
const startedAt = '2026-10-21T00:00:00.000Z';
const monitors: Awaited<ReturnType<typeof createLiveMonitor>>[] = [];
afterEach(async () => { await Promise.all(monitors.splice(0).map(monitor => monitor.close())); });

function registryForRun(logOnly = false, autoStart = true): Registry {
  const registry = liveRegistry();
  const task = registry.tasks[0]!;
  task.logFormat = 'generic';
  if (logOnly) task.attributionMode = 'log_only';
  if (autoStart) task.autoStart = {
    execution: 'server_tmux', enabled: true, armId: initialArm, idleSeconds: 10, maxUtilizationPercent: 5,
    maxMemoryMiB: 1024, retryOnExit: true, gpuDeviceIds: [],
    launch: { pythonPath: '/usr/bin/python3', entryPath: '/allowed/task-a/train.py', cwd: '/allowed/task-a', arguments: '', logSourceId: 'source-a' },
  };
  return registry;
}

function waitResult(task: TaskRegistration, configHash: string, state: ServerWaitResult['state'], exitCode?: number | null): ServerWaitResult {
  return { armId: task.autoStart!.armId, configHash, state, idleElapsedSeconds: 0, requiredIdleSeconds: task.autoStart!.idleSeconds,
    lastCheckedAt: null, startedAt: state === 'started' ? startedAt : null, pid: state === 'started' ? processKey.pid : null,
    errorCode: null, message: null, sessionName: null, selectedDeviceId: null,
    ...(state === 'started' ? { processKey, exitCode } : {}) };
}

async function monitorFor(registry: Registry, clockStepMs?: number) {
  const monitor = await createLiveMonitor({ registry, initialLog: '0/100 [00:00<?, 0it/s]\n', clockStepMs });
  monitor.api.setCollectionPaused(true);
  monitors.push(monitor);
  return monitor;
}

async function refresh(monitor: Awaited<ReturnType<typeof monitorFor>>) {
  await monitor.api.requestRefresh({ taskId: 'task-a' });
  return (await monitor.api.getSnapshot()).tasks.find(task => task.taskId === 'task-a')!;
}

async function observeProgress(monitor: Awaited<ReturnType<typeof monitorFor>>) {
  await refresh(monitor);
  monitor.append('25/100 [00:10<00:30, 2.5it/s]\n');
  const running = await refresh(monitor);
  expect(running).toMatchObject({ lifecycle: 'running', progress: { current: 25, total: 100 } });
  return running;
}

async function createLogOnlyTerminal(lifecycle: 'completed' | 'failed', autoStart = false) {
  const monitor = await monitorFor(registryForRun(true, autoStart));
  monitor.transport.running = false;
  await monitor.api.start();
  const running = await observeProgress(monitor);
  expect(running.currentRun).toBeNull();
  monitor.append(lifecycle === 'completed' ? 'Training finished\n' : 'RuntimeError: training failed\n');
  await refresh(monitor);
  monitor.advance(60_000);
  const result = await refresh(monitor);
  expect(result).toMatchObject({ lifecycle, progress: { runId: running.progress.runId, current: 25, total: 100, session: { completedCount: 25 } } });
  return { monitor, terminal: result };
}

describe('collector campaign audit regressions', () => {
  it.each(['explicit refresh', 'parameter edit'] as const)('adopts running PID 42 for a %s and never relaunches after exit 0', async action => {
    const monitor = await monitorFor(registryForRun());
    const armsWithAttempt = new Set([initialArm]);
    let exitCode: number | null = null;
    monitor.transport.getServerWait = async (task, hash) => waitResult(task, hash,
      armsWithAttempt.has(task.autoStart!.armId) ? 'started' : 'missing', exitCode);
    const ensure = vi.fn(async (task: TaskRegistration, hash: string) => waitResult(task, hash, 'waiting'));
    const cancel = vi.fn(async (task: TaskRegistration, hash: string) => waitResult(task, hash, 'cancelled'));
    monitor.transport.ensureServerWait = ensure;
    monitor.transport.cancelServerWait = cancel;
    monitor.transport.refreshServerWaitGuard = vi.fn<NonNullable<Transport['refreshServerWaitGuard']>>(async (previous, next, _signal, options) => {
      expect(previous.task.autoStart!.armId).toBe(initialArm);
      expect(next.task.autoStart!.armId).toBe(refreshedArm);
      expect(next.task.autoStart!.idleSeconds).toBe(action === 'parameter edit' ? 60 : 10);
      expect(options?.allowIdleReplacement).toBe(action === 'parameter edit');
      expect(monitor.transport.running).toBe(true);
      armsWithAttempt.add(refreshedArm);
      return { ...waitResult(next.task, next.configHash, 'started'), guardAdopted: true, cancelToken };
    });
    monitor.transport.resolveServerWaitGuard = vi.fn<NonNullable<Transport['resolveServerWaitGuard']>>(async (_previous, next, commit) => {
      expect(commit).toBe(true);
      expect((await monitor.api.getRegistry()).tasks[0]!.autoStart!.armId).toBe(refreshedArm);
      return { ...waitResult(next.task, next.configHash, 'started'), guardResolved: true, watcherAcknowledged: true };
    });
    await monitor.api.start();
    expect((await observeProgress(monitor)).currentRun?.mainProcessKey).toEqual(processKey);
    const registry = await monitor.api.getRegistry();
    registry.tasks[0]!.autoStart!.armId = refreshedArm;
    if (action === 'parameter edit') registry.tasks[0]!.autoStart!.idleSeconds = 60;
    const result = await monitor.api.saveRegistry(registry, action === 'explicit refresh' ? { guardRefreshTaskIds: ['task-a'] } : undefined);
    expect(result.tasks[0]!.autoStart!.armId).toBe(refreshedArm);
    expect(monitor.transport.refreshServerWaitGuard).toHaveBeenCalledOnce();
    expect(monitor.transport.resolveServerWaitGuard).toHaveBeenCalledOnce();
    expect(await monitor.store.getWaitIntents!()).toEqual([]);

    monitor.transport.running = false;
    monitor.append('Training finished\n');
    exitCode = 0;
    monitor.advance(20_000);
    const completed = await refresh(monitor);
    expect(completed).toMatchObject({ lifecycle: 'completed', exitCode: 0, autoStart: { armId: refreshedArm, phase: 'started', pid: 42, exitCode: 0 } });
    monitor.advance(120_000);
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', statusObservedAt: completed.statusObservedAt });
    expect(ensure).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('adopts the existing attempt when a duration edit omits the default launch mode after exit 0', async () => {
    const registry = registryForRun();
    registry.tasks[0]!.autoStart!.idleSeconds = 60;
    registry.tasks[0]!.autoStart!.launch.mode = 'python_script';
    const monitor = await monitorFor(registry);
    let exitCode: number | null = null;
    monitor.transport.getServerWait = async (task, hash) => waitResult(task, hash, 'started', exitCode);
    const ensure = vi.fn();
    const cancel = vi.fn();
    monitor.transport.ensureServerWait = ensure;
    monitor.transport.cancelServerWait = cancel;
    const prepare = vi.fn<NonNullable<Transport['refreshServerWaitGuard']>>(async (previous, next, _signal, options) => {
      expect(previous.task.autoStart!.launch.mode).toBe('python_script');
      expect(next.task.autoStart!.idleSeconds).toBe(120);
      expect(options).toMatchObject({ allowIdleReplacement: true, rearmFinished: false });
      expect(monitor.transport.running).toBe(false);
      return { ...waitResult(next.task, next.configHash, 'started', 0), guardAdopted: true, cancelToken };
    });
    monitor.transport.refreshServerWaitGuard = prepare;
    monitor.transport.resolveServerWaitGuard = async (_previous, next) => ({
      ...waitResult(next.task, next.configHash, 'started', 0), guardResolved: true, watcherNotNeeded: true,
    });
    await monitor.api.start();
    expect((await observeProgress(monitor)).currentRun?.mainProcessKey).toEqual(processKey);
    const draft = await monitor.api.getRegistry();
    draft.tasks[0]!.autoStart!.idleSeconds = 120;
    delete draft.tasks[0]!.autoStart!.launch.mode;
    monitor.transport.running = false;
    exitCode = 0;
    const saved = await monitor.api.saveRegistry(draft);
    expect(saved.tasks[0]!.autoStart).toMatchObject({ idleSeconds: 120, launch: { mode: 'python_script' } });
    expect(prepare).toHaveBeenCalledOnce();
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', exitCode: 0 });
    monitor.advance(120_000);
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', currentRun: { mainProcessKey: processKey }, exitCode: 0 });
    expect(cancel).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
  });

  it.each([false, true])('leaves the old arm and preserves metadata when adoption is unavailable (legacy transport %s)', async legacy => {
    const registry = registryForRun();
    const monitor = await monitorFor(registry);
    const cancel = vi.fn();
    monitor.transport.cancelServerWait = cancel;
    if (!legacy) {
      monitor.transport.refreshServerWaitGuard = vi.fn<NonNullable<Transport['refreshServerWaitGuard']>>(async (_previous, next) => ({
        ...waitResult(next.task, next.configHash, 'blocked'), errorCode: 'GUARD_REFRESH_UNAVAILABLE',
      }));
      monitor.transport.resolveServerWaitGuard = vi.fn();
    }
    await monitor.api.start();
    const draft = await monitor.api.getRegistry();
    draft.tasks[0]!.autoStart!.armId = refreshedArm;
    draft.tasks[0]!.group = 'Paper';
    const committed = await monitor.api.saveRegistry(draft, { guardRefreshTaskIds: ['task-a'], forceLocal: true });
    expect(committed.tasks[0]).toMatchObject({ group: 'Paper', autoStart: registry.tasks[0]!.autoStart });
    if (!legacy) {
      expect(monitor.transport.refreshServerWaitGuard).toHaveBeenCalledOnce();
      expect(monitor.transport.resolveServerWaitGuard).not.toHaveBeenCalled();
    }
    expect(cancel).not.toHaveBeenCalled();
  });

  it.each([false, true])('recovers a lost guard acknowledgment after restart (registry committed %s)', async committed => {
    const monitor = await monitorFor(registryForRun());
    let pendingArm: string | undefined;
    let activeArm = initialArm;
    let reconnect = false;
    monitor.transport.ensureServerWait = vi.fn();
    monitor.transport.cancelServerWait = vi.fn();
    monitor.transport.getServerWait = async (task, hash) => waitResult(task, hash, activeArm === task.autoStart!.armId ? 'started' : 'missing');
    const send = vi.fn<NonNullable<Transport['refreshServerWaitGuard']>>()
      .mockImplementationOnce(async (_previous, next) => {
        expect(await monitor.store.getWaitIntents!()).toMatchObject([{ kind: 'transfer', item: {
          taskId: 'task-a', previous: { task: { autoStart: { armId: initialArm } } }, next: { task: { autoStart: { armId: refreshedArm } } },
        } }]);
        pendingArm = next.task.autoStart!.armId;
        if (!committed) throw new Error('Reply lost after both remote records were written');
        return { ...waitResult(next.task, next.configHash, 'started'), guardAdopted: true, cancelToken };
      })
      .mockRejectedValueOnce(new Error('Retry was offline'));
    monitor.transport.refreshServerWaitGuard = async (...args) => {
      try { return await send(...args); } catch { return send(...args); }
    };
    const resolve = vi.fn<NonNullable<Transport['resolveServerWaitGuard']>>(async (_previous, next, commit) => {
      expect(commit).toBe(committed);
      expect(pendingArm).toBe(refreshedArm);
      if (!reconnect) throw new Error('Host offline');
      pendingArm = undefined;
      activeArm = commit ? refreshedArm : initialArm;
      return { ...waitResult(next.task, next.configHash, commit ? 'started' : 'cancelled'), guardResolved: true, watcherAcknowledged: true };
    });
    monitor.transport.resolveServerWaitGuard = resolve;

    await monitor.api.start();
    const draft = await monitor.api.getRegistry();
    draft.tasks[0]!.autoStart!.armId = refreshedArm;
    await expect(monitor.api.saveRegistry(draft, { guardRefreshTaskIds: ['task-a'] })).rejects.toMatchObject({
      code: 'GUARD_TRANSFER_UNRESOLVED', errorParams: { committed, taskCount: 1, unresolvedTransferCount: 1 },
      unresolvedTransfers: [expect.objectContaining({ taskId: 'task-a' })],
    });
    expect(send).toHaveBeenCalledTimes(committed ? 1 : 2);
    expect(resolve).toHaveBeenCalledOnce();
    const expectedArm = committed ? refreshedArm : initialArm;
    expect((await monitor.api.getRegistry()).tasks[0]!.autoStart!.armId).toBe(expectedArm);
    expect(await refresh(monitor)).toMatchObject({ autoStart: { remoteConfirmed: false, errorCode: 'GUARD_TRANSFER_UNRESOLVED' } });

    await monitor.reopen();
    expect(await monitor.store.getWaitIntents!()).toHaveLength(1);
    reconnect = true;
    expect(await refresh(monitor)).toMatchObject({ autoStart: { armId: expectedArm, phase: 'started', remoteConfirmed: true } });
    expect(await monitor.store.getWaitIntents!()).toEqual([]);
    expect(monitor.transport.ensureServerWait).not.toHaveBeenCalled();
    expect(monitor.transport.cancelServerWait).not.toHaveBeenCalled();
  });

  it('waits for a disappearing managed attempt before deciding whether to announce group completion', async () => {
    const registry = registryForRun(true);
    const first = registry.tasks[0]!;
    first.group = 'Paper';
    const second = { ...first, taskId: 'task-b', sources: [], autoStart: undefined };
    registry.tasks.push(second);
    const monitor = await monitorFor(registry);
    await monitor.store.saveObservation({
      task: second, hostKind: 'ssh', observedAt: startedAt, sourceGenerations: {}, sourceStates: {},
      hostObservation: { hostId: second.hostId, observedAt: startedAt, phase: null, connection: 'connected', scanComplete: true,
        freshness: 'fresh', hostBootId: 'boot-a', errorCode: null },
      taskObservation: { taskId: second.taskId, hostId: second.hostId, observedAt: startedAt, phase: null, scanComplete: true,
        freshness: 'fresh', errorCode: null, processScanError: null, processes: [], sources: [] },
      taskSnapshot: { ...demoTask, taskId: second.taskId, hostId: second.hostId, lifecycle: 'completed', statusObservedAt: startedAt },
    });
    let exitCode: number | null = null;
    monitor.transport.getServerWait = vi.fn(async (task, hash) => waitResult(task, hash, 'started', exitCode));
    monitor.transport.ensureServerWait = vi.fn();
    await monitor.api.start();
    await observeProgress(monitor);

    monitor.transport.running = false;
    monitor.append('Training finished\n');
    const pending = await refresh(monitor);
    expect(pending).toMatchObject({ lifecycle: 'stopped_unconfirmed', progress: { current: 25 } });
    expect(await monitor.api.getRecentAlerts()).toEqual([]);
    exitCode = 1;
    const failed = await refresh(monitor);
    expect(failed).toMatchObject({ lifecycle: 'failed', exitCode: 1, progress: pending.progress });
    expect(await monitor.api.getRecentAlerts()).toMatchObject([{ kind: 'process_crashed', taskId: 'task-a' }]);
    monitor.advance(60_000);
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'failed', statusObservedAt: failed.statusObservedAt });
  });

  it.each([true, false].flatMap(committed => [false, true].map(unconfirmed => ({ committed, unconfirmed }))))
  ('keeps a guard decision until its watcher is healthy (commit $committed, unconfirmed $unconfirmed)', async ({ committed, unconfirmed }) => {
    const monitor = await monitorFor(registryForRun());
    let healthy = false;
    monitor.transport.getServerWait = async (task, hash) => waitResult(task, hash, 'started');
    monitor.transport.ensureServerWait = vi.fn();
    monitor.transport.refreshServerWaitGuard = async (_previous, next) => {
      if (!committed) throw new Error('Prepare reply lost');
      return { ...waitResult(next.task, next.configHash, 'started'), guardAdopted: true, cancelToken };
    };
    monitor.transport.resolveServerWaitGuard = vi.fn<NonNullable<Transport['resolveServerWaitGuard']>>(async (_previous, next, commit) => {
      expect(commit).toBe(committed);
      const status = waitResult(next.task, next.configHash, commit ? 'started' : 'cancelled');
      if (healthy) return { ...status, guardResolved: true, watcherAcknowledged: true };
      return { ...status, guardResolved: true, restorePending: true,
        ...(unconfirmed ? { unconfirmed: true, errorCode: 'SERVER_WAITER_LOST' } : { errorCode: 'SERVER_WAITER_START_FAILED' }) };
    });
    await monitor.api.start();
    const draft = await monitor.api.getRegistry();
    draft.tasks[0]!.autoStart!.armId = refreshedArm;
    await expect(monitor.api.saveRegistry(draft, { guardRefreshTaskIds: ['task-a'] })).rejects.toMatchObject({
      code: 'GUARD_TRANSFER_UNRESOLVED', errorParams: { committed, unresolvedTransferCount: 1 },
    });
    await monitor.reopen();
    expect(await monitor.store.getWaitIntents!()).toMatchObject([{ kind: 'transfer', item: { taskId: 'task-a' } }]);
    expect(await refresh(monitor)).toMatchObject({ autoStart: { remoteConfirmed: false, errorCode: 'GUARD_TRANSFER_UNRESOLVED' } });
    expect(await monitor.store.getWaitIntents!()).toHaveLength(1);
    healthy = true;
    expect(await refresh(monitor)).toMatchObject({ autoStart: { remoteConfirmed: true, armId: committed ? refreshedArm : initialArm } });
    expect(await monitor.store.getWaitIntents!()).toEqual([]);
    expect(monitor.transport.ensureServerWait).not.toHaveBeenCalled();
  });

  it.each([true, false])('clears a guard decision when the agent explicitly requires no watcher (commit %s)', async committed => {
    const monitor = await monitorFor(registryForRun());
    monitor.transport.refreshServerWaitGuard = async (_previous, next) => {
      if (!committed) throw new Error('Prepare reply lost');
      return { ...waitResult(next.task, next.configHash, 'started', 0), guardAdopted: true, cancelToken };
    };
    monitor.transport.resolveServerWaitGuard = async (_previous, next, commit) => ({
      ...waitResult(next.task, next.configHash, commit ? 'started' : 'cancelled', 0), guardResolved: true, watcherNotNeeded: true,
    });
    await monitor.api.start();
    const draft = await monitor.api.getRegistry();
    draft.tasks[0]!.autoStart!.armId = refreshedArm;
    const save = monitor.api.saveRegistry(draft, { guardRefreshTaskIds: ['task-a'] });
    if (committed) await expect(save).resolves.toMatchObject({ revision: draft.revision + 1 });
    else await expect(save).rejects.toMatchObject({ code: 'GUARD_TRANSFER_ABORTED', unresolvedTransfers: [] });
    expect(await monitor.store.getWaitIntents!()).toEqual([]);
  });

  it('reopens a completed PID-less task only when its new log generation has committed training output', async () => {
    const { monitor, terminal } = await createLogOnlyTerminal('completed');
    const epoch = monitor.api.getHostEpoch!('host-a');
    const generation = (await monitor.store.getCursor('source-a'))!.generation;
    monitor.rotateLog('Initializing training output\n');
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', statusObservedAt: terminal.statusObservedAt });
    expect((await monitor.store.getCursor('source-a'))!.generation).not.toBe(generation);
    monitor.append('1/100 [00:01<01:39, 1.0it/s]\n');
    const restarted = await refresh(monitor);
    expect(monitor.api.getHostEpoch!('host-a')).toBe(epoch);
    expect(restarted).toMatchObject({ lifecycle: 'running', currentRun: null, progress: { current: 1, total: 100 } });
    expect(restarted.progress.runId).not.toBe(terminal.progress.runId);
    expect(restarted.terminalSummary).toBeUndefined();
  });

  it.each(['completed', 'failed'] as const)('preserves a log-only %s result across SQLite reopen, disconnection, and fresh polls', async lifecycle => {
    const { monitor, terminal } = await createLogOnlyTerminal(lifecycle);
    await monitor.reopen();
    const remains = { lifecycle, evidence: terminal.evidence, statusObservedAt: terminal.statusObservedAt, progress: terminal.progress };
    expect((await monitor.api.getSnapshot()).tasks[0]).toMatchObject({ ...remains, freshness: 'stale' });
    monitor.transport.online = false;
    expect(await refresh(monitor)).toMatchObject({ ...remains, freshness: 'stale' });
    monitor.transport.online = true;
    expect(await refresh(monitor)).toMatchObject({ ...remains, freshness: 'fresh' });
    monitor.advance(120_000);
    expect(await refresh(monitor)).toMatchObject({ ...remains, freshness: 'fresh' });
  });

  it('preserves the terminal result when the auto-start policy is disabled', async () => {
    const { monitor, terminal } = await createLogOnlyTerminal('completed', true);
    monitor.transport.cancelServerWait = async (task, hash) => waitResult(task, hash, 'missing');
    const registry = await monitor.api.getRegistry();
    registry.tasks[0]!.autoStart!.enabled = false;
    await monitor.api.saveRegistry(registry);
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', statusObservedAt: terminal.statusObservedAt,
      progress: terminal.progress, evidence: terminal.evidence });
  });

  it('retains terminal progress while the replacement arm waits and clears it on confirmed startup', async () => {
    const { monitor, terminal } = await createLogOnlyTerminal('completed', true);
    let state: ServerWaitResult['state'] = 'waiting';
    let unconfirmed = false;
    monitor.transport.getServerWait = async (task, hash) => ({ ...waitResult(task, hash, state), ...(unconfirmed ? { unconfirmed: true } : {}) });
    monitor.transport.ensureServerWait = vi.fn();
    monitor.transport.refreshServerWaitGuard = async (_previous, next) => ({
      ...waitResult(next.task, next.configHash, 'waiting'), guardReplaced: true, cancelToken,
    });
    monitor.transport.resolveServerWaitGuard = async (_previous, next) => ({
      ...waitResult(next.task, next.configHash, 'waiting'), guardResolved: true, watcherAcknowledged: true,
    });
    const draft = await monitor.api.getRegistry();
    draft.tasks[0]!.group = 'Campaign';
    draft.tasks[0]!.autoStart = { ...draft.tasks[0]!.autoStart!, armId: refreshedArm, idleSeconds: 60 };
    await monitor.api.saveRegistry(draft);
    for (let count = 0; count < 2; count++) {
      expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', evidence: terminal.evidence, progress: terminal.progress,
        autoStart: { armId: refreshedArm, phase: 'waiting' } });
    }
    state = 'starting';
    unconfirmed = true;
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', progress: terminal.progress, autoStart: { remoteConfirmed: false } });
    unconfirmed = false;
    for (let count = 0; count < 2; count++) {
      const starting = await refresh(monitor);
      expect(starting).toMatchObject({ lifecycle: 'not_observed', currentRun: null, progress: { current: null, runId: null },
        autoStart: { armId: refreshedArm, phase: 'starting', remoteConfirmed: true } });
      expect(starting).not.toHaveProperty('terminalSummary');
    }
    const groups = projectTaskGroups({ registry: await monitor.api.getRegistry(), snapshot: await monitor.api.getSnapshot() }).groups;
    expect(groups[0]!.counts.completed).toBe(0);
    expect(groups[0]!.members.filter(member => member.task.lifecycle === 'completed')).toEqual([]);
  });

  it.each([null, 0, 1])('reopens a log-only terminal result on a distinct confirmed started receipt without sampling starting (exit %s)', async exitCode => {
    const { monitor, terminal } = await createLogOnlyTerminal('completed', true);
    let state: ServerWaitResult['state'] = 'waiting';
    let unconfirmed = false;
    monitor.transport.getServerWait = async (task, hash) => ({ ...waitResult(task, hash, state, exitCode),
      ...(state === 'started' ? { startedAt: '2026-10-21T00:03:00.000Z' } : {}), ...(unconfirmed ? { unconfirmed: true } : {}) });
    monitor.transport.ensureServerWait = vi.fn();
    monitor.transport.refreshServerWaitGuard = async (_previous, next) => ({
      ...waitResult(next.task, next.configHash, 'waiting'), guardReplaced: true, cancelToken,
    });
    monitor.transport.resolveServerWaitGuard = async (_previous, next) => ({
      ...waitResult(next.task, next.configHash, 'waiting'), guardResolved: true, watcherAcknowledged: true,
    });
    const draft = await monitor.api.getRegistry();
    draft.tasks[0]!.group = 'Campaign';
    draft.tasks[0]!.autoStart!.armId = refreshedArm;
    await monitor.api.saveRegistry(draft);
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', progress: terminal.progress, statusObservedAt: terminal.statusObservedAt });
    monitor.advance(180_000);
    state = 'started';
    unconfirmed = true;
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', progress: terminal.progress, autoStart: { remoteConfirmed: false } });
    unconfirmed = false;
    const started = await refresh(monitor);
    const expectedLifecycle = exitCode === null ? 'running' : exitCode === 0 ? 'completed' : 'failed';
    // An exit receipt identifies the finished run. A live attempt the probe never matched keeps its supervisor identity separately.
    expect(started).toMatchObject({ lifecycle: expectedLifecycle, currentRun: exitCode === null ? null : { mainProcessKey: processKey },
      lastManagedAttempt: { pid: processKey.pid, processKey },
      progress: { current: null, global: { completedCount: null } }, autoStart: { phase: 'started', armId: refreshedArm, remoteConfirmed: true } });
    expect(started.statusObservedAt).not.toBe(terminal.statusObservedAt);
    if (exitCode !== null) expect(started.exitCode).toBe(exitCode);
    else expect(started.terminalSummary).toBeUndefined();
    const groups = projectTaskGroups({ registry: await monitor.api.getRegistry(), snapshot: await monitor.api.getSnapshot() }).groups;
    expect(groups[0]!.counts.completed).toBe(exitCode === 0 ? 1 : 0);
    await monitor.reopen();
    expect(await refresh(monitor)).toMatchObject({ lifecycle: exitCode === null ? 'stopped_unconfirmed' : expectedLifecycle,
      currentRun: started.currentRun, progress: { current: null, global: { completedCount: null } } });
  });

  it('preserves a log-only terminal result when the replacement adopts the same earlier attempt', async () => {
    const { monitor, terminal } = await createLogOnlyTerminal('completed', true);
    monitor.transport.getServerWait = async (task, hash) => waitResult(task, hash, 'started', 0);
    monitor.transport.ensureServerWait = vi.fn();
    monitor.transport.refreshServerWaitGuard = async (_previous, next) => ({
      ...waitResult(next.task, next.configHash, 'started', 0), guardAdopted: true, cancelToken,
    });
    monitor.transport.resolveServerWaitGuard = async (_previous, next) => ({
      ...waitResult(next.task, next.configHash, 'started', 0), guardResolved: true, watcherNotNeeded: true,
    });
    const draft = await monitor.api.getRegistry();
    draft.tasks[0]!.autoStart = { ...draft.tasks[0]!.autoStart!, armId: refreshedArm, idleSeconds: 60 };
    await monitor.api.saveRegistry(draft);
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', statusObservedAt: terminal.statusObservedAt,
      progress: terminal.progress, evidence: terminal.evidence, autoStart: { armId: refreshedArm, phase: 'started', remoteConfirmed: true } });
  });

  it.each(['failed', 'after starting'] as const)('consumes a new failed supervisor receipt first sampled %s', async ordering => {
    const { monitor, terminal } = await createLogOnlyTerminal('completed', true);
    let state: ServerWaitResult['state'] = 'waiting';
    monitor.transport.getServerWait = async (task, hash) => {
      if (state === 'waiting' || state === 'starting') return waitResult(task, hash, state);
      return {
        ...waitResult(task, hash, 'started', 1), state, startedAt: '2026-10-21T00:03:30.000Z',
        ...(state === 'failed' ? { errorCode: 'MAX_RETRIES_EXCEEDED', retryCount: 3, maxRetries: 3 } : {}),
      };
    };
    monitor.transport.ensureServerWait = vi.fn();
    monitor.transport.refreshServerWaitGuard = async (_previous, next) => ({
      ...waitResult(next.task, next.configHash, 'waiting'), guardReplaced: true, cancelToken,
    });
    monitor.transport.resolveServerWaitGuard = async (_previous, next) => ({
      ...waitResult(next.task, next.configHash, 'waiting'), guardResolved: true, watcherAcknowledged: true,
    });
    const draft = await monitor.api.getRegistry();
    draft.tasks[0]!.group = 'Campaign';
    draft.tasks[0]!.autoStart!.armId = refreshedArm;
    await monitor.api.saveRegistry(draft);
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', progress: terminal.progress });
    if (ordering === 'after starting') {
      state = 'starting';
      expect(await refresh(monitor)).toMatchObject({ lifecycle: 'not_observed', progress: { current: null } });
    }
    monitor.advance(180_000);
    state = ordering === 'failed' ? 'failed' : 'started';
    for (let i = 0; i < 2; i++) {
      expect(await refresh(monitor)).toMatchObject({
        lifecycle: 'failed', currentRun: { mainProcessKey: processKey }, exitCode: 1,
        progress: { current: null, global: { completedCount: null } },
        autoStart: { remoteConfirmed: true, phase: state, exitCode: 1 },
      });
      expect(projectTaskGroups({ registry: await monitor.api.getRegistry(), snapshot: await monitor.api.getSnapshot() })
        .groups[0]!.counts.completed).toBe(0);
    }
    await monitor.reopen();
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'failed', exitCode: 1, progress: { current: null } });
  });

  it.each([false, true])('accepts a newer linked failure after an intermediate managed exit (later scan %s)', async laterScan => {
    const registry = registryForRun();
    registry.tasks[0]!.sources.push({ sourceId: 'status-a', kind: 'status_json', path: '/allowed/task-a/status.json' });
    const monitor = await monitorFor(registry);
    monitor.transport.running = false;
    let managedExited = false;
    let newerStatus = false;
    const probe = monitor.transport.probeTask.bind(monitor.transport);
    monitor.transport.probeTask = async task => {
      const sample = await probe(task);
      const raw = JSON.stringify({
        taskId: task.taskId, hostId: task.hostId, hostBootId: 'boot-a', sequence: 5,
        pid: newerStatus ? 44 : 42, startTicks: newerStatus ? '300' : '100', status: newerStatus ? 'failed' : 'completed',
        step: newerStatus ? 9 : 100, target: 100, target_meaning: 'count',
        updated_at: newerStatus ? '2026-10-21T00:04:00Z' : '2026-10-21T00:00:00Z',
      });
      sample.sources.push({
        sourceId: 'status-a', observedAt: sample.observedAt, fileIdentity: { dev: '1', inode: '23' },
        eofBytes: String(Buffer.byteLength(raw)), permission: 'readable', exists: true, statusValues: null,
        statusRawContent: raw, heldByRegisteredProcess: null, errorCode: null, evidenceComplete: true, phase: null,
      });
      return sample;
    };
    monitor.transport.ensureServerWait = vi.fn();
    monitor.transport.getServerWait = async (task, hash) => managedExited ? {
      ...waitResult(task, hash, 'started', 0), pid: 43, startedAt: '2026-10-21T00:03:00.000Z',
      processKey: { pid: 43, startTicks: '200', hostBootId: 'boot-a' },
    } : waitResult(task, hash, 'waiting');
    await monitor.api.start();
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', currentRun: { mainProcessKey: processKey } });
    monitor.advance(360_000);
    managedExited = true;
    if (laterScan) {
      expect(await refresh(monitor)).toMatchObject({ lifecycle: 'completed', exitCode: 0,
        currentRun: { mainProcessKey: { pid: 43, startTicks: '200' } } });
    }
    newerStatus = true;
    for (let i = 0; i < 2; i++) {
      const projected = await refresh(monitor);
      expect(projected).toMatchObject({
        lifecycle: 'failed', statusObservedAt: '2026-10-21T00:04:00.000Z',
        currentRun: { mainProcessKey: { pid: 44, startTicks: '300', hostBootId: 'boot-a' } },
        progress: { current: 9 },
      });
      expect(projected.exitCode).toBeUndefined();
    }
  });

  it.each([0, 1])('tracks a confirmed log-only module run the probe never matched until its exit %s receipt', async finalExit => {
    const registry = registryForRun(true);
    const task = registry.tasks[0]!;
    task.group = 'Paper';
    task.autoStart!.retryOnExit = false;
    task.autoStart!.launch = { mode: 'python_module', pythonPath: '/usr/bin/python3', moduleName: 'train', cwd: '/allowed/task-a',
      arguments: '', logSourceId: 'source-a' };
    // Each fixture clock read advances time; keep a scan of the growing tail within its freshness window.
    const monitor = await monitorFor(registry, 100);
    monitor.transport.running = false;
    let exitCode: number | null = null;
    monitor.transport.getServerWait = vi.fn(async (task, hash) => waitResult(task, hash, 'started', exitCode));
    monitor.transport.ensureServerWait = vi.fn();
    await monitor.api.start();
    const groupCounts = async () => projectTaskGroups({ registry: await monitor.api.getRegistry(),
      snapshot: await monitor.api.getSnapshot() }).groups[0]!.counts;
    // The supervisor identity is kept apart from the probe-observed run.
    const attempt = { lastManagedAttempt: { pid: processKey.pid, processKey }, currentRun: null };
    expect(await refresh(monitor)).toMatchObject({ lifecycle: 'running', ...attempt, autoStart: { phase: 'started', remoteConfirmed: true } });
    let runId: string | null = null;
    for (const step of [25, 50, 75]) {
      if (step === 75) {
        // Log silence past the freshness window waits for the receipt rather than inferring an exit,
        // and a monitor restart keeps the attempt. Fresh records resume live tracking.
        monitor.advance(40_000);
        expect(await refresh(monitor)).toMatchObject({ lifecycle: 'stopped_unconfirmed', ...attempt, progress: { current: 50 } });
        await monitor.reopen();
        runId = null;
      }
      monitor.append(`${step}/100 [00:10<00:30, 2.5it/s]\n`);
      for (let poll = 0; poll < 2; poll++) {
        monitor.advance(5_000);
        const running = await refresh(monitor);
        expect(running).toMatchObject({ lifecycle: 'running', attributionConfidence: 'log_only', ...attempt,
          progress: { current: step, total: 100 } });
        runId ??= running.progress.runId;
        expect(running.progress.runId).toBe(runId);
        expect(await groupCounts()).toMatchObject({ running: 1, stopped: 0, completed: 0, failed: 0 });
      }
    }
    exitCode = finalExit;
    monitor.append(finalExit === 0 ? 'Training finished\n' : 'RuntimeError: training failed\n');
    monitor.advance(5_000);
    const lifecycle = finalExit === 0 ? 'completed' : 'failed';
    const terminal = await refresh(monitor);
    expect(terminal).toMatchObject({ lifecycle, exitCode: finalExit, currentRun: { mainProcessKey: processKey },
      progress: { runId, current: 75, total: 100 } });
    expect(await groupCounts()).toMatchObject({ running: 0, stopped: 0, [lifecycle]: 1 });
    monitor.advance(60_000);
    expect(await refresh(monitor)).toMatchObject({ lifecycle, exitCode: finalExit, statusObservedAt: terminal.statusObservedAt });
    expect(monitor.transport.ensureServerWait).not.toHaveBeenCalled();
  });
});
