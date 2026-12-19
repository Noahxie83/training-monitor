// @vitest-environment jsdom
/**
 * Regression tests for the round-4 frontend audit findings AUD-33 / AUD-52 (a policy-only editor
 * save keeps the stored launch verbatim; command arguments round-trip through the command input)
 * and AUD-48 (localized `STATE_DIR_MIGRATION_UNAVAILABLE`).
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { formatCommandText, parseCommandText } from '../../src/renderer/components/AutoStartFields';
import { TaskEditor } from '../../src/renderer/components/TaskEditor';
import { useMonitor } from '../../src/renderer/hooks/useMonitor';
import { I18nProvider } from '../../src/renderer/i18n';
import { validateRegistry } from '../../src/shared/validate';
import type { AutoStartConfig, Registry } from '../../src/shared/contracts';
import { ORIGINAL_ARM_ID } from './campaign-fixtures';
import { createControlledMockApi, testRegistry } from './fixtures';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const CWD = '/data2/cy/xzn/Code/Flow_Matching';
const COMMAND = ['python3', 'train.py', '--output', 'runs/campaign one'];

/** The validated SSH fixture with an enabled server rule (explicit `launch.mode: 'python_script'`). */
function serverRuleRegistry(overrides: Partial<AutoStartConfig> = {}): Registry {
  const registry = structuredClone(testRegistry);
  registry.tasks[0] = {
    ...registry.tasks[0]!,
    autoStart: {
      execution: 'server_tmux',
      enabled: true,
      armId: ORIGINAL_ARM_ID,
      gpuDeviceIds: [],
      idleSeconds: 60,
      maxUtilizationPercent: 10,
      maxMemoryMiB: 2048,
      launch: { mode: 'python_script', pythonPath: '/usr/bin/python3', entryPath: 'torchcfm/examples/images/cifar10/train.py', cwd: CWD, arguments: '', logSourceId: 'flow-log' },
      ...overrides,
    },
  };
  return validateRegistry(registry);
}

const commandRule = () =>
  serverRuleRegistry({
    minFreeMemoryMiB: 4096,
    maxUtilizationPercent: 60,
    launch: { mode: 'command', command: [...COMMAND], cwd: CWD, arguments: '', logSourceId: 'flow-log' },
  });

/** Opens the editor, applies `edit`, saves, and returns the saved (validated) rule. */
async function saveEdit(registry: Registry, edit: () => void): Promise<AutoStartConfig> {
  const onSave = vi.fn(async (next: Registry) => next);
  const onSaved = vi.fn();
  render(
    <I18nProvider locale="zh-CN">
      <TaskEditor
        registry={registry}
        task={registry.tasks[0]!}
        hostId="lab-campus"
        onClose={vi.fn()}
        onSave={onSave}
        onSaved={onSaved}
        onReload={vi.fn(async () => registry)}
        onOpenSettings={vi.fn()}
      />
    </I18nProvider>,
  );
  edit();
  fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  return validateRegistry(onSave.mock.calls[0]![0]).tasks[0]!.autoStart!;
}

const editIdle = () => fireEvent.change(screen.getByLabelText('空闲等待（秒）'), { target: { value: '120' } });

describe('AUD-33 / AUD-52 a duration-only edit keeps the stored launch verbatim', () => {
  it('keeps an explicit launch.mode = python_script', async () => {
    const registry = serverRuleRegistry();
    const saved = await saveEdit(registry, editIdle);
    expect(saved.idleSeconds).toBe(120);
    expect(saved.launch).toEqual(registry.tasks[0]!.autoStart!.launch);
    expect(saved.launch.mode).toBe('python_script');
  });

  it('keeps the exact command elements and the 4096 MiB / 60% cap', async () => {
    const registry = commandRule();
    const saved = await saveEdit(registry, editIdle);
    expect(saved).toMatchObject({ idleSeconds: 120, minFreeMemoryMiB: 4096, maxUtilizationPercent: 60 });
    expect(saved.launch.command).toEqual(COMMAND);
    expect(saved.launch).toEqual(registry.tasks[0]!.autoStart!.launch);
  });

  it('round-trips an edited quoted argument with spaces into exact command elements', async () => {
    const saved = await saveEdit(commandRule(), () => {
      const input = screen.getByLabelText('启动命令（空格分隔）') as HTMLInputElement;
      expect(input.value).toBe("python3 train.py --output 'runs/campaign one'");
      fireEvent.change(input, { target: { value: `python3 train.py --output "runs/campaign two" --tag 'a "b"'` } });
    });
    expect(saved.launch.command).toEqual(['python3', 'train.py', '--output', 'runs/campaign two', '--tag', 'a "b"']);

    for (const command of [COMMAND, ['python3', "it's", 'C:\\a b', 'say "hi"', 'x\\"y']]) {
      expect(parseCommandText(formatCommandText(command))).toEqual(command);
    }
    expect(parseCommandText("python3 'unclosed")).toBeNull();
  });
});

describe('AUD-48 a refused host stateDir change is explained, not shown as a raw code', () => {
  it.each([
    ['zh-CN', '修改未保存：该宿主上的自动启动规则仍保留训练尝试（包括已结束的尝试），此时无法更改宿主状态目录。请等待正在运行的训练结束，然后停用该自动启动规则并保存，再更改宿主状态目录。'],
    ['en-US', 'Changes were not saved: the host state directory cannot be changed while an auto-start rule on this host still holds a training attempt, including a finished one. Wait for running training to finish, then disable the auto-start rule and save before changing the state directory.'],
  ] as const)('localizes STATE_DIR_MIGRATION_UNAVAILABLE (%s)', async (locale, message) => {
    const api = createControlledMockApi({ preferences: { theme: 'light', locale } });
    api.saveRegistry = vi
      .fn()
      .mockRejectedValue(new Error("Error invoking remote method 'monitor:save-registry': Error: STATE_DIR_MIGRATION_UNAVAILABLE"));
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
