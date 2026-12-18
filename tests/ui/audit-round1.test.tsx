// @vitest-environment jsdom
/**
 * Regression tests for the round-1 frontend audit findings (AUD-01 … AUD-30).
 * Each `describe` names the finding it guards.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../src/renderer/App';
import { BatchModalHost, type BatchRequest } from '../../src/renderer/components/BatchActionBar';
import { BatchAutoStartModal } from '../../src/renderer/components/BatchAutoStartModal';
import { BatchConfirmModal } from '../../src/renderer/components/BatchConfirmModal';
import { GroupMonitor } from '../../src/renderer/components/GroupMonitor';
import { TaskEditor } from '../../src/renderer/components/TaskEditor';
import { TaskFleetTree } from '../../src/renderer/components/TaskFleetTree';
import { useMonitor } from '../../src/renderer/hooks/useMonitor';
import { useRegistryMutation } from '../../src/renderer/hooks/useRegistryMutation';
import { I18nProvider } from '../../src/renderer/i18n';
import {
  buildBatchDisableAutoStartRegistry,
  buildBatchPatchAutoStartRegistry,
  buildBatchRearmRegistry,
  guardRefreshSkippedIds,
  snapshotLookup,
} from '../../src/renderer/utils/batch-registry';
import type { DesktopApi, MonitorSnapshot } from '../../src/shared/api';
import { AutoStartController, launchConfigHash } from '../../src/launch/controller';
import { cancelChangedServerWaits, reconcileServerWaitsForRegistryChange } from '../../src/launch/reconcile';
import { validateRegistry } from '../../src/shared/validate';
import type { Transport } from '../../src/transport/types';
import type { AlertEvent, AutoStartConfig, AutoStartStatus, Preferences, Registry, SaveRegistryOptions } from '../../src/shared/contracts';
import { CAMPAIGN_GROUP, HOST_A, HOST_B, ORIGINAL_ARM_ID, buildCampaign, mockDesktop, sshAutoStart, withGpu } from './campaign-fixtures';
import { createControlledMockApi, testFlowTask, testHostConnected, testRegistry } from './fixtures';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { desktop?: DesktopApi }).desktop;
  window.history.replaceState(null, '', '/');
});

const id = (n: number) => `${HOST_A}-${n}`;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

function waitingStatus(overrides: Partial<AutoStartStatus> = {}): AutoStartStatus {
  return {
    execution: 'server_tmux',
    armId: ORIGINAL_ARM_ID,
    phase: 'waiting',
    idleElapsedSeconds: 0,
    requiredIdleSeconds: 60,
    lastCheckedAt: null,
    startedAt: null,
    pid: null,
    errorCode: null,
    message: null,
    ...overrides,
  };
}

/**
 * Host-A campaign: 1 idle-cap disabled (failed), 2 free-memory sharing (completed), 3 enabled (running), 4 none, 5 local.
 * The idle-cap rules keep the editor's default 5% cap, the only value the free-memory switch lifts.
 */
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
  registry.hosts.push({ hostId: 'local', label: 'Local', enabled: true, allowedRoots: ['/var/tmp'], target: { kind: 'local' } });
  task(5).hostId = 'local';
  task(5).autoStart = sshAutoStart(registry, id(5), { enabled: false });
  snapshot.tasks.find((item) => item.taskId === id(5))!.hostId = 'local';
  snapshot.hosts.push({ ...structuredClone(snapshot.hosts[0]!), hostId: 'local', kind: 'local' });
  const lifecycle = (n: number, value: MonitorSnapshot['tasks'][number]['lifecycle']) => {
    snapshot.tasks.find((item) => item.taskId === id(n))!.lifecycle = value;
  };
  lifecycle(1, 'failed');
  lifecycle(2, 'completed');
  lifecycle(3, 'running');
  return input;
}

function mountApp(
  input: { registry: Registry; snapshot: MonitorSnapshot } = buildCampaign(),
  preferences: Preferences = { theme: 'light', locale: 'zh-CN', sidebarViewMode: 'group' },
) {
  const api = createControlledMockApi({ registry: input.registry, snapshot: input.snapshot, preferences });
  const save = vi.spyOn(api, 'saveRegistry');
  const savePreferences = vi.spyOn(api, 'savePreferences');
  window.monitor = api;
  render(<App />);
  return { api, save, savePreferences, input };
}

async function openCampaign(label = CAMPAIGN_GROUP) {
  fireEvent.click(await screen.findByRole('button', { name: `打开训练组 ${label}` }));
  return screen.findByRole('main', { name: `训练组 ${label}` });
}

async function selectFirstThree() {
  fireEvent.click(await screen.findByRole('button', { name: '进入多选模式' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 A Worker 1' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 A Worker 3' }), { shiftKey: true });
  const bar = screen.getByRole('toolbar', { name: '批量操作' });
  expect(within(bar).getByText('已选 3 项')).toBeDefined();
  return bar;
}

function mountGroupWindow(
  input: { registry: Registry; snapshot: MonitorSnapshot },
  desktop: Partial<DesktopApi> = {},
  groupId = CAMPAIGN_GROUP,
) {
  const api = createControlledMockApi({
    registry: input.registry,
    snapshot: input.snapshot,
    preferences: { theme: 'light', locale: 'zh-CN' },
  });
  const save = vi.spyOn(api, 'saveRegistry');
  window.monitor = api;
  window.desktop = mockDesktop(desktop);
  window.history.replaceState(null, '', `/?view=group&groupId=${encodeURIComponent(groupId)}`);
  render(<GroupMonitor />);
  return { api, save };
}

describe('AUD-01 batch re-arm of running tasks requests guard refreshes and reports skipped ones', () => {
  it('plans guardRefreshTaskIds only for running tasks included on purpose', () => {
    const { registry, snapshot } = mixedFleet();
    const snapshots = snapshotLookup(snapshot.tasks);
    expect(buildBatchRearmRegistry(registry, [id(1), id(3)], snapshots, { includeRunning: false }).guardRefreshTaskIds).toEqual([]);
    const plan = buildBatchRearmRegistry(registry, [id(1), id(3)], snapshots, { includeRunning: true });
    expect(plan.updatedIds).toEqual([id(1), id(3)]);
    expect(plan.guardRefreshTaskIds).toEqual([id(3)]);
    // The backend kept the previous arm for id(3): it is reported, the adopted id(1) is not.
    const saved = structuredClone(plan.registry);
    saved.tasks.find((task) => task.taskId === id(3))!.autoStart = structuredClone(registry.tasks.find((task) => task.taskId === id(3))!.autoStart);
    expect(guardRefreshSkippedIds(registry, saved, plan.guardRefreshTaskIds)).toEqual([id(3)]);
    expect(guardRefreshSkippedIds(registry, plan.registry, plan.guardRefreshTaskIds)).toEqual([]);
  });

  it('passes guardRefreshTaskIds to saveRegistry only when "refresh running" is checked', async () => {
    const { save } = mountApp(mixedFleet(), { theme: 'light', locale: 'zh-CN' });
    const bar = await selectFirstThree();
    fireEvent.click(within(bar).getByRole('button', { name: '重新激活自动启动' }));
    let dialog = screen.getByRole('dialog', { name: '重新激活自动启动' });
    fireEvent.click(within(dialog).getByRole('button', { name: '重新激活 2 项' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![1]).toBeUndefined();

    fireEvent.click(within(screen.getByRole('toolbar', { name: '批量操作' })).getByRole('button', { name: '重新激活自动启动' }));
    dialog = screen.getByRole('dialog', { name: '重新激活自动启动' });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /同时刷新运行中任务的远端守护/ }));
    expect(dialog.textContent).toContain('将请求刷新 1 个运行中任务的远端守护');
    fireEvent.click(within(dialog).getByRole('button', { name: '重新激活 3 项' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![1]).toEqual({ guardRefreshTaskIds: [id(3)] });
  });

  it('shows the tasks whose previous arm the backend preserved', async () => {
    const input = mixedFleet();
    const original = new Map(input.registry.tasks.map((task) => [task.taskId, structuredClone(task.autoStart)]));
    const { save } = mountApp(input, { theme: 'light', locale: 'zh-CN' });
    save.mockImplementationOnce(async (next: Registry, options?: SaveRegistryOptions) => {
      const kept = new Set(options?.guardRefreshTaskIds ?? []);
      return {
        ...structuredClone(next),
        revision: next.revision + 1,
        tasks: next.tasks.map((task) => (kept.has(task.taskId) ? { ...task, autoStart: original.get(task.taskId) } : task)),
      };
    });
    const bar = await selectFirstThree();
    fireEvent.click(within(bar).getByRole('button', { name: '重新激活自动启动' }));
    const dialog = screen.getByRole('dialog', { name: '重新激活自动启动' });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /同时刷新运行中任务的远端守护/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '重新激活 3 项' }));

    const notice = (await screen.findByText('1 / 1 个运行中任务的守护未刷新')).closest('.batch-result-notice') as HTMLElement;
    const list = within(notice).getByRole('list', { name: '未刷新守护的任务' });
    expect(list.textContent).toContain('A Worker 3');
    expect(list.textContent).toContain(id(3));
    expect(list.textContent).toContain('Lab Campus');
    expect(list.textContent).not.toContain('A Worker 1');
    fireEvent.click(within(notice).getByRole('button', { name: '知道了' }));
    expect(screen.queryByText('1 / 1 个运行中任务的守护未刷新')).toBeNull();
  });
});

describe('AUD-02 group-only task edits never rotate the auto-start arm', () => {
  it('keeps an SSH rule with explicit launch.mode byte-identical when only the group changes', async () => {
    const autoStart: AutoStartConfig = {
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
        entryPath: 'torchcfm/examples/images/cifar10/train.py',
        cwd: '/data2/cy/xzn/Code/Flow_Matching',
        arguments: '',
        logSourceId: 'flow-log',
      },
    };
    const registry = structuredClone(testRegistry);
    registry.tasks[0] = { ...registry.tasks[0]!, autoStart };
    const onSave = vi.fn(async (next: Registry) => next);
    render(
      <I18nProvider locale="zh-CN">
        <TaskEditor
          registry={registry}
          task={registry.tasks[0]!}
          hostId="lab-campus"
          existingGroups={['Sweep B']}
          onClose={vi.fn()}
          onSave={onSave}
          onSaved={vi.fn()}
          onReload={vi.fn(async () => registry)}
          onOpenSettings={vi.fn()}
        />
      </I18nProvider>,
    );
    fireEvent.change(screen.getByRole('combobox', { name: '训练组（选填）' }), { target: { value: 'Sweep B' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = onSave.mock.calls[0]![0].tasks[0]!;
    expect(saved.group).toBe('Sweep B');
    // Same key order too: the launch hash serializes the rule.
    expect(JSON.stringify(saved.autoStart)).toBe(JSON.stringify(autoStart));
    expect(saved.autoStart!.launch.mode).toBe('python_script');
    expect(saved.autoStart!.armId).toBe(ORIGINAL_ARM_ID);
  });

  /** Round 2: a validated SSH task whose second entry path contains a literal comma. */
  function commaPathRegistry(): Registry {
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
      },
    };
    expect(() => validateRegistry(registry)).not.toThrow();
    return registry;
  }

  function renderEditor(registry: Registry) {
    const onSave = vi.fn(async (next: Registry) => next);
    render(
      <I18nProvider locale="zh-CN">
        <TaskEditor
          registry={registry}
          task={registry.tasks[0]!}
          hostId="lab-campus"
          existingGroups={['Sweep B']}
          onClose={vi.fn()}
          onSave={onSave}
          onSaved={vi.fn()}
          onReload={vi.fn(async () => registry)}
          onOpenSettings={vi.fn()}
        />
      </I18nProvider>,
    );
    return onSave;
  }

  it('keeps comma-containing entry paths, the launch hash and the arm identical on a group-only save', async () => {
    const registry = commaPathRegistry();
    const original = structuredClone(registry.tasks[0]!);
    const host = registry.hosts.find((item) => item.hostId === 'lab-campus')!;
    const onSave = renderEditor(registry);
    fireEvent.change(screen.getByRole('combobox', { name: '训练组（选填）' }), { target: { value: 'Sweep B' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const savedRegistry = onSave.mock.calls[0]![0];
    const saved = savedRegistry.tasks[0]!;

    expect(saved.group).toBe('Sweep B');
    expect(saved.entryPaths).toEqual(['train.py', 'runs/set,a/train.py']);
    expect(saved.entryPaths).toEqual(original.entryPaths);
    expect(launchConfigHash(host, saved)).toBe(launchConfigHash(host, original));
    expect(saved.autoStart!.armId).toBe(ORIGINAL_ARM_ID);
    // Everything but the group is the original registration, byte for byte.
    const { group: _group, ...rest } = saved;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(original));
    expect(() => validateRegistry(savedRegistry)).not.toThrow();

    // The backend reconciler therefore cancels nothing remotely.
    const transport = { cancelServerWaits: vi.fn(), cancelServerWait: vi.fn() } as unknown as Transport;
    const reconciled = await cancelChangedServerWaits(registry, savedRegistry, () => transport, new AbortController().signal);
    expect(reconciled.pendingCancels).toEqual([]);
    expect(transport.cancelServerWaits).not.toHaveBeenCalled();
    expect(transport.cancelServerWait).not.toHaveBeenCalled();
  });

  it('keeps an enabled legacy desktop rule byte-identical on a group-only save, with zero remote operations', async () => {
    // Round 3: the same validated fixture with an enabled legacy rule (`execution` omitted).
    const registry = commaPathRegistry();
    const legacy = registry.tasks[0]!.autoStart!;
    delete legacy.execution;
    legacy.gpuDeviceIds = ['GPU 0'];
    expect(() => validateRegistry(registry)).not.toThrow();
    const original = structuredClone(registry.tasks[0]!);
    const host = registry.hosts.find((item) => item.hostId === 'lab-campus')!;
    const onSave = renderEditor(registry);
    fireEvent.change(screen.getByRole('combobox', { name: '训练组（选填）' }), { target: { value: 'Sweep B' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const savedRegistry = validateRegistry(onSave.mock.calls[0]![0]);
    const saved = savedRegistry.tasks[0]!;

    expect(saved.group).toBe('Sweep B');
    // The rule is not converted: still the legacy desktop rule, enabled, with the same arm.
    expect(JSON.stringify(saved.autoStart)).toBe(JSON.stringify(original.autoStart));
    expect(saved.autoStart!.execution).toBeUndefined();
    expect(saved.autoStart!.enabled).toBe(true);
    expect(saved.autoStart!.gpuDeviceIds).toEqual(['GPU 0']);
    expect(saved.autoStart!.armId).toBe(ORIGINAL_ARM_ID);
    expect(saved.entryPaths).toEqual(['train.py', 'runs/set,a/train.py']);
    expect(launchConfigHash(host, saved)).toBe(launchConfigHash(host, original));
    const { group: _group, ...rest } = saved;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(original));

    // Zero remote operations: reconciliation neither cancels, adopts nor replaces anything, and the
    // controller still requires the explicit conversion before managing the rule on the server.
    const transport = {
      cancelServerWaits: vi.fn(),
      cancelServerWait: vi.fn(),
      refreshServerWaitGuard: vi.fn(),
      resolveServerWaitGuard: vi.fn(),
      restoreServerWait: vi.fn(),
      getServerWait: vi.fn(),
      ensureServerWait: vi.fn(),
    };
    const reconciled = await reconcileServerWaitsForRegistryChange(
      validateRegistry(registry),
      savedRegistry,
      () => transport as unknown as Transport,
      new AbortController().signal,
      {},
    );
    expect(reconciled.pendingCancels).toEqual([]);
    expect(reconciled.restores).toEqual([]);
    expect(reconciled.transfers).toEqual([]);
    expect(reconciled.registry.tasks[0]).toEqual(saved);
    const controller = new AutoStartController({ clock: Date.now, registryProvider: async () => savedRegistry });
    controller.synchronize(savedRegistry);
    await controller.evaluate(
      host,
      saved,
      {
        hostId: host.hostId,
        freshness: 'fresh',
        observedAt: new Date().toISOString(),
        phase: null,
        connection: 'connected',
        scanComplete: true,
        hostBootId: 'boot-1',
        errorCode: null,
      },
      transport as unknown as Transport,
      new AbortController().signal,
    );
    for (const operation of Object.values(transport)) expect(operation).not.toHaveBeenCalled();
  });

  it('preserves untouched comma-containing paths verbatim in a mixed (label + group) edit', async () => {
    const registry = commaPathRegistry();
    const original = structuredClone(registry.tasks[0]!);
    const host = registry.hosts.find((item) => item.hostId === 'lab-campus')!;
    const onSave = renderEditor(registry);
    fireEvent.change(screen.getByDisplayValue('Flow Matching (CIFAR-10)'), { target: { value: 'Flow Matching v2' } });
    fireEvent.change(screen.getByRole('combobox', { name: '训练组（选填）' }), { target: { value: 'Sweep B' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = onSave.mock.calls[0]![0].tasks[0]!;
    expect(saved.label).toBe('Flow Matching v2');
    expect(saved.group).toBe('Sweep B');
    expect(saved.entryPaths).toEqual(original.entryPaths);
    expect(saved.allowedDirectories).toEqual(original.allowedDirectories);
    expect(saved.checkpointDirectories).toEqual(original.checkpointDirectories);
    expect(launchConfigHash(host, saved)).toBe(launchConfigHash(host, original));
    expect(saved.autoStart!.armId).toBe(ORIGINAL_ARM_ID);
  });
});

describe('AUD-05 batch dialogs stay bound to the group they were opened for', () => {
  it('defers a main-window group switch while the cleanup dialog for group A is open', async () => {
    let selectGroup: ((groupId: string) => void) | null = null;
    const input = buildCampaign();
    input.registry.tasks[15]!.group = 'Ablation';
    input.registry.tasks[14]!.group = 'Ablation';
    for (const task of input.snapshot.tasks) task.lifecycle = 'completed';
    const { save } = mountGroupWindow(input, {
      onGroupSelected: (listener: (groupId: string) => void) => {
        selectGroup = listener;
        return () => undefined;
      },
    });
    const main = await screen.findByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` });
    fireEvent.click(within(main).getByRole('button', { name: '一键清理本组已完成任务' }));
    const dialog = await screen.findByRole('dialog', { name: '删除 14 个监控任务' });
    await waitFor(() => expect(selectGroup).not.toBeNull());

    act(() => selectGroup!('Ablation'));
    // Group A stays on screen while its dialog is open.
    expect(screen.getByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` })).toBeDefined();
    expect(screen.queryByRole('main', { name: '训练组 Ablation' })).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '删除 14 项' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].tasks.map((task) => task.group)).toEqual(['Ablation', 'Ablation']);
    // The deferred switch applies once the dialog closed.
    expect(await screen.findByRole('main', { name: '训练组 Ablation' })).toBeDefined();
  });

  it('refuses to submit a request whose source group is no longer the shown group', async () => {
    const { registry } = buildCampaign();
    const save = vi.fn(async (next: Registry) => next);
    const onClose = vi.fn();
    const request: BatchRequest = { kind: 'delete', taskIds: [id(1), id(2)], sourceGroupId: CAMPAIGN_GROUP };
    function Host({ scope }: { scope: string | null }) {
      const mutation = useRegistryMutation(save);
      return (
        <>
          <BatchModalHost
            request={request}
            registry={registry}
            snapshotTasks={[]}
            mutation={mutation}
            scopeGroupId={scope}
            onClose={onClose}
            onCompleted={vi.fn()}
          />
          <output>{mutation.error ?? ''}</output>
        </>
      );
    }
    const view = render(
      <I18nProvider locale="zh-CN">
        <Host scope={CAMPAIGN_GROUP} />
      </I18nProvider>,
    );
    view.rerender(
      <I18nProvider locale="zh-CN">
        <Host scope="Ablation" />
      </I18nProvider>,
    );
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除 2 个监控任务' })).getByRole('button', { name: '删除 2 项' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector('output')!.textContent).toContain('当前训练组已切换');
  });
});

describe('AUD-11 campaign progress honors scope and units', () => {
  it('shows session-only progress per worker (running and completed) with a scope label', async () => {
    const input = buildCampaign();
    const sessionOnly = (taskId: string, completed: number, lifecycle: 'running' | 'completed') => {
      const task = input.snapshot.tasks.find((item) => item.taskId === taskId)!;
      task.lifecycle = lifecycle;
      task.progress.global = { completedCount: null, targetCount: null, fraction: null, unit: 'step', verified: false, sourceId: null };
      task.progress.session = { completedCount: completed, targetCount: 500, fraction: completed / 500, unit: 'step', verified: true, sourceId: null };
    };
    sessionOnly(id(1), 120, 'running');
    sessionOnly(id(2), 500, 'completed');
    mountApp(input);
    const main = await openCampaign();
    const row1 = within(main).getByRole('checkbox', { name: '选择 A Worker 1' }).closest('tr')!;
    expect(row1.textContent).toContain('120 / 500 步');
    expect(row1.textContent).toContain('本次会话');
    const row2 = within(main).getByRole('checkbox', { name: '选择 A Worker 2' }).closest('tr')!;
    expect(row2.textContent).toContain('500 / 500 步');
    expect(row2.textContent).toContain('本次会话');
    // Rows with global progress carry no scope badge.
    const row3 = within(main).getByRole('checkbox', { name: '选择 A Worker 3' }).closest('tr')!;
    expect(row3.textContent).not.toContain('本次会话');
    expect(row3.textContent).toContain('10,979 / 11,200 步');
    // Session-scoped and global buckets are not summed; the note names the differing scope.
    const kpis = within(main).getByRole('region', { name: '训练组概览' });
    expect(kpis.textContent).toContain('按完成任务数');
    expect(within(kpis).getByRole('note').textContent).toContain('步 · 本次会话');
  });

  it('falls back to task completion with a mixed-units note when workers report epochs and steps', async () => {
    const input = buildCampaign();
    for (const task of input.snapshot.tasks) if (task.hostId === HOST_B) task.progress.global.unit = 'epoch';
    input.snapshot.tasks[0]!.lifecycle = 'completed';
    input.snapshot.tasks[0]!.progress.global.completedCount = 11200;
    mountApp(input);
    const main = await openCampaign();
    const kpis = within(main).getByRole('region', { name: '训练组概览' });
    expect(kpis.textContent).toContain('按完成任务数');
    expect(kpis.textContent).toContain('1 / 16 个任务');
    expect(kpis.textContent).toContain('6.3%');
    expect(within(kpis).getByRole('note').textContent).toContain('各任务进度单位或口径不一致（步, 轮）');
    // No summed epochs+steps and no rate/ETA from incompatible buckets.
    expect(kpis.textContent).not.toContain('it/s');
    expect(within(main).queryByRole('group', { name: '各主机进度分段' })).toBeNull();
  });
});

describe('AUD-13 VRAM never claims a share or free memory it cannot measure', () => {
  it('shows partial capacity when only one of two active GPUs reports its total', async () => {
    const input = buildCampaign();
    withGpu(input.snapshot);
    const host = input.snapshot.hosts.find((item) => item.hostId === HOST_A)!;
    host.gpu!.devices![1]!.memoryTotalMiB = undefined as never;
    const worker2 = input.snapshot.tasks.find((task) => task.taskId === id(2))!;
    const process = { ...structuredClone(input.snapshot.tasks[0]!.processes.main!), pid: 999, key: { hostBootId: 'boot', pid: 999, startTicks: '2' } };
    worker2.processes = { main: process, queue: null, workers: [process] };
    mountApp(input);
    const main = await openCampaign();
    const kpis = within(main).getByRole('region', { name: '训练组概览' });
    expect(kpis.textContent).toContain('容量数据不完整，无法计算占比');
    expect(kpis.textContent).not.toMatch(/\d{3,}%/);
    const card = within(main).getByRole('article', { name: 'Lab Campus 的 GPU 1' });
    expect(within(card).getByRole('img').getAttribute('aria-label')).toBe('本组 1.0 GiB，他人 0.0 GiB，空闲 未知，共 未知');
    expect(card.querySelector('.vram-segment.is-unknown')).not.toBeNull();
  });

  it('renders a card with a total but no usage/free reading as unknown, not free', async () => {
    const input = buildCampaign();
    withGpu(input.snapshot);
    const device = input.snapshot.hosts.find((item) => item.hostId === HOST_A)!.gpu!.devices![0]!;
    device.memoryUsedMiB = undefined as never;
    mountApp(input);
    const main = await openCampaign();
    const card = within(main).getByRole('article', { name: 'Lab Campus 的 GPU 0' });
    expect(within(card).getByRole('img').getAttribute('aria-label')).toBe('本组 9.3 GiB，他人 0.0 GiB，空闲 未知，共 24.0 GiB');
    const unknown = card.querySelector<HTMLElement>('.vram-segment.is-unknown')!;
    expect(unknown).not.toBeNull();
    expect(Number.parseFloat(unknown.style.width)).toBeCloseTo(61.1, 0);
    expect(card.querySelector('.vram-legend-item.is-unknown')!.textContent).toContain('空闲 未知');
    expect(card.querySelector('.vram-legend-item.is-free')).toBeNull();
    expect(within(main).getByRole('region', { name: '训练组概览' }).textContent).toContain('容量数据不完整');
  });
});

describe('AUD-15 desktop focus-task always leaves the group cockpit', () => {
  it('clears the active group for the already-selected task and for another task', async () => {
    let focusTask: ((taskId: string, hostId?: string) => void) | null = null;
    window.desktop = mockDesktop({
      onFocusTask: (listener: (taskId: string, hostId?: string) => void) => {
        focusTask = listener;
        return () => undefined;
      },
    });
    mountApp();
    fireEvent.click(await screen.findByRole('treeitem', { name: /A Worker 2/ }));
    await screen.findByRole('heading', { name: 'A Worker 2' });
    await openCampaign();
    await waitFor(() => expect(focusTask).not.toBeNull());

    act(() => focusTask!(id(2), HOST_A));
    await waitFor(() => expect(screen.queryByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` })).toBeNull());
    expect(screen.getByRole('heading', { name: 'A Worker 2' })).toBeDefined();

    await openCampaign();
    act(() => focusTask!(id(5)));
    expect(await screen.findByRole('heading', { name: 'A Worker 5' })).toBeDefined();
    expect(screen.queryByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` })).toBeNull();
  });
});

describe('AUD-17 batch patch compares effective configs and keeps explicit utilization', () => {
  it('leaves minFree 4096 / util 60 untouched when patched with 4096', () => {
    const { registry } = buildCampaign();
    registry.tasks[0]!.autoStart = sshAutoStart(registry, id(1), { minFreeMemoryMiB: 4096, maxUtilizationPercent: 60 });
    registry.tasks[1]!.autoStart = sshAutoStart(registry, id(2), { maxUtilizationPercent: 5 });
    const same = buildBatchPatchAutoStartRegistry(registry, [id(1)], { minFreeMemoryMiB: 4096 });
    expect(same.updatedIds).toEqual([]);
    expect(same.unchangedIds).toEqual([id(1)]);
    expect(same.utilizationRaisedIds).toEqual([]);
    expect(same.registry.tasks[0]!.autoStart).toEqual(registry.tasks[0]!.autoStart);

    // A real threshold change keeps the explicit utilization cap (no idle_cap -> free_memory switch).
    const changed = buildBatchPatchAutoStartRegistry(registry, [id(1)], { minFreeMemoryMiB: 8192 });
    expect(changed.updatedIds).toEqual([id(1)]);
    expect(changed.utilizationRaisedIds).toEqual([]);
    expect(changed.registry.tasks[0]!.autoStart).toMatchObject({ minFreeMemoryMiB: 8192, maxUtilizationPercent: 60 });
    expect(changed.registry.tasks[0]!.autoStart!.armId).not.toBe(ORIGINAL_ARM_ID);

    // Only the idle_cap -> free_memory switch raises the default (5%) cap to 100.
    const switched = buildBatchPatchAutoStartRegistry(registry, [id(2)], { minFreeMemoryMiB: 4096 });
    expect(switched.utilizationRaisedIds).toEqual([id(2)]);
    expect(switched.registry.tasks[1]!.autoStart!.maxUtilizationPercent).toBe(100);
  });

  it.each([
    [5, 100, true],
    [60, 60, false],
  ] as const)('first idle-cap -> free-memory 4096 transition from a %i%% cap ends at %i%%', (cap, expected, raised) => {
    const { registry } = buildCampaign();
    registry.tasks[0]!.autoStart = sshAutoStart(registry, id(1), { maxUtilizationPercent: cap });
    expect(registry.tasks[0]!.autoStart!.minFreeMemoryMiB).toBeUndefined();
    const plan = buildBatchPatchAutoStartRegistry(registry, [id(1)], { minFreeMemoryMiB: 4096 });
    expect(plan.updatedIds).toEqual([id(1)]);
    expect(plan.registry.tasks[0]!.autoStart).toMatchObject({ minFreeMemoryMiB: 4096, maxUtilizationPercent: expected });
    expect(plan.utilizationRaisedIds).toEqual(raised ? [id(1)] : []);
    expect(plan.warnings.includes('utilization_raised')).toBe(raised);
  });

  it('previews an explicitly raised 60% cap as kept (no 100% warning) in the batch dialog', () => {
    const { registry } = buildCampaign();
    registry.tasks[0]!.autoStart = sshAutoStart(registry, id(1), { maxUtilizationPercent: 60 });
    registry.tasks[1]!.autoStart = sshAutoStart(registry, id(2), { maxUtilizationPercent: 5 });
    const onConfirm = vi.fn();
    render(
      <I18nProvider locale="zh-CN">
        <BatchAutoStartModal taskIds={[id(1), id(2)]} registry={registry} busy={false} error={null} onCancel={vi.fn()} onConfirm={onConfirm} />
      </I18nProvider>,
    );
    const dialog = screen.getByRole('dialog', { name: '批量调整自动启动' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /最小空闲显存/ }), { target: { value: '4096' } });
    const raised = within(dialog).getByRole('list', { name: '利用率上限将设为 100% 的任务' });
    expect(raised.textContent).toContain('A Worker 2');
    expect(raised.textContent).not.toContain('A Worker 1');
    fireEvent.click(within(dialog).getByRole('button', { name: '应用到 2 项' }));
    const next = onConfirm.mock.calls[0]![0] as Registry;
    expect(next.tasks[0]!.autoStart).toMatchObject({ minFreeMemoryMiB: 4096, maxUtilizationPercent: 60 });
    expect(next.tasks[1]!.autoStart).toMatchObject({ minFreeMemoryMiB: 4096, maxUtilizationPercent: 100 });
  });

  it('treats server defaults as equal to omitted values', () => {
    const { registry } = buildCampaign();
    registry.tasks[0]!.autoStart = sshAutoStart(registry, id(1));
    const plan = buildBatchPatchAutoStartRegistry(registry, [id(1)], { maxRetries: 3, retryBackoffSeconds: 10, retryOnExit: false });
    expect(plan.updatedIds).toEqual([]);
    expect(plan.registry.tasks[0]!.autoStart!.armId).toBe(ORIGINAL_ARM_ID);
  });
});

describe('AUD-18 batch disable never touches non-SSH tasks', () => {
  it('skips a local task with an enabled legacy auto-start rule', () => {
    const { registry } = mixedFleet();
    const local = registry.tasks.find((task) => task.taskId === id(5))!;
    local.autoStart = { ...local.autoStart!, enabled: true };
    const plan = buildBatchDisableAutoStartRegistry(registry, [id(3), id(5)]);
    expect(plan.updatedIds).toEqual([id(3)]);
    expect(plan.skipped).toEqual([{ taskId: id(5), reason: 'not_ssh' }]);
    expect(plan.registry.tasks.find((task) => task.taskId === id(5))).toBe(local);
    expect(local.autoStart!.enabled).toBe(true);
  });
});

describe('AUD-19 delayed preference updates apply on top of the latest preferences', () => {
  it('keeps a theme switch made while a group rename was saving', async () => {
    const { save, savePreferences } = mountApp(buildCampaign(), {
      theme: 'light',
      locale: 'zh-CN',
      sidebarViewMode: 'group',
      groupProgressModes: { [CAMPAIGN_GROUP]: 'sum' },
    });
    const main = await openCampaign();
    let release!: () => void;
    save.mockImplementationOnce(
      (next: Registry) =>
        new Promise<Registry>((resolve) => {
          release = () => resolve(structuredClone(next));
        }),
    );
    fireEvent.click(within(main).getByRole('button', { name: '重命名训练组' }));
    fireEvent.change(within(main).getByRole('textbox', { name: '重命名训练组' }), { target: { value: 'Paper Table 2' } });
    fireEvent.click(within(main).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '切换到深色主题' }));
    await waitFor(() => expect(savePreferences).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'dark' })));

    await act(async () => release());
    await waitFor(() =>
      expect(savePreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({
          theme: 'dark',
          groupProgressModes: expect.objectContaining({ 'Paper Table 2': 'sum' }),
        }),
      ),
    );
    await waitFor(() => expect(document.querySelector('.app-shell')?.getAttribute('data-theme')).toBe('dark'));
  });
});

describe('AUD-20 registry results are applied monotonically', () => {
  const revision = (value: number): Registry => ({ ...structuredClone(testRegistry), revision: value });

  it('a delayed reload (rev 2) never replaces a broadcast rev 3; a delayed save never replaces a newer broadcast', async () => {
    let push: ((registry: Registry) => void) | null = null;
    window.desktop = mockDesktop({
      onRegistryChanged: (listener: (registry: Registry) => void) => {
        push = listener;
        return () => undefined;
      },
    });
    const reload = deferred<Registry>();
    const saving = deferred<Registry>();
    const api = createControlledMockApi();
    api.getRegistry = vi.fn().mockResolvedValueOnce(revision(1)).mockReturnValueOnce(reload.promise);
    api.saveRegistry = vi.fn().mockReturnValueOnce(saving.promise);
    window.monitor = api;
    const { result } = renderHook(() => useMonitor());
    await waitFor(() => expect(result.current.registry?.revision).toBe(1));

    let reloaded!: Promise<Registry>;
    act(() => {
      reloaded = result.current.reloadRegistry();
    });
    act(() => push!(revision(3)));
    expect(result.current.registry?.revision).toBe(3);
    await act(async () => {
      reload.resolve(revision(2));
      await reloaded;
    });
    expect(result.current.registry?.revision).toBe(3);
    await expect(reloaded).resolves.toMatchObject({ revision: 3 });

    let saved!: Promise<Registry>;
    act(() => {
      saved = result.current.updateRegistry(revision(3));
    });
    act(() => push!(revision(5)));
    await act(async () => {
      saving.resolve(revision(4));
      await saved;
    });
    expect(result.current.registry?.revision).toBe(5);
  });
});

describe('AUD-21 alert dismissal and clearing sync through the desktop bridge', () => {
  function oom(taskId: string, alertId = `oom-${taskId}`): AlertEvent {
    return {
      alertId,
      kind: 'cuda_oom',
      severity: 'critical',
      hostId: HOST_A,
      taskId,
      title: `OOM ${taskId}`,
      message: 'CUDA out of memory',
      observedAt: new Date().toISOString(),
      details: { runId: taskId },
    };
  }

  it('opening the bell marks read; per-item dismiss and Clear call the IPC and clear the attention strip', async () => {
    const desktop = mockDesktop();
    window.desktop = desktop;
    const { api } = mountApp();
    const main = await openCampaign();
    act(() => api.emitUpdate({ kind: 'alert', alert: oom(id(2)) }));
    act(() => api.emitUpdate({ kind: 'alert', alert: oom(id(3)) }));
    await waitFor(() => expect(within(main).getByRole('region', { name: '2 项需要关注' })).toBeDefined());

    fireEvent.click(screen.getByRole('button', { name: '异常告警通知' }));
    expect(desktop.markAlertsRead).toHaveBeenCalledTimes(1);
    expect(desktop.clearAlerts).not.toHaveBeenCalled();
    expect(within(main).getByRole('region', { name: '2 项需要关注' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: `忽略告警 OOM ${id(2)}` }));
    expect(desktop.dismissAlert).toHaveBeenCalledWith(`oom-${id(2)}`);
    expect(screen.queryByText(`OOM ${id(2)}`)).toBeNull();
    await waitFor(() => expect(within(main).getByRole('region', { name: '1 项需要关注' })).toBeDefined());

    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    expect(desktop.clearAlerts).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(within(main).queryByRole('region', { name: /项需要关注/ })).toBeNull());
    expect(screen.queryByText(`OOM ${id(3)}`)).toBeNull();
  });

  it('applies another window’s dismissals and a slower hydration does not resurrect them', async () => {
    let broadcast: ((alerts: AlertEvent[]) => void) | null = null;
    const hydration = deferred<AlertEvent[]>();
    window.desktop = mockDesktop({
      onAlertsChanged: (listener: (alerts: AlertEvent[]) => void) => {
        broadcast = listener;
        return () => undefined;
      },
    });
    const input = buildCampaign();
    const api = createControlledMockApi({
      registry: input.registry,
      snapshot: input.snapshot,
      preferences: { theme: 'light', locale: 'zh-CN', sidebarViewMode: 'group' },
    });
    api.getRecentAlerts = vi.fn(() => hydration.promise);
    window.monitor = api;
    render(<App />);
    const main = await openCampaign();
    act(() => api.emitUpdate({ kind: 'alert', alert: oom(id(2)) }));
    await waitFor(() => expect(within(main).getByRole('region', { name: '1 项需要关注' })).toBeDefined());
    await waitFor(() => expect(broadcast).not.toBeNull());

    act(() => broadcast!([]));
    await waitFor(() => expect(within(main).queryByRole('region', { name: /项需要关注/ })).toBeNull());
    await act(async () => hydration.resolve([oom(id(2))]));
    expect(within(main).queryByRole('region', { name: /项需要关注/ })).toBeNull();
  });
});

describe('AUD-22 delete confirmation explains remote wait cancellation', () => {
  it.each([
    ['zh-CN', '删除 1 个监控任务', '同时会取消这些任务在远端服务器上尚未启动的等待', '不会终止远端训练进程'],
    ['en-US', 'Remove 1 monitored tasks', 'Pending waits on the remote server', 'training that is already running is not killed'],
  ] as const)('%s', (locale, title, waits, keepsTraining) => {
    const { registry, snapshot } = buildCampaign();
    render(
      <I18nProvider locale={locale}>
        <BatchConfirmModal
          kind="delete"
          taskIds={[id(1)]}
          registry={registry}
          snapshotTasks={snapshot.tasks}
          busy={false}
          error={null}
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
        />
      </I18nProvider>,
    );
    const note = within(screen.getByRole('dialog', { name: title })).getByRole('note');
    expect(note.textContent).toContain(waits);
    expect(note.textContent).toContain(keepsTraining);
  });
});

describe('AUD-23 pop-out window surfaces registry load failures', () => {
  it('shows the error with Retry instead of an endless spinner and recovers', async () => {
    const input = buildCampaign();
    const api = createControlledMockApi({ registry: input.registry, snapshot: input.snapshot, preferences: { theme: 'light', locale: 'zh-CN' } });
    api.getRegistry = vi.fn().mockRejectedValueOnce(new Error('disk busy')).mockImplementation(async () => structuredClone(input.registry));
    window.monitor = api;
    window.desktop = mockDesktop();
    window.history.replaceState(null, '', `/?view=group&groupId=${encodeURIComponent(CAMPAIGN_GROUP)}`);
    render(<GroupMonitor />);
    const card = (await screen.findByText('无法读取监控配置')).closest('.group-monitor-empty') as HTMLElement;
    expect(card.textContent).toContain('disk busy');
    expect(screen.queryByText('正在加载训练组…')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` })).toBeDefined();
    expect(api.getRegistry).toHaveBeenCalledTimes(2);
  });
});

describe('AUD-24 failure dismissals are keyed to the failed run', () => {
  it('stays dismissed across fresh polls, resurfaces for a new run and after recovery', async () => {
    const input = buildCampaign();
    const failedId = `${HOST_B}-8`;
    const fail = (snapshot: MonitorSnapshot, runId: string, observedAt: string) => {
      const task = snapshot.tasks.find((item) => item.taskId === failedId)!;
      task.lifecycle = 'failed';
      task.terminalSummary = 'exit code 1';
      task.statusObservedAt = observedAt;
      task.progress.runId = runId;
      task.currentRun = null;
      return snapshot;
    };
    fail(input.snapshot, 'run-1', '2026-12-18T10:00:00.000Z');
    const { api } = mountApp(input);
    const main = await openCampaign();
    const strip = within(main).getByRole('region', { name: '1 项需要关注' });
    fireEvent.click(within(strip).getByRole('button', { name: '忽略 B Worker 8 的提醒' }));
    await waitFor(() => expect(within(main).queryByRole('region', { name: '1 项需要关注' })).toBeNull());

    const emit = async (snapshot: MonitorSnapshot) => {
      await act(async () => api.emitUpdate({ kind: 'snapshot', snapshot }));
    };
    // A fresh poll of the same failure (new observation time) stays dismissed.
    await emit(fail(structuredClone(input.snapshot), 'run-1', '2026-12-18T10:05:00.000Z'));
    expect(within(main).queryByRole('region', { name: '1 项需要关注' })).toBeNull();

    // A new failed run resurfaces.
    await emit(fail(structuredClone(input.snapshot), 'run-2', '2026-12-18T10:30:00.000Z'));
    const again = await within(main).findByRole('region', { name: '1 项需要关注' });
    fireEvent.click(within(again).getByRole('button', { name: '忽略 B Worker 8 的提醒' }));
    await waitFor(() => expect(within(main).queryByRole('region', { name: '1 项需要关注' })).toBeNull());

    // Recovery resets the dismissal: failing again (even the same run) resurfaces.
    const recovered = structuredClone(input.snapshot);
    const task = recovered.tasks.find((item) => item.taskId === failedId)!;
    task.lifecycle = 'running';
    task.progress.runId = 'run-2';
    await emit(recovered);
    await emit(fail(structuredClone(input.snapshot), 'run-2', '2026-12-18T11:00:00.000Z'));
    expect(await within(main).findByRole('region', { name: '1 项需要关注' })).toBeDefined();
  });
});

describe('AUD-25 waiting filter uses the shared non-running waiting predicate', () => {
  it('lists a failed worker whose auto-start is waiting under both Waiting and Failed', async () => {
    const input = buildCampaign();
    const task = input.snapshot.tasks.find((item) => item.taskId === id(2))!;
    task.lifecycle = 'failed';
    task.autoStart = waitingStatus();
    mountApp(input);
    const main = await openCampaign();
    expect(within(main).getByRole('region', { name: '训练组概览' }).textContent).toContain('等待 1');
    fireEvent.click(within(main).getByRole('button', { name: '等待 1' }));
    expect(within(main).getAllByRole('checkbox', { name: /^选择 / }).map((box) => box.getAttribute('aria-label'))).toEqual(['选择 A Worker 2']);
    fireEvent.click(within(main).getByRole('button', { name: '失败 1' }));
    expect(within(main).getAllByRole('checkbox', { name: /^选择 / }).map((box) => box.getAttribute('aria-label'))).toEqual(['选择 A Worker 2']);
  });
});

describe('AUD-26 batch previews expose the exact tasks behind every count', () => {
  it('lists updated / raised / skipped tasks with label, ID and host in the auto-start preview', () => {
    const { registry } = mixedFleet();
    render(
      <I18nProvider locale="zh-CN">
        <BatchAutoStartModal taskIds={[id(1), id(2), id(3), id(4), id(5)]} registry={registry} busy={false} error={null} onCancel={vi.fn()} onConfirm={vi.fn()} />
      </I18nProvider>,
    );
    const dialog = screen.getByRole('dialog', { name: '批量调整自动启动' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /最小空闲显存/ }), { target: { value: '8000' } });

    const updated = within(dialog).getByRole('list', { name: '受影响的任务' });
    expect([...updated.querySelectorAll('.batch-task-name')].map((node) => node.textContent)).toEqual(['A Worker 1', 'A Worker 2', 'A Worker 3']);
    expect(updated.textContent).toContain(id(1));
    expect(updated.textContent).toContain('Lab Campus');
    expect(updated.closest('details')!.querySelector('summary')).not.toBeNull();
    const raised = within(dialog).getByRole('list', { name: '利用率上限将设为 100% 的任务' });
    expect(raised.textContent).toContain('A Worker 1');
    expect(raised.textContent).toContain('A Worker 3');
    expect(raised.textContent).not.toContain('A Worker 2');

    const notSsh = within(dialog).getByRole('list', { name: '1 项不是 SSH 宿主任务，已跳过' });
    expect(notSsh.textContent).toContain('A Worker 5');
    expect(notSsh.textContent).toContain(id(5));
    expect(notSsh.textContent).toContain('Local');
    const summary = within(dialog).getByText('1 项不是 SSH 宿主任务，已跳过', { selector: 'summary span' });
    expect(summary.closest('details')).toBe(notSsh.closest('details'));
    expect(within(dialog).getByRole('list', { name: '1 项未配置自动启动，已跳过' }).textContent).toContain('A Worker 4');
  });

  it('lists affected, skipped-running and skipped-ineligible tasks in the re-arm confirmation', () => {
    const { registry, snapshot } = mixedFleet();
    render(
      <I18nProvider locale="zh-CN">
        <BatchConfirmModal
          kind="rearm"
          taskIds={[id(1), id(2), id(3), id(4), id(5)]}
          registry={registry}
          snapshotTasks={snapshot.tasks}
          busy={false}
          error={null}
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
        />
      </I18nProvider>,
    );
    const dialog = screen.getByRole('dialog', { name: '重新激活自动启动' });
    expect(within(dialog).getByRole('list', { name: '受影响的任务' }).textContent).toContain('A Worker 1');
    expect(within(dialog).getByRole('list', { name: '跳过的运行中任务' }).textContent).toContain('A Worker 3');
    expect(within(dialog).getByRole('list', { name: '将重新启用的任务' }).textContent).toContain('A Worker 1');
    expect(within(dialog).getByRole('list', { name: '1 项不是 SSH 宿主任务，已跳过' }).textContent).toContain(id(5));
    expect(within(dialog).getByRole('list', { name: '1 项未配置自动启动，已跳过' }).textContent).toContain('A Worker 4');
  });
});

describe('AUD-27 gpuSharing.maxDevices is labelled as a sharing-group limit', () => {
  it.each([
    ['zh-CN', '批量调整自动启动', /共享组最多占用 GPU 数/],
    ['en-US', 'Edit auto-start in bulk', /Max GPUs for sharing group/],
  ] as const)('%s', (locale, title, label) => {
    const { registry } = mixedFleet();
    render(
      <I18nProvider locale={locale}>
        <BatchAutoStartModal taskIds={[id(2)]} registry={registry} busy={false} error={null} onCancel={vi.fn()} onConfirm={vi.fn()} />
      </I18nProvider>,
    );
    expect(within(screen.getByRole('dialog', { name: title })).getByRole('textbox', { name: label })).toBeDefined();
  });
});

describe('AUD-28 Esc leaves multi-select consistently in both windows', () => {
  const bar = () => screen.queryByRole('toolbar', { name: '批量操作' });

  it('main window: exits from a focused checkbox, but not from text fields, while composing or with a dialog/menu open', async () => {
    mountApp();
    fireEvent.click(await screen.findByRole('button', { name: '进入多选模式' }));
    const checkbox = screen.getByRole('checkbox', { name: '选择 A Worker 1' });
    fireEvent.click(checkbox);
    expect(bar()).not.toBeNull();

    for (const make of [
      () => document.createElement('input'),
      () => document.createElement('textarea'),
      () => document.createElement('select'),
      () => {
        const editor = document.createElement('div');
        editor.setAttribute('contenteditable', 'true');
        editor.tabIndex = 0;
        return editor;
      },
    ]) {
      const field = make();
      document.body.appendChild(field);
      field.focus();
      fireEvent.keyDown(field, { key: 'Escape' });
      expect(bar()).not.toBeNull();
      field.remove();
    }

    checkbox.focus();
    fireEvent.keyDown(checkbox, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(checkbox, { key: 'Escape', keyCode: 229 });
    expect(bar()).not.toBeNull();

    fireEvent.click(within(bar()!).getByRole('button', { name: '快捷选择' }));
    expect(screen.getByRole('menu')).toBeDefined();
    fireEvent.keyDown(checkbox, { key: 'Escape' });
    expect(bar()).not.toBeNull();
    fireEvent.click(within(bar()!).getByRole('button', { name: '快捷选择' }));
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(within(bar()!).getByRole('button', { name: '批量删除' }));
    const dialog = screen.getByRole('dialog', { name: '删除 1 个监控任务' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(bar()).not.toBeNull();
    if (screen.queryByRole('dialog', { name: '删除 1 个监控任务' })) {
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    }

    checkbox.focus();
    fireEvent.keyDown(checkbox, { key: 'Escape' });
    await waitFor(() => expect(bar()).toBeNull());
    expect(screen.queryByRole('checkbox', { name: '选择 A Worker 1' })).toBeNull();
  });

  it('pop-out window: exits from a focused row checkbox but not from a text field', async () => {
    mountGroupWindow(buildCampaign());
    const main = await screen.findByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` });
    const checkbox = within(main).getByRole('checkbox', { name: '选择 A Worker 1' });
    fireEvent.click(checkbox);
    expect(bar()).not.toBeNull();

    const field = document.createElement('input');
    document.body.appendChild(field);
    field.focus();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(bar()).not.toBeNull();
    field.remove();

    checkbox.focus();
    fireEvent.keyDown(checkbox, { key: 'Escape' });
    await waitFor(() => expect(bar()).toBeNull());
    expect((within(main).getByRole('checkbox', { name: '选择 A Worker 1' }) as HTMLInputElement).checked).toBe(false);
  });
});

describe('AUD-29 Ctrl+1~9, hints and ranges follow the collapse-aware visible order', () => {
  it('moves Ctrl+1 to the first visible worker of the next group when the first group collapses', async () => {
    const input = buildCampaign();
    input.registry.tasks[15]!.group = 'Ablation';
    input.registry.tasks[14]!.group = 'Ablation';
    mountApp(input);
    await screen.findByRole('button', { name: `打开训练组 ${CAMPAIGN_GROUP}` });
    const items = () => screen.getAllByRole('treeitem');
    const firstBefore = items()[0]!;
    expect(firstBefore.getAttribute('title')).toMatch(/\(Ctrl\+1\)$/);
    const firstGroupLabel = screen.getAllByRole('button', { name: /^折叠训练组 / })[0]!.getAttribute('aria-label')!.replace('折叠训练组 ', '');
    const firstGroup = screen.getByRole('group', { name: firstGroupLabel });

    // Select a task elsewhere so Ctrl+1 has to move the selection.
    fireEvent.click(items().at(-1)!);
    fireEvent.click(within(firstGroup).getByRole('button', { name: `折叠训练组 ${firstGroupLabel}` }));

    const firstVisible = items()[0]!;
    expect(within(firstGroup).queryAllByRole('treeitem')).toHaveLength(0);
    expect(firstVisible.getAttribute('title')).toMatch(/\(Ctrl\+1\)$/);
    expect(items().filter((item) => /\(Ctrl\+1\)$/.test(item.getAttribute('title') ?? ''))).toHaveLength(1);
    const label = firstVisible.getAttribute('title')!.replace(/ \(Ctrl\+1\)$/, '');

    fireEvent.keyDown(window, { key: '1', ctrlKey: true });
    expect(await screen.findByRole('heading', { name: label })).toBeDefined();
    expect(firstVisible.getAttribute('aria-selected')).toBe('true');
  });
});

describe('AUD-30 group view always renders group sections plus the standalone section', () => {
  it('shows the standalone section even with zero groups', () => {
    render(
      <I18nProvider locale="zh-CN">
        <TaskFleetTree
          hosts={[testHostConnected]}
          hostRegistrations={testRegistry.hosts}
          tasks={[testFlowTask]}
          registrations={testRegistry.tasks}
          activeHostId="lab-campus"
          activeTaskId="flow-cifar10"
          onSelectHost={vi.fn()}
          onSelectTask={vi.fn()}
          viewMode="group"
          onChangeViewMode={vi.fn()}
          groups={[]}
        />
      </I18nProvider>,
    );
    const standalone = screen.getByRole('group', { name: '独立任务' });
    expect(within(standalone).getByRole('treeitem', { name: /Flow Matching \(CIFAR-10\)/ })).toBeDefined();
    expect(screen.getByText('暂无训练组', { exact: false })).toBeDefined();
    expect(screen.queryByRole('group', { name: /Lab Campus/ })).toBeNull();
  });
});
