import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createTransport } from '../../src/transport/transport';
import { encodeFrame } from '../../src/transport/protocol';
import { reconcileServerWaitsForRegistryChange, resolveGuardTransfer, restoreServerWait, waitIntentKey, type WaitReconcileIntent } from '../../src/launch/reconcile';
import { launchConfigHash } from '../../src/launch/controller';
import type { Registry } from '../../src/shared/contracts';
import { validateRegistry } from '../../src/shared/validate';

class Child extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill() { this.emit('close', null); return true; }
}

async function setup(wsl = false, requireWorkerUploadOnFirstEnsure = false) {
  const registry: Registry = {
    version: 2,
    revision: 1,
    hosts: [{
      hostId: 'h',
      label: 'h',
      enabled: true,
      allowedRoots: ['/allowed'],
      target: wsl ? { kind: 'wsl', distribution: 'Ubuntu-24.04' } : { kind: 'ssh', alias: 'gpu-node' },
    }],
    tasks: [{
      taskId: 't',
      hostId: 'h',
      label: 't',
      enabled: true,
      algorithm: '',
      allowedDirectories: ['/allowed/run'],
      entryPaths: ['train.py'],
      checkpointDirectories: [],
      sources: [{ sourceId: 'log', kind: 'log', path: '/allowed/run/output.log' }],
      autoStart: {
        execution: 'server_tmux',
        enabled: true,
        armId: '12345678-1234-4234-8234-123456789abc',
        gpuDeviceIds: [],
        idleSeconds: 60,
        maxUtilizationPercent: 5,
        maxMemoryMiB: 1024,
        launch: {
          pythonPath: '/usr/bin/python3',
          entryPath: 'train.py',
          cwd: '/allowed/run',
          arguments: '--name "hello; not-a-shell"',
          logSourceId: 'log',
        },
      },
    }],
  };
  const requests: any[] = [];
  const calls: any[] = [];
  const stdinSizes: number[] = [];
  let invalid = false;
  let statusPatch: Record<string, unknown> = {};
  let exitCode = 0;
  let droppedReplies = 0;
  const operationReplies = new Map<string, { patch: Record<string, unknown>; code: number }>();
  let workerPresent = !requireWorkerUploadOnFirstEnsure;
  const probeSource = await readFile('src/probe/readonly_probe.py', 'utf8');
  const launcherSource = await readFile('src/launch/launcher.py', 'utf8');
  const serverAgentSource = await readFile('src/launch/server_agent.py', 'utf8');

  const spawn = (command: string, args: string[], options: any) => {
    const child = new Child();
    const chunks: Buffer[] = [];
    calls.push({ command, args, options });
    child.stdin.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    child.stdin.once('end', () => {
      const source = Buffer.concat(chunks).toString('utf8');
      stdinSizes.push(Buffer.byteLength(source, 'utf8'));
      const encoded = source.match(/REQUEST_B64 = "([^"\n]+)"/)![1]!;
      const request = JSON.parse(Buffer.from(encoded, 'base64').toString());
      requests.push(request);
      expect(source).not.toContain('--name "hello; not-a-shell"');
      if (droppedReplies > 0) {
        droppedReplies -= 1;
        child.stdout.end();
        child.stderr.end('Connection closed');
        child.emit('close', 255);
        return;
      }

      const packed = source.match(/AGENT_ZLIB_B64 = "([^"\n]+)"/)![1]!;
      const unpacked = inflateSync(Buffer.from(packed, 'base64')).toString('utf8');
      const agentB64 = unpacked.match(/AGENT_SOURCE_B64 = "([^"\n]+)"/)?.[1];
      const hasFullWorker = Boolean(agentB64 && agentB64 !== '__SERVER_AGENT_SOURCE_B64__');
      if (hasFullWorker) {
        const workerSource = Buffer.from(agentB64!, 'base64').toString('utf8');
        expect(workerSource).toContain('__MONITOR_REQUEST_B64__');
        expect(workerSource).not.toContain(request.requestId);
        workerPresent = true;
      }

      const needsWorker = request.op === 'ensure_server_wait' && !workerPresent && !hasFullWorker;
      const payload = needsWorker
        ? {
            state: 'failed',
            armId: request.armId,
            configHash: request.configHash,
            idleElapsedSeconds: 0,
            requiredIdleSeconds: request.idleSeconds ?? 60,
            lastCheckedAt: null,
            startedAt: null,
            pid: null,
            errorCode: 'WORKER_SOURCE_REQUIRED',
            message: 'upload worker',
            sessionName: null,
            selectedDeviceId: null,
          }
        : {
            state: request.op === 'cancel_server_wait' ? 'cancelled' : request.op === 'ensure_server_wait' ? 'waiting' : 'missing',
            armId: request.armId,
            configHash: request.configHash,
            idleElapsedSeconds: 0,
            requiredIdleSeconds: request.idleSeconds ?? 60,
            lastCheckedAt: null,
            startedAt: null,
            pid: null,
            errorCode: null,
            message: null,
            sessionName: invalid ? 'bad;session' : null,
            selectedDeviceId: null,
          };
      const body = encodeFrame(Buffer.from(JSON.stringify({
        version: 1, requestId: request.requestId, sourceId: null, payload: request.op === 'cancel_server_waits'
          ? { ok: true, results: request.items.map((item: any) => ({
              ...payload, state: 'cancelled', taskId: item.taskId, armId: item.armId, configHash: item.configHash,
              ...(item.cancelToken ? { cancelToken: item.cancelToken } : {}),
              ...(item.taskId === 'bad-result' ? { configHash: 'wrong' } : {}),
            })) }
          : { ...payload, ...(operationReplies.get(request.op)?.patch ?? statusPatch) },
      })));
      child.stdout.end(body);
      child.stderr.end();
      child.emit('close', operationReplies.get(request.op)?.code ?? exitCode);
    });
    return child;
  };
  return {
    registry,
    requests,
    calls,
    stdinSizes,
    invalid: () => { invalid = true; },
    patchStatus: (patch: Record<string, unknown>, code = 0) => { statusPatch = patch; exitCode = code; },
    patchOperation: (op: string, patch: Record<string, unknown>, code = 0) => { operationReplies.set(op, { patch, code }); },
    dropReplies: (count: number) => { droppedReplies = count; },
    transport: createTransport(
      { hostId: 'h', host: registry.hosts[0]!, registry },
      { probeSource, launcherSource, serverAgentSource, spawn: spawn as never, registryProvider: async () => registry },
    ),
  };
}

const signal = new AbortController().signal;

describe('SSH-only tmux wait transport', () => {
  it('uses a dedicated guard transfer request and never falls back to an ordinary ensure', async () => {
    const { registry, requests, transport, patchStatus } = await setup();
    const task = registry.tasks[0]!;
    const next = { ...task, autoStart: { ...task.autoStart!, armId: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df', idleSeconds: 90,
      retryOnExit: true, maxRetries: 9, retryBackoffSeconds: 600 } };
    patchStatus({ state: 'blocked', errorCode: 'GUARD_REFRESH_UNAVAILABLE' });
    const previous = { task, configHash: 'a'.repeat(64) };
    const proposed = { task: next, configHash: 'b'.repeat(64) };
    await expect(transport.refreshServerWaitGuard!(previous, proposed, signal)).resolves.toMatchObject({
      state: 'blocked', errorCode: 'GUARD_REFRESH_UNAVAILABLE', armId: next.autoStart.armId,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ op: 'refresh_server_wait_guard', previousArmId: task.autoStart!.armId,
      previousConfigHash: previous.configHash, armId: next.autoStart.armId, configHash: proposed.configHash, idleSeconds: 90,
      retryOnExit: true, maxRetries: 9, retryBackoffSeconds: 600,
      launchRequest: { useSupervisor: true, configHash: proposed.configHash, armId: next.autoStart.armId },
    });
    expect(requests[0]).not.toHaveProperty('workerSha256');
  });

  it('retries a lost transfer reply with the identical arm pair and surfaces an unavailable retry', async () => {
    const { registry, requests, transport, dropReplies } = await setup();
    const task = registry.tasks[0]!;
    const previous = { task, configHash: 'a'.repeat(64) };
    const next = { task: { ...task, autoStart: { ...task.autoStart!, armId: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df' } }, configHash: 'b'.repeat(64) };
    dropReplies(2);
    await expect(transport.refreshServerWaitGuard!(previous, next, signal)).rejects.toThrow();
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(request).toMatchObject({ op: 'refresh_server_wait_guard', armId: next.task.autoStart.armId,
      configHash: next.configHash, previousArmId: task.autoStart!.armId, previousConfigHash: previous.configHash });
  });

  it.each([0, 1, 2])('retains a previously ambiguous prepare when a retry refuses or fails (dropped replies %i)', async dropped => {
    const { registry, requests, transport, patchOperation, dropReplies } = await setup();
    const task = registry.tasks[0]!;
    const draft = structuredClone(registry);
    draft.tasks[0]!.autoStart!.armId = 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df';
    patchOperation('refresh_server_wait_guard', { state: 'blocked', errorCode: 'GUARD_REFRESH_UNAVAILABLE' });
    patchOperation('resolve_server_wait_guard', { state: 'failed', errorCode: 'GUARD_TRANSFER_CONFLICT', unconfirmed: true });
    dropReplies(dropped);
    const intents = new Map<string, WaitReconcileIntent>();
    const reconcile = reconcileServerWaitsForRegistryChange(registry, draft, () => transport, signal, {
      guardRefreshTaskIds: [task.taskId],
      persistIntents: async rows => { for (const row of rows) intents.set(waitIntentKey(row), row); },
      deleteIntent: async row => { intents.delete(waitIntentKey(row)); },
    });
    if (dropped === 0) {
      const result = await reconcile;
      expect(result.registry.tasks[0]!.autoStart).toEqual(task.autoStart);
      expect(intents.size).toBe(0);
      expect(requests.map(request => request.op)).toEqual(['refresh_server_wait_guard']);
    } else {
      await expect(reconcile).rejects.toMatchObject({ code: 'GUARD_TRANSFER_UNRESOLVED', errorParams: { committed: false } });
      expect([...intents.values()]).toMatchObject([{ kind: 'transfer', item: {
        previous: { task: { autoStart: { armId: task.autoStart!.armId } } }, next: { task: { autoStart: { armId: draft.tasks[0]!.autoStart!.armId } } },
      } }]);
      expect(requests.map(request => request.op)).toEqual(['refresh_server_wait_guard', 'refresh_server_wait_guard', 'resolve_server_wait_guard']);
      expect(requests[2]).toMatchObject({ commit: false, previousArmId: task.autoStart!.armId, armId: draft.tasks[0]!.autoStart!.armId });
    }
  });

  it.each([true, false].flatMap(commit => [
    { commit, repair: { state: 'failed', errorCode: 'SERVER_WAITER_START_FAILED' }, code: 0 },
    { commit, repair: { state: 'started', pid: 42, startedAt: '2026-11-11T00:00:30Z', errorCode: 'SERVER_WAITER_LOST', unconfirmed: true }, code: 0 },
    { commit, repair: { state: 'missing' }, code: 0 },
    { commit, repair: { state: 'waiting' }, code: 0 },
    { commit, repair: { state: 'waiting', watcherAcknowledged: true }, code: 2 },
    { commit, repair: { state: 'waiting', watcherAcknowledged: true, configHash: 'c'.repeat(64) }, code: 0 },
  ]))('keeps an unresolved guard on an unsuccessful watcher acknowledgment ($commit, $repair)', async ({ commit, repair, code }) => {
    const { registry, requests, transport, patchOperation } = await setup();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const nextTask = { ...task, autoStart: { ...task.autoStart!, armId: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df' } };
    const item = { hostId: host.hostId, taskId: task.taskId, hostAllowedRoots: host.allowedRoots, allowIdleReplacement: false, rearmFinished: false,
      previous: { task, configHash: launchConfigHash(host, task) }, next: { task: nextTask, configHash: launchConfigHash(host, nextTask) } };
    if (commit) registry.tasks[0] = nextTask;
    patchOperation('resolve_server_wait_guard', { state: commit ? 'started' : 'cancelled', guardResolved: true, restorePending: true,
      ...(commit ? { pid: 42, startedAt: '2026-11-11T00:00:30Z' } : {}) });
    patchOperation('ensure_server_wait', repair, code);
    const result = await transport.resolveServerWaitGuard!(item.previous, item.next, commit, signal, item);
    expect(result).toMatchObject({ unconfirmed: true, armId: nextTask.autoStart.armId });
    expect(result.guardResolved).toBeUndefined();
    if ('errorCode' in repair) expect(result.errorCode).toBe(repair.errorCode);
    expect(requests.map(request => request.op)).toEqual(['resolve_server_wait_guard', 'ensure_server_wait']);
    expect(requests[1]).toMatchObject({ armId: commit ? nextTask.autoStart.armId : task.autoStart!.armId,
      configHash: (commit ? item.next : item.previous).configHash });
    await expect(resolveGuardTransfer(transport, item, commit, signal)).resolves.toBe(false);
  });

  it.each([true, false].flatMap(commit => (['watching', 'terminal', 'no-watcher'] as const).map(kind => ({ commit, kind }))))
  ('accepts explicit healthy or no-watcher-needed resolution ($commit, $kind)', async ({ commit, kind }) => {
    const { registry, requests, transport, patchOperation } = await setup();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const nextTask = { ...task, autoStart: { ...task.autoStart!, armId: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df' } };
    const item = { hostId: host.hostId, taskId: task.taskId, hostAllowedRoots: host.allowedRoots, allowIdleReplacement: false, rearmFinished: false,
      previous: { task, configHash: launchConfigHash(host, task) }, next: { task: nextTask, configHash: launchConfigHash(host, nextTask) } };
    if (commit) registry.tasks[0] = nextTask;
    patchOperation('resolve_server_wait_guard', { state: commit ? 'started' : 'cancelled', guardResolved: true,
      ...(commit ? { pid: 42, startedAt: '2026-11-11T00:00:30Z' } : {}),
      ...(kind === 'no-watcher' ? { watcherNotNeeded: true } : { restorePending: true }) });
    patchOperation('ensure_server_wait', kind === 'terminal'
      ? { state: 'started', pid: 42, startedAt: '2026-11-11T00:00:30Z', exitCode: 0, watcherNotNeeded: true }
      : { state: 'waiting', watcherAcknowledged: true });
    await expect(resolveGuardTransfer(transport, item, commit, signal)).resolves.toBe(true);
    expect(requests.map(request => request.op)).toEqual(kind === 'no-watcher' ? ['resolve_server_wait_guard'] : ['resolve_server_wait_guard', 'ensure_server_wait']);
  });

  it('confirms guard coverage while the acknowledged watcher waits for a shared GPU slot', async () => {
    const { registry, requests, transport, patchOperation } = await setup();
    const host = registry.hosts[0]!;
    const task = registry.tasks[0]!;
    const nextTask = { ...task, autoStart: { ...task.autoStart!, armId: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df' } };
    const item = { hostId: host.hostId, taskId: task.taskId, hostAllowedRoots: host.allowedRoots, allowIdleReplacement: true, rearmFinished: true,
      previous: { task, configHash: launchConfigHash(host, task) }, next: { task: nextTask, configHash: launchConfigHash(host, nextTask) } };
    registry.tasks[0] = nextTask;
    const waiting = { state: 'waiting', errorCode: 'GPU_SHARING_WAITING', message: 'Waiting for shared GPU slot.', restorePending: true };
    patchOperation('resolve_server_wait_guard', { ...waiting, guardResolved: true });
    patchOperation('ensure_server_wait', { ...waiting, watcherAcknowledged: true });
    const result = await transport.resolveServerWaitGuard!(item.previous, item.next, true, signal, item);
    expect(result).toMatchObject({ guardResolved: true, watcherAcknowledged: true, errorCode: waiting.errorCode, message: waiting.message });
    expect(result.restorePending).toBeUndefined();
    expect(requests.map(request => request.op)).toEqual(['resolve_server_wait_guard', 'ensure_server_wait']);
    await expect(resolveGuardTransfer(transport, item, true, signal)).resolves.toBe(true);
  });

  it('passes caller cancellation tokens and the idle scope check through single and batch requests', async () => {
    const { registry, requests, transport } = await setup();
    const task = registry.tasks[0]!;
    const hash = launchConfigHash(registry.hosts[0]!, task);
    const cancelToken = 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df';
    await transport.cancelServerWait!(task, hash, signal, { cancelToken, requireIdle: true, preserveAttempt: true });
    const result = await transport.cancelServerWaits!([{ task, configHash: hash, cancelToken, requireIdle: true, preserveAttempt: true }], signal);
    expect(result.get(task.taskId)?.cancelToken).toBe(cancelToken);
    const identity = { taskId: task.taskId, armId: task.autoStart!.armId, configHash: hash, cancelToken, requireIdle: true, preserveAttempt: true,
      launchRequest: { armId: task.autoStart!.armId, configHash: hash, sources: task.sources, entryPaths: task.entryPaths, useSupervisor: true } };
    expect(requests[0]).toMatchObject(identity);
    expect(requests[1].items[0]).toMatchObject(identity);
  });

  it.each(['command', 'python_module'] as const)('sends inferred %s mode for ensure, guard preparation and idle cancellation', async mode => {
    const { registry, requests, transport } = await setup();
    const task = registry.tasks[0]!;
    task.autoStart!.launch = {
      cwd: '/allowed/run', arguments: '', logSourceId: 'log',
      ...(mode === 'command' ? { command: ['python3', 'train.py'] } : { pythonPath: '/usr/bin/python3', moduleName: 'train' }),
    };
    const hash = launchConfigHash(registry.hosts[0]!, task);
    const previous = { task, configHash: hash };
    const next = { task: { ...task, autoStart: { ...task.autoStart!, armId: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df' } }, configHash: 'b'.repeat(64) };
    await transport.ensureServerWait!(task, hash, signal);
    await transport.refreshServerWaitGuard!(previous, next, signal);
    await transport.cancelServerWait!(task, hash, signal, { requireIdle: true });
    await transport.cancelServerWaits!([{ ...previous, requireIdle: true }], signal);
    for (const request of [requests[0], requests[1], requests[2], requests[3].items[0]]) {
      expect(request.launchRequest.launch.mode).toBe(mode);
    }
    expect(task.autoStart!.launch.mode).toBeUndefined();
    expect(launchConfigHash(registry.hosts[0]!, task)).toBe(hash);
  });

  it.skipIf(process.platform !== 'linux').each(['command', 'python_module'] as const)
  ('migrates an idle inferred %s rule with the bundled Python agent', async mode => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-wait-mode-'));
    try {
      const { registry } = await setup();
      const host = registry.hosts[0]!;
      const task = registry.tasks[0]!;
      host.allowedRoots = [directory];
      host.stateDir = directory + '/waits';
      task.allowedDirectories = [directory + '/run'];
      await mkdir(directory + '/run');
      task.sources[0]!.path = directory + '/run/train.log';
      task.autoStart!.launch = {
        cwd: directory + '/run', arguments: '', logSourceId: 'log',
        ...(mode === 'command' ? { command: ['python3', 'train.py'] } : { pythonPath: '/usr/bin/python3', moduleName: 'train' }),
      };
      const current = validateRegistry(registry);
      const transport = createTransport({ hostId: host.hostId, host: current.hosts[0]!, registry: current }, {
        probeSource: await readFile('src/probe/readonly_probe.py', 'utf8'),
        launcherSource: await readFile('src/launch/launcher.py', 'utf8'),
        serverAgentSource: await readFile('src/launch/server_agent.py', 'utf8'),
        spawn: () => nodeSpawn('python', ['-B', '-'], { cwd: directory, env: { ...process.env, XDG_STATE_HOME: directory } }),
      });
      const draft = structuredClone(current);
      draft.tasks[0]!.sources[0]!.path = directory + '/run/new.log';
      draft.tasks[0]!.autoStart!.armId = 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df';
      const result = await reconcileServerWaitsForRegistryChange(current, validateRegistry(draft), () => transport, signal, {
        persistIntents: async () => {}, deleteIntent: async () => {},
      });
      expect(result.registry.tasks[0]!.sources[0]!.path).toBe(draft.tasks[0]!.sources[0]!.path);
      expect(result.restores).toMatchObject([{ taskId: task.taskId, configHash: launchConfigHash(current.hosts[0]!, current.tasks[0]!),
        requireIdle: true }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { exitCode: 2, state: 'failed', errorCode: 'STATE_DISK_SPACE_LOW' },
    { exitCode: 0, state: 'failed', errorCode: 'STATE_DISK_SPACE_LOW' },
    { exitCode: 0, state: 'waiting', errorCode: null },
    { exitCode: 2, state: 'waiting', errorCode: null, restoreAcknowledged: true },
  ])('requires a zero-exit, explicitly acknowledged restore (%j)', async ({ exitCode, ...status }) => {
    const { registry, requests, transport, patchStatus } = await setup();
    const task = registry.tasks[0]!;
    const item = { task, configHash: 'a'.repeat(64), cancelToken: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df' };
    patchStatus(status, exitCode);
    await expect(restoreServerWait(transport, item, signal)).resolves.toBe(false);
    expect(requests.map(request => request.op)).toEqual(['restore_server_wait']);
    patchStatus({ state: 'waiting', restoreAcknowledged: true });
    await expect(restoreServerWait(transport, item, signal)).resolves.toBe(true);
  });

  it.each([0, 300, 600, 3600, 3601, 86400])('passes retry delay %i through ensure and guard transfer', async retryBackoffSeconds => {
    const { registry, requests, transport } = await setup();
    const task = registry.tasks[0]!;
    task.autoStart!.retryBackoffSeconds = retryBackoffSeconds;
    const previous = { task, configHash: 'a'.repeat(64) };
    const next = { task: { ...task, autoStart: { ...task.autoStart!, armId: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df' } }, configHash: 'b'.repeat(64) };
    await transport.ensureServerWait!(task, previous.configHash, signal);
    await transport.refreshServerWaitGuard!(previous, next, signal);
    expect(requests).toMatchObject([{ op: 'ensure_server_wait', retryBackoffSeconds }, { op: 'refresh_server_wait_guard', retryBackoffSeconds }]);
  });

  it.each([-1, 86401])('preflights unsupported retry delay %i before issuing a mutating request', async retryBackoffSeconds => {
    const { registry, requests, transport } = await setup();
    const task = registry.tasks[0]!;
    const previous = { task, configHash: 'a'.repeat(64) };
    const next = { task: { ...task, autoStart: { ...task.autoStart!, armId: 'e27ea4ca-bea1-4d99-9bc2-46f3fb5df3df', retryBackoffSeconds } }, configHash: 'b'.repeat(64) };
    await expect(transport.refreshServerWaitGuard!(previous, next, signal)).rejects.toThrow('INVALID_AUTO_START');
    expect(requests).toEqual([]);
  });

  it('cancels multiple registered waits over one SSH call and isolates invalid results', async () => {
    const f = await setup();
    const task = f.registry.tasks[0]!;
    const badResult = { ...task, taskId: 'bad-result' };
    const other = { ...task, taskId: 'other' };
    f.registry.tasks.push(badResult, other);
    const items = f.registry.tasks.map((task, index) => ({ task, configHash: ['a', 'b', 'c'][index]!.repeat(64) }));
    const results = await f.transport.cancelServerWaits!(items, signal);
    expect(f.calls.map(({ command, args }) => [command, args.at(-1)])).toEqual([['ssh', expect.any(String)]]);
    expect(f.requests[0]).toMatchObject({ op: 'cancel_server_waits', items: items.map(({ task, configHash }) => ({
      op: 'cancel_server_wait', taskId: task.taskId, armId: task.autoStart!.armId, configHash,
      hostAllowedRoots: ['/allowed'], taskAllowedDirectories: ['/allowed/run'],
    })) });
    expect([...results.keys()]).toEqual(['t', 'other']);
    expect(results.get('other')).toMatchObject({ state: 'cancelled', configHash: 'c'.repeat(64) });
  });

  it('sends persistent retry intent while leaving GPU selection open', async () => {
    const f = await setup();
    const task = f.registry.tasks[0]!;
    task.sources.push({ sourceId: 'status', kind: 'status_json', path: '/allowed/run/status.json' });
    task.autoStart!.retryOnExit = true;
    await f.transport.ensureServerWait!(task, 'a'.repeat(64), signal);
    expect(f.requests[0]).toMatchObject({ retryOnExit: true, idleSeconds: 60, launchRequest: { gpuDevices: [] } });
  });

  it('passes compact scripts for get/cancel and deploys full worker only on WORKER_SOURCE_REQUIRED', async () => {
    const f = await setup(false, true);
    const task = f.registry.tasks[0]!;
    await f.transport.getServerWait!(task, 'a'.repeat(64), signal);
    await f.transport.ensureServerWait!(task, 'a'.repeat(64), signal);
    await f.transport.cancelServerWait!(task, 'a'.repeat(64), signal);
    // get (compact), ensure probe (compact -> WORKER_SOURCE_REQUIRED), ensure upload (full), cancel (compact)
    expect(f.requests.map((r) => r.op)).toEqual(['get_server_wait', 'ensure_server_wait', 'ensure_server_wait', 'cancel_server_wait']);
    expect(f.stdinSizes[0]!).toBeLessThan(120_000);
    expect(f.stdinSizes[1]!).toBeLessThan(120_000);
    expect(f.stdinSizes[2]!).toBeGreaterThan(f.stdinSizes[1]!);
    expect(f.stdinSizes[3]!).toBeLessThan(120_000);
    expect(f.requests[2]).toMatchObject({ idleSeconds: 60, launchRequest: { gpuDevices: [], hostAllowedRoots: ['/allowed'], taskAllowedDirectories: ['/allowed/run'] } });
    expect(f.calls.every((call) => call.command === 'ssh' && call.options.shell === false && call.options.windowsHide)).toBe(true);
  });

  it('never starts WSL for any server wait operation', async () => {
    const f = await setup(true);
    const task = f.registry.tasks[0]!;
    for (const method of [f.transport.getServerWait, f.transport.ensureServerWait, f.transport.cancelServerWait]) {
      await expect(method!(task, 'a'.repeat(64), signal)).rejects.toThrow('SERVER_WAIT_SSH_ONLY');
    }
    expect(f.calls).toHaveLength(0);
  });

  it('requires explicit server hosting before remote deployment', async () => {
    const f = await setup();
    delete f.registry.tasks[0]!.autoStart!.execution;
    await expect(f.transport.ensureServerWait!(f.registry.tasks[0]!, 'a'.repeat(64), signal)).rejects.toThrow('SERVER_WAIT_CONFIRMATION_REQUIRED');
    expect(f.calls).toHaveLength(0);
  });

  it('rejects a changed task registration before deployment', async () => {
    const f = await setup();
    const old = structuredClone(f.registry.tasks[0]!);
    f.registry.tasks[0]!.autoStart!.idleSeconds = 120;
    await expect(f.transport.ensureServerWait!(old, 'a'.repeat(64), signal)).rejects.toThrow('REGISTRY_CHANGED');
    expect(f.calls).toHaveLength(0);
  });

  it('allows cancelling a detached job even after task monitoring is disabled', async () => {
    const f = await setup();
    f.registry.tasks[0]!.enabled = false;
    await expect(f.transport.cancelServerWait!(f.registry.tasks[0]!, 'a'.repeat(64), signal)).resolves.toMatchObject({ state: 'cancelled' });
  });

  it('addresses the original state directory and scopes for an offline cancellation', async () => {
    const f = await setup();
    const oldTask = structuredClone(f.registry.tasks[0]!);
    f.registry.hosts[0]!.stateDir = '/new/tm-state';
    f.registry.hosts[0]!.allowedRoots = ['/new'];
    f.registry.tasks = [];
    await f.transport.cancelServerWait!(oldTask, 'a'.repeat(64), signal, {
      stateDir: '/old/tm-state', hostAllowedRoots: ['/allowed'],
    });
    expect(f.requests[0]).toMatchObject({ stateDir: '/old/tm-state', hostAllowedRoots: ['/allowed'], taskId: oldTask.taskId });
    await f.transport.cancelServerWait!(oldTask, 'a'.repeat(64), signal, { hostAllowedRoots: ['/allowed'] });
    expect(f.requests[1]).not.toHaveProperty('stateDir');
  });

  it('accepts an unconfirmed started attempt with supervision details', async () => {
    const f = await setup();
    const task = f.registry.tasks[0]!;
    f.patchStatus({ state: 'started', pid: 42, startedAt: '2026-11-11T00:00:30Z',
      errorCode: 'SERVER_WAITER_REPAIR_PENDING', unconfirmed: true });
    await expect(f.transport.getServerWait!(task, 'a'.repeat(64), signal)).resolves.toMatchObject({
      state: 'started', pid: 42, errorCode: 'SERVER_WAITER_REPAIR_PENDING', unconfirmed: true,
    });
    f.patchStatus({ unconfirmed: false });
    await expect(f.transport.getServerWait!(task, 'a'.repeat(64), signal)).rejects.toThrow('SERVER_WAIT_PROTOCOL_INVALID');
  });

  it('rejects malformed session metadata', async () => {
    const f = await setup();
    f.invalid();
    await expect(f.transport.getServerWait!(f.registry.tasks[0]!, 'a'.repeat(64), signal)).rejects.toThrow('SERVER_WAIT_PROTOCOL_INVALID');
  });
});
