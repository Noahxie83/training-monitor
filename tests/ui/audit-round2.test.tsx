// @vitest-environment jsdom
/**
 * Regression tests for the round-2 frontend audit findings (AUD-01, AUD-19, AUD-33, AUD-37,
 * AUD-39). AUD-02 and AUD-17 extend `audit-round1.test.tsx`; AUD-40 is `fix-2-requirements` I16.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../src/renderer/App';
import { BatchAutoStartModal } from '../../src/renderer/components/BatchAutoStartModal';
import { buildAutoStartPayload, createAutoStartDraft } from '../../src/renderer/components/AutoStartFields';
import { useMonitor } from '../../src/renderer/hooks/useMonitor';
import { I18nProvider } from '../../src/renderer/i18n';
import { BATCH_AUTOSTART_LIMITS, buildBatchPatchAutoStartRegistry, snapshotLookup } from '../../src/renderer/utils/batch-registry';
import { parseGuardTransferError, parseHostUnreachableFailure } from '../../src/renderer/utils/reconcile-errors';
import { MAX_RETRY_BACKOFF_SECONDS, validateAutoStartConfig } from '../../src/shared/auto-start';
import type { DesktopApi, MonitorSnapshot } from '../../src/shared/api';
import type { AlertEvent, Preferences, PreferencesPatch, Registry, SaveRegistryOptions } from '../../src/shared/contracts';
import { mergePreferences } from '../../src/shared/validate';
import { CAMPAIGN_GROUP, HOST_A, ORIGINAL_ARM_ID, buildCampaign, mockDesktop, sshAutoStart } from './campaign-fixtures';
import { createControlledMockApi } from './fixtures';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { desktop?: DesktopApi }).desktop;
  window.history.replaceState(null, '', '/');
});

const id = (n: number) => `${HOST_A}-${n}`;
const NEXT_ARM_ID = '22222222-2222-4222-8222-222222222222';
const IPC_PREFIX = "Error invoking remote method 'monitor:save-registry': Error: ";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

/** Host-A campaign: 1 idle-cap disabled (failed), 2 free-memory sharing (completed), 3 enabled (running). */
function mixedFleet() {
  const input = buildCampaign();
  const { registry, snapshot } = input;
  const task = (n: number) => registry.tasks.find((item) => item.taskId === id(n))!;
  task(1).autoStart = sshAutoStart(registry, id(1), { enabled: false, maxUtilizationPercent: 5 });
  task(2).autoStart = sshAutoStart(registry, id(2), {
    maxUtilizationPercent: 100,
    minFreeMemoryMiB: 4096,
    gpuSharing: { groupId: 'paper-t1', maxDevices: 1, maxWorkersPerDevice: 2 },
  });
  task(3).autoStart = sshAutoStart(registry, id(3), { maxUtilizationPercent: 5 });
  const lifecycle = (n: number, value: MonitorSnapshot['tasks'][number]['lifecycle']) => {
    snapshot.tasks.find((item) => item.taskId === id(n))!.lifecycle = value;
  };
  lifecycle(1, 'failed');
  lifecycle(2, 'completed');
  lifecycle(3, 'running');
  return input;
}

function mountApp(input: { registry: Registry; snapshot: MonitorSnapshot }, preferences: Preferences = { theme: 'light', locale: 'zh-CN' }) {
  const api = createControlledMockApi({ registry: input.registry, snapshot: input.snapshot, preferences });
  const save = vi.spyOn(api, 'saveRegistry');
  window.monitor = api;
  render(<App />);
  return { api, save };
}

async function openBatchAutoStart() {
  fireEvent.click(await screen.findByRole('button', { name: '进入多选模式' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 A Worker 1' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 A Worker 3' }), { shiftKey: true });
  const bar = screen.getByRole('toolbar', { name: '批量操作' });
  fireEvent.click(within(bar).getByRole('button', { name: '批量调整自动启动' }));
  return screen.getByRole('dialog', { name: '批量调整自动启动' });
}

function details(restores: { hostId: string; taskId: string; armId: string }[], transfers: { hostId: string; taskId: string; previousArmId: string; nextArmId: string }[]) {
  return JSON.stringify({ unresolvedRestores: restores, unresolvedTransfers: transfers });
}

describe('AUD-33 batch parameter edits adopt running tasks through guardRefreshTaskIds', () => {
  it('plans guard refreshes only for updated, enabled, running tasks', () => {
    const { registry, snapshot } = mixedFleet();
    const plan = buildBatchPatchAutoStartRegistry(registry, [id(1), id(2), id(3)], { idleSeconds: 120 }, snapshotLookup(snapshot.tasks));
    expect(plan.updatedIds).toEqual([id(1), id(2), id(3)]);
    // 1 is disabled (no remote wait), 2 is completed: only the running task 3 needs adoption.
    expect(plan.guardRefreshTaskIds).toEqual([id(3)]);
    // An unchanged running task is not touched at all.
    const same = buildBatchPatchAutoStartRegistry(registry, [id(3)], { idleSeconds: 60 }, snapshotLookup(snapshot.tasks));
    expect(same.updatedIds).toEqual([]);
    expect(same.guardRefreshTaskIds).toEqual([]);
  });

  it('sends guardRefreshTaskIds and lists every task whose previous arm the backend kept', async () => {
    const input = mixedFleet();
    const original = new Map(input.registry.tasks.map((task) => [task.taskId, structuredClone(task.autoStart)]));
    const { save } = mountApp(input);
    // The backend refuses adoption for the running task 3, and for task 2, which started running
    // after the preview: both keep their previous rule and arm.
    save.mockImplementationOnce(async (next: Registry) => ({
      ...structuredClone(next),
      revision: next.revision + 1,
      tasks: next.tasks.map((task) => (task.taskId === id(2) || task.taskId === id(3) ? { ...task, autoStart: original.get(task.taskId) } : task)),
    }));
    const dialog = await openBatchAutoStart();
    fireEvent.change(within(dialog).getByRole('textbox', { name: /空闲等待时长/ }), { target: { value: '120' } });
    expect(within(dialog).getByText(/1 个运行中任务将通过安全接管更新远端守护/)).toBeDefined();
    expect(within(dialog).getByRole('list', { name: '安全接管的运行中任务' }).textContent).toContain('A Worker 3');
    fireEvent.click(within(dialog).getByRole('button', { name: '应用到 3 项' }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![1]).toEqual({ guardRefreshTaskIds: [id(3)] });
    const sent = save.mock.calls[0]![0].tasks.find((task) => task.taskId === id(3))!;
    expect(sent.autoStart).toMatchObject({ idleSeconds: 120, enabled: true });
    expect(sent.autoStart!.armId).not.toBe(ORIGINAL_ARM_ID);

    const notice = (await screen.findByText('2 / 3 个任务的自动启动参数未应用')).closest('.batch-result-notice') as HTMLElement;
    expect(notice.textContent).toContain('已保留它们原有的规则与激活批次');
    const list = within(notice).getByRole('list', { name: '参数未应用的任务' });
    expect(list.textContent).toContain('A Worker 2');
    expect(list.textContent).toContain('A Worker 3');
    expect(list.textContent).toContain(id(3));
    expect(list.textContent).toContain('Lab Campus');
    expect(list.textContent).not.toContain('A Worker 1');
  });

  it('keeps guardRefreshTaskIds on the force-local retry', async () => {
    const { save } = mountApp(mixedFleet());
    save.mockRejectedValueOnce(new Error(`${IPC_PREFIX}HOST_UNREACHABLE_RECONCILE:1`));
    const dialog = await openBatchAutoStart();
    fireEvent.change(within(dialog).getByRole('textbox', { name: /空闲等待时长/ }), { target: { value: '120' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '应用到 3 项' }));
    const confirm = await screen.findByRole('alertdialog', { name: '宿主当前失联，是否强制本地保存？' });
    fireEvent.click(within(confirm).getByRole('button', { name: '确认本地保存并登记补发' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![1]).toEqual({ guardRefreshTaskIds: [id(3)], forceLocal: true });
  });
});

describe('AUD-01 unresolved / aborted guard transfers are never shown as a safe skip', () => {
  it('parses the serialized payloads, including colons inside JSON and the Electron prefix', () => {
    const transfer = { hostId: HOST_A, taskId: id(3), previousArmId: ORIGINAL_ARM_ID, nextArmId: NEXT_ARM_ID };
    const restore = { hostId: HOST_A, taskId: 'a:b', armId: ORIGINAL_ARM_ID };
    expect(parseGuardTransferError(new Error(`${IPC_PREFIX}GUARD_TRANSFER_UNRESOLVED:1:committed:${details([restore], [transfer])}`))).toEqual({
      code: 'GUARD_TRANSFER_UNRESOLVED',
      taskCount: 1,
      committed: true,
      unresolvedRestores: [restore],
      unresolvedTransfers: [transfer],
    });
    expect(parseGuardTransferError(new Error(`GUARD_TRANSFER_ABORTED:2:aborted:${details([], [])}`))).toMatchObject({
      code: 'GUARD_TRANSFER_ABORTED',
      taskCount: 2,
      committed: false,
    });
    // In-process errors carry full transfer records.
    const inProcess = Object.assign(new Error('GUARD_TRANSFER_UNRESOLVED:1:aborted'), {
      errorCode: 'GUARD_TRANSFER_UNRESOLVED',
      errorParams: { taskCount: 1, committed: false, unresolvedRestoreCount: 0, unresolvedTransferCount: 1 },
      unresolvedRestores: [],
      unresolvedTransfers: [{ hostId: HOST_A, taskId: id(3), previous: { task: { autoStart: { armId: ORIGINAL_ARM_ID } } }, next: { task: { autoStart: { armId: NEXT_ARM_ID } } } }],
    });
    expect(parseGuardTransferError(inProcess)).toMatchObject({ committed: false, unresolvedTransfers: [transfer] });
    expect(parseGuardTransferError(new Error('REVISION_CONFLICT'))).toBeNull();
  });

  it.each([
    {
      name: 'GUARD_TRANSFER_UNRESOLVED committed',
      payload: () => `GUARD_TRANSFER_UNRESOLVED:1:committed:${details([], [{ hostId: HOST_A, taskId: id(3), previousArmId: ORIGINAL_ARM_ID, nextArmId: NEXT_ARM_ID }])}`,
      state: 'committed',
      title: '配置已保存，但远端守护状态尚未确认',
      message: '配置已保存，但 1 个任务的远端守护转移尚未确认完成：A Worker 3 (lab-campus-3)。监控会在宿主重连后继续确认；确认前请勿再次修改这些任务。',
      transfers: ['A Worker 3'],
      restores: [] as string[],
    },
    {
      name: 'GUARD_TRANSFER_UNRESOLVED aborted',
      payload: () => `GUARD_TRANSFER_UNRESOLVED:1:aborted:${details([], [{ hostId: HOST_A, taskId: id(3), previousArmId: ORIGINAL_ARM_ID, nextArmId: NEXT_ARM_ID }])}`,
      state: 'aborted',
      title: '修改未保存（已中止），远端守护状态未确认',
      message: '修改未保存（已中止）：1 个任务的远端守护转移结果未知，原守护可能已停止监视：A Worker 3 (lab-campus-3)。监控会在宿主重连后继续核实，请确认后再重试。',
      transfers: ['A Worker 3'],
      restores: [] as string[],
    },
    {
      name: 'GUARD_TRANSFER_ABORTED aborted with an unresolved restore',
      payload: () => `GUARD_TRANSFER_ABORTED:1:aborted:${details([{ hostId: HOST_A, taskId: id(2), armId: ORIGINAL_ARM_ID }], [])}`,
      state: 'aborted',
      title: '修改未保存（已中止），远端守护状态未确认',
      message:
        '修改未保存（已中止）：远端守护转移的结果无法确认，已撤回全部守护转移，原守护保持不变。请稍后重试。' +
        '另有 1 个任务的远端等待已被取消但未能恢复：A Worker 2 (lab-campus-2)。监控会在宿主可用时自动重试恢复，恢复前这些任务不会自动启动。',
      transfers: [] as string[],
      restores: ['A Worker 2'],
    },
  ])('$name renders the exact localized state and task lists', async ({ payload, state, title, message, transfers, restores }) => {
    const { save } = mountApp(mixedFleet());
    save.mockRejectedValueOnce(new Error(`${IPC_PREFIX}${payload()}`));
    const dialog = await openBatchAutoStart();
    fireEvent.change(within(dialog).getByRole('textbox', { name: /空闲等待时长/ }), { target: { value: '120' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '应用到 3 项' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    const notice = (await screen.findByText(title)).closest('.batch-result-notice') as HTMLElement;
    expect(notice.getAttribute('data-reconcile-state')).toBe(state);
    expect(notice.className).toContain(state === 'committed' ? 'alert-warning' : 'alert-danger');
    expect(within(notice).getByText(message)).toBeDefined();
    if (transfers.length) {
      const list = within(notice).getByRole('list', { name: '守护转移未确认的任务' });
      for (const label of transfers) expect(list.textContent).toContain(label);
    } else {
      expect(within(notice).queryByRole('list', { name: '守护转移未确认的任务' })).toBeNull();
    }
    if (restores.length) {
      const list = within(notice).getByRole('list', { name: '远端等待未能恢复的任务' });
      for (const label of restores) expect(list.textContent).toContain(label);
    }
    // Never worded as a harmless skip.
    expect(screen.queryByText(/个任务的自动启动参数未应用|守护未刷新/)).toBeNull();

    if (state === 'committed') {
      // Persisted: the dialog is done and shows no failure.
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '批量调整自动启动' })).toBeNull());
    } else {
      // Not saved: the dialog stays open with the same localized error.
      const open = screen.getByRole('dialog', { name: '批量调整自动启动' });
      expect(within(open).getByRole('alert').textContent).toBe(message);
    }
  });
});

describe('AUD-01 / AUD-03 HOST_UNREACHABLE_RECONCILE with an unresolved-restores suffix', () => {
  it('parses the count and the restores (and stays compatible with the bare form)', () => {
    const restore = { hostId: HOST_A, taskId: id(1), armId: ORIGINAL_ARM_ID };
    expect(parseHostUnreachableFailure(new Error(`${IPC_PREFIX}HOST_UNREACHABLE_RECONCILE:2:${details([restore], [])}`))).toEqual({
      taskCount: 2,
      unresolvedRestores: [restore],
    });
    expect(parseHostUnreachableFailure(new Error('HOST_UNREACHABLE_RECONCILE:3'))).toEqual({ taskCount: 3, unresolvedRestores: [] });
    const inProcess = Object.assign(new Error('HOST_UNREACHABLE_RECONCILE: 无法确认服务器取消等待'), {
      errorCode: 'HOST_UNREACHABLE_RECONCILE',
      errorParams: { taskCount: 4, unresolvedRestoreCount: 1 },
      unresolvedRestores: [{ ...restore, configHash: 'x', cancelToken: 'secret' }],
    });
    expect(parseHostUnreachableFailure(inProcess)).toEqual({ taskCount: 4, unresolvedRestores: [restore] });
  });

  it('lists the unrestored waits in the force-local dialog and keeps them visible after cancelling', async () => {
    const { save } = mountApp(mixedFleet());
    save.mockRejectedValueOnce(
      new Error(`${IPC_PREFIX}HOST_UNREACHABLE_RECONCILE:2:${details([{ hostId: HOST_A, taskId: id(2), armId: ORIGINAL_ARM_ID }], [])}`),
    );
    const dialog = await openBatchAutoStart();
    fireEvent.change(within(dialog).getByRole('textbox', { name: /空闲等待时长/ }), { target: { value: '120' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '应用到 3 项' }));

    const confirm = await screen.findByRole('alertdialog', { name: '宿主当前失联，是否强制本地保存？' });
    expect(confirm.textContent).toContain('无法连接宿主以确认取消 2 个任务的远端自动启动等待规则。');
    expect(within(confirm).getByText('1 个任务的远端等待已取消但未能恢复')).toBeDefined();
    const list = within(confirm).getByRole('list', { name: '远端等待未能恢复的任务' });
    expect(list.textContent).toContain('A Worker 2');
    expect(list.textContent).toContain(id(2));
    expect(list.textContent).toContain('Lab Campus');
    // No JSON leaks into the dialog.
    expect(confirm.textContent).not.toContain('unresolvedRestores');

    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const notice = screen.getByRole('list', { name: '远端等待未能恢复的任务' }).closest('.batch-result-notice') as HTMLElement;
    expect(notice.getAttribute('data-reconcile-code')).toBe('HOST_UNREACHABLE_RECONCILE');
    expect(notice.textContent).toContain('另有 1 个任务的远端等待已被取消但未能恢复：A Worker 2 (lab-campus-2)');
  });
});

/**
 * Main-process preferences model: patches merge into the latest persisted value in order, each
 * write bumps `revision` and is broadcast to every window. Writes and replies are released by hand.
 */
function preferencesServer(initial: Preferences) {
  let state: Preferences = { ...structuredClone(initial), revision: 0 };
  const listeners = new Set<(value: Preferences) => void>();
  const requests: { patch: PreferencesPatch; written?: Preferences; reply: ReturnType<typeof deferred<Preferences>> }[] = [];
  return {
    get state() {
      return state;
    },
    requests,
    getPreferences: vi.fn(async () => structuredClone(state)),
    patchPreferences: vi.fn((patch: PreferencesPatch) => {
      const reply = deferred<Preferences>();
      requests.push({ patch: structuredClone(patch), reply });
      return reply.promise;
    }),
    onPreferencesChanged(listener: (value: Preferences) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Persists request `index` and broadcasts the echo to every window (the reply is still pending). */
    write(index: number) {
      state = { ...mergePreferences(state, requests[index]!.patch), revision: (state.revision ?? 0) + 1 };
      requests[index]!.written = structuredClone(state);
      for (const listener of [...listeners]) listener(structuredClone(state));
    },
    reply(index: number) {
      requests[index]!.reply.resolve(structuredClone(requests[index]!.written!));
    },
  };
}

describe('AUD-19 preference patches survive interleaved echoes and other windows', () => {
  it('keeps dark theme, group sidebar and the renamed progress mode when request 1 echoes while request 2 is pending', async () => {
    const server = preferencesServer({
      theme: 'light',
      locale: 'zh-CN',
      sidebarViewMode: 'host',
      groupProgressModes: { [CAMPAIGN_GROUP]: 'sum' },
    });
    window.desktop = mockDesktop({ patchPreferences: server.patchPreferences, onPreferencesChanged: server.onPreferencesChanged });
    const input = buildCampaign();
    const api = createControlledMockApi({ registry: input.registry, snapshot: input.snapshot });
    api.getPreferences = server.getPreferences;
    const savePreferences = vi.spyOn(api, 'patchPreferences');
    const save = vi.spyOn(api, 'saveRegistry');
    window.monitor = api;
    render(<App />);

    // Delayed group rename.
    fireEvent.click((await screen.findAllByRole('button', { name: `打开训练组 ${CAMPAIGN_GROUP}` }))[0]!);
    const main = await screen.findByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` });
    const rename = deferred<Registry>();
    save.mockImplementationOnce(() => rename.promise);
    fireEvent.click(within(main).getByRole('button', { name: '重命名训练组' }));
    fireEvent.change(within(main).getByRole('textbox', { name: '重命名训练组' }), { target: { value: 'Paper Table 2' } });
    fireEvent.click(within(main).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    // Request 1: dark theme. Request 2: group sidebar, while request 1 is in flight.
    fireEvent.click(screen.getByRole('button', { name: '切换到深色主题' }));
    fireEvent.click(screen.getByRole('button', { name: '按训练组' }));
    expect(server.requests.map((request) => request.patch)).toEqual([{ theme: 'dark' }, { sidebarViewMode: 'group' }]);

    // Request 1's broadcast arrives while request 2 is pending: nothing newer is lost or unblocked.
    act(() => server.write(0));
    await waitFor(() => expect(document.querySelector('.app-shell')?.getAttribute('data-theme')).toBe('dark'));
    expect((screen.getByRole('button', { name: '切换到浅色主题' }) as HTMLButtonElement).disabled).toBe(true);

    // The rename resolves: request 3 moves only the progress-mode key, never a stale theme/sidebar.
    await act(async () => rename.resolve(structuredClone({ ...save.mock.calls[0]![0], revision: save.mock.calls[0]![0].revision + 1 })));
    await waitFor(() => expect(server.requests).toHaveLength(3));
    expect(server.requests[2]!.patch).toEqual({ groupProgressModesPatch: { [CAMPAIGN_GROUP]: null, 'Paper Table 2': 'sum' } });

    await act(async () => {
      server.reply(0);
      server.write(1);
      server.reply(1);
      server.write(2);
      server.reply(2);
    });
    expect(server.state).toMatchObject({ theme: 'dark', sidebarViewMode: 'group', groupProgressModes: { 'Paper Table 2': 'sum' }, revision: 3 });
    expect(Object.hasOwn(server.state.groupProgressModes!, CAMPAIGN_GROUP)).toBe(false);
    expect(savePreferences).not.toHaveBeenCalled();
    await waitFor(() => expect((screen.getByRole('button', { name: '切换到浅色主题' }) as HTMLButtonElement).disabled).toBe(false));
    expect(document.querySelector('.app-shell')?.getAttribute('data-theme')).toBe('dark');
    expect(screen.getByRole('button', { name: '按训练组' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('never lets one window overwrite another window’s concurrent change', async () => {
    const server = preferencesServer({ theme: 'light', locale: 'zh-CN', groupProgressModes: {} });
    window.desktop = mockDesktop({ patchPreferences: server.patchPreferences, onPreferencesChanged: server.onPreferencesChanged });
    const api = createControlledMockApi();
    api.getPreferences = server.getPreferences;
    window.monitor = api;
    const windowA = renderHook(() => useMonitor());
    const windowB = renderHook(() => useMonitor());
    await waitFor(() => expect(windowA.result.current.preferences.revision).toBe(0));
    await waitFor(() => expect(windowB.result.current.preferences.revision).toBe(0));

    let a!: Promise<void>;
    let b!: Promise<void>;
    act(() => {
      // Window A builds its change from its own (soon stale) light-theme copy.
      a = windowA.result.current.updatePreferences((current) => ({
        ...current,
        groupProgressModes: { ...current.groupProgressModes, [CAMPAIGN_GROUP]: 'max' },
      }));
      b = windowB.result.current.updatePreferences({ theme: 'dark' });
    });
    expect(server.requests.map((request) => request.patch)).toEqual([
      { groupProgressModesPatch: { [CAMPAIGN_GROUP]: 'max' } },
      { theme: 'dark' },
    ]);
    await act(async () => {
      server.write(1);
      server.reply(1);
      server.write(0);
      server.reply(0);
      await Promise.all([a, b]);
    });
    expect(server.state).toMatchObject({ theme: 'dark', groupProgressModes: { [CAMPAIGN_GROUP]: 'max' } });
    for (const view of [windowA, windowB]) {
      expect(view.result.current.preferences).toMatchObject({ theme: 'dark', revision: 2, groupProgressModes: { [CAMPAIGN_GROUP]: 'max' } });
      expect(view.result.current.isSavingPreferences).toBe(false);
    }
  });

  it('ignores an older echo that arrives after a newer one', async () => {
    const server = preferencesServer({ theme: 'light' });
    let push!: (value: Preferences) => void;
    window.desktop = mockDesktop({
      patchPreferences: server.patchPreferences,
      onPreferencesChanged: (listener: (value: Preferences) => void) => {
        push = listener;
        return server.onPreferencesChanged(listener);
      },
    });
    const api = createControlledMockApi();
    api.getPreferences = server.getPreferences;
    window.monitor = api;
    const { result } = renderHook(() => useMonitor());
    await waitFor(() => expect(result.current.preferences.revision).toBe(0));
    act(() => push({ theme: 'dark', revision: 5 }));
    act(() => push({ theme: 'light', revision: 4 }));
    expect(result.current.preferences).toEqual({ theme: 'dark', revision: 5 });
  });
});

describe('AUD-37 retry delay uses the shared inclusive 0..86400 range everywhere', () => {
  const accepted = [0, 300, 600, 3600, 3601, 86400];
  const rejected = [-1, 86401];

  it('shares the limit with the validator', () => {
    expect(MAX_RETRY_BACKOFF_SECONDS).toBe(86400);
    expect(BATCH_AUTOSTART_LIMITS.retryBackoffSeconds).toEqual({ min: 0, max: MAX_RETRY_BACKOFF_SECONDS });
  });

  it.each(accepted)('batch planner, validator and single-task editor accept %i s', (seconds) => {
    const { registry } = buildCampaign();
    const task = registry.tasks[0]!;
    task.autoStart = sshAutoStart(registry, id(1));
    const plan = buildBatchPatchAutoStartRegistry(registry, [id(1)], { retryBackoffSeconds: seconds });
    expect(plan.skipped).toEqual([]);
    expect(plan.updatedIds).toEqual([id(1)]);
    expect(plan.registry.tasks[0]!.autoStart!.retryBackoffSeconds).toBe(seconds);
    expect(() => validateAutoStartConfig({ ...task.autoStart!, retryBackoffSeconds: seconds }, task)).not.toThrow();
    const draft = { ...createAutoStartDraft(task.autoStart, { entryPaths: task.entryPaths, allowedDirectories: task.allowedDirectories, logSources: [] }), retryBackoffSeconds: String(seconds) };
    const context = { entryPaths: task.entryPaths, allowedDirectories: task.allowedDirectories, logSources: [{ sourceId: task.sources[0]!.sourceId, path: task.sources[0]!.path }] };
    const built = buildAutoStartPayload(draft, context);
    expect(built.error).toBeNull();
    expect(built.payload!.retryBackoffSeconds).toBe(seconds);
  });

  it.each(rejected)('batch planner, validator and single-task editor reject %i s with clear feedback', (seconds) => {
    const { registry } = buildCampaign();
    const task = registry.tasks[0]!;
    task.autoStart = sshAutoStart(registry, id(1));
    const plan = buildBatchPatchAutoStartRegistry(registry, [id(1)], { retryBackoffSeconds: seconds });
    expect(plan.updatedIds).toEqual([]);
    expect(plan.skipped).toEqual([{ taskId: id(1), reason: 'invalid' }]);
    expect(() => validateAutoStartConfig({ ...task.autoStart!, retryBackoffSeconds: seconds }, task)).toThrow('INVALID_AUTO_START');
    const draft = { ...createAutoStartDraft(task.autoStart, { entryPaths: task.entryPaths, allowedDirectories: task.allowedDirectories, logSources: [] }), retryBackoffSeconds: String(seconds) };
    const context = { entryPaths: task.entryPaths, allowedDirectories: task.allowedDirectories, logSources: [{ sourceId: task.sources[0]!.sourceId, path: task.sources[0]!.path }] };
    expect(buildAutoStartPayload(draft, context)).toEqual({ payload: null, error: '重试退避时长需为 0–86400 秒之间的整数' });
  });

  it('accepts 0..86400 and rejects -1, 86401 and fractions in the batch dialog', () => {
    const { registry } = buildCampaign();
    registry.tasks[0]!.autoStart = sshAutoStart(registry, id(1));
    render(
      <I18nProvider locale="zh-CN">
        <BatchAutoStartModal taskIds={[id(1)]} registry={registry} busy={false} error={null} onCancel={vi.fn()} onConfirm={vi.fn()} />
      </I18nProvider>,
    );
    const dialog = screen.getByRole('dialog', { name: '批量调整自动启动' });
    const field = within(dialog).getByRole('textbox', { name: /重试间隔/ });
    expect(within(dialog).getByText('范围 0–86400')).toBeDefined();
    for (const value of accepted) {
      fireEvent.change(field, { target: { value: String(value) } });
      expect(within(dialog).queryByText('重试间隔 (秒) 需为 0–86400 之间的整数')).toBeNull();
      expect((within(dialog).getByRole('button', { name: '应用到 1 项' }) as HTMLButtonElement).disabled).toBe(false);
    }
    for (const value of [...rejected, 1.5]) {
      fireEvent.change(field, { target: { value: String(value) } });
      expect(within(dialog).getByText('重试间隔 (秒) 需为 0–86400 之间的整数')).toBeDefined();
      expect((within(dialog).getByRole('button', { name: '应用到 0 项' }) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it.each([
    ['zh-CN', '自动启动配置无效：请检查各项阈值（重试间隔需为 0–86400 秒之间的整数）后重试。'],
    ['en-US', 'Invalid auto-start settings: check the thresholds (the retry backoff must be an integer from 0 to 86400 seconds) and retry.'],
  ] as const)('localizes INVALID_AUTO_START from a save (%s)', async (locale, message) => {
    const api = createControlledMockApi({ preferences: { theme: 'light', locale } });
    api.saveRegistry = vi.fn().mockRejectedValue(new TypeError('INVALID_AUTO_START'));
    window.monitor = api;
    const { result } = renderHook(() => useMonitor());
    await waitFor(() => expect(result.current.registry).not.toBeNull());
    await waitFor(() => expect(result.current.locale).toBe(locale));
    let failure: unknown;
    await act(async () => {
      await result.current.updateRegistry(result.current.registry!).catch((err: unknown) => {
        failure = err;
      });
    });
    expect((failure as Error).message).toBe(message);
    expect(result.current.registryError).toBe(message);
  });
});

describe('AUD-39 unread alerts are tracked by identity', () => {
  function alert(alertId: string, minute: number): AlertEvent {
    return {
      alertId,
      kind: 'cuda_oom',
      severity: 'critical',
      hostId: HOST_A,
      taskId: id(1),
      title: `OOM ${alertId}`,
      message: 'CUDA out of memory',
      observedAt: new Date(Date.UTC(2026, 11, 19, 10, minute)).toISOString(),
    };
  }

  function mountAlerts() {
    let broadcast!: (alerts: AlertEvent[]) => void;
    window.desktop = mockDesktop({
      onAlertsChanged: (listener: (alerts: AlertEvent[]) => void) => {
        broadcast = listener;
        return () => undefined;
      },
    });
    const api = createControlledMockApi();
    window.monitor = api;
    const view = renderHook(() => useMonitor());
    return { api, view, broadcast: (alerts: AlertEvent[]) => broadcast(alerts) };
  }

  it('dismissing the only unread alert B leaves zero unread while read alert A remains', async () => {
    const { api, view, broadcast } = mountAlerts();
    await waitFor(() => expect(view.result.current.snapshot).not.toBeNull());
    const a = alert('alert-a', 1);
    const b = alert('alert-b', 2);
    act(() => api.emitUpdate({ kind: 'alert', alert: a }));
    expect(view.result.current.unreadAlertCount).toBe(1);
    act(() => view.result.current.markAlertsRead());
    expect(view.result.current.unreadAlertCount).toBe(0);
    act(() => api.emitUpdate({ kind: 'alert', alert: b }));
    expect(view.result.current.unreadAlertCount).toBe(1);
    act(() => broadcast([a]));
    expect(view.result.current.recentAlerts.map((item) => item.alertId)).toEqual(['alert-a']);
    expect(view.result.current.unreadAlertCount).toBe(0);
  });

  it('dismissing read alert A keeps unread alert B counted', async () => {
    const { api, view, broadcast } = mountAlerts();
    await waitFor(() => expect(view.result.current.snapshot).not.toBeNull());
    const a = alert('alert-a', 1);
    const b = alert('alert-b', 2);
    act(() => api.emitUpdate({ kind: 'alert', alert: a }));
    act(() => view.result.current.markAlertsRead());
    act(() => api.emitUpdate({ kind: 'alert', alert: b }));
    act(() => broadcast([b]));
    expect(view.result.current.recentAlerts.map((item) => item.alertId)).toEqual(['alert-b']);
    expect(view.result.current.unreadAlertCount).toBe(1);
    expect([...view.result.current.unreadAlertIds]).toEqual(['alert-b']);
  });

  it('a local dismissal and Clear remove unread IDs; a repeated alert ID counts once', async () => {
    const { api, view } = mountAlerts();
    await waitFor(() => expect(view.result.current.snapshot).not.toBeNull());
    act(() => api.emitUpdate({ kind: 'alert', alert: alert('alert-a', 1) }));
    act(() => api.emitUpdate({ kind: 'alert', alert: alert('alert-a', 1) }));
    act(() => api.emitUpdate({ kind: 'alert', alert: alert('alert-b', 2) }));
    expect(view.result.current.unreadAlertCount).toBe(2);
    act(() => view.result.current.dismissAlert('alert-b'));
    expect(view.result.current.unreadAlertCount).toBe(1);
    act(() => view.result.current.clearAlerts());
    expect(view.result.current.unreadAlertCount).toBe(0);
  });
});
