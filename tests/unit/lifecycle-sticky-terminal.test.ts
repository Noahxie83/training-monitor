import { describe, expect, it } from 'vitest';
import { projectTask, type TaskEvidence } from '../../src/domain/lifecycle';
import type { TaskRegistration, TaskSnapshot } from '../../src/shared/contracts';

const registration: TaskRegistration = {
  taskId: 'worker', hostId: 'host', label: 'Worker', enabled: true, algorithm: 'generic',
  allowedDirectories: ['/run'], entryPaths: ['/run/train.py'],
  sources: [{ sourceId: 'log', kind: 'log', path: '/run/train.log' }], checkpointDirectories: [],
};

function poll(seconds: number, pid?: number): TaskEvidence {
  const observedAt = new Date(Date.UTC(2026, 11, 18, 8, 0, seconds)).toISOString();
  return {
    task: registration, observedAt,
    hostObservation: {
      hostId: 'host', freshness: 'fresh', observedAt, phase: null, connection: 'connected',
      scanComplete: true, hostBootId: 'boot', errorCode: null,
    },
    taskObservation: {
      taskId: 'worker', hostId: 'host', freshness: 'fresh', observedAt,
      processScanError: null, errorCode: null, scanComplete: true, phase: null,
      processes: pid === undefined ? [] : [{
        key: { hostBootId: 'boot', pid, startTicks: String(pid) }, observedAt,
        cwd: '/run', scriptEntry: '/run/train.py', role: 'trainer',
        roleEvidence: 'exact_entry_and_direct_writer_fd', directWriterSourceIds: ['log'],
        writerSourceEvidence: { log: { fileIdentity: { dev: '1', inode: '2' }, eofBytes: '20' } },
        writerEvidenceComplete: true, evidenceComplete: true, interpreterFlags: [],
      }],
      sources: [{
        sourceId: 'log', observedAt, phase: null, errorCode: null, evidenceComplete: true,
        fileIdentity: { dev: '1', inode: '2' }, eofBytes: '20', permission: 'readable',
        exists: true, statusValues: null, heldByRegisteredProcess: null,
      }],
    },
  };
}

function running(): TaskSnapshot {
  const snapshot = projectTask(null, poll(0, 101));
  expect(snapshot.lifecycle).toBe('running');
  return {
    ...snapshot,
    progress: {
      ...snapshot.progress, runId: snapshot.currentRun!.runId, lastStepIndex: 99,
      global: { ...snapshot.progress.global, completedCount: 100, targetCount: 100, fraction: 1 },
      iterationsPerSecond: 10, etaSeconds: 1,
    },
  };
}

describe('sticky terminal lifecycle for log-only tasks', () => {
  it.each([
    { code: 0, lifecycle: 'completed', line: 'Training finished' },
    { code: 1, lifecycle: 'failed', line: 'torch.OutOfMemoryError: CUDA out of memory' },
  ])('preserves $lifecycle state and final progress until a new process begins', ({ code, lifecycle, line }) => {
    const initial = running();
    const terminal = projectTask(initial, { ...poll(5), managedExitCode: code, tailLogLines: [line] });
    expect(terminal).toMatchObject({
      lifecycle, exitCode: code, terminalSummary: line,
      progress: { global: { completedCount: 100, targetCount: 100 }, lastStepIndex: 99,
        iterationsPerSecond: null, etaSeconds: null, freshness: 'stale', progressFreshness: 'stale' },
    });
    const later = projectTask(projectTask(terminal, poll(10)), poll(15));
    expect(later).toMatchObject({
      lifecycle, exitCode: code, terminalSummary: line, confidence: terminal.confidence, reason: terminal.reason,
      statusObservedAt: terminal.statusObservedAt, progress: terminal.progress,
    });
    const restarted = projectTask(later, poll(20, 202));
    expect(restarted.lifecycle).toBe('running');
    expect(restarted.currentRun?.runId).not.toBe(initial.currentRun?.runId);
    expect(restarted.progress.global.completedCount).toBeNull();
    expect(restarted.terminalSummary).toBeUndefined();
  });

  it('retains the final counts over a disconnected poll and the subsequent reconnect', () => {
    const finished = projectTask(running(), { ...poll(5), managedExitCode: 0 });
    const disconnected = poll(10);
    disconnected.hostObservation.connection = 'disconnected';
    const stale = projectTask(finished, disconnected);
    expect(stale).toMatchObject({ lifecycle: 'completed', freshness: 'stale', progress: finished.progress });
    expect(projectTask(stale, poll(15))).toMatchObject({ lifecycle: 'completed', progress: finished.progress });
  });

  it('corrects inferred completion with a delayed managed failure and retains session-only progress', () => {
    const initial = running();
    initial.progress = {
      ...initial.progress, current: 9, total: 10, lastStepIndex: null, unit: 'step', scalars: { loss: 0.25 },
      global: { ...initial.progress.global, completedCount: null, targetCount: null, fraction: null },
      session: { ...initial.progress.session, completedCount: 9, targetCount: 10, fraction: 0.9, unit: 'completed_iterations' },
    };
    const inferred = projectTask(initial, { ...poll(5), tailLogLines: ['Training finished'] });
    expect(inferred).toMatchObject({ lifecycle: 'completed', progress: { current: 9, total: 10, session: { completedCount: 9 } } });
    const failure = projectTask(inferred, { ...poll(10), managedExitCode: 1 });
    expect(failure).toMatchObject({ lifecycle: 'failed', confidence: 'high', exitCode: 1,
      terminalSummary: 'Exit code 1', progress: inferred.progress });
    expect(failure.statusObservedAt).not.toBe(inferred.statusObservedAt);
    expect(projectTask(failure, { ...poll(15), managedExitCode: 1 }).statusObservedAt).toBe(failure.statusObservedAt);
  });
});
