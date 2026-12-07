import { describe, expect, it, vi } from 'vitest';
import { AutoStartController, launchConfigHash } from '../../src/launch/controller';
import { validateRegistry } from '../../src/shared/validate';
import type { Registry } from '../../src/shared/contracts';
import type { HostObservation, ServerWaitResult, Transport } from '../../src/transport/types';

export function autoRegistry(): Registry {
  return { version: 2, revision: 1, hosts: [{ hostId: 'h', label: 'Lab', enabled: true, allowedRoots: ['/allowed'], target: { kind: 'ssh', alias: 'gpu-node' } }],
    tasks: [{ taskId: 't', hostId: 'h', label: 'train', enabled: true, algorithm: '', allowedDirectories: ['/allowed/run'], entryPaths: ['train.py'], checkpointDirectories: [],
      sources: [{ sourceId: 'log', kind: 'log', path: '/allowed/run/output.log' }], autoStart: { execution: 'server_tmux', enabled: true,
        armId: '12345678-1234-4234-8234-123456789abc', gpuDeviceIds: [], idleSeconds: 60, maxUtilizationPercent: 5, maxMemoryMiB: 1024,
        launch: { pythonPath: '/usr/bin/python3', entryPath: 'train.py', cwd: '/allowed/run', arguments: '--name "test run"', logSourceId: 'log' } } }] };
}
function fixture({ useMonotonicClock = false } = {}) {
  const registry = autoRegistry();
  const hash = () => launchConfigHash(registry.hosts[0]!, registry.tasks[0]!);
  let remote: ServerWaitResult = { state: 'missing', armId: registry.tasks[0]!.autoStart!.armId, configHash: hash(), idleElapsedSeconds: 0, requiredIdleSeconds: 60,
    lastCheckedAt: null, startedAt: null, pid: null, errorCode: null, message: null, sessionName: null, selectedDeviceId: null };
  const get = vi.fn(async () => structuredClone(remote));
  const ensure = vi.fn(async () => { remote = { ...remote, state: 'waiting', sessionName: 'tm-wait-' + 'a'.repeat(40) }; return structuredClone(remote); });
  const launch = vi.fn();
  const transport = { getServerWait: get, ensureServerWait: ensure, launchTask: launch } as unknown as Transport;
  let wallTime = Date.parse('2026-11-11T00:00:00Z');
  let monotonicTime = 0;
  const options = {
    clock: () => wallTime,
    ...(useMonotonicClock ? { monotonicClock: () => monotonicTime } : {}),
    registryProvider: async () => registry,
  };
  let controller = new AutoStartController(options);
  const host: HostObservation = { hostId: 'h', connection: 'connected', freshness: 'fresh', observedAt: '2026-11-11T00:00:00Z', scanComplete: true,
    hostBootId: 'boot', phase: null, errorCode: null };
  async function tick(signal = new AbortController().signal, options?: { force?: boolean }) {
    controller.synchronize(registry);
    await controller.evaluate(registry.hosts[0]!, registry.tasks[0]!, host, transport, signal, options);
  }
  return { registry, get, ensure, launch, host, tick, status: () => controller.getStatus('t'), restart: () => { controller = new AutoStartController(options); },
    advanceClock: (ms: number) => { wallTime += ms; },
    advanceMonotonicClock: (ms: number) => { monotonicTime += ms; },
    remote: (patch: Partial<ServerWaitResult>) => { remote = { ...remote, ...patch }; } };
}

describe('server-owned GPU wait controller', () => {
  it('recreates a lost session on the next due poll for an enabled persistent waiter', async () => {
    const f = fixture();
    f.registry.tasks[0]!.autoStart!.retryOnExit = true;
    f.remote({ state: 'started', configHash: launchConfigHash(f.registry.hosts[0]!, f.registry.tasks[0]!) });
    await f.tick();
    f.remote({ state: 'failed', errorCode: 'SERVER_WAITER_LOST' });
    f.advanceClock(29_999);
    await f.tick();
    expect(f.ensure).not.toHaveBeenCalled();
    f.advanceClock(1);
    await f.tick();
    expect(f.ensure).toHaveBeenCalledTimes(1);
    expect(f.status()?.phase).toBe('waiting');
  });
  it('keeps the running attempt when remote waiter supervision is unconfirmed', async () => {
    const f = fixture();
    f.registry.tasks[0]!.autoStart!.retryOnExit = true;
    const configHash = launchConfigHash(f.registry.hosts[0]!, f.registry.tasks[0]!);
    const startedAt = '2026-11-11T00:00:30Z';
    f.remote({ state: 'started', startedAt, pid: 42, selectedDeviceId: 'GPU 7', configHash });
    await f.tick();
    f.remote({ state: 'failed', startedAt: null, pid: null, selectedDeviceId: null, unconfirmed: true,
      errorCode: 'SERVER_WAIT_UNCONFIRMED' });
    await f.tick(undefined, { force: true });
    expect(f.status()).toMatchObject({ phase: 'started', pid: 42, selectedDeviceId: 'GPU 7', startedAt, remoteConfirmed: false });
    expect(f.ensure).not.toHaveBeenCalled();

    f.remote({ state: 'started', startedAt, pid: 42, selectedDeviceId: 'GPU 7',
      errorCode: 'SERVER_WAITER_REPAIR_PENDING', errorParams: { attempt: 2, maxAttempts: 3 } });
    await f.tick();
    expect(f.ensure).not.toHaveBeenCalled();
    f.remote({ unconfirmed: undefined });
    f.ensure.mockImplementationOnce(async () => ({ ...(await f.get()), errorCode: 'SERVER_WAITER_START_FAILED' }));
    await f.tick();
    expect(f.ensure).toHaveBeenCalledOnce();
    expect(f.status()).toMatchObject({ phase: 'started', pid: 42, startedAt, errorCode: 'SERVER_WAITER_START_FAILED' });
  });
  it('clears an earlier exit code and backend when a later result omits them', async () => {
    const f = fixture();
    f.remote({ state: 'started', pid: 42, startedAt: '2026-11-11T00:00:30Z', exitCode: 9, backend: 'setsid' });
    await f.tick();
    expect(f.status()?.exitCode).toBe(9);
    f.remote({ state: 'waiting', pid: null, startedAt: null, exitCode: undefined, backend: undefined });
    await f.tick(undefined, { force: true });
    expect(f.status()?.exitCode).toBeUndefined();
    expect(f.status()?.backend).toBeUndefined();
  });
  it('allows persistent retry without requiring a private completion status_json source', () => {
    const registry = autoRegistry(); const task = registry.tasks[0]!;
    task.autoStart!.retryOnExit = true;
    expect(validateRegistry(registry).tasks[0]!.autoStart!.retryOnExit).toBe(true);
    task.sources.push({ sourceId: 'status', kind: 'status_json', path: '/allowed/run/status.json' });
    expect(validateRegistry(registry).tasks[0]!.autoStart!.retryOnExit).toBe(true);
  });
  it('submits one persistent job and never launches from the desktop', async () => {
    const f = fixture(); await f.tick(); await f.tick(); expect(f.ensure).toHaveBeenCalledTimes(1); expect(f.launch).not.toHaveBeenCalled();
    expect(f.status()).toMatchObject({ remoteConfirmed: true, execution: 'server_tmux', phase: 'waiting' });
  });
  it('polls waiting jobs every 30 seconds using the monotonic clock when supplied', async () => {
    const f = fixture({ useMonotonicClock: true });
    await f.tick();
    expect(f.status()).toMatchObject({ phase: 'waiting', remoteConfirmed: true });
    f.advanceClock(60_000);
    for (let round = 0; round < 4; round++) {
      f.advanceMonotonicClock(5_000);
      await f.tick();
    }
    expect(f.get).toHaveBeenCalledTimes(1);
    f.advanceMonotonicClock(10_000);
    await f.tick();
    expect(f.get).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['starting', 'starting', false, undefined, 5_000],
    ['countdown', 'countdown', false, undefined, 15_000],
    ['started with retry on exit', 'started', true, 1, 30_000],
    ['started without retry on exit', 'started', false, undefined, 60_000],
    ['successful exit with retry on exit', 'started', true, 0, 60_000],
    ['failed', 'failed', false, undefined, 60_000],
    ['cancelled', 'cancelled', true, undefined, 60_000],
  ] as const)('polls %s at the configured interval', async (_label, state, retryOnExit, exitCode, intervalMs) => {
    const f = fixture();
    const task = f.registry.tasks[0]!;
    task.autoStart!.retryOnExit = retryOnExit;
    f.remote({ state, exitCode, configHash: launchConfigHash(f.registry.hosts[0]!, task) });
    await f.tick();
    f.advanceClock(intervalMs - 1);
    await f.tick();
    expect(f.get).toHaveBeenCalledTimes(1);
    f.advanceClock(1);
    await f.tick();
    expect(f.get).toHaveBeenCalledTimes(2);
  });

  it('forces an immediate query and starts the next interval when the response is projected', async () => {
    const f = fixture();
    await f.tick();
    const readRemote = f.get.getMockImplementation()!;
    f.get.mockImplementationOnce(async () => {
      f.advanceClock(4_000);
      return readRemote();
    });
    f.remote({ state: 'countdown', idleElapsedSeconds: 10 });
    await f.tick(undefined, { force: true });
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.status()).toMatchObject({ phase: 'countdown', idleElapsedSeconds: 10 });

    f.advanceClock(14_999);
    await f.tick();
    expect(f.get).toHaveBeenCalledTimes(2);
    f.advanceClock(1);
    await f.tick();
    expect(f.get).toHaveBeenCalledTimes(3);
  });

  it('polls a changed configuration immediately at the same time', async () => {
    const f = fixture();
    await f.tick();
    const task = f.registry.tasks[0]!;
    task.autoStart!.idleSeconds = 90;
    f.remote({ requiredIdleSeconds: 90, configHash: launchConfigHash(f.registry.hosts[0]!, task) });
    await f.tick();
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.status()).toMatchObject({ requiredIdleSeconds: 90, remoteConfirmed: true });
  });

  it('retries immediately after a failed query leaves a confirmed job unconfirmed', async () => {
    const f = fixture();
    await f.tick();
    f.get.mockRejectedValueOnce(new Error('timeout'));
    await f.tick(undefined, { force: true });
    expect(f.status()?.remoteConfirmed).toBe(false);
    await f.tick();
    expect(f.get).toHaveBeenCalledTimes(3);
    expect(f.status()?.remoteConfirmed).toBe(true);
  });

  it('keeps a poll due when its response is discarded after an abort', async () => {
    const f = fixture();
    await f.tick();
    f.advanceClock(30_000);
    const abort = new AbortController();
    const readRemote = f.get.getMockImplementation()!;
    f.get.mockImplementationOnce(async () => {
      abort.abort();
      return readRemote();
    });
    f.remote({ state: 'starting' });
    await f.tick(abort.signal);
    expect(f.status()?.phase).toBe('waiting');
    await f.tick();
    expect(f.get).toHaveBeenCalledTimes(3);
    expect(f.status()?.phase).toBe('starting');
  });

  it('reads continued server countdown after the desktop restarts', async () => {
    const f = fixture(); await f.tick(); f.remote({ state: 'countdown', idleElapsedSeconds: 45, selectedDeviceId: 'GPU 6' }); f.restart(); await f.tick();
    expect(f.status()).toMatchObject({ phase: 'countdown', idleElapsedSeconds: 45, selectedDeviceId: 'GPU 6' }); expect(f.ensure).toHaveBeenCalledTimes(1);
  });
  it('publishes a launch completed while the desktop was closed', async () => {
    const f = fixture(); f.remote({ state: 'started', startedAt: '2026-11-11T00:00:30Z', pid: 42, selectedDeviceId: 'GPU 7' }); await f.tick();
    expect(f.status()).toMatchObject({ phase: 'started', pid: 42, selectedDeviceId: 'GPU 7' }); expect(f.ensure).not.toHaveBeenCalled();
  });
  it('does not need local GPU metrics to submit server monitoring', async () => {
    const f = fixture(); f.host.gpu = { state: 'unavailable', observedAt: null, errorCode: 'LOCAL_SAMPLE_MISSING', metrics: [] }; await f.tick(); expect(f.ensure).toHaveBeenCalledTimes(1);
  });
  it('keeps the remote interval unconfirmed during disconnect and recovers from the server', async () => {
    const f = fixture(); f.remote({ state: 'countdown', idleElapsedSeconds: 30 }); await f.tick(); f.host.connection = 'disconnected'; await f.tick();
    expect(f.status()).toMatchObject({ remoteConfirmed: false, idleElapsedSeconds: 30, errorCode: 'SERVER_WAIT_UNCONFIRMED' });
    f.remote({ idleElapsedSeconds: 55 }); f.host.connection = 'connected'; await f.tick(); expect(f.status()).toMatchObject({ remoteConfirmed: true, idleElapsedSeconds: 55 });
  });
  it.each(['cancelled', 'failed', 'started'] as const)('does not resubmit a %s job', async state => {
    const f = fixture(); f.remote({ state }); await f.tick(); await f.tick(undefined, { force: true }); expect(f.ensure).not.toHaveBeenCalled();
  });
  it('does not silently turn an old desktop rule into a server deployment', async () => {
    const f = fixture(); delete f.registry.tasks[0]!.autoStart!.execution; await f.tick(); expect(f.get).not.toHaveBeenCalled(); expect(f.ensure).not.toHaveBeenCalled();
    expect(f.status()?.errorCode).toBe('SERVER_WAIT_CONFIRMATION_REQUIRED');
  });
  it('rejects WSL server hosting without starting a WSL command', async () => {
    const f = fixture(); f.registry.hosts[0]!.target = { kind: 'wsl', distribution: 'Ubuntu-26.04' }; await f.tick(); expect(f.get).not.toHaveBeenCalled(); expect(f.ensure).not.toHaveBeenCalled();
    expect(f.status()?.errorCode).toBe('SERVER_WAIT_SSH_ONLY');
  });
  it('requires latest enabled registration before submitting', async () => {
    const f = fixture(); const response = await f.get(); f.get.mockImplementationOnce(async () => { f.registry.tasks[0]!.autoStart!.enabled = false; return response; });
    await f.tick(); expect(f.ensure).not.toHaveBeenCalled(); expect(f.status()?.errorCode).toBe('REGISTRY_CHANGED');
  });
  it('recovers an uncertain submission from a later server query', async () => {
    const f = fixture(); f.ensure.mockImplementationOnce(async () => { f.remote({ state: 'countdown', idleElapsedSeconds: 5 }); throw new Error('timeout'); });
    await f.tick(); expect(f.status()?.remoteConfirmed).toBe(false); await f.tick(); expect(f.status()).toMatchObject({ remoteConfirmed: true, phase: 'countdown' }); expect(f.ensure).toHaveBeenCalledTimes(1);
  });
  it('does not submit after a pre-cancelled request', async () => { const f = fixture(); const abort = new AbortController(); abort.abort(); await f.tick(abort.signal); expect(f.get).not.toHaveBeenCalled(); });
  it('keeps disabled rules inactive', async () => { const f = fixture(); f.registry.tasks[0]!.autoStart!.enabled = false; await f.tick(); expect(f.get).not.toHaveBeenCalled(); });
  it('fails closed on mismatched remote identity', async () => { const f = fixture(); f.remote({ armId: 'incorrect' }); await f.tick(); expect(f.status()?.remoteConfirmed).toBe(false); expect(f.ensure).not.toHaveBeenCalled(); });
  it('validates server-only configuration with no manual GPU selection', () => {
    expect(validateRegistry(autoRegistry()).tasks[0]!.autoStart!.gpuDeviceIds).toEqual([]);
    const r = autoRegistry(); r.hosts[0]!.target = { kind: 'wsl', distribution: 'Ubuntu-26.04' }; expect(() => validateRegistry(r)).toThrow('AUTO_START_SSH_ONLY');
  });
});
