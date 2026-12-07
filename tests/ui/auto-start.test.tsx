// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../src/renderer/App';
import { AutoStartPanel } from '../../src/renderer/components/AutoStartPanel';
import { TaskCockpit } from '../../src/renderer/components/TaskCockpit';
import { I18nProvider } from '../../src/renderer/i18n';
import { createControlledMockApi, testFlowTask, testHostConnected, testRegistry } from './fixtures';
import type { AutoStartConfig, AutoStartStatus, Registry } from '../../src/shared/contracts';
import type { DesktopApi, MonitorSnapshot } from '../../src/shared/api';
const baseConfig: AutoStartConfig = { execution: 'server_tmux', enabled: true, armId: '11111111-2222-4333-8444-555555555555', gpuDeviceIds: [], idleSeconds: 60, maxUtilizationPercent: 5, maxMemoryMiB: 1024,
  launch: { pythonPath: '/usr/bin/python3', entryPath: 'torchcfm/examples/images/cifar10/train.py', cwd: '/data2/cy/xzn/Code/Flow_Matching', arguments: '', logSourceId: 'flow-log' } };
function setup(options: {
  config?: AutoStartConfig;
  phase?: 'waiting' | 'countdown' | 'blocked' | 'starting' | 'started' | 'failed';
  confirmed?: boolean;
  registry?: Registry;
  statusOverrides?: Partial<AutoStartStatus>;
} = {}) {
  const registry = options.registry ?? structuredClone(testRegistry);
  if (options.config) registry.tasks[0]!.autoStart = structuredClone(options.config);
  const task = structuredClone(testFlowTask);
  if (options.config) {
    task.autoStart = {
      armId: options.config.armId,
      execution: 'server_tmux',
      remoteConfirmed: options.confirmed ?? true,
      sessionName: 'tm-wait-' + 'a'.repeat(40),
      selectedDeviceId: 'GPU 6',
      phase: options.phase ?? 'waiting',
      idleElapsedSeconds: 25,
      requiredIdleSeconds: 60,
      lastCheckedAt: '2026-11-11T00:00:00Z',
      startedAt: options.phase === 'started' ? '2026-11-11T00:01:00Z' : null,
      pid: options.phase === 'started' ? 42 : null,
      errorCode: null,
      message: options.confirmed === false ? '连接中断，服务器上的等待可能仍在继续' : null,
      ...options.statusOverrides,
    };
  }
  const snapshot: MonitorSnapshot = { version: 1, demo: false, hosts: [structuredClone(testHostConnected)], tasks: [task], sources: [] };
  const api = createControlledMockApi({ registry, snapshot }); window.monitor = api;
  const save = vi.spyOn(api, 'saveRegistry'); render(<App />); return { save, api };
}
async function editor() {
  fireEvent.click(await screen.findByRole('button', { name: 'Flow Matching (CIFAR-10)的任务菜单' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '编辑任务' })); return screen.getByRole('dialog', { name: '编辑任务' });
}
afterEach(() => {
  cleanup();
  delete (window as { desktop?: DesktopApi }).desktop;
});
describe('remote GPU waiting interface', () => {
  it('starts off, explains tmux and all GPUs, and requires no card selection', async () => {
    setup(); const dialog = await editor(); const section = within(dialog).getByRole('region', { name: 'GPU 空闲自动启动' });
    expect((within(section).getByLabelText('启用') as HTMLInputElement).checked).toBe(false);
    expect(section.textContent).toContain('任意一张卡'); expect(section.textContent).toContain('本机关机');
    fireEvent.click(within(section).getByLabelText('启用'));
    expect((within(section).getByLabelText('空闲等待（秒）') as HTMLInputElement).value).toBe('60');
    expect((within(section).getByLabelText('最大利用率（%）') as HTMLInputElement).value).toBe('5');
    expect(within(section).queryByLabelText('GPU 编号')).toBeNull(); expect(within(section).queryByRole('checkbox', { name: /选择 GPU/ })).toBeNull();
  });
  it('saves explicit server hosting with the all-card pool', async () => {
    const { save } = setup(); const dialog = await editor(); fireEvent.click(within(dialog).getByLabelText('启用')); fireEvent.click(within(dialog).getByRole('button', { name: '保存更改' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1)); expect(save.mock.calls[0]![0].tasks[0]!.autoStart).toMatchObject({ execution: 'server_tmux', enabled: true, gpuDeviceIds: [], idleSeconds: 60 });
  });
  it('validates duration before submitting a persistent server job', async () => {
    const { save } = setup(); const dialog = await editor(); fireEvent.click(within(dialog).getByLabelText('启用')); fireEvent.change(within(dialog).getByLabelText('空闲等待（秒）'), { target: { value: '0' } });
    fireEvent.submit(dialog.querySelector('form')!); expect((await within(dialog).findByRole('alert')).textContent).toContain('1–86400'); expect(save).not.toHaveBeenCalled();
  });
  it('rejects a launch cwd outside the registered directories', async () => {
    const { save } = setup({ config: baseConfig }); const dialog = await editor(); fireEvent.change(within(dialog).getByLabelText('启动工作目录'), { target: { value: '/tmp/other' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存更改' })); expect((await within(dialog).findByRole('alert')).textContent).toContain('工作目录需位于'); expect(save).not.toHaveBeenCalled();
  });
  it('preserves the arm for an ordinary name edit', async () => {
    const { save } = setup({ config: baseConfig }); const dialog = await editor(); fireEvent.change(within(dialog).getByLabelText('任务名称'), { target: { value: 'New Label' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存更改' })); await waitFor(() => expect(save).toHaveBeenCalledTimes(1)); expect(save.mock.calls[0]![0].tasks[0]!.autoStart).toEqual(baseConfig);
  });
  it('rotates the arm when changing a server wait condition', async () => {
    const { save } = setup({ config: baseConfig }); const dialog = await editor(); fireEvent.change(within(dialog).getByLabelText('空闲等待（秒）'), { target: { value: '120' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存更改' })); await waitFor(() => expect(save).toHaveBeenCalledTimes(1)); expect(save.mock.calls[0]![0].tasks[0]!.autoStart!.armId).not.toBe(baseConfig.armId);
  });
  it('rotates the arm when moving the registered output log', async () => {
    const { save } = setup({ config: baseConfig }); const dialog = await editor(); fireEvent.change(within(dialog).getByLabelText('日志路径'), { target: { value: '/data2/cy/xzn/Code/Flow_Matching/new.log' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存更改' })); await waitFor(() => expect(save).toHaveBeenCalledTimes(1)); expect(save.mock.calls[0]![0].tasks[0]!.autoStart!.armId).not.toBe(baseConfig.armId);
  });
  it('explicitly converts an old desktop rule without silently reusing its arm while preserving GPU whitelist', async () => {
    const old = { ...baseConfig, execution: undefined, gpuDeviceIds: ['GPU 0', 'GPU 1'] }; const { save } = setup({ config: old }); const dialog = await editor();
    fireEvent.click(within(dialog).getByRole('button', { name: '保存更改' })); await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const saved = save.mock.calls[0]![0].tasks[0]!.autoStart!; expect(saved.execution).toBe('server_tmux'); expect(saved.gpuDeviceIds).toEqual(['GPU 0', 'GPU 1']); expect(saved.armId).not.toBe(old.armId);
  });
  it('shows the server candidate and single-card interval with unified -S tmux socket command', async () => {
    setup({ config: baseConfig, phase: 'countdown' }); const panel = await screen.findByRole('region', { name: 'GPU 空闲自动启动' });
    expect(panel.textContent).toContain('全部 GPU · 任意一张');
    expect(within(panel).getByLabelText('空闲倒计时').textContent).toContain('GPU 6');
    expect(panel.textContent).toContain('25s / 60s');
    expect(panel.textContent).toContain('tmux -S /tmp/training-monitor-$(id -u)/tmux.sock attach-session -t =tm-wait-');
    expect(panel.textContent).not.toContain('tmux -L training-monitor-$(id -u)');
    expect(panel.textContent).toContain('本机关机后继续等待');
  });
  it('marks disconnected server state unconfirmed without claiming a live countdown', async () => {
    setup({ config: baseConfig, phase: 'blocked', confirmed: false }); const panel = await screen.findByRole('region', { name: 'GPU 空闲自动启动' });
    expect(panel.textContent).toContain('状态待确认'); expect(panel.textContent).toContain('等待可能仍在继续'); expect(within(panel).queryByLabelText('空闲倒计时')).toBeNull();
  });
  it('keeps rearm and disable unavailable while a launch is in flight', async () => {
    setup({ config: baseConfig, phase: 'starting' }); const panel = await screen.findByRole('region', { name: 'GPU 空闲自动启动' });
    expect((within(panel).getByRole('button', { name: '重新等待自动启动' }) as HTMLButtonElement).disabled).toBe(true); expect((within(panel).getByRole('button', { name: '停用自动启动' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('rearms a fresh server job and requests cancellation when disabled', async () => {
    const { save } = setup({ config: baseConfig, phase: 'countdown' }); const panel = await screen.findByRole('region', { name: 'GPU 空闲自动启动' });
    fireEvent.click(within(panel).getByRole('button', { name: '重新等待自动启动' })); await waitFor(() => expect(save).toHaveBeenCalledTimes(1)); expect(save.mock.calls[0]![0].tasks[0]!.autoStart!.armId).not.toBe(baseConfig.armId);
    fireEvent.click(within(panel).getByRole('button', { name: '停用自动启动' })); await waitFor(() => expect(save).toHaveBeenCalledTimes(2)); expect(save.mock.calls[1]![0].tasks[0]!.autoStart!.enabled).toBe(false);
  });

  it('keeps the running PID visible alongside a supervision warning when started waiter has SERVER_WAITER_START_FAILED', async () => {
    setup({
      config: { ...baseConfig, retryOnExit: true },
      phase: 'started',
      confirmed: true,
      statusOverrides: {
        errorCode: 'SERVER_WAITER_START_FAILED',
        message: 'tmux failed',
      },
    });
    const panel = await screen.findByRole('region', { name: 'GPU 空闲自动启动' });
    const startedLine = panel.querySelector('.auto-start-note-started');
    expect(startedLine).not.toBeNull();
    expect(startedLine!.textContent).toContain('PID 42');
    expect(startedLine!.textContent).toContain('GPU 6');

    const warning = within(panel).getByRole('status');
    expect(warning.className).toContain('auto-start-note-blocked');
    expect(warning.className).not.toContain('auto-start-note-failed');
    expect(warning.textContent).toContain('无法启动服务器等待监控进程');
    expect(warning.textContent).toContain('(SERVER_WAITER_START_FAILED)');
  });

  it('preserves running PID display while showing an unconfirmed supervision warning when started with remoteConfirmed=false', async () => {
    setup({
      config: { ...baseConfig, retryOnExit: true },
      phase: 'started',
      confirmed: false,
      statusOverrides: {
        errorCode: null,
        message: null,
      },
    });
    const panel = await screen.findByRole('region', { name: 'GPU 空闲自动启动' });
    expect(panel.textContent).toContain('已启动 · 状态待确认');
    const startedLine = panel.querySelector('.auto-start-note-started');
    expect(startedLine).not.toBeNull();
    expect(startedLine!.textContent).toContain('PID 42');

    const warning = within(panel).getByRole('status');
    expect(warning.className).toContain('auto-start-note-blocked');
    expect(warning.textContent).toContain('暂无法确认服务器等待监控状态');
  });

  it('renders interpolated Chinese and English supervision repair messages for SERVER_WAITER_REPAIR_PENDING', () => {
    const status: AutoStartStatus = {
      armId: baseConfig.armId,
      execution: 'server_tmux',
      remoteConfirmed: true,
      backend: 'tmux',
      sessionName: 'tm-wait-' + 'b'.repeat(40),
      selectedDeviceId: 'GPU 2',
      phase: 'started',
      idleElapsedSeconds: 60,
      requiredIdleSeconds: 60,
      lastCheckedAt: '2026-11-11T00:02:00Z',
      startedAt: '2026-11-11T00:01:00Z',
      pid: 760501,
      errorCode: 'SERVER_WAITER_REPAIR_PENDING',
      errorParams: { attempt: 1, maxAttempts: 3 },
      message: null,
    };

    const { rerender } = render(
      <I18nProvider locale="zh-CN">
        <AutoStartPanel
          config={{ ...baseConfig, retryOnExit: true }}
          status={status}
          onConfigure={vi.fn()}
          onRearm={vi.fn()}
          onDisable={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.getByText(/PID 760501/)).toBeDefined();
    expect(screen.getByRole('status').textContent).toContain('第 1/3 次');
    expect(screen.getByRole('status').textContent).toContain('(SERVER_WAITER_REPAIR_PENDING)');

    rerender(
      <I18nProvider locale="en-US">
        <AutoStartPanel
          config={{ ...baseConfig, retryOnExit: true }}
          status={status}
          onConfigure={vi.fn()}
          onRearm={vi.fn()}
          onDisable={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.getByText(/PID 760501/)).toBeDefined();
    expect(screen.getByRole('status').textContent).toContain('attempt 1/3');
    expect(screen.getByRole('status').textContent).toContain('(SERVER_WAITER_REPAIR_PENDING)');
  });

  it('translates all standardized supervision and storage error codes in zh-CN and en-US', () => {
    const codes = [
      'SERVER_WAITER_START_FAILED',
      'SERVER_WAITER_REPAIR_EXHAUSTED',
      'SERVER_WAIT_UNCONFIRMED',
      'STATE_DISK_SPACE_LOW',
      'RUNTIME_DIRECTORY_INVALID',
      'LAUNCH_OUTCOME_AMBIGUOUS',
      'WAITER_RECONCILIATION_REQUIRED',
    ] as const;

    for (const locale of ['zh-CN', 'en-US'] as const) {
      for (const code of codes) {
        const { unmount } = render(
          <I18nProvider locale={locale}>
            <AutoStartPanel
              config={baseConfig}
              status={{
                armId: baseConfig.armId,
                execution: 'server_tmux',
                remoteConfirmed: true,
                backend: 'tmux',
                sessionName: null,
                selectedDeviceId: null,
                phase: 'failed',
                idleElapsedSeconds: 0,
                requiredIdleSeconds: 60,
                lastCheckedAt: '2026-11-11T00:02:00Z',
                startedAt: null,
                pid: null,
                errorCode: code,
                message: null,
              }}
              onConfigure={vi.fn()}
              onRearm={vi.fn()}
              onDisable={vi.fn()}
            />
          </I18nProvider>,
        );
        const note = document.querySelector('.auto-start-note-failed')!;
        expect(note.textContent).toContain(`(${code})`);
        expect(note.textContent).not.toContain(`autoStart.errors.${code}`);
        unmount();
      }
    }
  });

  it('hides tmux attach details and menu item for systemd_run and setsid backends, and opens structured ssh/tmux_attach terminal requests', async () => {
    const openSshTerminal = vi.fn().mockResolvedValue({ ok: true, command: 'ssh lab-campus', error: null });
    const copyCommand = vi.fn().mockResolvedValue('ssh lab-campus');
    window.desktop = {
      platform: 'linux',
      openGpuWindow: vi.fn().mockResolvedValue(undefined),
      onGpuHostSelected: vi.fn(() => () => {}),
      onPreferencesChanged: vi.fn(() => () => {}),
      onRegistryChanged: vi.fn(() => () => {}),
      discoverSshHosts: vi.fn().mockResolvedValue([]),
      discoverWslDistros: vi.fn().mockResolvedValue([]),
      openSshTerminal,
      copyCommand,
    };
    window.monitor = createControlledMockApi();

    const validSession = 'tm-wait-' + 'c'.repeat(40);
    const makeTaskWithBackend = (backend: 'tmux' | 'systemd_run' | 'setsid') => ({
      ...structuredClone(testFlowTask),
      autoStart: {
        armId: baseConfig.armId,
        execution: 'server_tmux' as const,
        remoteConfirmed: true,
        backend,
        sessionName: validSession,
        selectedDeviceId: 'GPU 0',
        phase: 'waiting' as const,
        idleElapsedSeconds: 10,
        requiredIdleSeconds: 60,
        lastCheckedAt: '2026-11-11T00:00:00Z',
        startedAt: null,
        pid: null,
        errorCode: null,
        message: null,
      },
    });

    // 1. tmux backend -> shows tmux details with -S, calls openSshTerminal({ hostId, taskId, kind: 'tmux_attach' }) without raw command
    const { container, rerender } = render(
      <I18nProvider locale="en-US">
        <TaskCockpit
          task={makeTaskWithBackend('tmux')}
          host={testHostConnected}
          hostRegistration={testRegistry.hosts[0]!}
          taskRegistration={testRegistry.tasks[0]!}
          autoStartConfig={baseConfig}
          onConfigureAutoStart={vi.fn()}
          sources={[]}
          onOpenEvidence={vi.fn()}
          onRefresh={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(container.querySelector('details.auto-start-session')).not.toBeNull();
    expect(container.querySelector('details.auto-start-session code')?.textContent).toBe(
      `tmux -S /tmp/training-monitor-$(id -u)/tmux.sock attach-session -t =${validSession}`,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await waitFor(() => expect(openSshTerminal).toHaveBeenCalledTimes(1));
    expect(openSshTerminal).toHaveBeenLastCalledWith({
      hostId: testHostConnected.hostId,
      taskId: testFlowTask.taskId,
      kind: 'tmux_attach',
    });
    expect(openSshTerminal.mock.calls[0]![0]).not.toHaveProperty('command');

    fireEvent.click(screen.getByRole('button', { name: 'Terminal quick commands' }));
    expect(screen.getByRole('menuitem', { name: 'Copy tmux attach' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal quick commands' }));

    // 2. systemd_run backend -> hides tmux details & Copy tmux menu item, opens plain SSH
    rerender(
      <I18nProvider locale="en-US">
        <TaskCockpit
          task={makeTaskWithBackend('systemd_run')}
          host={testHostConnected}
          hostRegistration={testRegistry.hosts[0]!}
          taskRegistration={testRegistry.tasks[0]!}
          autoStartConfig={baseConfig}
          onConfigureAutoStart={vi.fn()}
          sources={[]}
          onOpenEvidence={vi.fn()}
          onRefresh={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(container.querySelector('details.auto-start-session')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await waitFor(() => expect(openSshTerminal).toHaveBeenCalledTimes(2));
    expect(openSshTerminal).toHaveBeenLastCalledWith({
      hostId: testHostConnected.hostId,
      kind: 'ssh',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Terminal quick commands' }));
    expect(screen.queryByRole('menuitem', { name: 'Copy tmux attach' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Copy SSH command' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal quick commands' }));

    // 3. setsid backend -> hides tmux details & Copy tmux menu item, opens plain SSH
    rerender(
      <I18nProvider locale="en-US">
        <TaskCockpit
          task={makeTaskWithBackend('setsid')}
          host={testHostConnected}
          hostRegistration={testRegistry.hosts[0]!}
          taskRegistration={testRegistry.tasks[0]!}
          autoStartConfig={baseConfig}
          onConfigureAutoStart={vi.fn()}
          sources={[]}
          onOpenEvidence={vi.fn()}
          onRefresh={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(container.querySelector('details.auto-start-session')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await waitFor(() => expect(openSshTerminal).toHaveBeenCalledTimes(3));
    expect(openSshTerminal).toHaveBeenLastCalledWith({
      hostId: testHostConnected.hostId,
      kind: 'ssh',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Terminal quick commands' }));
    expect(screen.queryByRole('menuitem', { name: 'Copy tmux attach' })).toBeNull();
  });

  it('falls back to copyCommand with backend-aware kind when openSshTerminal returns ok=false, and keeps Copy tmux when autoStart is absent', async () => {
    const openSshTerminal = vi.fn().mockResolvedValue({ ok: false, command: '', error: 'NO_TERMINAL_EMULATOR' });
    const copyCommand = vi.fn().mockResolvedValue('ssh lab-campus');
    window.desktop = {
      platform: 'linux',
      openGpuWindow: vi.fn().mockResolvedValue(undefined),
      onGpuHostSelected: vi.fn(() => () => {}),
      onPreferencesChanged: vi.fn(() => () => {}),
      onRegistryChanged: vi.fn(() => () => {}),
      discoverSshHosts: vi.fn().mockResolvedValue([]),
      discoverWslDistros: vi.fn().mockResolvedValue([]),
      openSshTerminal,
      copyCommand,
    };
    window.monitor = createControlledMockApi();

    const validSession = 'tm-wait-' + 'd'.repeat(40);
    const tmuxTask = {
      ...structuredClone(testFlowTask),
      autoStart: {
        armId: baseConfig.armId,
        execution: 'server_tmux' as const,
        remoteConfirmed: true,
        backend: 'tmux' as const,
        sessionName: validSession,
        selectedDeviceId: 'GPU 0',
        phase: 'waiting' as const,
        idleElapsedSeconds: 5,
        requiredIdleSeconds: 60,
        lastCheckedAt: '2026-11-11T00:00:00Z',
        startedAt: null,
        pid: null,
        errorCode: null,
        message: null,
      },
    };
    const plainTask = structuredClone(testFlowTask);
    delete plainTask.autoStart;

    const { rerender } = render(
      <I18nProvider locale="en-US">
        <TaskCockpit
          task={tmuxTask}
          host={testHostConnected}
          hostRegistration={testRegistry.hosts[0]!}
          taskRegistration={testRegistry.tasks[0]!}
          sources={[]}
          onOpenEvidence={vi.fn()}
          onRefresh={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await waitFor(() => expect(copyCommand).toHaveBeenCalledTimes(1));
    expect(copyCommand).toHaveBeenLastCalledWith({
      kind: 'tmux_attach',
      hostId: testHostConnected.hostId,
      taskId: testFlowTask.taskId,
    });

    rerender(
      <I18nProvider locale="en-US">
        <TaskCockpit
          task={plainTask}
          host={testHostConnected}
          hostRegistration={testRegistry.hosts[0]!}
          taskRegistration={testRegistry.tasks[0]!}
          sources={[]}
          onOpenEvidence={vi.fn()}
          onRefresh={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    await waitFor(() => expect(copyCommand).toHaveBeenCalledTimes(2));
    expect(openSshTerminal).toHaveBeenLastCalledWith({
      hostId: testHostConnected.hostId,
      kind: 'ssh',
    });
    expect(copyCommand).toHaveBeenLastCalledWith({
      kind: 'ssh',
      hostId: testHostConnected.hostId,
      taskId: testFlowTask.taskId,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Terminal quick commands' }));
    expect(screen.getByRole('menuitem', { name: 'Copy tmux attach' })).toBeDefined();
  });
});
