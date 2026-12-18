// @vitest-environment jsdom
/**
 * Regression tests for the round-3 frontend audit findings AUD-42, AUD-44 and AUD-46. AUD-02 extends
 * `audit-round1.test.tsx`; the AUD-44 / AUD-45 parser cases are in `reconcile-errors.test.ts`.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../src/renderer/App';
import { freeMemoryTransitionCap } from '../../src/renderer/components/AutoStartFields';
import { TaskEditor } from '../../src/renderer/components/TaskEditor';
import { useMonitor } from '../../src/renderer/hooks/useMonitor';
import { useRegistryMutation, type RegistryMutationNotice } from '../../src/renderer/hooks/useRegistryMutation';
import { I18nProvider, type Locale } from '../../src/renderer/i18n';
import { buildBatchPatchAutoStartRegistry } from '../../src/renderer/utils/batch-registry';
import { validateRegistry } from '../../src/shared/validate';
import type { DesktopApi, MonitorSnapshot } from '../../src/shared/api';
import type { AutoStartConfig, Preferences, Registry } from '../../src/shared/contracts';
import { CAMPAIGN_GROUP, HOST_A, HOST_B, ORIGINAL_ARM_ID, buildCampaign, sshAutoStart } from './campaign-fixtures';
import { createControlledMockApi, testRegistry } from './fixtures';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { desktop?: DesktopApi }).desktop;
  window.history.replaceState(null, '', '/');
});

const id = (n: number) => `${HOST_A}-${n}`;
const NEXT_ARM_ID = '22222222-2222-4222-8222-222222222222';
const IPC_PREFIX = "Error invoking remote method 'monitor:save-registry': Error: ";
/** A valid opaque task ID that contains another structured error code. */
const COLLIDING_ID = 'worker-HOST_UNREACHABLE_RECONCILE:8';
const FLOW = 'flow-cifar10';

function details(
  restores: { hostId: string; taskId: string; armId: string }[],
  transfers: { hostId: string; taskId: string; previousArmId: string; nextArmId: string }[],
) {
  return JSON.stringify({ unresolvedRestores: restores, unresolvedTransfers: transfers });
}

/** The validated SSH fixture (comma-containing second entry) with an enabled server rule. */
function serverRuleRegistry(overrides: Partial<AutoStartConfig> = {}): Registry {
  const registry = structuredClone(testRegistry);
  registry.tasks[0] = {
    ...registry.tasks[0]!,
    entryPaths: ['train.py', 'runs/set,a/train.py'],
    autoStart: {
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
        entryPath: 'train.py',
        cwd: '/data2/cy/xzn/Code/Flow_Matching',
        arguments: '',
        logSourceId: 'flow-log',
      },
      ...overrides,
    },
  };
  return validateRegistry(registry);
}

/** The backend's confirmed refusal: everything is saved except the task keeps `kept` (rule and arm). */
function keeping(kept: Map<string, Partial<Registry['tasks'][number]>>) {
  return async (next: Registry) => ({
    ...structuredClone(next),
    tasks: next.tasks.map((task) => (kept.has(task.taskId) ? { ...task, ...structuredClone(kept.get(task.taskId)!) } : task)),
  });
}

function renderEditor(
  registry: Registry,
  options: { locale?: Locale; onSave?: (next: Registry) => Promise<Registry>; withNotice?: boolean } = {},
) {
  const onSave = vi.fn(options.onSave ?? (async (next: Registry) => next));
  const onSaved = vi.fn();
  const onSaveNotice = vi.fn((_notice: RegistryMutationNotice) => undefined);
  const onSaveWarning = vi.fn();
  render(
    <I18nProvider locale={options.locale ?? 'zh-CN'}>
      <TaskEditor
        registry={registry}
        task={registry.tasks[0]!}
        hostId="lab-campus"
        existingGroups={['Sweep B']}
        onClose={vi.fn()}
        onSave={onSave}
        onSaved={onSaved}
        onSaveWarning={onSaveWarning}
        onSaveNotice={options.withNotice === false ? undefined : onSaveNotice}
        onReload={vi.fn(async () => registry)}
        onOpenSettings={vi.fn()}
      />
    </I18nProvider>,
  );
  return { onSave, onSaved, onSaveNotice, onSaveWarning };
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

function mountApp(
  input: { registry: Registry; snapshot?: MonitorSnapshot },
  preferences: Preferences = { theme: 'light', locale: 'zh-CN' },
) {
  const api = createControlledMockApi({ registry: input.registry, snapshot: input.snapshot, preferences });
  const save = vi.spyOn(api, 'saveRegistry');
  window.monitor = api;
  render(<App />);
  return { api, save };
}

async function selectFirstThree() {
  fireEvent.click(await screen.findByRole('button', { name: '进入多选模式' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 A Worker 1' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 A Worker 3' }), { shiftKey: true });
  return screen.getByRole('toolbar', { name: '批量操作' });
}

function noticeFor(title: string): HTMLElement {
  return screen.getByText(title).closest('.batch-result-notice') as HTMLElement;
}

describe('AUD-42 a refused single-task auto-start edit is reported, never shown as applied', () => {
  it('closes the editor and shows a window notice when the backend keeps the previous rule and arm', async () => {
    const registry = serverRuleRegistry();
    const original = structuredClone(registry.tasks[0]!.autoStart!);
    const { save } = mountApp({ registry });
    save.mockImplementationOnce(keeping(new Map([[FLOW, { autoStart: original }]])));
    fireEvent.click(await screen.findByRole('button', { name: 'Flow Matching (CIFAR-10)的任务菜单' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑任务' }));
    const dialog = screen.getByRole('dialog', { name: '编辑任务' });
    fireEvent.change(within(dialog).getByLabelText('空闲等待（秒）'), { target: { value: '120' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存更改' }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const sent = save.mock.calls[0]![0].tasks[0]!.autoStart!;
    expect(sent.idleSeconds).toBe(120);
    expect(sent.armId).not.toBe(ORIGINAL_ARM_ID);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑任务' })).toBeNull());

    const notice = noticeFor('自动启动设置未应用，原规则保持不变');
    expect(notice.className).toContain('alert-warning');
    expect(notice.getAttribute('data-notice-action')).toBe('edit');
    // A confirmed refusal, never worded as an unresolved guard transfer.
    expect(notice.getAttribute('data-reconcile-code')).toBeNull();
    expect(notice.textContent).toContain('本次请求的自动启动设置已跳过：原有的自动启动规则与激活批次保持不变');
    expect(notice.textContent).not.toContain('也保持原样');
    const list = within(notice).getByRole('list', { name: '自动启动设置未应用的任务' });
    expect(list.textContent).toContain('Flow Matching (CIFAR-10)');
    expect(list.textContent).toContain(FLOW);
    expect(list.textContent).toContain('Lab Campus (SSH)');

    fireEvent.click(within(notice).getByRole('button', { name: '知道了' }));
    expect(screen.queryByText('自动启动设置未应用，原规则保持不变')).toBeNull();

    // The same edit accepted by the backend closes without any notice.
    fireEvent.click(screen.getByRole('button', { name: 'Flow Matching (CIFAR-10)的任务菜单' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑任务' }));
    const again = screen.getByRole('dialog', { name: '编辑任务' });
    expect((within(again).getByLabelText('空闲等待（秒）') as HTMLInputElement).value).toBe('60');
    fireEvent.change(within(again).getByLabelText('空闲等待（秒）'), { target: { value: '120' } });
    fireEvent.click(within(again).getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑任务' })).toBeNull());
    expect(document.querySelector('.batch-result-notice')).toBeNull();
  });

  it('hands the notice to the window, flags a kept launch scope, and stays open when no window notice is wired', async () => {
    const registry = serverRuleRegistry();
    const original = structuredClone(registry.tasks[0]!);
    // An output-log move the backend refuses keeps the whole previous launch scope.
    const first = renderEditor(registry, { onSave: keeping(new Map([[FLOW, original]])) });
    fireEvent.change(screen.getByLabelText('日志路径'), { target: { value: '/data2/cy/xzn/Code/Flow_Matching/new.log' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(first.onSaved).toHaveBeenCalledTimes(1));
    expect(first.onSaveNotice).toHaveBeenCalledWith({
      kind: 'guard_refresh_skipped',
      action: 'edit',
      requestedCount: 1,
      tasks: [{ taskId: FLOW, label: 'Flow Matching (CIFAR-10)', hostLabel: 'Lab Campus (SSH)' }],
      scopeKept: true,
    });
    expect(first.onSaveWarning).not.toHaveBeenCalled();
    cleanup();

    // Without a window notice the editor keeps itself open with the localized warning (en-US).
    const second = renderEditor(registry, {
      locale: 'en-US',
      withNotice: false,
      onSave: keeping(new Map([[FLOW, { autoStart: original.autoStart }]])),
    });
    fireEvent.change(screen.getByLabelText('Idle Wait (seconds)'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(second.onSave).toHaveBeenCalledTimes(1));
    const warning = await screen.findByRole('alert');
    expect(warning.className).toContain('alert-warning');
    expect(warning.textContent).toBe(
      'Auto-start settings not applied; the previous rule is unchanged: The server could not safely replace the remote wait of this task or adopt its running training, so the requested auto-start settings were skipped: its previous auto-start rule and arm remain unchanged, and training is unaffected. Edit them again later.',
    );
    expect(second.onSaved).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Edit Task' })).toBeDefined();
  });

  it('does not report a skip for edits that keep the rule or that the backend applied', async () => {
    const registry = serverRuleRegistry();
    // Group-only edit: the rule is untouched, so a saved rule equal to the previous one is no skip.
    const groupOnly = renderEditor(registry);
    fireEvent.change(screen.getByRole('combobox', { name: '训练组（选填）' }), { target: { value: 'Sweep B' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(groupOnly.onSaved).toHaveBeenCalledTimes(1));
    expect(groupOnly.onSaveNotice).not.toHaveBeenCalled();
    cleanup();

    // A disable keeps the arm; the backend applying it is no skip either.
    const disable = renderEditor(registry);
    const section = screen.getByRole('region', { name: 'GPU 空闲自动启动' });
    fireEvent.click(within(section).getByLabelText('启用'));
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(disable.onSaved).toHaveBeenCalledTimes(1));
    expect(disable.onSave.mock.calls[0]![0].tasks[0]!.autoStart).toMatchObject({ enabled: false, armId: ORIGINAL_ARM_ID });
    expect(disable.onSaveNotice).not.toHaveBeenCalled();
  });

  it('checks a force-local save too', async () => {
    const registry = serverRuleRegistry();
    const original = structuredClone(registry.tasks[0]!.autoStart!);
    const onSave = vi
      .fn<(next: Registry, options?: unknown) => Promise<Registry>>()
      .mockRejectedValueOnce(new Error(`${IPC_PREFIX}HOST_UNREACHABLE_RECONCILE:1`))
      .mockImplementationOnce(keeping(new Map([[FLOW, { autoStart: original }]])));
    const editor = renderEditor(registry, { onSave });
    fireEvent.change(screen.getByLabelText('空闲等待（秒）'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    const confirm = await screen.findByRole('alertdialog', { name: '宿主当前失联，是否强制本地保存？' });
    fireEvent.click(within(confirm).getByRole('button', { name: '确认本地保存并登记补发' }));
    await waitFor(() => expect(editor.onSaved).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[1]![1]).toEqual({ forceLocal: true });
    expect(editor.onSaveNotice).toHaveBeenCalledTimes(1);
    expect(editor.onSaveNotice.mock.calls[0]![0]).toMatchObject({ kind: 'guard_refresh_skipped', action: 'edit', scopeKept: false });
  });
});

describe('AUD-42 a refused re-arm of a non-running task is reported', () => {
  it('lists a completed worker whose arm the backend kept (batch re-arm without guard refresh)', async () => {
    const input = mixedFleet();
    const original = new Map(input.registry.tasks.map((task) => [task.taskId, { autoStart: structuredClone(task.autoStart) }]));
    const { save } = mountApp(input);
    save.mockImplementationOnce(keeping(new Map([[id(2), original.get(id(2))!]])));
    const bar = await selectFirstThree();
    fireEvent.click(within(bar).getByRole('button', { name: '重新激活自动启动' }));
    const dialog = screen.getByRole('dialog', { name: '重新激活自动启动' });
    fireEvent.click(within(dialog).getByRole('button', { name: '重新激活 2 项' }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![1]).toBeUndefined();
    expect(save.mock.calls[0]![0].tasks.find((task) => task.taskId === id(2))!.autoStart!.armId).not.toBe(ORIGINAL_ARM_ID);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '重新激活自动启动' })).toBeNull());

    const notice = noticeFor('1 / 2 个任务未能重新激活');
    expect(notice.getAttribute('data-notice-action')).toBe('rearm');
    expect(notice.textContent).toContain('已跳过本次重新激活：它们原有的规则与激活批次保持不变');
    const list = within(notice).getByRole('list', { name: '未能重新激活的任务' });
    expect(list.textContent).toContain('A Worker 2');
    expect(list.textContent).toContain(id(2));
    expect(list.textContent).toContain('Lab Campus');
    expect(list.textContent).not.toContain('A Worker 1');
    expect(screen.queryByText(/运行中任务的守护未刷新/)).toBeNull();
  });

  it('reports refused running guard refreshes and refused idle re-arms as separate lists', async () => {
    const input = mixedFleet();
    const original = new Map(input.registry.tasks.map((task) => [task.taskId, { autoStart: structuredClone(task.autoStart) }]));
    const { save } = mountApp(input);
    save.mockImplementationOnce(keeping(new Map([[id(2), original.get(id(2))!], [id(3), original.get(id(3))!]])));
    const bar = await selectFirstThree();
    fireEvent.click(within(bar).getByRole('button', { name: '重新激活自动启动' }));
    const dialog = screen.getByRole('dialog', { name: '重新激活自动启动' });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /同时刷新运行中任务的远端守护/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '重新激活 3 项' }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![1]).toEqual({ guardRefreshTaskIds: [id(3)] });
    const notice = noticeFor('1 / 1 个运行中任务的守护未刷新');
    expect(within(notice).getByText('1 / 2 个任务未能重新激活')).toBeDefined();
    const guard = within(notice).getByRole('list', { name: '未刷新守护的任务' });
    expect(guard.textContent).toContain('A Worker 3');
    expect(guard.textContent).not.toContain('A Worker 2');
    const idle = within(notice).getByRole('list', { name: '未能重新激活的任务' });
    expect(idle.textContent).toContain('A Worker 2');
    expect(idle.textContent).not.toContain('A Worker 3');
    expect(idle.textContent).not.toContain('A Worker 1');
  });

  it.each([
    { state: 'committed', title: '配置已保存，但远端守护状态尚未确认', dialogOpen: false },
    { state: 'aborted', title: '修改未保存（已中止），远端守护状态未确认', dialogOpen: true },
  ])('keeps an unknown $state outcome separate from a refusal', async ({ state, title, dialogOpen }) => {
    const { save } = mountApp(mixedFleet());
    const transfer = { hostId: HOST_A, taskId: id(2), previousArmId: ORIGINAL_ARM_ID, nextArmId: NEXT_ARM_ID };
    save.mockRejectedValueOnce(new Error(`${IPC_PREFIX}GUARD_TRANSFER_UNRESOLVED:1:${state}:${details([], [transfer])}`));
    const bar = await selectFirstThree();
    fireEvent.click(within(bar).getByRole('button', { name: '重新激活自动启动' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '重新激活自动启动' })).getByRole('button', { name: '重新激活 2 项' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const notice = (await screen.findByText(title)).closest('.batch-result-notice') as HTMLElement;
    expect(notice.getAttribute('data-reconcile-state')).toBe(state);
    expect(screen.queryByText(/未能重新激活|守护未刷新/)).toBeNull();
    if (dialogOpen) expect(screen.getByRole('dialog', { name: '重新激活自动启动' })).toBeDefined();
    else await waitFor(() => expect(screen.queryByRole('dialog', { name: '重新激活自动启动' })).toBeNull());
  });

  it('reports a refused re-arm from the cockpit attention strip', async () => {
    const input = buildCampaign();
    const failed = input.snapshot.tasks.find((task) => task.taskId === `${HOST_B}-8`)!;
    failed.lifecycle = 'failed';
    failed.terminalSummary = 'exit code 1';
    const registration = input.registry.tasks.find((task) => task.taskId === failed.taskId)!;
    registration.autoStart = sshAutoStart(input.registry, failed.taskId, { enabled: false });
    const { save } = mountApp(input, { theme: 'light', locale: 'zh-CN', sidebarViewMode: 'group' });
    save.mockImplementationOnce(keeping(new Map([[failed.taskId, { autoStart: structuredClone(registration.autoStart) }]])));
    fireEvent.click(await screen.findByRole('button', { name: `打开训练组 ${CAMPAIGN_GROUP}` }));
    const main = await screen.findByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` });
    fireEvent.click(within(main).getByRole('button', { name: '一键重拉异常项 (1)' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const notice = (await screen.findByText('1 / 1 个任务未能重新激活')).closest('.batch-result-notice') as HTMLElement;
    expect(within(notice).getByRole('list', { name: '未能重新激活的任务' }).textContent).toContain('B Worker 8');
  });

  it('reports a refused single-task re-arm from the auto-start panel', async () => {
    const registry = serverRuleRegistry();
    const original = structuredClone(registry.tasks[0]!.autoStart!);
    const api = createControlledMockApi({ registry });
    const snapshot = await api.getSnapshot();
    snapshot.tasks[0]!.autoStart = {
      armId: ORIGINAL_ARM_ID,
      execution: 'server_tmux',
      remoteConfirmed: true,
      phase: 'countdown',
      idleElapsedSeconds: 25,
      requiredIdleSeconds: 60,
      lastCheckedAt: '2026-11-11T00:00:00Z',
      startedAt: null,
      pid: null,
      errorCode: null,
      message: null,
    };
    const { save } = mountApp({ registry, snapshot });
    save.mockImplementationOnce(keeping(new Map([[FLOW, { autoStart: original }]])));
    const panel = await screen.findByRole('region', { name: 'GPU 空闲自动启动' });
    fireEvent.click(within(panel).getByRole('button', { name: '重新等待自动启动' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const notice = (await screen.findByText('1 / 1 个任务未能重新激活')).closest('.batch-result-notice') as HTMLElement;
    expect(within(notice).getByRole('list', { name: '未能重新激活的任务' }).textContent).toContain('Flow Matching (CIFAR-10)');
  });
});

describe('AUD-44 a task ID inside the error JSON never changes the recovery action', () => {
  /** The mixed fleet with task 3 renamed to the colliding opaque ID. */
  function collidingFleet() {
    const input = mixedFleet();
    input.registry.tasks.find((task) => task.taskId === id(3))!.taskId = COLLIDING_ID;
    input.snapshot.tasks.find((task) => task.taskId === id(3))!.taskId = COLLIDING_ID;
    expect(() => validateRegistry(input.registry)).not.toThrow();
    return input;
  }

  const transfer = { hostId: HOST_A, taskId: COLLIDING_ID, previousArmId: ORIGINAL_ARM_ID, nextArmId: NEXT_ARM_ID };
  const restore = { hostId: HOST_A, taskId: COLLIDING_ID, armId: ORIGINAL_ARM_ID };

  it.each([
    {
      name: 'GUARD_TRANSFER_UNRESOLVED committed',
      message: `GUARD_TRANSFER_UNRESOLVED:1:committed:${details([], [transfer])}`,
      outcome: 'committed_unresolved',
      report: { code: 'GUARD_TRANSFER_UNRESOLVED', committed: true, taskCount: 1, transfers: [COLLIDING_ID], restores: [] as string[] },
    },
    {
      name: 'GUARD_TRANSFER_ABORTED aborted',
      message: `GUARD_TRANSFER_ABORTED:1:aborted:${details([restore], [])}`,
      outcome: 'failed',
      report: { code: 'GUARD_TRANSFER_ABORTED', committed: false, taskCount: 1, transfers: [] as string[], restores: [COLLIDING_ID] },
    },
  ])('$name stays a guard outcome', async ({ message, outcome, report }) => {
    const input = collidingFleet();
    const api = createControlledMockApi({ ...input, preferences: { theme: 'light', locale: 'zh-CN' } });
    window.monitor = api;
    vi.spyOn(api, 'saveRegistry').mockRejectedValueOnce(new Error(`${IPC_PREFIX}${message}`));
    const { result } = renderHook(() => {
      const monitor = useMonitor();
      return useRegistryMutation(monitor.updateRegistry);
    });
    await act(async () => {
      expect(await result.current.mutate(input.registry, { baseRegistry: input.registry })).toBe(outcome);
    });
    expect(result.current.pendingForceLocal).toBeNull();
    const notice = result.current.notice;
    expect(notice?.kind).toBe('reconcile_unresolved');
    if (notice?.kind !== 'reconcile_unresolved') return;
    expect(notice.report).toMatchObject({ code: report.code, committed: report.committed, taskCount: report.taskCount });
    expect(notice.report.transfers.map((task) => task.taskId)).toEqual(report.transfers);
    expect(notice.report.restores.map((task) => task.taskId)).toEqual(report.restores);
    expect(notice.report.transfers.concat(notice.report.restores).every((task) => task.label === 'A Worker 3')).toBe(true);
  });

  it('HOST_UNREACHABLE_RECONCILE takes its count from the header, never from a task ID', async () => {
    const input = collidingFleet();
    const api = createControlledMockApi({ ...input, preferences: { theme: 'light', locale: 'zh-CN' } });
    window.monitor = api;
    vi.spyOn(api, 'saveRegistry').mockRejectedValueOnce(
      new Error(`${IPC_PREFIX}HOST_UNREACHABLE_RECONCILE:2:${details([restore], [])}`),
    );
    const { result } = renderHook(() => {
      const monitor = useMonitor();
      return useRegistryMutation(monitor.updateRegistry);
    });
    await act(async () => {
      expect(await result.current.mutate(input.registry, { baseRegistry: input.registry })).toBe('force_local_pending');
    });
    expect(result.current.pendingForceLocal).toEqual({
      taskCount: 2,
      unresolvedRestores: [{ taskId: COLLIDING_ID, hostId: HOST_A, label: 'A Worker 3', hostLabel: 'Lab Campus' }],
    });
    expect(result.current.notice).toBeNull();
  });

  it('the task editor closes on a committed guard frame instead of offering a force-local save', async () => {
    const registry = serverRuleRegistry();
    const message = `${IPC_PREFIX}GUARD_TRANSFER_UNRESOLVED:1:committed:${details([], [{ ...transfer, hostId: 'lab-campus', taskId: FLOW }, transfer])}`;
    const editor = renderEditor(registry, {
      onSave: async () => {
        throw new Error(message);
      },
    });
    fireEvent.change(screen.getByLabelText('空闲等待（秒）'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(editor.onSaved).toHaveBeenCalledTimes(1));
    expect(editor.onSaveWarning).toHaveBeenCalledWith(message);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('AUD-46 a free-memory rule keeps its custom utilization cap through later single-task edits', () => {
  it('round-trips the batch 4096 MiB / 60% result through an idleSeconds-only editor save', async () => {
    const start = serverRuleRegistry({ maxUtilizationPercent: 60 });
    const plan = buildBatchPatchAutoStartRegistry(start, [FLOW], { minFreeMemoryMiB: 4096 });
    expect(plan.updatedIds).toEqual([FLOW]);
    const planned = validateRegistry(plan.registry);
    expect(planned.tasks[0]!.autoStart).toMatchObject({ minFreeMemoryMiB: 4096, maxUtilizationPercent: 60, idleSeconds: 60 });

    const editor = renderEditor(planned);
    fireEvent.change(screen.getByLabelText('空闲等待（秒）'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(editor.onSaved).toHaveBeenCalledTimes(1));
    const saved = validateRegistry(editor.onSave.mock.calls[0]![0]).tasks[0]!.autoStart!;
    expect(saved.minFreeMemoryMiB).toBe(4096);
    expect(saved.maxUtilizationPercent).toBe(60);
    expect(saved.idleSeconds).toBe(120);
    expect(saved.armId).not.toBe(planned.tasks[0]!.autoStart!.armId);
  });

  it('applies the shared lift rule only on a genuine idle_cap -> free_memory switch in the editor', async () => {
    expect([undefined, null, 0, 5, 6, 60, 100].map((cap) => freeMemoryTransitionCap(cap))).toEqual([100, 100, 100, 100, 6, 60, 100]);

    for (const [cap, expected] of [[5, 100], [60, 60]] as const) {
      const editor = renderEditor(serverRuleRegistry({ maxUtilizationPercent: cap }));
      fireEvent.click(screen.getByRole('button', { name: '最低可用显存' }));
      fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
      await waitFor(() => expect(editor.onSaved).toHaveBeenCalledTimes(1));
      const saved = editor.onSave.mock.calls[0]![0].tasks[0]!.autoStart!;
      expect(saved.minFreeMemoryMiB).toBe(12000);
      expect(saved.maxUtilizationPercent).toBe(expected);
      // The batch planner applies the same rule to the same transition.
      const batch = buildBatchPatchAutoStartRegistry(serverRuleRegistry({ maxUtilizationPercent: cap }), [FLOW], { minFreeMemoryMiB: 12000 });
      expect(batch.registry.tasks[0]!.autoStart!.maxUtilizationPercent).toBe(expected);
      cleanup();
    }

    // Already in free-memory mode with an inherited-looking stored cap: kept, not lifted.
    const kept = renderEditor(serverRuleRegistry({ minFreeMemoryMiB: 4096, maxUtilizationPercent: 5 }));
    fireEvent.change(screen.getByLabelText('空闲等待（秒）'), { target: { value: '90' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(kept.onSaved).toHaveBeenCalledTimes(1));
    expect(kept.onSave.mock.calls[0]![0].tasks[0]!.autoStart).toMatchObject({ minFreeMemoryMiB: 4096, maxUtilizationPercent: 5, idleSeconds: 90 });
  });
});
