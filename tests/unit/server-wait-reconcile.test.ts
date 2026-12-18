import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchConfigHash } from '../../src/launch/controller';
import { cancelChangedServerWaits as cancelWithIntents, reconcileServerWaitsForRegistryChange, waitIntentKey,
  type CancelChangedServerWaitsOptions, type WaitReconcileIntent } from '../../src/launch/reconcile';
import { autoRegistry } from './auto-start.test';
import type { Registry, TaskRegistration } from '../../src/shared/contracts';
import type { ServerWaitCancelItem, ServerWaitResult, Transport } from '../../src/transport/types';

const controllerSignal = new AbortController().signal;

function intentStore() {
  const intents = new Map<string, WaitReconcileIntent>();
  return {
    intents,
    persistIntents: async (rows: WaitReconcileIntent[]) => { for (const row of rows) intents.set(waitIntentKey(row), row); },
    deleteIntent: async (row: WaitReconcileIntent) => { intents.delete(waitIntentKey(row)); },
  };
}

function cancelChangedServerWaits(current: Registry, next: Registry, provider: Parameters<typeof cancelWithIntents>[2],
  signal: AbortSignal, options?: CancelChangedServerWaitsOptions) {
  return cancelWithIntents(current, next, provider, signal, { ...intentStore(), ...options });
}

function serverRegistry(): Registry {
  const registry = autoRegistry();
  registry.tasks[0]!.autoStart!.execution = 'server_tmux';
  registry.tasks[0]!.autoStart!.gpuDeviceIds = [];
  return registry;
}

function wslRegistry(): Registry {
  const registry = autoRegistry();
  registry.hosts[0]!.target = { kind: 'wsl', distribution: 'Ubuntu-26.04' };
  return registry;
}

function cancelled(taskId: string, armId: string, hash: string): ServerWaitResult {
  return { state: 'cancelled', armId, configHash: hash, idleElapsedSeconds: 0, requiredIdleSeconds: 10,
    lastCheckedAt: null, startedAt: null, pid: null, errorCode: null, message: null,
    sessionName: `monitor-${taskId}`, selectedDeviceId: null };
}

function mockTransport() {
  return { cancelServerWait: vi.fn() } as unknown as Transport & { cancelServerWait: ReturnType<typeof vi.fn> };
}

async function reconcile(current: Registry, next: Registry) {
  const transports = new Map([[current.hosts[0]!, mockTransport()]]);
  const oldTask = current.tasks[0]!;
  const oldHash = launchConfigHash(current.hosts[0]!, oldTask);
  transports.get(current.hosts[0]!)!.cancelServerWait!.mockResolvedValue(cancelled(oldTask.taskId, oldTask.autoStart!.armId, oldHash));
  const provider = vi.fn(async (host: typeof current.hosts[number]) => transports.get(host)!);
  await cancelChangedServerWaits(current, next, provider, controllerSignal);
  return { provider, transport: transports.get(current.hosts[0]!)! };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('changed server wait reconciliation', () => {
  it('batches each host in parallel and reports or queues every unconfirmed task', async () => {
    const current = serverRegistry();
    const baseTask = current.tasks[0]!;
    const baseHost = current.hosts[0]!;
    current.hosts = Array.from({ length: 3 }, (_, index) => ({
      ...baseHost, hostId: `host-${index}`, target: { kind: 'ssh' as const, alias: `remote-${index}` },
    }));
    current.tasks = current.hosts.flatMap((host, hostIndex) =>
      Array.from({ length: [4, 2, 1][hostIndex]! }, (_, index) => ({
        ...baseTask, hostId: host.hostId, taskId: `worker-${hostIndex}-${index}`,
      })));
    const next = { ...current, tasks: [] };
    const calls: string[] = [];
    let unblock: () => void;
    const concurrentHosts = new Promise<void>(resolve => { unblock = resolve; });
    const provider = async (host: Registry['hosts'][number]): Promise<Transport> => ({
      cancelServerWaits: async (items: ServerWaitCancelItem[]) => {
        calls.push(host.hostId);
        if (calls.length >= 3) unblock();
        await concurrentHosts;
        if (host.hostId !== 'host-0') throw new Error('HOST_OFFLINE');
        expect(items.map(item => item.task.taskId)).toEqual(['worker-0-0', 'worker-0-1', 'worker-0-2', 'worker-0-3']);
        return new Map(items.map(({ task, configHash }) => [task.taskId, cancelled(task.taskId, task.autoStart!.armId, configHash)]));
      },
    } as unknown as Transport);
    const affectedIds = ['worker-1-0', 'worker-1-1', 'worker-2-0'];
    await expect(cancelChangedServerWaits(current, next, provider, controllerSignal)).rejects.toMatchObject({
      code: 'HOST_UNREACHABLE_RECONCILE',
      errorParams: { taskCount: 3 },
      affectedTasks: affectedIds.map(taskId => expect.objectContaining({ taskId })),
    });
    expect(calls).toEqual(['host-0', 'host-1', 'host-2']);
    const queued = vi.fn();
    const result = await cancelChangedServerWaits(current, next, provider, controllerSignal, { forceLocal: true, onPendingCancel: queued });
    expect(result.pendingCancels.map(item => item.taskId)).toEqual(affectedIds);
    expect(queued.mock.calls.map(([item]) => item.taskId)).toEqual(affectedIds);
  });

  it('uses two fallback workers per host and preserves individual confirmations', async () => {
    const current = serverRegistry();
    current.tasks = Array.from({ length: 5 }, (_, index) => ({ ...current.tasks[0]!, taskId: `worker-${index}` }));
    const next = { ...current, tasks: [] };
    let active = 0;
    let peak = 0;
    const transport = {
      cancelServerWait: async (task: TaskRegistration, hash: string) => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (task.taskId === 'worker-1') throw new Error('CANCEL_FAILED');
        return cancelled(task.taskId, task.autoStart!.armId, hash);
      },
    } as unknown as Transport;
    const result = await cancelChangedServerWaits(current, next, () => transport, controllerSignal, { forceLocal: true });
    expect(peak).toBe(2);
    expect(result.pendingCancels.map(item => item.taskId)).toEqual(['worker-1']);
  });

  it('cancels once when a server wait task is disabled', async () => {
    const current = serverRegistry();
    const next = structuredClone(current);
    next.tasks[0]!.autoStart!.enabled = false;
    const { provider, transport } = await reconcile(current, next);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith(current.hosts[0]!, current);
    expect(transport.cancelServerWait).toHaveBeenCalledTimes(1);
    expect(transport.cancelServerWait).toHaveBeenCalledWith(current.tasks[0]!, expect.any(String), controllerSignal,
      expect.objectContaining({ cancelToken: expect.any(String), targetRevision: current.revision + 1 }));
  });

  it.each(['delete', 'disable', 'host-disable', 'scope-change'] as const)('cancels a %s change', async (kind) => {
    const current = serverRegistry();
    const next = structuredClone(current);
    if (kind === 'delete') next.tasks.splice(0, 1);
    if (kind === 'disable') next.tasks[0]!.enabled = false;
    if (kind === 'host-disable') next.hosts[0]!.enabled = false;
    if (kind === 'scope-change') next.tasks[0]!.allowedDirectories = ['/changed'];
    const { transport } = await reconcile(current, next);
    expect(transport.cancelServerWait).toHaveBeenCalledTimes(1);
    expect(transport.cancelServerWait.mock.calls[0]![0]).toEqual(current.tasks[0]!);
    expect(transport.cancelServerWait.mock.calls[0]![1]).toBeTypeOf('string');
    expect(transport.cancelServerWait.mock.calls[0]![2]).toBe(controllerSignal);
  });

  it('does not cancel an unchanged server wait task', async () => {
    const current = serverRegistry();
    const next = structuredClone(current);
    next.revision += 1;
    next.tasks[0]!.label = 'renamed';
    const { transport } = await reconcile(current, next);
    expect(transport.cancelServerWait).not.toHaveBeenCalled();
  });

  it.each(['task', 'host'] as const)('saves a grouping edit for an already-disabled %s while the host is offline', async (disabled) => {
    const current = serverRegistry();
    if (disabled === 'task') current.tasks[0]!.enabled = false;
    else current.hosts[0]!.enabled = false;
    const next = structuredClone(current);
    next.tasks[0]!.group = 'Paper';
    const provider = vi.fn().mockRejectedValue(new Error('HOST_OFFLINE'));
    await expect(cancelChangedServerWaits(current, next, provider, controllerSignal)).resolves.toMatchObject({ pendingCancels: [] });
    expect(provider).not.toHaveBeenCalled();
  });

  it('does not cancel a structuredClone label edit', async () => {
    const current = serverRegistry();
    const next = structuredClone(current);
    next.tasks[0]!.label = 'renamed';
    const { transport } = await reconcile(current, next);
    expect(transport.cancelServerWait).not.toHaveBeenCalled();
  });

  it('cancels a detached wait on a disabled old SSH host', async () => {
    const current = serverRegistry();
    current.hosts[0]!.enabled = false;
    const next = structuredClone(current);
    next.tasks.splice(0, 1);
    const { transport } = await reconcile(current, next);
    expect(transport.cancelServerWait).toHaveBeenCalledTimes(1);
  });

  it('does not cancel unrelated legacy or WSL configuration changes', async () => {
    const legacy = autoRegistry();
    delete legacy.tasks[0]!.autoStart!.execution;
    const nextLegacy = structuredClone(legacy);
    nextLegacy.tasks[0]!.allowedDirectories = ['/changed'];
    const wsl = wslRegistry();
    const nextWsl = structuredClone(wsl);
    nextWsl.tasks[0]!.allowedDirectories = ['/changed'];
    const { transport } = await reconcile(wsl, nextWsl);
    await reconcile(legacy, nextLegacy);
    expect(transport.cancelServerWait).not.toHaveBeenCalled();
  });

  it('accepts missing and started terminal confirmations', async () => {
    const current = serverRegistry();
    const next = structuredClone(current);
    next.tasks[0]!.autoStart!.enabled = false;
    const currentTransport = mockTransport();
    const provider = vi.fn(async () => currentTransport);
    const oldHash = launchConfigHash(current.hosts[0]!, current.tasks[0]!);
    const first = cancelled('t', current.tasks[0]!.autoStart!.armId, oldHash);
    const second = { ...first, state: 'started' as const, pid: 42 };
    const third = { ...first, state: 'missing' as const };
    const responses = [first, second, third];
    currentTransport.cancelServerWait.mockImplementation(async () => responses.shift()!);
    await cancelChangedServerWaits(current, next, provider, controllerSignal);
    await cancelChangedServerWaits(current, next, provider, controllerSignal);
    await cancelChangedServerWaits(current, next, provider, controllerSignal);
    expect(currentTransport.cancelServerWait).toHaveBeenCalledTimes(3);
    expect(responses).toHaveLength(0);
    expect(currentTransport.cancelServerWait.mock.calls.map(call => call[1])).toEqual([oldHash, oldHash, oldHash]);
  });

  it('rejects unavailable transports and nonterminal responses without cancellation', async () => {
    const current = serverRegistry();
    const next = structuredClone(current);
    next.tasks[0]!.autoStart!.enabled = false;
    const empty = {} as Transport;
    await expect(cancelChangedServerWaits(current, next, async () => empty, controllerSignal)).rejects.toThrow('无法确认服务器取消等待，原规则仍可能运行，请重新连接后再修改');
    const waiting = mockTransport();
    waiting.cancelServerWait.mockResolvedValue({ state: 'waiting' } as ServerWaitResult);
    await expect(cancelChangedServerWaits(current, next, async () => waiting, controllerSignal)).rejects.toThrow('无法确认服务器取消等待，原规则仍可能运行，请重新连接后再修改');
    const mismatched = mockTransport();
    mismatched.cancelServerWait.mockResolvedValue(cancelled('other', 'wrong', 'wrong'));
    await expect(cancelChangedServerWaits(current, next, async () => mismatched, controllerSignal)).rejects.toThrow('无法确认服务器取消等待，原规则仍可能运行，请重新连接后再修改');
    const rejected = mockTransport();
    rejected.cancelServerWait.mockRejectedValue(new Error('CONNECTION_LOST'));
    await expect(cancelChangedServerWaits(current, next, async () => rejected, controllerSignal)).rejects.toThrow('无法确认服务器取消等待，原规则仍可能运行，请重新连接后再修改');
  });

  it('returns the same Chinese uncertainty error after an abort', async () => {
    const current = serverRegistry();
    const next = structuredClone(current);
    next.tasks[0]!.autoStart!.enabled = false;
    const controller = new AbortController();
    controller.abort();
    await expect(cancelChangedServerWaits(current, next, async () => mockTransport(), controller.signal)).rejects.toThrow('无法确认服务器取消等待，原规则仍可能运行，请重新连接后再修改');
  });

  it.each([false, true])('reconciles a log-path scope migration under the original identity (running %s)', async running => {
    const current = serverRegistry();
    const previous = current.tasks[0]!;
    const next = structuredClone(current);
    const proposed = next.tasks[0]!;
    proposed.sources[0]!.path = '/allowed/new.log';
    const oldHash = launchConfigHash(current.hosts[0]!, previous);
    const storage = intentStore();
    const transport = {
      refreshServerWaitGuard: vi.fn(),
      resolveServerWaitGuard: vi.fn(),
      cancelServerWaits: vi.fn<NonNullable<Transport['cancelServerWaits']>>(async items => {
        expect(items).toMatchObject([{ task: previous, configHash: oldHash, requireIdle: true, cancelToken: expect.any(String) }]);
        expect([...storage.intents.values()]).toMatchObject([{ kind: 'restore', item: { cancelToken: items[0]!.cancelToken, configHash: oldHash } }]);
        const reply = cancelled(previous.taskId, previous.autoStart!.armId, oldHash);
        return new Map([[previous.taskId, running
          ? { ...reply, state: 'blocked', errorCode: 'GUARD_REFRESH_UNAVAILABLE' }
          : { ...reply, cancelToken: items[0]!.cancelToken }]]);
      }),
    } as unknown as Transport;
    const result = await reconcileServerWaitsForRegistryChange(current, next, () => transport, controllerSignal, storage);
    expect(transport.refreshServerWaitGuard).not.toHaveBeenCalled();
    expect(transport.cancelServerWaits).toHaveBeenCalledOnce();
    expect(result.pendingCancels).toEqual([]);
    const saved = result.registry.tasks[0]!;
    if (running) {
      expect(saved).toEqual(previous);
      expect(storage.intents.size).toBe(0);
    } else {
      expect(saved.sources).toEqual(proposed.sources);
      expect(saved.autoStart!.armId).not.toBe(previous.autoStart!.armId);
      expect(result.restores).toHaveLength(1);
    }
  });
});
