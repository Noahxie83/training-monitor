import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProductionApi } from '../../src/collector/service';
import { openStore } from '../../src/store/client';
import { createRegistryStore } from '../../src/registry/config';
import { describe, expect, it, vi } from 'vitest';
import { buildAutoStartPayload, createAutoStartDraft } from '../../src/renderer/components/AutoStartFields';
import { AutoStartController, launchConfigHash } from '../../src/launch/controller';
import { cancelChangedServerWaits, flushPendingRemoteCancels, type PendingRemoteCancel } from '../../src/launch/reconcile';
import type { Registry } from '../../src/shared/contracts';
import type { HostObservation, ServerWaitResult, Transport } from '../../src/transport/types';
import { canonicalJson } from '../../src/shared/canonical-json';
import { validateRegistry } from '../../src/shared/validate';

function makeRegistry(): Registry {
  return {
    version: 2,
    revision: 1,
    hosts: [{
      hostId: 'h-ssh', label: 'SSH Node', enabled: true, allowedRoots: ['/data'],
      stateDir: '/var/lib/tm-state', target: { kind: 'ssh', alias: 'gpu-01' },
    }],
    tasks: [{
      taskId: 't-multi', hostId: 'h-ssh', label: 'Multi GPU', enabled: true, algorithm: 'Qwen3', logFormat: 'generic',
      allowedDirectories: ['/data/exp'], entryPaths: ['train.py'],
      sources: [{ sourceId: 'log', kind: 'log', path: '/data/exp/train.log' }],
      checkpointDirectories: [],
      autoStart: {
        execution: 'server_tmux', enabled: true, armId: '11111111-2222-4333-8444-555555555555',
        gpuDeviceIds: ['GPU 0', 'GPU 2'], gpuExcludeIds: ['GPU 1'],
        requiredGpuCount: 2, cudaVisibleDevicesMode: 'index',
        idleSeconds: 60, maxUtilizationPercent: 5, maxMemoryMiB: 1024,
        retryOnExit: true, maxRetries: 4, retryBackoffSeconds: 15,
        launch: {
          pythonPath: '/usr/bin/python3', entryPath: 'train.py',
          cwd: '/data/exp', arguments: '--epochs 5', logSourceId: 'log',
        },
      },
    }],
  };
}

function waitReply(task: Registry['tasks'][number], configHash: string, state: ServerWaitResult['state']): ServerWaitResult {
  return { armId: task.autoStart!.armId, configHash, state, idleElapsedSeconds: 0, requiredIdleSeconds: task.autoStart!.idleSeconds,
    lastCheckedAt: null, startedAt: null, pid: null, errorCode: null, message: null, sessionName: null, selectedDeviceId: null };
}

async function reconcileMonitor(registry: Registry, transports: Map<string, Partial<Transport>>, realRegistry = false) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-reconcile-audit-'));
  const observedAt = '2026-11-26T00:00:00Z';
  const clock = () => Date.parse(observedAt);
  const jsonStore = realRegistry ? createRegistryStore(directory, () => registry) : undefined;
  const registrySaver = vi.fn(async (next: Registry) => jsonStore ? jsonStore.saveRegistry(next) : (registry = { ...next, revision: registry.revision + 1 }));
  let store = await openStore({ directory, now: clock });
  const createApi = () => createProductionApi({
    store, clock, registrySaver, registryProvider: jsonStore?.loadRegistry ?? (async () => registry),
    transportProvider: (host) => ({
      probeHost: async () => ({ hostId: host.hostId, connection: 'connected', scanComplete: true,
        observedAt, freshness: 'fresh', hostBootId: 'boot', errorCode: null, phase: null }),
      probeTask: async (task) => ({ taskId: task.taskId, hostId: host.hostId, scanComplete: true,
        observedAt, freshness: 'fresh', processScanError: null, errorCode: null, sources: [], processes: [] }),
      ...transports.get(host.hostId),
    } as Transport),
  });
  let api = createApi();
  api.setCollectionPaused(true);
  await api.start();
  return {
    get api() { return api; },
    get store() { return store; },
    registrySaver,
    async reopen() {
      await api.stop();
      store = await openStore({ directory, now: clock });
      api = createApi();
      api.setCollectionPaused(true);
      await api.start();
    },
    async close() { await api.stop(); await rm(directory, { recursive: true, force: true }); },
  };
}

describe('registry cancellation recovery', () => {
  it('aborts before any remote cancellation if pre-staging fails with SQLITE_BUSY', async () => {
    const registry = makeRegistry();
    const cancel = vi.fn();
    const restore = vi.fn();
    const test = await reconcileMonitor(registry, new Map([[registry.hosts[0]!.hostId, {
      cancelServerWaits: cancel, restoreServerWait: restore,
    }]]));
    try {
      const persist = vi.spyOn(test.store, 'saveWaitIntents').mockRejectedValue(new Error('SQLITE_BUSY'));
      await expect(test.api.saveRegistry({ ...registry, tasks: [] })).rejects.toThrow('SQLITE_BUSY');
      expect(persist).toHaveBeenCalledWith([{ kind: 'restore', item: expect.objectContaining({
        hostId: registry.hosts[0]!.hostId, taskId: registry.tasks[0]!.taskId, armId: registry.tasks[0]!.autoStart!.armId,
        configHash: launchConfigHash(registry.hosts[0]!, registry.tasks[0]!), targetRevision: 2, cancelToken: expect.any(String),
      }) }]);
      expect(cancel).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
      expect(test.registrySaver).not.toHaveBeenCalled();
      expect(await test.store.getWaitIntents!()).toEqual([]);
    } finally { await test.close(); }
  });

  it('restores a cancellation whose remote write succeeded but whose reply was lost before a non-forced save aborted', async () => {
    const registry = makeRegistry();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const hash = launchConfigHash(host, task);
    let remoteState: ServerWaitResult['state'] = 'waiting';
    let persistedToken: string | undefined;
    let online = false;
    const cancel = vi.fn<NonNullable<Transport['cancelServerWaits']>>(async items => {
      persistedToken = items[0]!.cancelToken;
      expect(await test.store.getWaitIntents!()).toMatchObject([{ kind: 'restore', item: {
        armId: task.autoStart!.armId, configHash: hash, cancelToken: persistedToken, targetRevision: 2,
      } }]);
      remoteState = 'cancelled';
      throw new Error('Reply lost after cancellation write');
    });
    const restore = vi.fn<NonNullable<Transport['restoreServerWait']>>(async (_task, _hash, token) => {
      expect(token).toBe(persistedToken);
      if (!online) throw new Error('Host unavailable');
      remoteState = 'waiting';
      return { ...waitReply(task, hash, remoteState), restoreAcknowledged: true };
    });
    const ensure = vi.fn();
    const test = await reconcileMonitor(registry, new Map([[host.hostId, {
      cancelServerWaits: cancel, restoreServerWait: restore, ensureServerWait: ensure,
      getServerWait: async () => waitReply(task, hash, remoteState),
    }]]));
    try {
      await expect(test.api.saveRegistry({ ...registry, tasks: [] })).rejects.toMatchObject({
        code: 'HOST_UNREACHABLE_RECONCILE', unresolvedRestores: [expect.objectContaining({ cancelToken: expect.any(String) })],
      });
      expect(remoteState).toBe('cancelled');
      expect(test.registrySaver).not.toHaveBeenCalled();
      expect(persistedToken).toMatch(/^[0-9a-f-]{36}$/);
      await test.reopen();
      expect(await test.store.getWaitIntents!()).toMatchObject([{ kind: 'restore', item: { cancelToken: persistedToken } }]);
      online = true;
      await test.api.requestRefresh({ hostId: host.hostId });
      expect(remoteState).toBe('waiting');
      expect(await test.store.getWaitIntents!()).toEqual([]);
      expect((await test.api.getSnapshot()).tasks[0]?.autoStart).toMatchObject({ phase: 'waiting', remoteConfirmed: true });
      expect(restore).toHaveBeenCalledTimes(2);
      expect(cancel).toHaveBeenCalledOnce();
      expect(ensure).not.toHaveBeenCalled();
    } finally { await test.close(); }
  });

  it.each([false, true])('restores only its own cancellation when another host aborts a save (already cancelled %s)', async alreadyCancelled => {
    const registry = makeRegistry();
    const [hostA] = registry.hosts;
    const [taskA] = registry.tasks;
    const hash = launchConfigHash(hostA!, taskA!);
    registry.hosts.push({ ...hostA!, hostId: 'host-b', target: { kind: 'ssh', alias: 'other' } });
    registry.tasks.push({ ...taskA!, taskId: 'task-b', hostId: 'host-b',
      sources: [{ ...taskA!.sources[0]!, sourceId: 'log-b' }],
      autoStart: { ...taskA!.autoStart!, launch: { ...taskA!.autoStart!.launch, logSourceId: 'log-b' } } });
    let cancelToken: string | undefined;
    let state: ServerWaitResult['state'] = alreadyCancelled ? 'cancelled' : 'waiting';
    const restore = vi.fn(async () => { state = 'waiting'; return { ...waitReply(taskA!, hash, state), restoreAcknowledged: true as const }; });
    const test = await reconcileMonitor(registry, new Map<string, Partial<Transport>>([
      [hostA!.hostId, {
        getServerWait: async () => waitReply(taskA!, hash, state),
        ensureServerWait: async () => waitReply(taskA!, hash, state),
        cancelServerWaits: async items => {
          if (alreadyCancelled) return new Map([[taskA!.taskId, waitReply(taskA!, hash, state)]]);
          cancelToken = items[0]!.cancelToken!;
          state = 'cancelled';
          return new Map([[taskA!.taskId, { ...waitReply(taskA!, hash, state), cancelledWait: true, cancelToken }]]);
        },
        restoreServerWait: restore,
      }],
      ['host-b', { cancelServerWaits: async () => { throw new Error('HOST_OFFLINE'); } }],
    ]));
    try {
      await test.api.requestRefresh({ hostId: hostA!.hostId });
      await expect(test.api.saveRegistry({ ...registry, tasks: [] })).rejects.toMatchObject({
        code: 'HOST_UNREACHABLE_RECONCILE', affectedTasks: [expect.objectContaining({ hostId: 'host-b', taskId: 'task-b' })],
      });
      expect(test.registrySaver).not.toHaveBeenCalled();
      if (alreadyCancelled) expect(restore).not.toHaveBeenCalled();
      else expect(restore).toHaveBeenCalledWith(taskA, hash, cancelToken!, expect.any(AbortSignal), expect.objectContaining({ cancelToken }));
      expect(await test.store.getWaitIntents!()).toMatchObject([{ kind: 'restore', item: { taskId: 'task-b', cancelToken: expect.any(String) } }]);
      await test.api.requestRefresh({ hostId: hostA!.hostId });
      expect((await test.api.getSnapshot()).tasks.find(task => task.taskId === taskA!.taskId)?.autoStart)
        .toMatchObject({ phase: alreadyCancelled ? 'blocked' : 'waiting', errorCode: alreadyCancelled ? 'SERVER_WAIT_CANCELLED' : null,
          remoteConfirmed: true, armId: taskA!.autoStart!.armId });
    } finally { await test.close(); }
  });

  it('persists an unacknowledged compensating restore and replays the original token after restart', async () => {
    const registry = makeRegistry();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const configHash = launchConfigHash(host, task);
    let cancelToken: string | undefined;
    registry.hosts.push({ ...host, hostId: 'host-b', target: { kind: 'ssh', alias: 'other' } });
    registry.tasks.push({ ...task, taskId: 'task-b', hostId: 'host-b',
      sources: [{ ...task.sources[0]!, sourceId: 'log-b' }],
      autoStart: { ...task.autoStart!, launch: { ...task.autoStart!.launch, logSourceId: 'log-b' } } });
    let state: ServerWaitResult['state'] = 'waiting';
    const restore = vi.fn<NonNullable<Transport['restoreServerWait']>>()
      .mockResolvedValueOnce({ ...waitReply(task, configHash, 'failed'), errorCode: 'STATE_DISK_SPACE_LOW' })
      .mockRejectedValueOnce(new Error('HOST_OFFLINE'))
      .mockImplementation(async () => {
        state = 'waiting';
        return { ...waitReply(task, configHash, state), restoreAcknowledged: true };
      });
    const ensure = vi.fn();
    const test = await reconcileMonitor(registry, new Map<string, Partial<Transport>>([
      [host.hostId, {
        getServerWait: async () => waitReply(task, configHash, state), ensureServerWait: ensure, restoreServerWait: restore,
        cancelServerWait: async (_task, _hash, _signal, scope) => {
          cancelToken = scope!.cancelToken!;
          state = 'cancelled';
          return { ...waitReply(task, configHash, state), cancelToken, cancelledWait: true };
        },
      }],
      ['host-b', { cancelServerWait: vi.fn().mockRejectedValue(new Error('HOST_OFFLINE')) }],
    ]));
    try {
      await expect(test.api.saveRegistry({ ...registry, tasks: [] })).rejects.toMatchObject({
        code: 'HOST_UNREACHABLE_RECONCILE', errorParams: { taskCount: 1, unresolvedRestoreCount: 2 },
        affectedTasks: [expect.objectContaining({ taskId: 'task-b' })],
        unresolvedRestores: [expect.objectContaining({ hostId: host.hostId, taskId: task.taskId, configHash, cancelToken: expect.any(String) }),
          expect.objectContaining({ taskId: 'task-b' })],
      });
      expect(state).toBe('cancelled');
      await test.reopen();
      expect(await test.store.getWaitIntents!(host.hostId)).toMatchObject([{ kind: 'restore', item: { configHash, cancelToken: cancelToken! } }]);
      await test.api.requestRefresh({ hostId: host.hostId });
      expect((await test.api.getSnapshot()).tasks[0]?.autoStart).toMatchObject({ remoteConfirmed: false, errorCode: 'SERVER_WAIT_RESTORE_UNRESOLVED' });
      await test.api.requestRefresh({ hostId: host.hostId });
      expect((await test.api.getSnapshot()).tasks[0]?.autoStart).toMatchObject({ phase: 'waiting', remoteConfirmed: true });
      expect(await test.store.getWaitIntents!(host.hostId)).toEqual([]);
      expect(restore).toHaveBeenCalledTimes(3);
      for (const [restored, hash, token] of restore.mock.calls) expect([restored.taskId, hash, token]).toEqual([task.taskId, configHash, cancelToken!]);
      expect(test.registrySaver).not.toHaveBeenCalled();
      expect(ensure).not.toHaveBeenCalled();
    } finally { await test.close(); }
  });

  it('discards a failed forceLocal save and any legacy pending cancel for the still-active arm', async () => {
    const registry = makeRegistry();
    const [host] = registry.hosts;
    const [task] = registry.tasks;
    const hash = launchConfigHash(host!, task!);
    const cancel = vi.fn().mockRejectedValue(new Error('HOST_OFFLINE'));
    const restore = vi.fn<NonNullable<Transport['restoreServerWait']>>()
      .mockRejectedValueOnce(new Error('HOST_OFFLINE'))
      .mockResolvedValue({ ...waitReply(task!, hash, 'waiting'), restoreAcknowledged: true });
    const test = await reconcileMonitor(registry, new Map([[host!.hostId, {
      cancelServerWait: cancel,
      restoreServerWait: restore,
      getServerWait: async () => waitReply(task!, hash, 'waiting'),
      ensureServerWait: async () => waitReply(task!, hash, 'waiting'),
    }]]));
    try {
      test.registrySaver.mockRejectedValueOnce(new Error('REGISTRY_WRITE_FAILED'));
      const next = structuredClone(registry);
      next.tasks[0]!.autoStart!.enabled = false;
      await expect(test.api.saveRegistry(next, { forceLocal: true })).rejects.toThrow('REGISTRY_WRITE_FAILED');
      expect(await test.store.getPendingRemoteCancels!(host!.hostId)).toEqual([]);
      expect(await test.store.getWaitIntents!()).toMatchObject([{ kind: 'restore', item: { configHash: hash, targetRevision: 2 } }]);
      expect(cancel).toHaveBeenCalledOnce();
      expect((await test.api.getRegistry()).tasks[0]!.autoStart).toEqual(task!.autoStart);

      // Simulate an orphaned queue entry produced by an older application build.
      await test.store.enqueueRemoteCancel!({ hostId: host!.hostId, taskId: task!.taskId, task: task!,
        configHash: hash, armId: task!.autoStart!.armId, queuedAt: '2026-11-26T00:00:00Z' });
      cancel.mockResolvedValue(waitReply(task!, hash, 'cancelled'));
      await test.api.requestRefresh({});
      expect(cancel).toHaveBeenCalledOnce();
      expect(await test.store.getPendingRemoteCancels!(host!.hostId)).toEqual([]);
      expect(await test.store.getWaitIntents!()).toEqual([]);
      expect((await test.api.getSnapshot()).tasks[0]!.autoStart).toMatchObject({ phase: 'waiting', errorCode: null });
    } finally { await test.close(); }
  });

  it('aborts before committing a forced save if cancellation staging hits SQLITE_BUSY and restores earlier cancellations', async () => {
    const registry = makeRegistry();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const configHash = launchConfigHash(host, task);
    registry.hosts.push({ ...host, hostId: 'host-b', target: { kind: 'ssh', alias: 'other' } });
    registry.tasks.push({ ...task, taskId: 'task-b', hostId: 'host-b',
      sources: [{ ...task.sources[0]!, sourceId: 'log-b' }],
      autoStart: { ...task.autoStart!, launch: { ...task.autoStart!.launch, logSourceId: 'log-b' } } });
    const restore = vi.fn(async () => ({ ...waitReply(task, configHash, 'waiting'), restoreAcknowledged: true as const }));
    const test = await reconcileMonitor(registry, new Map<string, Partial<Transport>>([
      [host.hostId, { cancelServerWait: async (_task, _hash, _signal, scope) => ({ ...waitReply(task, configHash, 'cancelled'),
        cancelToken: scope!.cancelToken }), restoreServerWait: restore }],
      ['host-b', { cancelServerWait: vi.fn().mockRejectedValue(new Error('HOST_OFFLINE')) }],
    ]));
    try {
      const persist = test.store.saveWaitIntents!.bind(test.store);
      vi.spyOn(test.store, 'saveWaitIntents').mockImplementation(intents => {
        if (intents.some(intent => intent.kind === 'staged-cancel')) return Promise.reject(new Error('SQLITE_BUSY'));
        return persist(intents);
      });
      await expect(test.api.saveRegistry({ ...registry, tasks: [] }, { forceLocal: true })).rejects.toThrow('SQLITE_BUSY');
      expect(test.registrySaver).not.toHaveBeenCalled();
      expect(restore).toHaveBeenCalledOnce();
      expect(await test.api.getRegistry()).toEqual(registry);
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toEqual([]);
      expect(await test.store.getWaitIntents!()).toMatchObject([{ kind: 'restore', item: { taskId: 'task-b' } }]);
    } finally { await test.close(); }
  });

  it('promotes a committed SQLite cancellation after restart between registry save and queue promotion', async () => {
    const registry = makeRegistry();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const configHash = launchConfigHash(host, task);
    const cancel = vi.fn<NonNullable<Transport['cancelServerWait']>>()
      .mockRejectedValueOnce(new Error('HOST_OFFLINE'))
      .mockResolvedValue(waitReply(task, configHash, 'cancelled'));
    const test = await reconcileMonitor(registry, new Map([[host.hostId, { cancelServerWait: cancel }]]));
    try {
      const save = test.registrySaver.getMockImplementation()!;
      test.registrySaver.mockImplementationOnce(async next => {
        expect(await test.store.getPendingRemoteCancels!(host.hostId)).toEqual([]);
        expect(await test.store.getWaitIntents!()).toMatchObject([
          { kind: 'restore', item: { configHash, targetRevision: 2, cancelToken: expect.any(String) } },
          { kind: 'staged-cancel', item: { configHash, targetRevision: 2, cancelToken: expect.any(String) } },
        ]);
        return save(next);
      });
      const promote = vi.spyOn(test.store, 'promoteStagedCancel').mockRejectedValue(new Error('SQLITE_BUSY'));
      const next = structuredClone(registry);
      next.tasks[0]!.autoStart!.enabled = false;
      await expect(test.api.saveRegistry(next, { forceLocal: true })).resolves.toMatchObject({ revision: 2 });
      expect(promote).toHaveBeenCalledOnce();
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toEqual([]);
      expect(await test.store.getWaitIntents!()).toHaveLength(1);

      await test.reopen();
      expect(await test.store.getWaitIntents!()).toEqual([]);
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toMatchObject([{ taskId: task.taskId, configHash, targetRevision: 2 }]);
      await test.api.requestRefresh({ hostId: host.hostId });
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(cancel.mock.calls[1]?.[3]).toMatchObject({ stateDir: host.stateDir, hostAllowedRoots: host.allowedRoots });
      expect(await test.store.getWaitIntents!()).toEqual([]);
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toEqual([]);
    } finally { await test.close(); }
  });

  it.each([false, true])('promotes a mixed forceLocal save with a refused guard and grouped task %s after reopen', async grouped => {
    const registry = makeRegistry();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const hash = launchConfigHash(host, task);
    registry.hosts.push({ ...host, hostId: 'host-b', target: { kind: 'ssh', alias: 'other' } });
    registry.tasks.push({ ...task, taskId: 'task-b', hostId: 'host-b', sources: [{ ...task.sources[0]!, sourceId: 'log-b' }],
      autoStart: { ...task.autoStart!, launch: { ...task.autoStart!.launch, logSourceId: 'log-b' } }, ...(grouped ? { group: 'Campaign' } : {}) });
    const cancel = vi.fn<NonNullable<Transport['cancelServerWait']>>()
      .mockRejectedValueOnce(new Error('HOST_OFFLINE'))
      .mockImplementation(async (_task, _hash, _signal, scope) => ({ ...waitReply(task, hash, 'cancelled'), cancelToken: scope!.cancelToken }));
    const refused = vi.fn<NonNullable<Transport['refreshServerWaitGuard']>>(async (_previous, next) => ({
      ...waitReply(next.task, next.configHash, 'blocked'), errorCode: 'GUARD_REFRESH_UNAVAILABLE',
    }));
    const resolve = vi.fn();
    const test = await reconcileMonitor(registry, new Map<string, Partial<Transport>>([
      [host.hostId, { cancelServerWait: cancel }], ['host-b', { refreshServerWaitGuard: refused, resolveServerWaitGuard: resolve }],
    ]), true);
    try {
      const promote = vi.spyOn(test.store, 'promoteStagedCancel').mockRejectedValueOnce(new Error('SQLITE_BUSY'));
      const draft = await test.api.getRegistry();
      draft.tasks[0]!.autoStart!.enabled = false;
      draft.tasks[1]!.autoStart!.armId = '22222222-2222-4222-8222-222222222222';
      const saved = await test.api.saveRegistry(draft, { forceLocal: true, guardRefreshTaskIds: ['task-b'] });
      expect(saved.revision).toBe(2);
      expect(saved.tasks[0]!.autoStart!.enabled).toBe(false);
      expect(saved.tasks[1]!.autoStart).toEqual(registry.tasks[1]!.autoStart);
      expect(refused).toHaveBeenCalledOnce();
      expect(resolve).not.toHaveBeenCalled();
      expect(promote).toHaveBeenCalledOnce();
      const token = cancel.mock.calls[0]![3]!.cancelToken;
      expect(await test.store.getWaitIntents!()).toMatchObject([{ kind: 'staged-cancel', item: { cancelToken: token, configHash: hash } }]);
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toEqual([]);
      await test.reopen();
      expect(await test.store.getWaitIntents!()).toEqual([]);
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toMatchObject([{ cancelToken: token, configHash: hash }]);
      await test.api.requestRefresh({ hostId: host.hostId });
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(cancel.mock.calls[1]![3]).toMatchObject({ cancelToken: token, stateDir: host.stateDir });
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toEqual([]);
    } finally { await test.close(); }
  });

  it('keeps an unexplained same-revision staged cancellation without activating it', async () => {
    const original = makeRegistry();
    const host = original.hosts[0]!;
    const task = original.tasks[0]!;
    const registry = structuredClone(original);
    registry.revision = 2;
    registry.tasks[0]!.autoStart!.enabled = false;
    const cancel = vi.fn();
    const test = await reconcileMonitor(registry, new Map([[host.hostId, { cancelServerWait: cancel }]]));
    try {
      const intent = { kind: 'staged-cancel' as const, registryHash: 'f'.repeat(64), item: {
        hostId: host.hostId, taskId: task.taskId, armId: task.autoStart!.armId, configHash: launchConfigHash(host, task),
        task, cancelToken: '0aea33c4-9014-4dd1-abcb-0fcb55360f66', targetRevision: 2, queuedAt: '2026-11-26T00:00:00Z',
      } };
      await test.store.saveWaitIntents!([intent]);
      await test.reopen();
      await test.api.requestRefresh({ hostId: host.hostId });
      expect(await test.store.getWaitIntents!()).toEqual([intent]);
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toEqual([]);
      expect(cancel).not.toHaveBeenCalled();
    } finally { await test.close(); }
  });

  it('canonicalizes nested object keys while retaining significant array order', () => {
    expect(canonicalJson({ z: [{ b: 1, a: 2 }, 3], a: { y: 2, x: 1 } }))
      .toBe(canonicalJson({ a: { x: 1, y: 2 }, z: [{ a: 2, b: 1 }, 3] }));
    expect(canonicalJson({ z: [1, 2] })).not.toBe(canonicalJson({ z: [2, 1] }));
  });

  it.each([false, true])('saves an output-log scope edit only when the original server-managed task is idle (running %s)', async running => {
    const registry = makeRegistry();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const hash = launchConfigHash(host, task);
    const nextArm = '22222222-2222-4222-8222-222222222222';
    const cancel = vi.fn<NonNullable<Transport['cancelServerWait']>>(async (original, originalHash, _signal, scope) => {
      expect(original).toEqual(task);
      expect(originalHash).toBe(hash);
      expect(scope).toMatchObject({ requireIdle: true, stateDir: host.stateDir, hostAllowedRoots: host.allowedRoots, cancelToken: expect.any(String) });
      return running ? { ...waitReply(task, hash, 'blocked'), errorCode: 'GUARD_REFRESH_UNAVAILABLE' }
        : { ...waitReply(task, hash, 'cancelled'), cancelToken: scope!.cancelToken };
    });
    const transfer = vi.fn();
    const ensure = vi.fn();
    const test = await reconcileMonitor(registry, new Map([[host.hostId, {
      cancelServerWait: cancel, refreshServerWaitGuard: transfer, ensureServerWait: ensure,
    }]]), true);
    try {
      const draft = await test.api.getRegistry();
      draft.tasks[0]!.sources[0]!.path = '/data/exp/new.log';
      draft.tasks[0]!.autoStart!.armId = nextArm;
      const saved = await test.api.saveRegistry(validateRegistry(draft));
      expect(saved.revision).toBe(2);
      expect(cancel).toHaveBeenCalledOnce();
      expect(transfer).not.toHaveBeenCalled();
      expect(ensure).not.toHaveBeenCalled();
      expect(saved.tasks[0]!.sources[0]!.path).toBe(running ? task.sources[0]!.path : '/data/exp/new.log');
      expect(saved.tasks[0]!.autoStart!.armId).toBe(running ? task.autoStart!.armId : nextArm);
      expect(await test.store.getWaitIntents!()).toEqual([]);
    } finally { await test.close(); }
  });

  it('aborts an ambiguous scope migration even when force-local is requested', async () => {
    const registry = makeRegistry();
    const host = registry.hosts[0]!;
    const oldTask = registry.tasks[0]!;
    const restore = vi.fn().mockRejectedValue(new Error('HOST_OFFLINE'));
    const test = await reconcileMonitor(registry, new Map([[host.hostId, {
      cancelServerWait: vi.fn().mockRejectedValue(new Error('CANCEL_REPLY_LOST')), restoreServerWait: restore,
    }]]));
    try {
      const draft = await test.api.getRegistry();
      draft.tasks[0]!.sources[0]!.path = '/data/exp/new.log';
      await expect(test.api.saveRegistry(draft, { forceLocal: true })).rejects.toMatchObject({
        code: 'GUARD_TRANSFER_ABORTED', errorParams: { committed: false, taskCount: 1 },
        unresolvedRestores: [expect.objectContaining({ taskId: oldTask.taskId, cancelToken: expect.any(String) })],
      });
      expect(test.registrySaver).not.toHaveBeenCalled();
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toEqual([]);
      expect(await test.store.getWaitIntents!()).toMatchObject([{ kind: 'restore', item: {
        taskId: oldTask.taskId, requireIdle: true, cancelToken: restore.mock.calls[0]![2],
      } }]);
    } finally { await test.close(); }
  });

  it.each([false, true])('clears a covered GPU-sharing guard and allows disabling it (force local %s)', async forceLocal => {
    const registry = makeRegistry();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    task.autoStart!.gpuDeviceIds = [];
    task.autoStart!.requiredGpuCount = 1;
    task.autoStart!.minFreeMemoryMiB = 4096;
    task.autoStart!.gpuSharing = { groupId: 'campaign', maxDevices: 1, maxWorkersPerDevice: 2 };
    let watcherReady = false;
    const waiting = (task: Registry['tasks'][number], hash: string): ServerWaitResult => ({
      ...waitReply(task, hash, 'waiting'), errorCode: 'GPU_SHARING_WAITING',
    });
    const cancel = vi.fn<NonNullable<Transport['cancelServerWait']>>(async (task, hash, _signal, scope) => ({
      ...waitReply(task, hash, 'cancelled'), cancelToken: scope!.cancelToken,
    }));
    const test = await reconcileMonitor(registry, new Map([[host.hostId, {
      cancelServerWait: cancel,
      getServerWait: async (task, hash) => waiting(task, hash),
      ensureServerWait: vi.fn(),
      refreshServerWaitGuard: async (_previous, next) => ({
        ...waitReply(next.task, next.configHash, 'waiting'), guardReplaced: true, cancelToken: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df',
      }),
      resolveServerWaitGuard: async (_previous, next) => ({
        ...waiting(next.task, next.configHash), guardResolved: true,
        ...(watcherReady ? { watcherAcknowledged: true } : { restorePending: true, unconfirmed: true }),
      }),
    }]]), true);
    try {
      const draft = await test.api.getRegistry();
      draft.tasks[0]!.autoStart!.armId = '22222222-2222-4222-8222-222222222222';
      await expect(test.api.saveRegistry(draft)).rejects.toMatchObject({
        code: 'GUARD_TRANSFER_UNRESOLVED', errorParams: { committed: true },
      });
      expect(await test.store.getWaitIntents!()).toHaveLength(1);
      await test.reopen();
      watcherReady = true;
      await test.api.requestRefresh({});
      expect(await test.store.getWaitIntents!()).toEqual([]);
      expect((await test.api.getSnapshot()).tasks[0]?.autoStart).toMatchObject({
        phase: 'waiting', remoteConfirmed: true, errorCode: 'GPU_SHARING_WAITING',
      });
      const disabled = await test.api.getRegistry();
      disabled.tasks[0]!.autoStart!.enabled = false;
      const saved = await test.api.saveRegistry(disabled, { forceLocal });
      expect(saved.tasks[0]!.autoStart!.enabled).toBe(false);
      expect(cancel).toHaveBeenCalledOnce();
      expect(await test.store.getWaitIntents!()).toEqual([]);
      expect(await test.store.getPendingRemoteCancels!(host.hostId)).toEqual([]);
    } finally { await test.close(); }
  });

  it.each([false, true])('checks every affected arm in the original state directory before saving the host (live %s)', async live => {
    const registry = makeRegistry();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const hash = launchConfigHash(host, task);
    registry.tasks.push({
      ...structuredClone(task), taskId: 'idle-task', sources: [{ ...task.sources[0]!, sourceId: 'idle-log' }],
      autoStart: { ...task.autoStart!, launch: { ...task.autoStart!.launch, logSourceId: 'idle-log' } },
    });
    const oldHashes = new Map(registry.tasks.map(task => [task.taskId, launchConfigHash(host, task)]));
    let exitCode: number | null = null;
    const getServerWait: NonNullable<Transport['getServerWait']> = async (registered, currentHash) =>
      oldHashes.get(registered.taskId) !== currentHash ? waitReply(registered, currentHash, 'missing')
        : live && registered.taskId === task.taskId ? { ...waitReply(registered, currentHash, 'started'),
          pid: 42, startedAt: '2026-11-25T23:59:00Z', exitCode, processKey: { pid: 42, startTicks: '123', hostBootId: 'boot' } }
        : waitReply(registered, currentHash, 'waiting');
    const cancel = vi.fn<NonNullable<Transport['cancelServerWaits']>>(async items => new Map(items.map(item => {
      expect(item).toMatchObject({ configHash: oldHashes.get(item.task.taskId), stateDir: host.stateDir,
        requireIdle: true, preserveAttempt: true, cancelToken: expect.any(String) });
      return [item.task.taskId, live && item.task.taskId === task.taskId
        ? { ...waitReply(item.task, item.configHash, 'blocked'), errorCode: 'GUARD_REFRESH_UNAVAILABLE' }
        : { ...waitReply(item.task, item.configHash, 'cancelled'), cancelToken: item.cancelToken }];
    })));
    const restore = vi.fn<NonNullable<Transport['restoreServerWait']>>(async (registered, oldHash) => ({
      ...waitReply(registered, oldHash, 'waiting'), restoreAcknowledged: true,
    }));
    const ensure = vi.fn<NonNullable<Transport['ensureServerWait']>>(async (registered, newHash) => waitReply(registered, newHash, 'waiting'));
    const test = await reconcileMonitor(registry, new Map([[host.hostId, {
      getServerWait, cancelServerWaits: cancel, restoreServerWait: restore, ensureServerWait: ensure,
    }]]), true);
    try {
      await test.api.requestRefresh({});
      if (live) expect((await test.api.getSnapshot()).tasks.find(item => item.taskId === task.taskId)?.autoStart)
        .toMatchObject({ pid: 42, phase: 'started', remoteConfirmed: true });
      const draft = await test.api.getRegistry();
      draft.hosts[0]!.stateDir = '/var/lib/new-state';
      const save = test.api.saveRegistry(draft, { forceLocal: true });
      if (live) {
        await expect(save).rejects.toThrow('STATE_DIR_MIGRATION_UNAVAILABLE');
        const saved = await test.api.getRegistry();
        expect(saved.hosts[0]!.stateDir).toBe(host.stateDir);
        expect(launchConfigHash(saved.hosts[0]!, saved.tasks[0]!)).toBe(hash);
        expect(restore).toHaveBeenCalledOnce();
        expect(restore.mock.calls[0]![0].taskId).toBe('idle-task');
        exitCode = 0;
        await test.api.requestRefresh({});
        expect(ensure).not.toHaveBeenCalled();
      } else {
        const saved = await save;
        expect(saved.hosts[0]!.stateDir).toBe(draft.hosts[0]!.stateDir);
        for (const item of saved.tasks) expect(item.autoStart!.armId).not.toBe(task.autoStart!.armId);
        await test.api.requestRefresh({});
        expect(ensure).toHaveBeenCalledTimes(2);
      }
      expect(cancel).toHaveBeenCalledOnce();
      expect(cancel.mock.calls[0]![0]).toHaveLength(2);
      expect(await test.store.getWaitIntents!()).toEqual([]);
    } finally { await test.close(); }
  });
});

describe('Phase 2 auto-start passthrough, controller error surfacing, and offline reconcile', () => {
  it('preserves gpuDeviceIds, gpuExcludeIds, requiredGpuCount, cudaVisibleDevicesMode, and maxRetries through AutoStartFields', () => {
    const reg = makeRegistry();
    const task = reg.tasks[0]!;
    const context = {
      entryPaths: task.entryPaths,
      allowedDirectories: task.allowedDirectories,
      logSources: [{ sourceId: 'log', path: '/data/exp/train.log' }],
      hasStatusSource: false,
    };
    const draft = createAutoStartDraft(task.autoStart, context);
    expect(draft.gpuText).toBe('0, 2');
    expect(draft.gpuExcludeText).toBe('1');
    expect(draft.requiredGpuCount).toBe('2');
    expect(draft.maxRetries).toBe('4');

    const { payload, error } = buildAutoStartPayload(draft, context);
    expect(error).toBeNull();
    expect(payload).toMatchObject({
      gpuDeviceIds: ['GPU 0', 'GPU 2'],
      gpuExcludeIds: ['GPU 1'],
      requiredGpuCount: 2,
      cudaVisibleDevicesMode: 'index',
      retryOnExit: true,
      maxRetries: 4,
      retryBackoffSeconds: 15,
    });
  });

  it('controller surfaces server failed/blocked errorCode without masking via SERVER_WAIT_RESPONSE_MISMATCH', async () => {
    const reg = makeRegistry();
    const host = reg.hosts[0]!;
    const task = reg.tasks[0]!;
    const hash = launchConfigHash(host, task);
    const failedRemote: ServerWaitResult = {
      state: 'failed',
      armId: task.autoStart!.armId,
      configHash: hash,
      idleElapsedSeconds: 0,
      requiredIdleSeconds: 0, // intentionally differs from configured 60 on error frames!
      lastCheckedAt: '2026-11-26T00:00:00.000Z',
      startedAt: null,
      pid: null,
      errorCode: 'MAX_RETRIES_EXCEEDED',
      errorParams: { retryCount: 4, maxRetries: 4 },
      message: 'Maximum retry count reached',
      sessionName: 'tm-wait-abc',
      selectedDeviceId: null,
      retryCount: 4,
      maxRetries: 4,
    };

    const transport: Partial<Transport> = {
      getServerWait: vi.fn().mockResolvedValue(failedRemote),
      ensureServerWait: vi.fn().mockResolvedValue(failedRemote),
    };
    const controller = new AutoStartController({
      clock: () => Date.parse('2026-11-26T00:00:00.000Z'),
      registryProvider: async () => reg,
    });
    controller.synchronize(reg);
    const hostObs: HostObservation = {
      hostId: host.hostId, freshness: 'fresh', observedAt: '2026-11-26T00:00:00.000Z',
      phase: null, connection: 'connected', scanComplete: true, hostBootId: 'b1', errorCode: null,
    };
    await controller.evaluate(host, task, hostObs, transport as Transport, new AbortController().signal);
    const status = controller.getStatus(task.taskId);
    expect(status?.phase).toBe('failed');
    expect(status?.errorCode).toBe('MAX_RETRIES_EXCEEDED');
    expect(status?.errorCode).not.toBe('SERVER_WAIT_RESPONSE_MISMATCH');
    expect(status?.retryCount).toBe(4);
  });

  it('reconcile throws HOST_UNREACHABLE_RECONCILE offline, supports forceLocal pending cancel, and flushes on reconnect', async () => {
    const current = makeRegistry();
    const next = structuredClone(current);
    next.tasks[0]!.autoStart!.enabled = false;

    const offlineTransport = {
      cancelServerWait: vi.fn().mockRejectedValue(new Error('SSH_TIMEOUT')),
    } as unknown as Transport;

    // 1. Default save without forceLocal throws structured HOST_UNREACHABLE_RECONCILE
    let caught: any = null;
    try {
      await cancelChangedServerWaits(current, next, () => offlineTransport, new AbortController().signal, {
        persistIntents: async () => {}, deleteIntent: async () => {},
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeTruthy();
    expect(caught).toMatchObject({ code: 'HOST_UNREACHABLE_RECONCILE', errorCode: 'HOST_UNREACHABLE_RECONCILE', errorParams: { taskCount: 1 } });
    expect(caught.affectedTasks).toHaveLength(1);

    // 2. forceLocal=true succeeds and queues PendingRemoteCancel
    const pending: PendingRemoteCancel[] = [];
    await cancelChangedServerWaits(current, next, () => offlineTransport, new AbortController().signal, {
      forceLocal: true,
      persistIntents: async () => {}, deleteIntent: async () => {},
      onPendingCancel: (item) => { pending.push(item); },
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.taskId).toBe('t-multi');

    // 3. Once host reconnects, flushPendingRemoteCancels cancels remotely and drains queue!
    const expectedHash = pending[0]!.configHash;
    const onlineTransport = {
      cancelServerWait: vi.fn().mockResolvedValue({
        state: 'cancelled',
        armId: pending[0]!.armId,
        configHash: expectedHash,
        idleElapsedSeconds: 0,
        requiredIdleSeconds: 60,
        lastCheckedAt: '2026-11-26T00:01:00.000Z',
        startedAt: null,
        pid: null,
        errorCode: null,
        message: null,
        sessionName: null,
        selectedDeviceId: null,
      }),
    } as unknown as Transport;
    const flushed = await flushPendingRemoteCancels('h-ssh', onlineTransport, pending, new AbortController().signal);
    expect(flushed.flushed).toHaveLength(1);
    expect(flushed.remaining).toHaveLength(0);
    expect(onlineTransport.cancelServerWait).toHaveBeenCalledTimes(1);
  });
});

it('refuses an offline state-directory migration and still flushes legacy committed cancellations on reconnect', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-reconcile-'));
  const clock = () => Date.parse('2026-11-26T00:00:00Z');
  const original = makeRegistry();
  let registry = original;
  const make = async (transport: Transport) => {
    const store = await openStore({ directory, now: clock });
    const api = createProductionApi({
      store, clock, registryProvider: async () => registry,
      registrySaver: async (next) => (registry = { ...next, revision: registry.revision + 1 }),
      transportProvider: () => transport,
    });
    api.setCollectionPaused(true);
    await api.start();
    return { api, store };
  };
  try {
    const pausedProbe = vi.fn();
    const offline = await make({
      cancelServerWait: vi.fn().mockRejectedValue(new Error('SSH_TIMEOUT')),
      probeHost: pausedProbe,
    } as unknown as Transport);
    try {
      const next = structuredClone(registry);
      next.hosts[0]!.stateDir = '/home/user/new-state';
      await expect(offline.api.saveRegistry(next, { forceLocal: true })).rejects.toMatchObject({
        code: 'GUARD_TRANSFER_ABORTED', errorParams: { committed: false },
      });
      expect(pausedProbe).not.toHaveBeenCalled();
      expect(await offline.api.getRegistry()).toEqual(original);
      expect(await offline.store.getPendingRemoteCancels!('h-ssh')).toEqual([]);
      const [intent] = await offline.store.getWaitIntents!('h-ssh');
      expect(intent).toMatchObject({ kind: 'restore', item: { requireIdle: true, preserveAttempt: true } });

      // Earlier releases allowed a state-directory-only edit to be saved
      // offline. Preserve reconnect support for their committed queue entries.
      await offline.store.deleteWaitIntent!(intent!);
      registry = { ...next, revision: original.revision + 1 };
      await offline.store.enqueueRemoteCancel!({
        hostId: original.hosts[0]!.hostId, taskId: original.tasks[0]!.taskId, task: original.tasks[0]!,
        armId: original.tasks[0]!.autoStart!.armId, configHash: launchConfigHash(original.hosts[0]!, original.tasks[0]!),
        stateDir: original.hosts[0]!.stateDir, hostAllowedRoots: original.hosts[0]!.allowedRoots,
        queuedAt: new Date(clock()).toISOString(), targetRevision: registry.revision,
      });
      expect(await offline.store.getPendingRemoteCancels!('h-ssh')).toMatchObject([
        { stateDir: '/var/lib/tm-state', configHash: launchConfigHash(original.hosts[0]!, original.tasks[0]!) },
      ]);
    } finally {
      await offline.api.stop();
    }
    const cancelled = {
      armId: original.tasks[0]!.autoStart!.armId,
      configHash: launchConfigHash(original.hosts[0]!, original.tasks[0]!),
      state: 'cancelled',
    };
    const cancel = vi.fn().mockResolvedValueOnce({ ...cancelled, unconfirmed: true }).mockResolvedValue(cancelled);
    const remote = {
      state: 'missing', armId: original.tasks[0]!.autoStart!.armId,
      configHash: launchConfigHash(registry.hosts[0]!, registry.tasks[0]!),
      idleElapsedSeconds: 0, requiredIdleSeconds: 60, lastCheckedAt: null, startedAt: null, pid: null,
      errorCode: null, message: null, sessionName: null, selectedDeviceId: null,
    };
    const getServerWait = vi.fn().mockResolvedValue(remote);
    const ensureServerWait = vi.fn().mockResolvedValue({ ...remote, state: 'waiting' });
    const online = await make({
      cancelServerWait: cancel, getServerWait, ensureServerWait,
      probeHost: async () => ({ hostId: 'h-ssh', connection: 'connected', scanComplete: true,
        observedAt: new Date(clock()).toISOString(), freshness: 'fresh', hostBootId: 'boot',
        errorCode: null, phase: null }),
      probeTask: async () => ({ taskId: original.tasks[0]!.taskId, hostId: 'h-ssh', scanComplete: true,
        observedAt: new Date(clock()).toISOString(), freshness: 'fresh',
        processScanError: null, errorCode: null, sources: [], processes: [] }),
    } as unknown as Transport);
    try {
      await online.api.requestRefresh({});
      expect(cancel).toHaveBeenCalledOnce();
      expect(ensureServerWait).not.toHaveBeenCalled();
      expect(await online.store.getPendingRemoteCancels!('h-ssh')).toHaveLength(1);
      await online.api.requestRefresh({});
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(ensureServerWait).toHaveBeenCalledOnce();
      expect(cancel.mock.calls[0]![3]).toMatchObject({ stateDir: '/var/lib/tm-state' });
      expect(await online.store.getPendingRemoteCancels!('h-ssh')).toEqual([]);
    } finally {
      await online.api.stop();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('restarts only after a successful termination and a fresh process scan confirms exit', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-restart-'));
  const clock = () => Date.parse('2026-11-26T00:00:00Z');
  const registry = makeRegistry();
  const host = registry.hosts[0]!;
  host.allowJobControl = true;
  const task = registry.tasks[0]!;
  const at = new Date(clock()).toISOString();
  const key = { hostBootId: 'boot', pid: 42, startTicks: '101' };
  const old = { key, cwd: '/data/exp', scriptEntry: '/data/exp/train.py', role: 'unknown',
    roleEvidence: 'exact_script_entry', evidenceComplete: true };
  const observation = {
    taskId: task.taskId, hostId: host.hostId, observedAt: at, freshness: 'fresh', scanComplete: true,
    processScanError: null, errorCode: null, sources: [], processes: [old],
  };
  const probeTask = vi.fn().mockResolvedValueOnce(observation).mockResolvedValueOnce(observation)
    .mockResolvedValue({ ...observation, processes: [] });
  const signalTask = vi.fn().mockResolvedValueOnce({
    ok: false, errorCode: 'SIGNAL_FAILED', taskId: task.taskId, action: 'restart', pidsSignaled: [],
  }).mockResolvedValue({ ok: true, errorCode: null, taskId: task.taskId, action: 'restart', pidsSignaled: [42] });
  const launchTask = vi.fn().mockResolvedValue({ status: 'started', pid: 84, errorCode: null });
  const store = await openStore({ directory, now: clock });
  const api = createProductionApi({
    store, clock, registryProvider: async () => registry,
    transportProvider: () => ({
      probeHost: async () => ({ hostId: host.hostId, connection: 'connected', scanComplete: true,
        observedAt: at, freshness: 'fresh', hostBootId: 'boot', errorCode: null, phase: null }),
      probeTask, signalTask, launchTask,
    } as unknown as Transport),
  });
  try {
    api.setCollectionPaused(true);
    await api.start();
    await api.requestRefresh({});
    const request = { taskId: task.taskId, action: 'restart' as const, confirmToken: 'restart-confirmed' };
    expect(await api.controlTask!(request)).toMatchObject({ ok: false, errorCode: 'SIGNAL_FAILED' });
    expect(launchTask).not.toHaveBeenCalled();
    expect(probeTask).toHaveBeenCalledTimes(1);
    expect(await api.controlTask!(request)).toMatchObject({ ok: true, pid: 84 });
    expect(probeTask).toHaveBeenCalledTimes(3);
    expect(signalTask.mock.calls[1]?.[2]).toEqual([key]);
    const [, armId, hash, , options] = launchTask.mock.calls[0]!;
    expect(armId).not.toBe(task.autoStart!.armId);
    expect(armId).toMatch(/^[a-f0-9-]{36}$/);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(options).toEqual({ restart: true });
  } finally {
    await api.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
