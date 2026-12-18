// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SettingsModal } from '../../src/renderer/components/SettingsModal';
import { TaskEditor } from '../../src/renderer/components/TaskEditor';
import { useMonitor } from '../../src/renderer/hooks/useMonitor';
import { I18nProvider } from '../../src/renderer/i18n';
import type { DesktopApi } from '../../src/shared/api';
import type { AlertEvent, Registry } from '../../src/shared/contracts';
import { mockDesktop } from './campaign-fixtures';
import { createControlledMockApi, testRegistry } from './fixtures';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { desktop?: DesktopApi }).desktop;
});

function alert(alertId: string, minutesAgo: number): AlertEvent {
  return {
    alertId,
    kind: 'cuda_oom',
    severity: 'critical',
    hostId: 'lab-campus',
    taskId: 'flow-cifar10',
    title: `OOM ${alertId}`,
    message: 'out of memory',
    observedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  };
}

let monitorState: ReturnType<typeof useMonitor> | null = null;
function Probe({ pause = false }: { pause?: boolean }) {
  monitorState = useMonitor({ pauseRegistrySync: pause });
  return (
    <output>
      {`alerts=${monitorState.alerts.length};recent=${monitorState.recentAlerts.length};dismissed=${monitorState.dismissedAlertIds.size};unread=${monitorState.unreadAlertCount};rev=${monitorState.registry?.revision ?? 'none'};error=${monitorState.registryError ? 'yes' : 'no'}`}
    </output>
  );
}

describe('useMonitor campaign wiring', () => {
  it('hydrates recent alerts deduplicated by alertId; dismiss and clear go through the desktop IPC', async () => {
    const api = createControlledMockApi();
    api.getRecentAlerts = vi.fn().mockResolvedValue([alert('a1', 2), alert('a2', 1), alert('a1', 2)]);
    window.monitor = api;
    const desktop = mockDesktop();
    window.desktop = desktop;
    render(<Probe />);
    await screen.findByText(/alerts=2;recent=2/);

    act(() => api.emitUpdate({ kind: 'alert', alert: alert('a2', 1) }));
    act(() => api.emitUpdate({ kind: 'alert', alert: alert('a3', 0) }));
    expect(screen.getByText(/alerts=/).textContent).toMatch(/alerts=3;recent=3/);

    // An explicit dismissal removes the alert from the bell and the attention history everywhere.
    act(() => monitorState!.dismissAlert('a1'));
    expect(screen.getByText(/alerts=/).textContent).toMatch(/alerts=2;recent=2;dismissed=1/);
    expect(desktop.dismissAlert).toHaveBeenCalledWith('a1');
    // Opening the bell only marks it read.
    act(() => monitorState!.markAlertsRead());
    expect(desktop.markAlertsRead).toHaveBeenCalledTimes(1);
    expect(desktop.clearAlerts).not.toHaveBeenCalled();
    expect(screen.getByText(/alerts=/).textContent).toMatch(/alerts=2;recent=2/);
    // Clear empties the bell and the attention strip (shared history) in every window.
    act(() => monitorState!.clearAlerts());
    expect(screen.getByText(/alerts=/).textContent).toMatch(/alerts=0;recent=0;dismissed=1;unread=0/);
    expect(desktop.clearAlerts).toHaveBeenCalledTimes(1);
  });

  it('never sends state-derived attention keys to the backend alert store', async () => {
    const api = createControlledMockApi();
    api.getRecentAlerts = vi.fn().mockResolvedValue([alert('a1', 2)]);
    window.monitor = api;
    const desktop = mockDesktop();
    window.desktop = desktop;
    render(<Probe />);
    await screen.findByText(/alerts=1;recent=1/);
    act(() => monitorState!.dismissAlerts(['failed-incident:["flow-cifar10","run-1",null]', 'a1']));
    expect(desktop.dismissAlert).toHaveBeenCalledTimes(1);
    expect(desktop.dismissAlert).toHaveBeenCalledWith('a1');
    expect(screen.getByText(/alerts=/).textContent).toMatch(/alerts=0;recent=0;dismissed=2/);
  });

  it('applies cross-window alert broadcasts and a slower hydration never resurrects them', async () => {
    let broadcast: ((alerts: AlertEvent[]) => void) | null = null;
    const hydration: { resolve: (alerts: AlertEvent[]) => void } = { resolve: () => undefined };
    const api = createControlledMockApi();
    api.getRecentAlerts = vi.fn(() => new Promise<AlertEvent[]>((resolve) => (hydration.resolve = resolve)));
    window.monitor = api;
    window.desktop = mockDesktop({
      onAlertsChanged: (listener: (alerts: AlertEvent[]) => void) => {
        broadcast = listener;
        return () => undefined;
      },
    });
    render(<Probe />);
    await waitFor(() => expect(broadcast).not.toBeNull());
    // Another window dismissed a1 and a2: the backend publishes the remaining history.
    act(() => broadcast!([alert('a3', 0)]));
    expect(screen.getByText(/alerts=/).textContent).toMatch(/alerts=1;recent=1/);
    // The older hydration (still containing a1/a2) resolves afterwards and must not bring them back.
    await act(async () => hydration.resolve([alert('a1', 2), alert('a2', 1), alert('a3', 0)]));
    expect(screen.getByText(/alerts=/).textContent).toMatch(/alerts=1;recent=1/);
    // Another window cleared everything.
    act(() => broadcast!([]));
    expect(screen.getByText(/alerts=/).textContent).toMatch(/alerts=0;recent=0/);
  });

  it('auto-syncs external registry changes, clears a stale registry error and buffers while editing', async () => {
    let push: ((registry: Registry) => void) | null = null;
    window.desktop = mockDesktop({
      onRegistryChanged: (listener: (registry: Registry) => void) => {
        push = listener;
        return () => undefined;
      },
    });
    const api = createControlledMockApi();
    api.getRegistry = vi.fn().mockRejectedValueOnce(new Error('disk busy'));
    window.monitor = api;
    const view = render(<Probe />);
    await screen.findByText(/error=yes/);

    act(() => push!({ ...structuredClone(testRegistry), revision: 5 }));
    expect(screen.getByText(/alerts=/).textContent).toMatch(/rev=5;error=no/);
    // Older revisions never roll the registry back.
    act(() => push!({ ...structuredClone(testRegistry), revision: 4 }));
    expect(screen.getByText(/alerts=/).textContent).toContain('rev=5');

    view.rerender(<Probe pause />);
    act(() => push!({ ...structuredClone(testRegistry), revision: 7 }));
    expect(screen.getByText(/alerts=/).textContent).toContain('rev=5');
    view.rerender(<Probe />);
    await waitFor(() => expect(screen.getByText(/alerts=/).textContent).toContain('rev=7'));
  });
});

describe('task editor training group', () => {
  function renderEditor(task: Registry['tasks'][number] | null, existingGroups: string[] = []) {
    const registry = structuredClone(testRegistry);
    if (task) registry.tasks[0] = task;
    const onSave = vi.fn(async (next: Registry) => next);
    render(
      <I18nProvider locale="zh-CN">
        <TaskEditor
          registry={registry}
          task={task}
          hostId="lab-campus"
          existingGroups={existingGroups}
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

  it('keeps an explicit standalone null, writes a typed group and offers existing group names', async () => {
    const task = { ...structuredClone(testRegistry.tasks[0]!), group: null };
    const onSave = renderEditor(task, ['Paper Table 1', 'Sweep B']);
    const standalone = screen.getByRole('checkbox', { name: '强制独立（不随 GPU 共享组归组）' }) as HTMLInputElement;
    expect(standalone.checked).toBe(true);
    const input = screen.getByRole('combobox', { name: '训练组（选填）' }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect([...document.querySelectorAll('#task-editor-group-options option')].map((option) => option.getAttribute('value'))).toEqual([
      'Paper Table 1',
      'Sweep B',
    ]);
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]![0].tasks[0]!.group).toBeNull();

    fireEvent.click(standalone);
    fireEvent.change(input, { target: { value: '  Paper Table 1 ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1]![0].tasks[0]!.group).toBe('Paper Table 1');
  });

  it('omits the group when left empty so it inherits the GPU sharing group', async () => {
    const onSave = renderEditor(structuredClone(testRegistry.tasks[0]!));
    expect(screen.getByText('同组任务会在侧栏与训练组驾驶舱中聚合显示；留空则不分组。')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect('group' in onSave.mock.calls[0]![0].tasks[0]!).toBe(false);
  });
});

describe('settings group completion toggle', () => {
  function renderSettings(alerts?: { groupCompletedNotification?: boolean; enabledKinds?: AlertEvent['kind'][] }) {
    const onUpdatePreferences = vi.fn().mockResolvedValue(undefined);
    render(
      <I18nProvider locale="zh-CN">
        <SettingsModal
          isOpen
          preferences={{ theme: 'light', locale: 'zh-CN', ...(alerts ? { alerts: alerts as never } : {}) }}
          registry={structuredClone(testRegistry)}
          initialTab="alerts"
          onClose={vi.fn()}
          onUpdatePreferences={onUpdatePreferences}
          onUpdateRegistry={vi.fn(async (next: Registry) => next)}
        />
      </I18nProvider>,
    );
    return onUpdatePreferences;
  }

  it('follows training_completed until explicitly chosen and persists the choice', async () => {
    let save = renderSettings({ enabledKinds: ['cuda_oom'] });
    const toggle = () => screen.getByRole('checkbox', { name: /训练组全部完成通知/ }) as HTMLInputElement;
    expect(toggle().checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '保存告警配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect('groupCompletedNotification' in save.mock.calls[0]![0].alerts).toBe(false);

    cleanup();
    save = renderSettings();
    expect(toggle().checked).toBe(true);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: '保存告警配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].alerts.groupCompletedNotification).toBe(false);
    expect(within(document.body).getByText('同一训练组的所有任务完成时只发送一条汇总通知。')).toBeDefined();
  });
});
