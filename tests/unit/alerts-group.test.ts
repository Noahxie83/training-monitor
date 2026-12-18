import { describe, expect, it } from 'vitest';
import { AlertEngine, buildWebhookPayload } from '../../src/collector/alerts';
import { createProductionApi } from '../../src/collector/service';
import { demoHost, demoTask } from '../../src/mocks/fixtures';
import type { MonitorSnapshot } from '../../src/shared/api';
import type { AlertPreferences, Registry } from '../../src/shared/contracts';
import type { StoreClient } from '../../src/store/protocol';

const now = Date.parse('2026-12-18T08:00:00Z');
const groupId = 'Campaign 1';
const registry: Registry = {
  version: 2, revision: 0,
  hosts: ['host-a', 'host-b'].map(hostId => ({ hostId, label: hostId, enabled: true, allowedRoots: [], target: { kind: 'local' } })),
  tasks: Array.from({ length: 4 }, (_, index) => ({
    taskId: `worker-${index}`, label: `Worker ${index}`, hostId: index < 2 ? 'host-a' : 'host-b', group: groupId, enabled: true,
    algorithm: 'generic', allowedDirectories: [], entryPaths: [], sources: [], checkpointDirectories: [],
  })),
};

function sample(completed: number): MonitorSnapshot {
  return {
    version: 1, demo: false, sources: [],
    hosts: registry.hosts.map(host => ({ ...demoHost, hostId: host.hostId, kind: host.target.kind, connection: 'connected' })),
    tasks: registry.tasks.map(({ taskId, hostId }, index) => ({
      ...demoTask, taskId, hostId, lifecycle: index < completed ? 'completed' : 'running',
      freshness: 'fresh', statusObservedAt: new Date(now).toISOString(),
    })),
  };
}

function engine(preferences?: AlertPreferences) {
  return new AlertEngine({ clock: () => now, getPreferences: () => preferences });
}

describe('group completion alerts', () => {
  it('summarizes a cross-host group as its last enabled member finishes', () => {
    const alerts = engine({ enabledKinds: ['training_completed'] });
    const beginning = sample(0);
    const firstThree = sample(3);
    expect(alerts.evaluateGroups(beginning, registry)).toEqual([]);
    expect(firstThree.tasks.flatMap((task, index) => alerts.inspectTaskSnapshot(beginning.tasks[index]!, task, undefined, registry)))
      .toEqual([]);
    expect(alerts.evaluateGroups(firstThree, registry)).toEqual([]);

    const completed = sample(4);
    expect(alerts.inspectTaskSnapshot(firstThree.tasks[3]!, completed.tasks[3]!, undefined, registry)).toEqual([]);
    const grouped = alerts.evaluateGroups(completed, registry);
    expect(grouped).toMatchObject([{ kind: 'group_completed', groupId, hostIds: ['host-a', 'host-b'], hostId: 'host-a', taskId: null, severity: 'info' }]);
    expect(alerts.evaluateGroups(completed, registry)).toEqual([]);
    expect(alerts.getRecentAlerts()).toEqual(grouped);
    expect(buildWebhookPayload({ enabled: true, kind: 'slack', url: 'https://example.test' }, grouped[0]!).text)
      .toContain('Hosts: host-a, host-b | Group: Campaign 1');
    expect(buildWebhookPayload({ enabled: true, kind: 'generic', url: 'https://example.test' }, grouped[0]!))
      .toMatchObject({ groupId, hostIds: ['host-a', 'host-b'] });
  });

  it('seeds already-completed groups during startup and after membership edits', () => {
    const alerts = engine();
    // Placeholder snapshots have no prior lifecycle evidence.
    const unseen = sample(0);
    unseen.tasks = unseen.tasks.map(task => ({ ...task, lifecycle: 'unknown', freshness: 'unobserved', statusObservedAt: null }));
    expect(alerts.evaluateGroups(unseen, registry)).toEqual([]);
    expect(alerts.evaluateGroups(sample(4), registry)).toEqual([]);
    expect(alerts.evaluateGroups(sample(3), registry)).toEqual([]);
    const disabled = structuredClone(registry);
    disabled.tasks[3]!.enabled = false;
    expect(alerts.evaluateGroups(sample(3), disabled)).toEqual([]);
    expect(alerts.evaluateGroups(sample(4), disabled)).toEqual([]);
  });

  it('restores individual completion alerts when the group toggle is disabled', () => {
    const alerts = engine({ enabledKinds: ['training_completed'], groupCompletedNotification: false });
    const before = sample(3);
    const after = sample(4);
    expect(alerts.evaluateGroups(before, registry)).toEqual([]);
    expect(alerts.inspectTaskSnapshot(before.tasks[3]!, after.tasks[3]!, undefined, registry)).toMatchObject([
      { kind: 'training_completed', taskId: 'worker-3' },
    ]);
    expect(alerts.evaluateGroups(after, registry)).toEqual([]);
  });

  it('keeps standalone alerts enabled and uses the group toggle independently of per-task rules', () => {
    const standalone = structuredClone(registry);
    standalone.tasks[3]!.group = null;
    const before = sample(3);
    const after = sample(4);
    expect(engine().inspectTaskSnapshot(before.tasks[3]!, after.tasks[3]!, undefined, standalone)).toMatchObject([
      { kind: 'training_completed', taskId: 'worker-3' },
    ]);
    const groupsOnly = engine({ enabledKinds: [], groupCompletedNotification: true });
    expect(groupsOnly.evaluateGroups(before, registry)).toEqual([]);
    expect(groupsOnly.evaluateGroups(after, registry)).toMatchObject([{ kind: 'group_completed' }]);
  });

  it('retains recent alerts in the production API without an active renderer subscription', async () => {
    let snapshot = sample(3);
    const store = {
      getSnapshot: async () => structuredClone(snapshot),
      saveObservation: async () => {},
      close: async () => {},
    } as unknown as StoreClient;
    const api = createProductionApi({
      store, registryProvider: async () => registry, transportProvider: () => { throw new Error('OFFLINE'); }, clock: () => now,
    });
    api.setCollectionPaused(true);
    await api.start();
    try {
      expect(await api.getRecentAlerts()).toEqual([]);
      snapshot = sample(4);
      await api.requestRefresh({});
      const recent = await api.getRecentAlerts();
      expect(recent).toMatchObject([{ kind: 'group_completed', groupId }]);
      recent[0]!.title = 'overwritten';
      expect((await api.getRecentAlerts())[0]!.title).not.toBe('overwritten');
      await api.dismissAlert(recent[0]!.alertId);
      expect(await api.getRecentAlerts()).toEqual([]);
      snapshot = sample(3);
      await api.requestRefresh({});
      snapshot = sample(4);
      await api.requestRefresh({});
      expect(await api.getRecentAlerts()).toMatchObject([{ kind: 'group_completed', groupId }]);
      await api.clearAlerts();
      expect(await api.getRecentAlerts()).toEqual([]);
      expect(await api.getRecentAlerts()).toEqual([]);
    } finally {
      await api.stop();
    }
  });
});
