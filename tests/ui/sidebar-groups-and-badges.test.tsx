// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../src/renderer/App';
import { TaskFleetTree, fleetTaskOrder } from '../../src/renderer/components/TaskFleetTree';
import { I18nProvider } from '../../src/renderer/i18n';
import { projectTaskGroups } from '../../src/shared/groups';
import type { MonitorSnapshot } from '../../src/shared/api';
import type { AutoStartStatus, Registry } from '../../src/shared/contracts';
import { CAMPAIGN_GROUP, HOST_A, HOST_B, buildCampaign, sshAutoStart } from './campaign-fixtures';
import { createControlledMockApi } from './fixtures';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function waitingStatus(overrides: Partial<AutoStartStatus>): AutoStartStatus {
  return {
    armId: '11111111-1111-4111-8111-111111111111',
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

function renderTree(
  input: { registry: Registry; snapshot: MonitorSnapshot },
  props: Partial<React.ComponentProps<typeof TaskFleetTree>> = {},
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
) {
  const { groups } = projectTaskGroups({ snapshot: input.snapshot, registry: input.registry, nowMs: Date.now() });
  const handlers = {
    onSelectTask: vi.fn(),
    onSelectGroup: vi.fn(),
    onChangeViewMode: vi.fn(),
    onToggleTaskSelection: vi.fn(),
    onQuickSelect: vi.fn(),
    onToggleSelectionMode: vi.fn(),
  };
  const view = render(
    <I18nProvider locale={locale}>
      <TaskFleetTree
        hosts={input.snapshot.hosts}
        hostRegistrations={input.registry.hosts}
        tasks={input.snapshot.tasks}
        registrations={input.registry.tasks}
        activeTaskId={null}
        activeHostId={HOST_A}
        groups={groups}
        {...handlers}
        {...props}
      />
    </I18nProvider>,
  );
  return { ...view, handlers, groups };
}

describe('sidebar training groups', () => {
  it('collapses two or more same-group tasks per host under a clickable, collapsible sub-header', () => {
    const input = buildCampaign();
    const { handlers } = renderTree(input, { viewMode: 'host' });
    const hostA = screen.getByRole('group', { name: 'Lab Campus' });
    const cluster = within(hostA).getByRole('group', { name: CAMPAIGN_GROUP });
    expect(within(cluster).getAllByRole('treeitem')).toHaveLength(8);
    expect(within(cluster).getByText('8')).toBeDefined();

    fireEvent.click(within(hostA).getByRole('button', { name: `打开训练组 ${CAMPAIGN_GROUP}` }));
    expect(handlers.onSelectGroup).toHaveBeenCalledWith(CAMPAIGN_GROUP);

    fireEvent.click(within(hostA).getByRole('button', { name: `折叠训练组 ${CAMPAIGN_GROUP}` }));
    expect(within(cluster).queryAllByRole('treeitem')).toHaveLength(0);
    expect(within(hostA).getByRole('button', { name: `展开训练组 ${CAMPAIGN_GROUP}` }).getAttribute('aria-expanded')).toBe('false');
    // Host B keeps its own expanded cluster.
    expect(within(screen.getByRole('group', { name: 'XJTU A100' })).getAllByRole('treeitem')).toHaveLength(8);
  });

  it('renders a cross-host group card with hosts, active GPUs, running/total and progress in group mode', () => {
    const input = buildCampaign();
    input.registry.tasks[15]!.group = null;
    const { handlers } = renderTree(input, { viewMode: 'group' });
    const card = screen.getByRole('button', { name: `打开训练组 ${CAMPAIGN_GROUP}` });
    expect(card.textContent).toContain('2 台主机');
    expect(card.textContent).toContain('0 卡');
    expect(card.textContent).toContain('15/15 运行');
    expect(card.textContent).toMatch(/\d+%/);
    const standalone = screen.getByRole('group', { name: '独立任务' });
    expect(within(standalone).getAllByRole('treeitem')).toHaveLength(1);
    expect(within(standalone).getByText('XJTU A100')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: `折叠训练组 ${CAMPAIGN_GROUP}` }));
    expect(within(screen.getByRole('group', { name: CAMPAIGN_GROUP })).queryAllByRole('treeitem')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '按主机' }));
    expect(handlers.onChangeViewMode).toHaveBeenCalledWith('host');
  });

  it('orders Ctrl+1~9 tasks exactly as the active sidebar mode renders them', () => {
    const input = buildCampaign();
    input.registry.tasks[0]!.group = null;
    const { groups } = projectTaskGroups({ snapshot: input.snapshot, registry: input.registry, nowMs: Date.now() });
    const grouped = fleetTaskOrder('group', input.snapshot.hosts, input.snapshot.tasks, groups).map((task) => task.taskId);
    expect(grouped.at(-1)).toBe(`${HOST_A}-1`);
    expect(new Set(grouped).size).toBe(16);
    const byHost = fleetTaskOrder('host', input.snapshot.hosts, input.snapshot.tasks, groups).map((task) => task.taskId);
    expect(byHost[0]).toBe(`${HOST_A}-1`);
  });

  it('shows orange waiting/countdown/starting badges only for enabled auto-start with retry tooltip', () => {
    const input = buildCampaign();
    const [countdown, waiting, starting, disabled] = input.snapshot.tasks.slice(8, 12);
    for (const task of [countdown, waiting, starting, disabled]) task!.lifecycle = 'queued';
    for (const registration of input.registry.tasks.slice(8, 12)) {
      registration.autoStart = sshAutoStart(input.registry, registration.taskId);
    }
    input.registry.tasks[11]!.autoStart!.enabled = false;
    countdown!.autoStart = waitingStatus({ phase: 'countdown', idleElapsedSeconds: 48, requiredIdleSeconds: 60, retryCount: 1, maxRetries: 3 });
    waiting!.autoStart = waitingStatus({ phase: 'waiting', errorCode: 'GPU_FREE_MEMORY_LOW', message: 'free memory low' });
    starting!.autoStart = waitingStatus({ phase: 'starting' });
    disabled!.autoStart = waitingStatus({ phase: 'waiting' });
    renderTree(input, { viewMode: 'host' });

    const badge = screen.getByText('倒计时 12s').closest('.task-waiting-badge') as HTMLElement;
    expect(badge.className).toContain('is-countdown');
    expect(badge.getAttribute('title')).toContain('重试 1/3');
    const waitingBadges = screen.getAllByText('等待空闲');
    expect(waitingBadges).toHaveLength(1);
    expect((waitingBadges[0]!.closest('.task-waiting-badge') as HTMLElement).getAttribute('title')).not.toContain('autoStart.errors');
    expect(screen.getByText('启动中').closest('.task-waiting-badge')).not.toBeNull();
  });

  it('supports multi-select with Shift range, Ctrl toggle and quick-select presets', () => {
    const input = buildCampaign();
    const onToggleTaskSelection = vi.fn();
    const selected = new Set([`${HOST_A}-2`]);
    const { handlers } = renderTree(input, { viewMode: 'host', selectionMode: true, selectedTaskIds: selected, onToggleTaskSelection });
    const nav = screen.getByRole('navigation');
    expect(nav.className).toBe('task-fleet-panel is-selecting');
    expect(screen.getByText('已选 1 项')).toBeDefined();
    expect((screen.getByRole('checkbox', { name: '选择 A Worker 2' }) as HTMLInputElement).checked).toBe(true);
    // No row menus while selecting.
    expect(screen.queryByRole('button', { name: 'A Worker 1的任务菜单' })).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: '选择 A Worker 5' }), { shiftKey: true });
    expect(onToggleTaskSelection).toHaveBeenLastCalledWith(`${HOST_A}-5`, expect.objectContaining({ shiftKey: true }));
    const ordered = onToggleTaskSelection.mock.calls[0]![1].orderedVisibleIds as string[];
    expect(ordered.slice(0, 3)).toEqual([`${HOST_A}-1`, `${HOST_A}-2`, `${HOST_A}-3`]);

    fireEvent.click(screen.getByRole('treeitem', { name: /B Worker 3/ }), { ctrlKey: true });
    expect(onToggleTaskSelection).toHaveBeenLastCalledWith(`${HOST_B}-3`, expect.objectContaining({ shiftKey: false }));
    expect(handlers.onSelectTask).not.toHaveBeenCalled();

    for (const [name, preset] of [['全选已完成', 'completed'], ['全选失败', 'failed'], ['全选当前主机', 'host'], ['清空', 'clear']] as const) {
      fireEvent.click(screen.getByRole('button', { name }));
      expect(handlers.onQuickSelect).toHaveBeenLastCalledWith(preset, preset === 'host' ? HOST_A : undefined);
    }
    // Header toggle and the select-bar exit button both leave selection mode.
    const exits = screen.getAllByRole('button', { name: '退出多选 (Esc)' });
    expect(exits).toHaveLength(2);
    for (const exit of exits) fireEvent.click(exit);
    expect(handlers.onToggleSelectionMode).toHaveBeenCalledTimes(2);
  });

  it('keeps the same sidebar copy in en-US', () => {
    const input = buildCampaign();
    renderTree(input, { viewMode: 'group' }, 'en-US');
    expect(screen.getByRole('button', { name: 'By group' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: `Open group ${CAMPAIGN_GROUP}` }).textContent).toContain('16/16 running');
  });
});

describe('sidebar view mode in the app', () => {
  it('persists 按训练组 in preferences, opens the campaign from the card, and Esc exits multi-select', async () => {
    const { registry, snapshot } = buildCampaign();
    const api = createControlledMockApi({ registry, snapshot });
    const savePreferences = vi.spyOn(api, 'patchPreferences');
    window.monitor = api;
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: '按训练组' }));
    await waitFor(() => expect(savePreferences).toHaveBeenCalledWith(expect.objectContaining({ sidebarViewMode: 'group' })));
    fireEvent.click(await screen.findByRole('button', { name: `打开训练组 ${CAMPAIGN_GROUP}` }));
    expect(await screen.findByRole('main', { name: `训练组 ${CAMPAIGN_GROUP}` })).toBeDefined();
    expect(screen.getByRole('button', { name: `返回训练组 ${CAMPAIGN_GROUP}` })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: '进入多选模式' }));
    expect(screen.getByRole('toolbar', { name: '批量操作' })).toBeDefined();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: '批量操作' })).toBeNull());
  });
});
