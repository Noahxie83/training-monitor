// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { App } from '../../src/renderer/App';
import { BatchAutoStartModal } from '../../src/renderer/components/BatchAutoStartModal';
import { I18nProvider } from '../../src/renderer/i18n';
import {
  buildBatchDisableAutoStartRegistry,
  buildBatchGroupRegistry,
  buildBatchPatchAutoStartRegistry,
  buildBatchRearmRegistry,
  buildBatchRemoveRegistry,
  snapshotLookup,
} from '../../src/renderer/utils/batch-registry';
import { validateRegistry } from '../../src/shared/validate';
import type { MonitorSnapshot } from '../../src/shared/api';
import type { Registry } from '../../src/shared/contracts';
import { CAMPAIGN_GROUP, HOST_A, ORIGINAL_ARM_ID, buildCampaign, sshAutoStart } from './campaign-fixtures';
import { createControlledMockApi } from './fixtures';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const id = (n: number) => `${HOST_A}-${n}`;

/** Campaign with a mix of auto-start shapes on host A plus one local-host task. */
function mixedFleet() {
  const input = buildCampaign();
  const { registry, snapshot } = input;
  const task = (n: number) => registry.tasks.find((item) => item.taskId === id(n))!;
  // 1: idle-cap (default util 5), disabled; 2: free-mem sharing; 3: idle-cap (default util 5) enabled; 4: no auto-start
  task(1).autoStart = sshAutoStart(registry, id(1), { enabled: false, maxUtilizationPercent: 5 });
  task(2).autoStart = sshAutoStart(registry, id(2), {
    maxUtilizationPercent: 100,
    minFreeMemoryMiB: 4096,
    gpuSharing: { groupId: 'paper-t1', maxDevices: 1, maxWorkersPerDevice: 2 },
  });
  task(3).autoStart = sshAutoStart(registry, id(3), { maxUtilizationPercent: 5 });
  // 5: local host task with an (inactive) auto-start config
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

describe('batch registry planners', () => {
  it('patches auto-start tri-state: raises idle-cap utilization, preserves enabled, skips ineligible, re-arms only changes', () => {
    const { registry } = mixedFleet();
    const plan = buildBatchPatchAutoStartRegistry(registry, [id(1), id(2), id(3), id(4), id(5), 'ghost'], { minFreeMemoryMiB: 8000 });
    expect(plan.updatedIds).toEqual([id(1), id(2), id(3)]);
    expect(plan.utilizationRaisedIds).toEqual([id(1), id(3)]);
    expect(plan.skipped).toEqual(
      expect.arrayContaining([
        { taskId: 'ghost', reason: 'missing' },
        { taskId: id(4), reason: 'no_autostart' },
        { taskId: id(5), reason: 'not_ssh' },
      ]),
    );
    const next = new Map(plan.registry.tasks.map((task) => [task.taskId, task]));
    expect(next.get(id(1))!.autoStart).toMatchObject({ enabled: false, minFreeMemoryMiB: 8000, maxUtilizationPercent: 100 });
    expect(next.get(id(3))!.autoStart).toMatchObject({ enabled: true, maxUtilizationPercent: 100 });
    expect(next.get(id(1))!.autoStart!.armId).not.toBe(ORIGINAL_ARM_ID);
    expect(next.get(id(5))).toBe(registry.tasks.find((task) => task.taskId === id(5)));
    // Blank fields stay untouched and the result passes the shared registry validator.
    expect(next.get(id(2))!.autoStart!.gpuSharing).toEqual({ groupId: 'paper-t1', maxDevices: 1, maxWorkersPerDevice: 2 });
    expect(() => validateRegistry(plan.registry)).not.toThrow();

    const unchanged = buildBatchPatchAutoStartRegistry(plan.registry, [id(1), id(2)], { minFreeMemoryMiB: 8000 });
    expect(unchanged.updatedIds).toEqual([]);
    expect(unchanged.unchangedIds).toEqual([id(1), id(2)]);
    expect(unchanged.registry.tasks.find((task) => task.taskId === id(1))!.autoStart!.armId).toBe(
      next.get(id(1))!.autoStart!.armId,
    );

    const sharingOnly = buildBatchPatchAutoStartRegistry(registry, [id(1), id(2)], { maxWorkersPerDevice: 4 });
    expect(sharingOnly.updatedIds).toEqual([id(2)]);
    expect(sharingOnly.skipped).toEqual([{ taskId: id(1), reason: 'no_sharing' }]);

    // maxRetries 3 is the server default, so it would be an effective no-op: use a real change.
    const mixed = buildBatchPatchAutoStartRegistry(registry, [id(1), id(2)], { maxWorkersPerDevice: 4, maxRetries: 5 });
    expect(mixed.updatedIds).toEqual([id(1), id(2)]);
    expect(mixed.sharingSkippedIds).toEqual([id(1)]);
  });

  it('re-arms auto-start while skipping running tasks by default and never touching non-SSH tasks', () => {
    const { registry, snapshot } = mixedFleet();
    const snapshots = snapshotLookup(snapshot.tasks);
    const plan = buildBatchRearmRegistry(registry, [id(1), id(3), id(4), id(5)], snapshots, { includeRunning: false });
    expect(plan.updatedIds).toEqual([id(1)]);
    expect(plan.reenabledIds).toEqual([id(1)]);
    expect(plan.skippedRunningIds).toEqual([id(3)]);
    expect(plan.skipped.map((item) => item.reason).sort()).toEqual(['no_autostart', 'not_ssh', 'running']);
    expect(plan.registry.tasks.find((task) => task.taskId === id(1))!.autoStart).toMatchObject({ enabled: true, execution: 'server_tmux' });

    const all = buildBatchRearmRegistry(registry, [id(1), id(3)], snapshots, { includeRunning: true });
    expect(all.updatedIds).toEqual([id(1), id(3)]);
    expect(all.registry.tasks.find((task) => task.taskId === id(3))!.autoStart!.armId).not.toBe(ORIGINAL_ARM_ID);
  });

  it('disables, removes and (un)groups without touching gpuSharing.groupId', () => {
    const { registry } = mixedFleet();
    const disabled = buildBatchDisableAutoStartRegistry(registry, [id(1), id(2), id(4)]);
    expect(disabled.updatedIds).toEqual([id(2)]);
    expect(disabled.skipped.map((item) => item.reason).sort()).toEqual(['already_disabled', 'no_autostart']);

    const removed = buildBatchRemoveRegistry(registry, [id(1), id(2)]);
    expect(removed.tasks).toHaveLength(registry.tasks.length - 2);

    const ungrouped = buildBatchGroupRegistry(registry, [id(2)], null);
    const task = ungrouped.tasks.find((item) => item.taskId === id(2))!;
    expect(task.group).toBeNull();
    expect(task.autoStart!.gpuSharing!.groupId).toBe('paper-t1');
    expect(task.autoStart!.armId).toBe(ORIGINAL_ARM_ID);
    expect(buildBatchGroupRegistry(registry, [id(2)], ' Sweep B ').tasks.find((item) => item.taskId === id(2))!.group).toBe('Sweep B');
    expect(() => buildBatchGroupRegistry(registry, [id(2)], '   ')).toThrow();
  });
});

describe('BatchAutoStartModal', () => {
  it('previews eligibility, validates ranges and applies only changed tasks', async () => {
    const { registry } = mixedFleet();
    const onConfirm = vi.fn();
    render(
      <I18nProvider locale="zh-CN">
        <BatchAutoStartModal
          taskIds={[id(1), id(2), id(3), id(4), id(5)]}
          registry={registry}
          busy={false}
          error={null}
          onCancel={vi.fn()}
          onConfirm={onConfirm}
        />
      </I18nProvider>,
    );
    const dialog = screen.getByRole('dialog', { name: '批量调整自动启动' });
    expect(dialog.textContent).toContain('已选 5 项，其中 3 项为 SSH 自动启动任务');
    expect(within(dialog).getByText('尚未填写任何修改。')).toBeDefined();
    const apply = within(dialog).getByRole('button', { name: '应用到 0 项' }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);

    const memory = within(dialog).getByRole('textbox', { name: /最小空闲显存/ });
    fireEvent.change(memory, { target: { value: '0' } });
    expect(within(dialog).getByText('最小空闲显存 (MiB) 需为 1–1048576 之间的整数')).toBeDefined();
    fireEvent.change(memory, { target: { value: '8000' } });
    expect(within(dialog).getByText('将更新 3 个任务并刷新其激活批次')).toBeDefined();
    expect(within(dialog).getByText(/2 个空闲阈值模式任务的利用率上限将设为 100%/)).toBeDefined();
    expect(within(dialog).getByText('1 项未配置自动启动，已跳过')).toBeDefined();
    expect(within(dialog).getByText('1 项不是 SSH 宿主任务，已跳过')).toBeDefined();

    fireEvent.change(within(dialog).getByRole('combobox', { name: '异常退出后重试' }), { target: { value: 'on' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '应用到 3 项' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const [next, meta] = onConfirm.mock.calls[0]! as [Registry, { updatedIds: string[] }];
    expect(meta.updatedIds).toEqual([id(1), id(2), id(3)]);
    const first = next.tasks.find((task) => task.taskId === id(1))!.autoStart!;
    expect(first).toMatchObject({ enabled: false, retryOnExit: true, minFreeMemoryMiB: 8000, maxUtilizationPercent: 100 });
  });

  it('renders the same flow in en-US', () => {
    const { registry } = mixedFleet();
    render(
      <I18nProvider locale="en-US">
        <BatchAutoStartModal taskIds={[id(1), id(2)]} registry={registry} busy={false} error={null} onCancel={vi.fn()} onConfirm={vi.fn()} />
      </I18nProvider>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Edit auto-start in bulk' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Max workers per GPU/ }), { target: { value: '3' } });
    expect(within(dialog).getByText('1 without GPU sharing, skipped')).toBeDefined();
    expect(within(dialog).getByRole('button', { name: 'Apply to 1' })).toBeDefined();
  });
});

describe('batch actions in the app', () => {
  function mountSelecting() {
    const input = mixedFleet();
    const api = createControlledMockApi({ registry: input.registry, snapshot: input.snapshot, preferences: { theme: 'light', locale: 'zh-CN' } });
    const save = vi.spyOn(api, 'saveRegistry');
    window.monitor = api;
    render(<App />);
    return { api, save, input };
  }

  async function selectFirstThree() {
    fireEvent.click(await screen.findByRole('button', { name: '进入多选模式' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 A Worker 1' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 A Worker 3' }), { shiftKey: true });
    const bar = screen.getByRole('toolbar', { name: '批量操作' });
    expect(within(bar).getByText('已选 3 项')).toBeDefined();
    return bar;
  }

  it('deletes the selection in one save with a status breakdown, non-kill notice and force-local retry', async () => {
    const { save } = mountSelecting();
    save.mockRejectedValueOnce(new Error('HOST_UNREACHABLE_RECONCILE:3'));
    const bar = await selectFirstThree();
    fireEvent.click(within(bar).getByRole('button', { name: '批量删除' }));
    const dialog = screen.getByRole('dialog', { name: '删除 3 个监控任务' });
    expect(dialog.textContent).toContain('已完成 1');
    expect(dialog.textContent).toContain('失败 1');
    expect(dialog.textContent).toContain('运行中 1');
    expect(dialog.textContent).toContain('仅移除监控登记，不会终止远端训练进程');
    expect(within(dialog).getByRole('alert').textContent).toContain('其中 1 个任务仍在运行');
    fireEvent.click(within(dialog).getByRole('button', { name: '删除 3 项' }));

    const confirm = await screen.findByRole('alertdialog', { name: /宿主当前失联/ });
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.click(within(confirm).getByRole('button', { name: '确认本地保存并登记补发' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![1]).toEqual({ forceLocal: true });
    expect(save.mock.calls[1]![0].tasks.map((task) => task.taskId)).not.toContain(id(2));
    expect(save.mock.calls[1]![0].tasks).toHaveLength(13);
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: '批量操作' })).toBeNull());
  });

  it('assigns an existing group or ungroups with group: null', async () => {
    const { save } = mountSelecting();
    const bar = await selectFirstThree();
    fireEvent.click(within(bar).getByRole('button', { name: '分组' }));
    let dialog = screen.getByRole('dialog', { name: '批量分组' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: '或新建训练组' }), { target: { value: 'Sweep B' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '应用分组' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const grouped = save.mock.calls[0]![0].tasks.filter((task) => task.group === 'Sweep B').map((task) => task.taskId);
    expect(grouped).toEqual([id(1), id(2), id(3)]);

    await selectFirstThree();
    fireEvent.click(within(screen.getByRole('toolbar', { name: '批量操作' })).getByRole('button', { name: '分组' }));
    dialog = screen.getByRole('dialog', { name: '批量分组' });
    expect((within(dialog).getByRole('combobox', { name: '选择已有训练组' }) as HTMLSelectElement).options.length).toBe(3);
    expect(within(dialog).getByRole('option', { name: CAMPAIGN_GROUP })).toBeDefined();
    fireEvent.click(within(dialog).getByRole('button', { name: '移出训练组' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    const tasks = save.mock.calls[1]![0].tasks;
    const task2 = tasks.find((task) => task.taskId === id(2))!;
    expect(task2.group).toBeNull();
    expect(task2.autoStart!.gpuSharing!.groupId).toBe('paper-t1');
  });

  it('re-arms with skipped running counts and an opt-in to refresh running waiters', async () => {
    const { save } = mountSelecting();
    const bar = await selectFirstThree();
    fireEvent.click(within(bar).getByRole('button', { name: '重新激活自动启动' }));
    const dialog = screen.getByRole('dialog', { name: '重新激活自动启动' });
    expect(dialog.textContent).toContain('默认跳过 1 个正在运行的任务');
    expect(dialog.textContent).toContain('1 个已停用自动启动的任务将被重新启用');
    expect(within(dialog).getByRole('button', { name: '重新激活 2 项' })).toBeDefined();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /同时刷新运行中任务的远端守护/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '重新激活 3 项' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const saved = save.mock.calls[0]![0].tasks;
    for (const n of [1, 2, 3]) {
      expect(saved.find((task) => task.taskId === id(n))!.autoStart!.armId).not.toBe(ORIGINAL_ARM_ID);
    }
  });

  it('disables auto-start only where enabled', async () => {
    const { save } = mountSelecting();
    const bar = await selectFirstThree();
    fireEvent.click(within(bar).getByRole('button', { name: '停用自动启动' }));
    const dialog = screen.getByRole('dialog', { name: '停用自动启动' });
    expect(dialog.textContent).toContain('1 项自动启动已停用，无需变更');
    fireEvent.click(within(dialog).getByRole('button', { name: '停用 2 项' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const saved = save.mock.calls[0]![0].tasks;
    expect(saved.find((task) => task.taskId === id(2))!.autoStart!.enabled).toBe(false);
    expect(saved.find((task) => task.taskId === id(3))!.autoStart!.enabled).toBe(false);
  });

  it('selects presets from the docked bar', async () => {
    mountSelecting();
    fireEvent.click(await screen.findByRole('button', { name: '进入多选模式' }));
    const bar = screen.getByRole('toolbar', { name: '批量操作' });
    fireEvent.click(within(bar).getByRole('button', { name: '快捷选择' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '全选失败' }));
    expect(within(bar).getByText('已选 1 项')).toBeDefined();
    expect((screen.getByRole('checkbox', { name: '选择 A Worker 1' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(bar).getByRole('button', { name: '快捷选择' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '全选当前主机' }));
    expect(within(bar).getByText(/已选 \d+ 项/).textContent).not.toBe('已选 1 项');
  });
});

describe('narrow layout contract', () => {
  it('wraps the global error banner so its reload action is never clipped', () => {
    const css = fs.readFileSync(path.resolve('src/renderer/styles/layout.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const block = (selector: string) => {
      const match = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
      return match?.[1] ?? '';
    };
    expect(block('.global-error-banner')).toMatch(/flex-wrap:\s*wrap/);
    expect(block('.global-error-banner > span')).toMatch(/min-width:\s*0/);
    expect(block('.global-error-banner > span')).toMatch(/overflow-wrap:\s*anywhere/);
    expect(block('.global-error-banner > .btn')).toMatch(/flex-shrink:\s*0/);
  });
});
