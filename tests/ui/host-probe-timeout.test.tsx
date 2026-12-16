// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Header } from '../../src/renderer/components/Header';
import { HostConnectionPanel } from '../../src/renderer/components/HostConnectionPanel';
import { SettingsModal } from '../../src/renderer/components/SettingsModal';
import { I18nProvider, type Locale } from '../../src/renderer/i18n';
import type { HostRegistration, HostSnapshot, Registry } from '../../src/shared/contracts';
import { testHostConnected, testRegistry } from './fixtures';

afterEach(cleanup);

const INVALID_TIMEOUTS = ['4', '61', '12.5', '-1', 'abc'];

function renderHostSettings(registry: Registry = structuredClone(testRegistry), locale: Locale = 'en-US') {
  const onUpdateRegistry = vi.fn().mockImplementation(async (next: Registry) => ({
    ...next,
    revision: next.revision + 1,
  }));
  render(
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
  const savedHost = (call: number, hostId: string) =>
    (onUpdateRegistry.mock.calls[call]![0] as Registry).hosts.find((h) => h.hostId === hostId)!;
  return { onUpdateRegistry, savedHost };
}

function openAddForm(hostId: string) {
  fireEvent.click(screen.getByRole('button', { name: '+ Add Host' }));
  const form = screen.getByRole('button', { name: 'Add Host' }).closest('form')!;
  fireEvent.change(within(form).getByLabelText('Host ID'), { target: { value: hostId } });
  fireEvent.change(within(form).getByLabelText('SSH Alias'), { target: { value: hostId } });
  const timeout = within(form).getByLabelText('Probe Timeout (seconds, 5–60)') as HTMLInputElement;
  return { form, timeout };
}

function registryWithTimeout(probeTimeoutMs: number): Registry {
  const registry = structuredClone(testRegistry);
  registry.hosts[0]!.probeTimeoutMs = probeTimeoutMs;
  return registry;
}

describe('SettingsModal probe timeout: Add Host', () => {
  it('rejects invalid values, then saves whole seconds as milliseconds and resets the draft', async () => {
    const { onUpdateRegistry, savedHost } = renderHostSettings();
    const { form, timeout } = openAddForm('busy-box');
    expect(timeout.value).toBe('');
    expect(timeout.placeholder).toBe('Auto (15–30s)');
    const hint = document.getElementById(timeout.getAttribute('aria-describedby')!);
    expect(hint?.textContent).toContain('SSH cold connects');

    for (const value of INVALID_TIMEOUTS) {
      fireEvent.change(timeout, { target: { value } });
      fireEvent.click(within(form).getByRole('button', { name: 'Add Host' }));
      expect(screen.getByRole('alert').textContent, value).toContain('between 5 and 60 seconds');
      expect(screen.queryByTestId('edit-host-busy-box'), value).toBeNull();
    }

    fireEvent.change(timeout, { target: { value: ' 25 ' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add Host' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Timeout 25s').classList.contains('tabular-num')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '+ Add Host' }));
    expect((screen.getByLabelText('Probe Timeout (seconds, 5–60)') as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    expect(savedHost(0, 'busy-box').probeTimeoutMs).toBe(25_000);
  });

  it.each([['5', 5_000], ['60', 60_000]])('accepts the boundary value %s', async (value, expected) => {
    const { onUpdateRegistry, savedHost } = renderHostSettings();
    const { timeout } = openAddForm('edge-box');
    fireEvent.change(timeout, { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    expect(savedHost(0, 'edge-box').probeTimeoutMs).toBe(expected);
  });

  it.each(['', '   '])('omits probeTimeoutMs when left blank (%j)', async (value) => {
    const { onUpdateRegistry, savedHost } = renderHostSettings();
    const { form, timeout } = openAddForm('auto-box');
    fireEvent.change(timeout, { target: { value } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add Host' }));
    expect(screen.queryByText(/^Timeout \d+s$/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    expect('probeTimeoutMs' in savedHost(0, 'auto-box')).toBe(false);
  });

  it('validates direct Save Hosts while the form is open, and resets the draft after saving', async () => {
    const { onUpdateRegistry, savedHost } = renderHostSettings();
    const { timeout } = openAddForm('direct-box');
    for (const value of INVALID_TIMEOUTS) {
      fireEvent.change(timeout, { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
      expect(screen.getByRole('alert').textContent, value).toContain('between 5 and 60 seconds');
    }
    expect(onUpdateRegistry).not.toHaveBeenCalled();

    fireEvent.change(timeout, { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    expect(savedHost(0, 'direct-box').probeTimeoutMs).toBe(25_000);

    fireEvent.click(await screen.findByRole('button', { name: '+ Add Host' }));
    expect((screen.getByLabelText('Probe Timeout (seconds, 5–60)') as HTMLInputElement).value).toBe('');
  });
});

describe('SettingsModal probe timeout: Edit Host', () => {
  it.each([
    {
      locale: 'en-US' as const, aria: 'Probe timeout', save: 'Save Hosts', done: 'Done',
      badge: (sec: number) => `Timeout ${sec}s`, error: 'between 5 and 60 seconds', placeholder: 'Auto (15–30s)',
    },
    {
      locale: 'zh-CN' as const, aria: '探测超时', save: '保存宿主配置', done: '完成编辑',
      badge: (sec: number) => `超时 ${sec}s`, error: '5–60 秒', placeholder: '自动 (15–30s)',
    },
  ])('pre-populates, validates, direct-saves and clears in $locale', async (copy) => {
    const { onUpdateRegistry, savedHost } = renderHostSettings(registryWithTimeout(20_000), copy.locale);
    expect(screen.getByText(copy.badge(20)).closest('.host-config-meta')).not.toBeNull();

    fireEvent.click(screen.getByTestId('edit-host-lab-campus'));
    const input = screen.getByLabelText(copy.aria) as HTMLInputElement;
    expect(input.value).toBe('20');
    expect(input.placeholder).toBe(copy.placeholder);

    for (const value of INVALID_TIMEOUTS) {
      for (const button of [copy.done, copy.save]) {
        fireEvent.change(input, { target: { value } });
        fireEvent.click(screen.getByRole('button', { name: button }));
        expect(screen.getByRole('alert').textContent, `${button}: ${value}`).toContain(copy.error);
        expect(screen.getByLabelText(copy.aria)).toBe(input);
      }
    }
    expect(onUpdateRegistry).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '45' } });
    fireEvent.click(screen.getByRole('button', { name: copy.save }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    expect(savedHost(0, 'lab-campus').probeTimeoutMs).toBe(45_000);
    expect(await screen.findByText(copy.badge(45))).toBeDefined();

    fireEvent.click(screen.getByTestId('edit-host-lab-campus'));
    fireEvent.change(screen.getByLabelText(copy.aria), { target: { value: '  ' } });
    fireEvent.click(screen.getByRole('button', { name: copy.done }));
    expect(screen.queryByText(copy.badge(45))).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: copy.save }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(2));
    expect('probeTimeoutMs' in savedHost(1, 'lab-campus')).toBe(false);
  });

  it('also clears through direct Save Hosts', async () => {
    const { onUpdateRegistry, savedHost } = renderHostSettings(registryWithTimeout(20_000));
    fireEvent.click(screen.getByTestId('edit-host-lab-campus'));
    fireEvent.change(screen.getByLabelText('Probe timeout'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    await waitFor(() => expect(onUpdateRegistry).toHaveBeenCalledTimes(1));
    expect('probeTimeoutMs' in savedHost(0, 'lab-campus')).toBe(false);
  });

  it.each([4_999, 60_001, 5_000.5, Number.NaN])('blocks saving an untouched host whose stored value is %s', (value) => {
    const { onUpdateRegistry } = renderHostSettings(registryWithTimeout(value));
    fireEvent.click(screen.getByRole('button', { name: 'Save Hosts' }));
    expect(screen.getByRole('alert').textContent).toContain('Probe timeout for host lab-campus');
    expect(onUpdateRegistry).not.toHaveBeenCalled();
  });
});

const timedOutHost: HostSnapshot = {
  ...testHostConnected,
  connection: 'disconnected',
  errorCode: 'PROBE_TIMEOUT',
  lastProbeDurationMs: 10_042.6,
  consecutiveFailures: 3,
};

const registration = (patch: Partial<HostRegistration> = {}): HostRegistration => ({
  ...structuredClone(testRegistry.hosts[0]!),
  ...patch,
});

function renderPanel(
  host: HostSnapshot,
  { locale = 'en-US', connecting = false, reg = registration() }: {
    locale?: Locale; connecting?: boolean; reg?: HostRegistration;
  } = {},
) {
  const onOpenSettings = vi.fn();
  const onConnect = vi.fn();
  const utils = render(
    <I18nProvider locale={locale}>
      <HostConnectionPanel
        host={host}
        registration={reg}
        connecting={connecting}
        onConnect={onConnect}
        onOpenSettings={onOpenSettings}
      />
    </I18nProvider>,
  );
  return { ...utils, onOpenSettings, onConnect };
}

describe('HostConnectionPanel probe timeout diagnostics', () => {
  it('renders nothing when the host is connected and healthy', () => {
    expect(renderPanel(testHostConnected).container.childElementCount).toBe(0);
  });

  it.each([
    { locale: 'en-US' as const, latency: 'Latency 10043 ms', failures: '3 consecutive failures', action: 'Timeout Settings', reconnect: 'Reconnect' },
    { locale: 'zh-CN' as const, latency: '探测耗时 10043 ms', failures: '连续失败 3 次', action: '调整超时', reconnect: '重新连接' },
  ])('shows duration, failure count and the settings action in $locale', (copy) => {
    const { onOpenSettings, onConnect } = renderPanel(timedOutHost, { locale: copy.locale });
    expect(screen.getByText(copy.latency).className).toContain('host-inline-alert-meta');
    expect(screen.getByText(copy.failures).className).toContain('host-inline-alert-meta');

    const action = screen.getByRole('button', { name: copy.action });
    expect(action.closest('.host-inline-alert-actions')).toBe(
      screen.getByRole('button', { name: copy.reconnect }).closest('.host-inline-alert-actions'),
    );
    fireEvent.click(action);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onConnect).not.toHaveBeenCalled();
  });

  it('keeps the extra detail out of single failures, other errors, and in-progress connects', () => {
    renderPanel({ ...timedOutHost, consecutiveFailures: 1, lastProbeDurationMs: null });
    expect(screen.queryByText(/consecutive failures/)).toBeNull();
    expect(screen.queryByText(/^Latency/)).toBeNull();
    cleanup();

    renderPanel({ ...timedOutHost, errorCode: 'CONNECTION_TIMEOUT' });
    expect(screen.getByText('3 consecutive failures')).toBeDefined();
    expect(screen.queryByText(/^Latency/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Timeout Settings' })).toBeNull();
    cleanup();

    renderPanel(timedOutHost, { connecting: true });
    expect(screen.queryByText(/consecutive failures/)).toBeNull();
  });

  it('offers only Enable in Settings for a disabled host', () => {
    renderPanel(timedOutHost, { reg: registration({ enabled: false }) });
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Enable in Settings']);
    expect(screen.queryByText(/consecutive failures/)).toBeNull();
  });
});

function renderDiagnostics(
  host: HostSnapshot,
  { locale = 'en-US', reg = registration(), hostSettings = true }: {
    locale?: Locale; reg?: HostRegistration; hostSettings?: boolean;
  } = {},
) {
  const onOpenSettings = vi.fn();
  const onOpenHostSettings = vi.fn();
  render(
    <I18nProvider locale={locale}>
      <Header
        hosts={[host]}
        hostRegistrations={[reg]}
        activeHostId={host.hostId}
        isDemo={false}
        lastSyncTime={null}
        onRefresh={vi.fn()}
        onOpenSettings={onOpenSettings}
        onOpenHostSettings={hostSettings ? onOpenHostSettings : undefined}
        onConnectHost={vi.fn()}
        announcement=""
      />
    </I18nProvider>,
  );
  const name = locale === 'en-US' ? 'lab-campus connection diagnostics' : 'lab-campus 连接诊断';
  fireEvent.click(screen.getByRole('button', { name }));
  const popover = screen.getByRole('region', { name });
  const row = (label: string) => within(popover).queryByText(label)?.closest('.host-diag-row')?.lastElementChild ?? null;
  return { popover, row, onOpenSettings, onOpenHostSettings };
}

describe('Header probe timeout diagnostics', () => {
  it('shows the automatic or configured budget', () => {
    expect(renderDiagnostics(testHostConnected).row('Probe timeout')?.textContent).toBe('Auto (15–30s)');
    cleanup();
    expect(renderDiagnostics(testHostConnected, { locale: 'zh-CN' }).row('探测超时上限')?.textContent).toBe('自动 (15–30s)');
    cleanup();
    expect(renderDiagnostics(testHostConnected, { reg: registration({ probeTimeoutMs: 45_000 }) }).row('Probe timeout')?.textContent).toBe('45s');
  });

  it.each([
    { durationMs: 3_999, probeTimeoutMs: undefined, warn: false },
    { durationMs: 4_000, probeTimeoutMs: undefined, warn: true },
    { durationMs: 11_999, probeTimeoutMs: 20_000, warn: false },
    { durationMs: 12_000, probeTimeoutMs: 20_000, warn: true },
  ])('latency $durationMs ms with budget $probeTimeoutMs -> warn=$warn', ({ durationMs, probeTimeoutMs, warn }) => {
    const reg = registration(probeTimeoutMs === undefined ? {} : { probeTimeoutMs });
    const { row } = renderDiagnostics({ ...testHostConnected, lastProbeDurationMs: durationMs }, { reg });
    expect(row('Probe latency')?.classList.contains('host-diag-latency-warn')).toBe(warn);
  });

  it('shows consecutive failures only while not connected', () => {
    expect(renderDiagnostics(timedOutHost).row('Consecutive failures')?.textContent).toBe('3');
    cleanup();
    expect(renderDiagnostics({ ...testHostConnected, consecutiveFailures: 3 }).row('Consecutive failures')).toBeNull();
    cleanup();
    expect(renderDiagnostics({ ...timedOutHost, consecutiveFailures: 0 }).row('Consecutive failures')).toBeNull();
  });

  it.each([['en-US', 'Timeout Settings'], ['zh-CN', '调整超时']] as const)(
    'opens host settings and closes the popover on PROBE_TIMEOUT (%s)',
    (locale, label) => {
      const { popover, onOpenHostSettings, onOpenSettings } = renderDiagnostics(timedOutHost, { locale });
      fireEvent.click(within(popover).getByRole('button', { name: label }));
      expect(onOpenHostSettings).toHaveBeenCalledTimes(1);
      expect(onOpenSettings).not.toHaveBeenCalled();
      expect(screen.queryByRole('region')).toBeNull();
    },
  );

  it('falls back to general settings, and hides the action for other errors or disabled hosts', () => {
    const { popover, onOpenSettings } = renderDiagnostics(timedOutHost, { hostSettings: false });
    fireEvent.click(within(popover).getByRole('button', { name: 'Timeout Settings' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    cleanup();

    renderDiagnostics({ ...timedOutHost, errorCode: 'CONNECTION_TIMEOUT' });
    expect(screen.queryByRole('button', { name: 'Timeout Settings' })).toBeNull();
    cleanup();

    renderDiagnostics(timedOutHost, { reg: registration({ enabled: false }) });
    expect(screen.queryByRole('button', { name: 'Timeout Settings' })).toBeNull();
  });
});
