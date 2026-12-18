/**
 * Unit tests for `reconcile-errors.ts`: round-3 audit findings AUD-44 (anchored structured codes)
 * and AUD-45 (task references counted in Unicode code points).
 */
import { describe, expect, it } from 'vitest';
import { GuardTransferClientError, HostUnreachableReconcileClientError } from '../../src/renderer/hooks/useMonitor';
import {
  parseGuardTransferError,
  parseHostUnreachableFailure,
  parseReconcileFailureLists,
  reconcileFailureReport,
  stripTransportPrefix,
} from '../../src/renderer/utils/reconcile-errors';
import { validateTaskId } from '../../src/shared/validate';

const IPC_PREFIX = "Error invoking remote method 'monitor:save-registry': Error: ";
const HOST = 'lab-campus';
const ARM = '11111111-1111-4111-8111-111111111111';
const NEXT_ARM = '22222222-2222-4222-8222-222222222222';
/** A valid opaque task ID that contains another structured error code (and a count). */
const COLLIDING_ID = 'worker-HOST_UNREACHABLE_RECONCILE:8';

const restore = (taskId: string) => ({ hostId: HOST, taskId, armId: ARM });
const transfer = (taskId: string) => ({ hostId: HOST, taskId, previousArmId: ARM, nextArmId: NEXT_ARM });
const details = (restores: ReturnType<typeof restore>[], transfers: ReturnType<typeof transfer>[]) =>
  JSON.stringify({ unresolvedRestores: restores, unresolvedTransfers: transfers });

describe('AUD-44 the leading structured code alone decides the recovery action', () => {
  it('strips only the recognized transport prefixes', () => {
    expect(stripTransportPrefix(`${IPC_PREFIX}GUARD_TRANSFER_ABORTED:1:aborted`)).toBe('GUARD_TRANSFER_ABORTED:1:aborted');
    expect(stripTransportPrefix('Error: HOST_UNREACHABLE_RECONCILE:2')).toBe('HOST_UNREACHABLE_RECONCILE:2');
    expect(stripTransportPrefix('HOST_UNREACHABLE_RECONCILE:2')).toBe('HOST_UNREACHABLE_RECONCILE:2');
    // Anything else is part of the message, so a code after it is not leading.
    expect(stripTransportPrefix('TypeError: HOST_UNREACHABLE_RECONCILE:2')).toBe('TypeError: HOST_UNREACHABLE_RECONCILE:2');
    expect(parseHostUnreachableFailure(new Error('TypeError: HOST_UNREACHABLE_RECONCILE:2'))).toBeNull();
    expect(parseHostUnreachableFailure(new Error('Warning: Error: HOST_UNREACHABLE_RECONCILE:2'))).toBeNull();
  });

  it('GUARD_TRANSFER_UNRESOLVED (committed) with a colliding task ID stays a committed guard outcome', () => {
    const err = new Error(`${IPC_PREFIX}GUARD_TRANSFER_UNRESOLVED:1:committed:${details([], [transfer(COLLIDING_ID)])}`);
    expect(parseHostUnreachableFailure(err)).toBeNull();
    expect(parseGuardTransferError(err)).toEqual({
      code: 'GUARD_TRANSFER_UNRESOLVED',
      taskCount: 1,
      committed: true,
      unresolvedRestores: [],
      unresolvedTransfers: [transfer(COLLIDING_ID)],
    });
    expect(reconcileFailureReport(err)).toMatchObject({ code: 'GUARD_TRANSFER_UNRESOLVED', committed: true, taskCount: 1 });
  });

  it('GUARD_TRANSFER_ABORTED with colliding IDs in both lists stays an aborted guard outcome', () => {
    const err = new Error(
      `${IPC_PREFIX}GUARD_TRANSFER_ABORTED:2:aborted:${details([restore(COLLIDING_ID)], [transfer('x-GUARD_TRANSFER_UNRESOLVED:9:committed')])}`,
    );
    expect(parseHostUnreachableFailure(err)).toBeNull();
    expect(parseGuardTransferError(err)).toEqual({
      code: 'GUARD_TRANSFER_ABORTED',
      taskCount: 2,
      committed: false,
      unresolvedRestores: [restore(COLLIDING_ID)],
      unresolvedTransfers: [transfer('x-GUARD_TRANSFER_UNRESOLVED:9:committed')],
    });
  });

  it('HOST_UNREACHABLE_RECONCILE reads its count from the header, never from a colliding ID', () => {
    const guardLike = 'w-GUARD_TRANSFER_UNRESOLVED:5:committed';
    const err = new Error(`${IPC_PREFIX}HOST_UNREACHABLE_RECONCILE:2:${details([restore(COLLIDING_ID), restore(guardLike)], [])}`);
    expect(parseGuardTransferError(err)).toBeNull();
    expect(parseHostUnreachableFailure(err)).toEqual({ taskCount: 2, unresolvedRestores: [restore(COLLIDING_ID), restore(guardLike)] });
    expect(reconcileFailureReport(err)).toMatchObject({ code: 'HOST_UNREACHABLE_RECONCILE', taskCount: 2 });
    // Bare frame without a payload, and the in-process message with display text after the code.
    expect(parseHostUnreachableFailure(new Error('HOST_UNREACHABLE_RECONCILE'))).toEqual({ taskCount: 1, unresolvedRestores: [] });
    expect(parseHostUnreachableFailure(new Error(`HOST_UNREACHABLE_RECONCILE: ${COLLIDING_ID}`))).toEqual({ taskCount: 1, unresolvedRestores: [] });
  });

  it('never finds a code that is not the leading token', () => {
    for (const message of [
      `REVISION_CONFLICT: ${COLLIDING_ID}`,
      `${IPC_PREFIX}SQLITE_BUSY: database is locked HOST_UNREACHABLE_RECONCILE:3`,
      `${IPC_PREFIX}xGUARD_TRANSFER_UNRESOLVED:1:committed`,
      'HOST_UNREACHABLE_RECONCILEX:3',
    ]) {
      expect(parseHostUnreachableFailure(new Error(message))).toBeNull();
      expect(parseGuardTransferError(new Error(message))).toBeNull();
    }
    // `<other message>:<JSON>` keeps its lists and is reported as a generic failure.
    const other = new Error(`${IPC_PREFIX}RECONCILE_STORE_UNAVAILABLE:${details([restore(COLLIDING_ID)], [transfer('t-GUARD_TRANSFER_ABORTED:4')])}`);
    expect(parseHostUnreachableFailure(other)).toBeNull();
    expect(parseGuardTransferError(other)).toBeNull();
    expect(parseReconcileFailureLists(other)).toEqual({
      reason: `${IPC_PREFIX}RECONCILE_STORE_UNAVAILABLE`,
      unresolvedRestores: [restore(COLLIDING_ID)],
      unresolvedTransfers: [transfer('t-GUARD_TRANSFER_ABORTED:4')],
    });
    expect(reconcileFailureReport(other)).toMatchObject({ code: 'RECONCILE_FAILED', taskCount: 2 });
  });

  it('a declared code wins over localized display text, which is never rescanned', () => {
    const guardFailure = {
      code: 'GUARD_TRANSFER_UNRESOLVED' as const,
      taskCount: 1,
      committed: true,
      unresolvedRestores: [],
      unresolvedTransfers: [transfer(COLLIDING_ID)],
    };
    const report = { code: guardFailure.code, committed: true, taskCount: 1, transfers: [], restores: [] };
    const localizedGuard = new GuardTransferClientError(guardFailure, report, `HOST_UNREACHABLE_RECONCILE:8 ${COLLIDING_ID}`);
    expect(parseHostUnreachableFailure(localizedGuard)).toBeNull();
    expect(parseGuardTransferError(localizedGuard)).toBe(guardFailure);

    const localizedHost = new HostUnreachableReconcileClientError(3, `GUARD_TRANSFER_UNRESOLVED:1:committed ${COLLIDING_ID}`);
    expect(parseGuardTransferError(localizedHost)).toBeNull();
    expect(parseHostUnreachableFailure(localizedHost)).toEqual({ taskCount: 3, unresolvedRestores: [] });

    // A localized generic failure carries its report: its text is not searched for codes.
    const localizedOther = Object.assign(new Error(`HOST_UNREACHABLE_RECONCILE:8:${details([], [])}`), {
      reconcileReport: { code: 'RECONCILE_FAILED', committed: false, taskCount: 1, transfers: [], restores: [] },
    });
    expect(parseHostUnreachableFailure(localizedOther)).toBeNull();
    expect(parseGuardTransferError(localizedOther)).toBeNull();
    // Another declared code never turns into a reconcile code either.
    expect(parseHostUnreachableFailure(Object.assign(new Error('HOST_UNREACHABLE_RECONCILE:2'), { code: 'INVALID_AUTO_START' }))).toBeNull();
  });

  it('reads the header fields positionally and the payload as one JSON value', () => {
    // A malformed payload yields empty lists, never a rescan of its text.
    expect(parseGuardTransferError(new Error(`GUARD_TRANSFER_UNRESOLVED:1:committed:{"unresolvedTransfers":[${JSON.stringify(transfer(COLLIDING_ID))}]`))).toEqual({
      code: 'GUARD_TRANSFER_UNRESOLVED',
      taskCount: 1,
      committed: true,
      unresolvedRestores: [],
      unresolvedTransfers: [],
    });
    // In-process errors: the declared code and parameters, with the lists from properties.
    const inProcess = Object.assign(new Error('GUARD_TRANSFER_UNRESOLVED:1:aborted'), {
      errorCode: 'GUARD_TRANSFER_UNRESOLVED',
      errorParams: { taskCount: 1, committed: false },
      unresolvedRestores: [restore(COLLIDING_ID)],
      unresolvedTransfers: [],
    });
    expect(parseHostUnreachableFailure(inProcess)).toBeNull();
    expect(parseGuardTransferError(inProcess)).toMatchObject({ committed: false, unresolvedRestores: [restore(COLLIDING_ID)] });
  });
});

describe('AUD-45 task references are bounded in code points, like validateTaskId', () => {
  const emoji = (count: number) => '\u{1F600}'.repeat(count);
  const valid = [
    { name: '600 supplementary-plane code points', taskId: emoji(600) },
    { name: '1024 supplementary-plane code points', taskId: emoji(1024) },
    { name: '1023 BMP + 1 supplementary code point', taskId: `${'a'.repeat(1023)}\u{1F600}` },
  ];

  it.each(valid)('keeps a valid ID of $name in transfers and restores', ({ taskId }) => {
    expect(validateTaskId(taskId)).toBe(taskId);
    expect(taskId.length).toBeGreaterThan(1024);
    const guard = parseGuardTransferError(new Error(`${IPC_PREFIX}GUARD_TRANSFER_UNRESOLVED:1:committed:${details([restore(taskId)], [transfer(taskId)])}`));
    expect(guard?.unresolvedTransfers).toEqual([transfer(taskId)]);
    expect(guard?.unresolvedRestores).toEqual([restore(taskId)]);
    expect(parseHostUnreachableFailure(new Error(`${IPC_PREFIX}HOST_UNREACHABLE_RECONCILE:1:${details([restore(taskId)], [])}`))?.unresolvedRestores).toEqual([
      restore(taskId),
    ]);
    // In-process records, including nested arm IDs.
    const inProcess = Object.assign(new Error('GUARD_TRANSFER_UNRESOLVED:1:committed'), {
      errorCode: 'GUARD_TRANSFER_UNRESOLVED',
      unresolvedRestores: [restore(taskId)],
      unresolvedTransfers: [{ hostId: HOST, taskId, previous: { task: { autoStart: { armId: ARM } } }, next: { task: { autoStart: { armId: NEXT_ARM } } } }],
    });
    expect(parseGuardTransferError(inProcess)).toMatchObject({ unresolvedRestores: [restore(taskId)], unresolvedTransfers: [transfer(taskId)] });
  });

  it('drops an over-limit 1025-code-point ID from transfers and restores', () => {
    const taskId = emoji(1025);
    expect(() => validateTaskId(taskId)).toThrow('INVALID_TASK_ID');
    const guard = parseGuardTransferError(
      new Error(`GUARD_TRANSFER_UNRESOLVED:1:committed:${details([restore(taskId), restore('kept')], [transfer(taskId), transfer('kept')])}`),
    );
    expect(guard?.unresolvedTransfers).toEqual([transfer('kept')]);
    expect(guard?.unresolvedRestores).toEqual([restore('kept')]);
    expect(parseHostUnreachableFailure(new Error(`HOST_UNREACHABLE_RECONCILE:1:${details([restore(taskId)], [])}`))?.unresolvedRestores).toEqual([]);
    const bmp = 'b'.repeat(1025);
    expect(parseHostUnreachableFailure(new Error(`HOST_UNREACHABLE_RECONCILE:1:${details([restore(bmp)], [])}`))?.unresolvedRestores).toEqual([]);
  });
});
