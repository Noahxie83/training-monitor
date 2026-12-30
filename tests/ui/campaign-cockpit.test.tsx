// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../src/renderer/App';
import { GroupMonitor } from '../../src/renderer/components/GroupMonitor';
import type { DesktopApi, MonitorSnapshot } from '../../src/shared/api';
import type { Preferences, Registry } from '../../src/shared/contracts';
import { CAMPAIGN_GROUP, HOST_A, HOST_B, ORIGINAL_ARM_ID, buildCampaign, mockDesktop, sshAutoStart, withGpu } from './campaign-fixtures';
import { createControlledMockApi } from './fixtures';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { desktop?: DesktopApi }).desktop;
  window.history.replaceState(null, '', '/');
});

function mountApp(
  mutate?: (input: { registry: Registry; snapshot: MonitorSnapshot }) => void,
  preferences: Preferences = { theme: 'light', locale: 'zh-CN', sidebarViewMode: 'group' },
) {
  const input = buildCampaign();
  mutate?.(input);
  const api = createControlledMockApi({ registry: input.registry, snapshot: input.snapshot, preferences });
  const save = vi.spyOn(api, 'saveRegistry');
  const savePreferences = vi.spyOn(api, 'patchPreferences');
  window.monitor = api;
  render(<App />);
  return { api, save, savePreferences, input };
}

async function openCampaign() {
  fireEvent.click(await screen.findByRole('button', { name: `打开训练组 ${CAMPAIGN_GROUP}` }));
  return screen.findByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` });
}

describe('campaign cockpit', () => {
  it('aggregates a 16-worker cross-host campaign with deduplicated auto progress and persists the progress mode', async () => {
    const { savePreferences } = mountApp();
    const main = await openCampaign();
    expect(within(main).getByRole('heading', { name: CAMPAIGN_GROUP })).toBeDefined();
    expect(within(main).getByText('跨主机训练组')).toBeDefined();
    expect(within(main).getByRole('button', { name: '查看主机 Lab Campus' })).toBeDefined();
    expect(within(main).getByRole('button', { name: '查看主机 XJTU A100' })).toBeDefined();

    const kpis = within(main).getByRole('region', { name: '训练组概览' });
    expect(kpis.textContent).toContain('14,580 / 16,200');
    expect(kpis.textContent).toContain('90.0%');
    expect(kpis.textContent).toContain('运行 16');
    // Two host buckets render as a multi-segment progress bar.
    expect(within(main).getByRole('group', { name: '各主机进度分段' }).children).toHaveLength(2);

    fireEvent.change(within(main).getByRole('combobox', { name: '进度口径' }), { target: { value: 'sum' } });
    await waitFor(() =>
      expect(savePreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ groupProgressModesPatch: { [CAMPAIGN_GROUP]: 'sum' } }),
      ),
    );
    await waitFor(() => expect(within(main).getByRole('region', { name: '训练组概览' }).textContent).toContain('116,554 / 129,600'));
  });

  it('shows a three-segment VRAM matrix with exact GiB, group/all toggle and clickable worker chips', async () => {
    mountApp(({ snapshot }) => withGpu(snapshot));
    const main = await openCampaign();
    const matrix = within(main).getByRole('region', { name: 'GPU 矩阵' });
    expect(within(matrix).getByRole('button', { name: '仅看本组卡 (1)' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(matrix).getAllByRole('article')).toHaveLength(1);
    const card = within(matrix).getByRole('article', { name: 'Lab Campus 的 GPU 0' });
    expect(within(card).getByRole('img', { name: '本组 9.3 GiB，他人 13.0 GiB，空闲 1.7 GiB，共 24.0 GiB' })).toBeDefined();

    fireEvent.click(within(matrix).getByRole('button', { name: '显示全部卡 (2)' }));
    expect(within(matrix).getAllByRole('article')).toHaveLength(2);

    fireEvent.click(within(card).getByRole('button', { name: '定位任务 A Worker 1' }));
    const row = within(main).getByRole('checkbox', { name: '选择 A Worker 1' }).closest('tr')!;
    expect(row.className).toContain('is-highlighted');
  });

  it('re-arms failed members from the attention strip in one save and supports log peek and dismiss', async () => {
    const { save } = mountApp(({ registry, snapshot }) => {
      const failed = snapshot.tasks.find((task) => task.taskId === `${HOST_B}-8`)!;
      failed.lifecycle = 'failed';
      failed.terminalSummary = 'exit code 1';
      const registration = registry.tasks.find((task) => task.taskId === failed.taskId)!;
      registration.autoStart = sshAutoStart(registry, failed.taskId, { enabled: false });
    });
    const main = await openCampaign();
    const strip = within(main).getByRole('region', { name: '1 项需要关注' });
    expect(strip.textContent).toContain('B Worker 8');

    fireEvent.click(within(strip).getByRole('button', { name: '查看 B Worker 8 的日志' }));
    expect(within(main).getByRole('region', { name: 'B Worker 8 日志预览' })).toBeDefined();

    fireEvent.click(within(strip).getByRole('button', { name: '一键重拉异常项 (1)' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const saved = save.mock.calls[0]![0].tasks.find((task) => task.taskId === `${HOST_B}-8`)!;
    expect(saved.autoStart).toMatchObject({ enabled: true, execution: 'server_tmux' });
    expect(saved.autoStart!.armId).not.toBe(ORIGINAL_ARM_ID);
    // Other members are untouched.
    expect(save.mock.calls[0]![0].tasks.filter((task) => task.autoStart)).toHaveLength(1);

    fireEvent.click(within(strip).getByRole('button', { name: '忽略 B Worker 8 的提醒' }));
    await waitFor(() => expect(within(main).queryByRole('region', { name: '1 项需要关注' })).toBeNull());
  });

  it('previews logs inline and jumps to the full task cockpit', async () => {
    mountApp();
    const main = await openCampaign();
    expect(within(main).getByText('点击任务行或日志按钮即可在此预览日志。')).toBeDefined();
    fireEvent.click(within(main).getByRole('button', { name: '预览 A Worker 2 的日志' }));
    const drawer = within(main).getByRole('region', { name: 'A Worker 2 日志预览' });
    fireEvent.click(within(drawer).getByRole('button', { name: '收起' }));
    expect(within(main).queryByRole('region', { name: 'A Worker 2 日志预览' })).toBeNull();

    fireEvent.click(within(main).getByText('A Worker 3'));
    fireEvent.click(within(within(main).getByRole('region', { name: 'A Worker 3 日志预览' })).getByRole('button', { name: '进入完整详情' }));
    expect(await screen.findByRole('heading', { name: 'A Worker 3' })).toBeDefined();
    expect(screen.queryByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` })).toBeNull();
  });

  it('filters the worker table and syncs its checkboxes with the batch selection', async () => {
    mountApp(({ snapshot }) => {
      snapshot.tasks[0]!.lifecycle = 'completed';
      snapshot.tasks[1]!.lifecycle = 'completed';
    });
    const main = await openCampaign();
    fireEvent.click(within(main).getByRole('button', { name: '完成 2' }));
    expect(within(main).getAllByRole('checkbox', { name: /^选择 / })).toHaveLength(2);
    fireEvent.click(within(main).getByRole('checkbox', { name: '选择当前列表中的全部任务' }));
    const bar = screen.getByRole('toolbar', { name: '批量操作' });
    expect(within(bar).getByText('已选 2 项')).toBeDefined();
    fireEvent.click(within(main).getByRole('checkbox', { name: '选择 A Worker 1' }));
    expect(within(bar).getByText('已选 1 项')).toBeDefined();
  });

  it('offers one-click cleanup when every member completed and removes them in one save', async () => {
    const { save } = mountApp(({ snapshot }) => {
      for (const task of snapshot.tasks) task.lifecycle = 'completed';
    });
    const main = await openCampaign();
    const banner = within(main).getByRole('region', { name: '全部 16 个任务已完成' });
    fireEvent.click(within(banner).getByRole('button', { name: '一键清理本组已完成任务' }));
    const dialog = await screen.findByRole('dialog', { name: '删除 16 个监控任务' });
    expect(dialog.textContent).toContain('不会终止远端训练进程');
    expect(dialog.textContent).not.toContain('仍在运行');
    fireEvent.click(within(dialog).getByRole('button', { name: '删除 16 项' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].tasks).toHaveLength(0);
  });

  it('renames, disbands with group: null and selects the whole group from the menu', async () => {
    const { save } = mountApp(({ registry }) => {
      registry.tasks[0]!.autoStart = sshAutoStart(registry, registry.tasks[0]!.taskId, {
        minFreeMemoryMiB: 4096,
        gpuSharing: { groupId: 'paper-t1', maxDevices: 1, maxWorkersPerDevice: 2 },
      });
    });
    let main = await openCampaign();

    fireEvent.click(within(main).getByRole('button', { name: '训练组菜单' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '选中全组任务' }));
    expect(within(screen.getByRole('toolbar', { name: '批量操作' })).getByText('已选 16 项')).toBeDefined();

    fireEvent.click(within(main).getByRole('button', { name: '重命名训练组' }));
    const input = within(main).getByRole('textbox', { name: '重命名训练组' });
    fireEvent.change(input, { target: { value: '  Paper Table 2  ' } });
    fireEvent.click(within(main).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(new Set(save.mock.calls[0]![0].tasks.map((task) => task.group))).toEqual(new Set(['Paper Table 2']));
    main = await screen.findByRole('main', { name: '训练组 Paper Table 2' });

    fireEvent.click(within(main).getByRole('button', { name: '训练组菜单' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '解散训练组' }));
    const confirm = screen.getByRole('alertdialog', { name: '解散训练组 Paper Table 2' });
    fireEvent.click(within(confirm).getByRole('button', { name: '解散' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    const tasks = save.mock.calls[1]![0].tasks;
    expect(tasks.every((task) => task.group === null)).toBe(true);
    // Disband never mutates the GPU sharing group of the remote waiter.
    expect(tasks[0]!.autoStart?.gpuSharing?.groupId).toBe('paper-t1');
    expect(tasks[0]!.autoStart?.armId).toBe(ORIGINAL_ARM_ID);
    await waitFor(() => expect(screen.queryByRole('main', { name: '训练组 Paper Table 2' })).toBeNull());
  });

  it('opens the pop-out group window from the header and routes group_completed alerts', async () => {
    const openGroupWindow = vi.fn().mockResolvedValue(undefined);
    let focusGroup: ((groupId: string) => void) | null = null;
    window.desktop = mockDesktop({
      openGroupWindow,
      onFocusGroup: (listener: (groupId: string) => void) => {
        focusGroup = listener;
        return () => undefined;
      },
    });
    const { api } = mountApp(undefined, { theme: 'dark', locale: 'zh-CN' });
    await screen.findByRole('button', { name: '按训练组' });
    await waitFor(() => expect(focusGroup).not.toBeNull());
    act(() => focusGroup!(CAMPAIGN_GROUP));
    const main = await screen.findByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` });
    fireEvent.click(within(main).getByRole('button', { name: '弹出独立窗口' }));
    expect(openGroupWindow).toHaveBeenCalledWith(CAMPAIGN_GROUP);

    fireEvent.click(screen.getByRole('treeitem', { name: /A Worker 1/ }));
    await screen.findByRole('heading', { name: 'A Worker 1' });
    act(() =>
      api.emitUpdate({
        kind: 'alert',
        alert: {
          alertId: 'group-done',
          kind: 'group_completed',
          severity: 'info',
          hostId: HOST_A,
          groupId: CAMPAIGN_GROUP,
          hostIds: [HOST_A, HOST_B],
          title: '训练组已完成',
          message: 'done',
          observedAt: new Date().toISOString(),
        },
      } as never),
    );
    fireEvent.click(screen.getByRole('button', { name: '异常告警通知' }));
    fireEvent.click(await screen.findByText('训练组已完成'));
    expect(await screen.findByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` })).toBeDefined();
  });
});

describe('pop-out group window', () => {
  it('offers "Open full details" that focuses the task in the main window when the bridge supports it', async () => {
    const focusTaskInMain = vi.fn().mockResolvedValue(undefined);
    window.desktop = mockDesktop({ focusTaskInMain });
    const input = buildCampaign();
    window.monitor = createControlledMockApi({ registry: input.registry, snapshot: input.snapshot, preferences: { theme: 'light', locale: 'en-US' } });
    window.history.replaceState(null, '', `/?view=group&groupId=${encodeURIComponent(CAMPAIGN_GROUP)}`);
    render(<GroupMonitor />);

    const main = await screen.findByRole('main', { name: `Training group ${CAMPAIGN_GROUP}` });
    // `findByRole` can resolve before the cockpit's mount effects flush (under load); a pending
    // mount reset would then clear the preview opened below. Let them settle first.
    await act(async () => {});
    expect(within(main).getAllByRole('button', { name: /^Open full details of / })).toHaveLength(16);
    fireEvent.click(within(main).getByRole('button', { name: 'Open full details of A Worker 2' }));
    expect(focusTaskInMain).toHaveBeenCalledWith(`${HOST_A}-2`);

    // The inline log drawer offers the same jump.
    fireEvent.click(within(main).getByRole('button', { name: 'Preview logs of B Worker 3' }));
    const drawer = within(main).getByRole('region', { name: 'B Worker 3 log preview' });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Open full details' }));
    expect(focusTaskInMain).toHaveBeenLastCalledWith(`${HOST_B}-3`);
  });

  it('renders the selected group without popout/detail jumps and follows onGroupSelected', async () => {
    let selectGroup: ((groupId: string) => void) | null = null;
    window.desktop = mockDesktop({
      platform: 'win32',
      onGroupSelected: (listener: (groupId: string) => void) => {
        selectGroup = listener;
        return () => undefined;
      },
    });
    const input = buildCampaign();
    input.registry.tasks[15]!.group = 'Ablation';
    input.registry.tasks[14]!.group = 'Ablation';
    window.monitor = createControlledMockApi({ registry: input.registry, snapshot: input.snapshot, preferences: { theme: 'dark', locale: 'en-US' } });
    window.history.replaceState(null, '', `/?view=group&groupId=${encodeURIComponent(CAMPAIGN_GROUP)}`);
    render(<GroupMonitor />);

    const main = await screen.findByRole('main', { name: `Training group ${CAMPAIGN_GROUP}` });
    // Flush the cockpit's mount reset before opening the log preview.
    await act(async () => {});
    expect(screen.getByRole('heading', { name: 'Training group monitor' })).toBeDefined();
    expect(within(main).queryByRole('button', { name: 'Pop out' })).toBeNull();
    expect(within(main).queryAllByRole('button', { name: /Open full details/ })).toHaveLength(0);
    expect((screen.getByRole('combobox', { name: 'Switch group' }) as HTMLSelectElement).value).toBe(CAMPAIGN_GROUP);
    expect(within(main).getByRole('region', { name: 'Group overview' }).textContent).toContain('14 running');

    fireEvent.click(within(main).getByRole('button', { name: 'Preview logs of A Worker 1' }));
    expect(within(main).getByRole('region', { name: 'A Worker 1 log preview' })).toBeDefined();
    expect(within(main).queryByRole('button', { name: 'Open full details' })).toBeNull();

    await waitFor(() => expect(selectGroup).not.toBeNull());
    act(() => selectGroup!('Ablation'));
    expect(await screen.findByRole('main', { name: 'Training group Ablation' })).toBeDefined();
    expect(document.title).toContain('Ablation');
  });
});
