// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SettingsModal } from '../../src/renderer/components/SettingsModal';
import { I18nProvider } from '../../src/renderer/i18n';
import type { Registry } from '../../src/shared/contracts';
import { testRegistry } from './fixtures';

afterEach(cleanup);

function renderHostSettings(
  registry: Registry = structuredClone(testRegistry),
  locale: 'zh-CN' | 'en-US' = 'en-US',
) {
  const onUpdateRegistry = vi.fn().mockImplementation(async (next: Registry) => ({
    ...next,
    revision: next.revision + 1,
  }));
  const utils = render(
    <I18nProvider locale={locale}>
      <SettingsModal
        isOpen
        initialTab="hosts"
        onClose={vi.fn()}
        preferences={{ theme: 'dark', locale }}
        onUpdatePreferences={vi.fn().mockResolvedValue(undefined)}
        registry={registry}
        onUpdateRegistry={onUpdateRegistry}
      />
    </I18nProvider>,
  );
  return { ...utils, onUpdateRegistry };
}

describe('SettingsModal host stateDir configuration', () => {
  it('adds a new SSH host with valid stateDir, displays it in the summary card, and validates invalid paths', async () => {
    const { onUpdateRegistry } = renderHostSettings();

    fireEvent.click(screen.getByRole('button', { name: '+ Add Host' }));
    const addForm = screen.getByRole('button', { name: 'Add Host' }).closest('form')!;

    expect(addForm.textContent).toContain('Allowed Roots');
    expect(addForm.textContent).toContain('no waiters are active');

    fireEvent.change(within(addForm).getByLabelText('Host ID'), { target: { value: 'gpu-box-2' } });
    fireEvent.change(within(addForm).getByLabelText('Display Name'), { target: { value: 'GPU Box 2' } });
    fireEvent.change(within(addForm).getByLabelText('SSH Alias'), { target: { value: 'gpu-box-2' } });
    fireEvent.change(within(addForm).getByLabelText('Allowed Roots (optional, semicolon-separated)'), {
      target: { value: '/data' },
    });

    const stateDirInput = within(addForm).getByLabelText(/State Directory/i);

    // Reject literal ~
    fireEvent.change(stateDirInput, { target: { value: '~/state' } });
    fireEvent.click(within(addForm).getByRole('button', { name: 'Add Host' }));
    expect(screen.getByRole('alert').textContent).toContain('~');
    expect(onUpdateRegistry).not.toHaveBeenCalled();

    // Reject relative path
    fireEvent.change(stateDirInput, { target: { value: 'relative/path' } });
    fireEvent.click(within(addForm).getByRole('button', { name: 'Add Host' }));
    expect(screen.getByRole('alert').textContent).toContain('starting with /');

    // Reject .. segment
    fireEvent.change(stateDirInput, { target: { value: '/data/../etc' } });
    fireEvent.click(within(addForm).getByRole('button', { name: 'Add Host' }));
    expect(screen.getByRole('alert').textContent).toContain('..');

    // Reject Windows path on SSH host
    fireEvent.change(stateDirInput, { target: { value: 'C:\\tm-state' } });
    fireEvent.click(within(addForm).getByRole('button', { name: 'Add Host' }));
    expect(screen.getByRole('alert').textContent).toContain('starting with /');

    // Accept valid POSIX absolute path (with surrounding whitespace trimmed)
    fireEvent.change(stateDirInput, { target: { value: '  /data2/user/.tm-state  ' } });
    fireEvent.click(within(addForm).getByRole('button', { name: 'Add Host' }));

    // Summary card shows the configured stateDir
    expect(screen.getByText('/data2/user/.tm-state')).toBeDefined();

    // Persist registry
    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    const saved = (onUpdateRegistry.mock.calls[0]![0] as Registry).hosts.find((h) => h.hostId === 'gpu-box-2');
    expect(saved?.stateDir).toBe('/data2/user/.tm-state');
  });

  it('supports direct-save while Add Host form is open and validates stateDir before saving', async () => {
    const { onUpdateRegistry } = renderHostSettings();

    fireEvent.click(screen.getByRole('button', { name: '+ Add Host' }));
    const addForm = screen.getByRole('button', { name: 'Add Host' }).closest('form')!;
    fireEvent.change(within(addForm).getByLabelText('Host ID'), { target: { value: 'direct-add-host' } });
    fireEvent.change(within(addForm).getByLabelText('SSH Alias'), { target: { value: 'direct-add' } });

    const stateDirInput = within(addForm).getByLabelText(/State Directory/i);
    fireEvent.change(stateDirInput, { target: { value: '~/bad-dir' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    expect(screen.getByRole('alert').textContent).toContain('~');
    expect(onUpdateRegistry).not.toHaveBeenCalled();

    fireEvent.change(stateDirInput, { target: { value: '/home/user/.tm-state' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    const saved = (onUpdateRegistry.mock.calls[0]![0] as Registry).hosts.find((h) => h.hostId === 'direct-add-host');
    expect(saved?.stateDir).toBe('/home/user/.tm-state');
  });

  it('edits, direct-saves, and clears stateDir on an existing host (and shows localized zh-CN UI)', async () => {
    const reg = structuredClone(testRegistry);
    reg.hosts[0]!.stateDir = '/old/state/dir';
    const { onUpdateRegistry } = renderHostSettings(reg, 'zh-CN');

    // Summary card initially renders existing stateDir
    expect(screen.getByText('/old/state/dir')).toBeDefined();

    // Edit host 0 and save directly without clicking Done
    fireEvent.click(screen.getByTestId('edit-host-lab-campus'));
    const editInput = screen.getByLabelText('编辑状态目录') as HTMLInputElement;
    expect(editInput.value).toBe('/old/state/dir');

    // Invalid value blocks direct save
    fireEvent.change(editInput, { target: { value: '/data/../etc' } });
    fireEvent.click(screen.getByRole('button', { name: '保存宿主配置' }));
    expect(screen.getByRole('alert').textContent).toContain('..');
    expect(onUpdateRegistry).not.toHaveBeenCalled();

    // Valid value succeeds on direct save
    fireEvent.change(editInput, { target: { value: '/data2/user/.tm-state' } });
    fireEvent.click(screen.getByRole('button', { name: '保存宿主配置' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    expect((onUpdateRegistry.mock.calls[0]![0] as Registry).hosts[0]!.stateDir).toBe('/data2/user/.tm-state');
    expect(screen.getByText('/data2/user/.tm-state')).toBeDefined();

    // Clear stateDir via Done + Save Hosts -> stateDir property removed
    fireEvent.click(screen.getByTestId('edit-host-lab-campus'));
    fireEvent.change(screen.getByLabelText('编辑状态目录'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: '完成编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '保存宿主配置' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(2));
    const clearedHost = (onUpdateRegistry.mock.calls[1]![0] as Registry).hosts[0]!;
    expect('stateDir' in clearedHost).toBe(false);
  });

  it('allows Windows drive paths for local hosts while still rejecting .. segments', async () => {
    const { onUpdateRegistry } = renderHostSettings();

    fireEvent.click(screen.getByRole('button', { name: '+ Add Host' }));
    const addForm = screen.getByRole('button', { name: 'Add Host' }).closest('form')!;
    fireEvent.change(within(addForm).getByLabelText('Host ID'), { target: { value: 'local-win' } });
    fireEvent.change(within(addForm).getByLabelText('Host Type'), { target: { value: 'local' } });

    const stateDirInput = within(addForm).getByLabelText(/State Directory/i);
    fireEvent.change(stateDirInput, { target: { value: 'C:\\tm\\..\\bad' } });
    fireEvent.click(within(addForm).getByRole('button', { name: 'Add Host' }));
    expect(screen.getByRole('alert').textContent).toContain('..');

    fireEvent.change(stateDirInput, { target: { value: 'C:\\tm-state' } });
    fireEvent.click(within(addForm).getByRole('button', { name: 'Add Host' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    const saved = (onUpdateRegistry.mock.calls[0]![0] as Registry).hosts.find((h) => h.hostId === 'local-win');
    expect(saved?.stateDir).toBe('C:\\tm-state');
  });
});
