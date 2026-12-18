# Multi-Task Campaign Cockpit & Batch Task Management Implementation Plan

> **For agentic workers:** Follow TDD task-by-task (`- [ ]` steps). Backend Track (Tasks 1–6) executes on `us-ai` (`codex`, `6.2 sol` / `max`), Frontend Track (Tasks 7–13) branches from Backend's commit on `us-ai` (`claude`, `opus 5.5` / `xhigh`), followed by independent security & vulnerability audit on `us-ai` (`codex`, `6.3 astra`).

**Goal:** Build cross-host/single-host multi-task Campaign Cockpit views (main pane + standalone pop-out window), segmented per-GPU VRAM attribution, smart queue-deduplicated progress aggregation, sidebar waiting sub-badges, multi-select batch operations (delete, group assign, re-arm, auto-start policy patch), batched single-SSH remote waiter cancellation, sticky terminal lifecycle for log-only tasks, and group-level completion alerts.

**Architecture:** Extend `Registry` v2 backward-compatibly with tri-state `TaskRegistration.group?: string | null` (omitted from `launchConfigHash` so grouping never disrupts remote waiters) and `Preferences` (`windowBounds.group`, `sidebarViewMode`, `groupProgressModes`, `alerts.groupCompletedNotification`). Centralize grouping, segmented GPU attribution, and shared-queue deduplication in a pure shared projection layer (`src/shared/groups.ts`) consumed identically by the main pane, standalone pop-out `GroupMonitor` window, sidebar, and backend `AlertEngine`. Batch remote waiter cancellations per host via a new single-SSH `cancel_server_waits` op in `server_agent.py`.

**Tech Stack:** Electron 44, React 18, TypeScript (strict), Vitest + Testing Library, Pytest + zero-dependency Python 3 remote agent, SQLite store, Playwright (Electron visual audit).

**Spec:** `docs/superpowers/specs/2026-12-18-campaign-cockpit-and-batch-ops-design.md`

## Global Constraints

- Registry remains `version: 2`; all new fields (`TaskRegistration.group`, `Preferences.sidebarViewMode`, `Preferences.groupProgressModes`, `Preferences.windowBounds.group`, `AlertPreferences.groupCompletedNotification`, `AlertEvent.groupId`, `AlertEvent.hostIds`) are optional and 100% backward-compatible with existing files.
- `launchConfigHash(host, task)` MUST NOT include `task.group`. Changing, clearing, or setting `task.group: null` never cancels or relaunches remote `server_tmux` waiters.
- `HostSessionPool` remains strictly read-only (`readonly_probe.py --serve`); write/cancel operations run via one-shot `server_agent.py` invocations.
- Removing tasks NEVER kills running remote training processes; only removes registry entries and cancels remote waiters.
- Strict offline CSP (`default-src 'self'; font-src 'self'`), zero external URLs, zero `dangerouslySetInnerHTML`, zero `!important` in CSS, full `zh-CN` & `en-US` parity, Light & Dark theme parity across `1440×900`, `1280×800`, `960×650`.
- Active stall watchdog (auto-killing hung processes) is explicitly OUT OF SCOPE.

## Review Focus

1. **Disbanding an implicit `gpuSharing` group must not bounce back:** Setting `task.group = null` on a task that has `autoStart.gpuSharing.groupId` must keep it ungrouped across reload/save without modifying `gpuSharing.groupId` or `launchConfigHash` (pinned in Task 1 & Task 9).
2. **Same-host shared-queue tasks must never double-count progress:** Eight workers sharing `/runs/campaign` with `targetCount = 11200` on `lab-campus` plus eight workers sharing `/runs/ffhq` with `targetCount = 5000` on `xjtu-a100` in one cross-host group must aggregate to `max(lab) + max(xjtu) / 16200`, never `8*11200 + 8*5000` (pinned in Task 2).
3. **Log-only tasks finishing one-by-one must retain `completed`/`failed` state and final counts across polls:** A task without `status_json` that exits cleanly must stay `completed` with its final `progress` after poll #2, #3, ... so `group_completed` and `全选已完成` fire reliably, and cleanly reset when a new `runId` starts (pinned in Task 3).
4. **Mixed-config batch auto-start edits must not silently deadlock GPUs or fail the whole batch:** Setting `minFreeMemoryMiB` in `BatchAutoStartModal` must auto-raise `maxUtilizationPercent` to `100` on `idle_cap` tasks; non-SSH or non-`gpuSharing` tasks must be skipped with explicit preview counts rather than throwing `INVALID_AUTO_START` / `AUTO_START_SSH_ONLY` (pinned in Task 11).
5. **Partial failure during batched remote cancel must report every unconfirmed task:** If host A cancels 4/4 tasks via `cancel_server_waits` and host B is unreachable with 3 tasks, `reconcile.ts` must wait for all hosts and throw `HOST_UNREACHABLE_RECONCILE` with `taskCount === 3` and all 3 `affectedTasks`, and `forceLocal: true` must persist all 3 pending cancels (pinned in Task 4).

---

## File Structure Map

### Backend Track (Tasks 1–6 — `us-ai` `6.2 sol max`)
- Modify: `src/shared/contracts.ts` — `TaskRegistration.group?: string | null`, `Preferences` extensions (`sidebarViewMode`, `groupProgressModes`, `windowBounds.group`), `AlertEventKind` (`'group_completed'`), `AlertPreferences.groupCompletedNotification`, `AlertEvent.groupId`/`hostIds`.
- Modify: `src/shared/validate.ts` — validate all new optional fields strictly while preserving v2 legacy compatibility.
- Create: `src/shared/groups.ts` — pure domain projection: `resolveTaskGroup`, `projectTaskGroups`, `projectGroupGpuHosts`, `aggregateGroupProgress`.
- Modify: `src/domain/lifecycle.ts` — sticky terminal `completed`/`failed` + final progress retention for non-`status_json` tasks until new run/rearm.
- Modify: `src/launch/server_agent.py` — batched `cancel_server_waits` single-SSH operation.
- Modify: `src/transport/types.ts`, `src/transport/transport.ts` — `Transport.cancelServerWaits?` wired to `cancel_server_waits`.
- Modify: `src/launch/reconcile.ts` — per-host parallel batch cancellation using `cancelServerWaits` with bounded-parallel fallback (`concurrency = 2`) and full `affectedTasks` aggregation.
- Modify: `src/collector/alerts.ts`, `src/collector/service.ts` — `group_completed` summary alert, single-worker `training_completed` suppression when group notification active, `getRecentAlerts()` method on `ProductionMonitorApi`.
- Modify: `src/shared/api.ts`, `src/desktop/channels.ts`, `src/desktop/window.ts`, `src/desktop/ipc.ts`, `src/desktop/preload.ts`, `src/desktop/main.ts`, `src/mocks/api.ts` — `getRecentAlerts`, `openGroupWindow`, `onGroupSelected`, `onFocusGroup`, `createGroupWindowManager`, `?view=group&groupId=...` surface.
- Tests: `tests/unit/groups.test.ts`, `tests/unit/contracts.test.ts`, `tests/unit/lifecycle-sticky-terminal.test.ts`, `tests/launch/test_server_agent_batch_cancel.py`, `tests/launch/reconcile.test.ts`, `tests/unit/alerts-group.test.ts`, `tests/desktop/group-window-ipc.test.ts`.

### Frontend Track (Tasks 7–13 — `us-ai` `claude-opus-5-5 xhigh`)
- Modify: `src/renderer/global.d.ts`, `src/renderer/hooks/useMonitor.ts`, `src/renderer/main.tsx` — wire `getRecentAlerts`, `openGroupWindow`, `onGroupSelected`, `onFocusGroup`, `GroupMonitor` surface entry, auto-sync registry on `registryChanged` when no edit modal is open.
- Modify: `src/renderer/components/TaskFleetTree.tsx`, `src/renderer/styles/sidebar.css` — `按主机 / 按训练组` toggle, collapsible group headers, waiting/countdown/starting sub-badges, multi-select mode (`Shift+Click`, quick-select menu).
- Create: `src/renderer/components/CampaignCockpit.tsx`, `src/renderer/components/CampaignGpuMatrix.tsx`, `src/renderer/components/GroupMonitor.tsx`, `src/renderer/styles/campaign.css` — unified group view, top attention strip, completion banner, 4-tile KPI + multi-bucket progress bar, segmented 3-part VRAM GPU cards (`本组 / 他人 / 空闲`) with `仅看本组卡 / 显示全部卡` toggle, waiting-workers strip, compact worker table + inline `LogConsole` preview drawer, standalone pop-out window wrapper.
- Create: `src/renderer/components/BatchActionBar.tsx`, `src/renderer/components/BatchAutoStartModal.tsx`, `src/renderer/components/BatchGroupModal.tsx`, `src/renderer/components/BatchConfirmModal.tsx` — floating batch action bar, batch delete confirmation (explicit non-kill warning + `ForceLocalReconcileModal` integration), batch assign/ungroup, batch re-arm (default skip running + optional guard-refresh checkbox), batch disable auto-start, tri-state `BatchAutoStartModal` with `maxUtilizationPercent=100` guard.
- Modify: `src/renderer/App.tsx`, `src/renderer/components/Header.tsx`, `src/renderer/components/TaskEditor.tsx`, `src/renderer/components/SettingsModal.tsx`, `src/renderer/style.css`, `src/renderer/styles/layout.css`, `src/renderer/styles/overlays.css` — integrate `activeGroupId`, `selectedTaskIds`, `TaskEditor` optional `group` input, `SettingsModal` `groupCompletedNotification` toggle, `Header` `group_completed` click routing, narrow-screen `.global-error-banner` wrap fix.
- Modify: `src/renderer/i18n/zh-CN.ts`, `src/renderer/i18n/en-US.ts`, `DESIGN.md` — full bilingual copy and updated design system spec.
- Tests: `tests/ui/campaign-cockpit.test.tsx`, `tests/ui/batch-task-actions.test.tsx`, `tests/ui/sidebar-groups-and-badges.test.tsx`.

---

## Backend Track (Tasks 1–6)

### Task 1: Contracts, Validation & Registry v2 Compatibility

**Files:**
- Modify: `src/shared/contracts.ts`
- Modify: `src/shared/validate.ts`
- Modify: `src/launch/controller.ts` (verify/assert `task.group` is excluded from `launchConfigHash`)
- Test: `tests/unit/contracts.test.ts`

**Interfaces:**
- Produces in `src/shared/contracts.ts`:
  - `TaskRegistration.group?: string | null;`
  - `export type SidebarViewMode = 'host' | 'group';`
  - `export type GroupProgressMode = 'auto' | 'sum' | 'max' | 'tasks';`
  - `Preferences.windowBounds?: { main?: WindowBounds; gpu?: WindowBounds; group?: WindowBounds };`
  - `Preferences.sidebarViewMode?: SidebarViewMode;`
  - `Preferences.groupProgressModes?: Record<string, GroupProgressMode>;`
  - `AlertEventKind`: add `'group_completed'`
  - `AlertPreferences.groupCompletedNotification?: boolean;`
  - `AlertEvent.groupId?: string; AlertEvent.hostIds?: string[];`

- [ ] **Step 1: Write failing validation and config-hash tests in `tests/unit/contracts.test.ts`**
  - Assert `validateRegistry` accepts `group: undefined`, `group: 'FLAIR & FlowLPS'` (trimmed), `group: null` (explicit ungroup), and rejects `group: ''` (normalized or rejected — normalize whitespace-only string to `undefined`, reject control chars and length > 128).
  - Assert `launchConfigHash(host, { ...task, group: 'A' }) === launchConfigHash(host, { ...task, group: null }) === launchConfigHash(host, { ...task, group: undefined })`.
  - Assert `validatePreferences` accepts `sidebarViewMode`, `groupProgressModes`, `windowBounds.group`, `alerts.groupCompletedNotification`, and existing legacy 6-kind `preferences.json` unchanged.
  - Assert `validateAlertEvent` accepts `kind: 'group_completed'` with `groupId`, `hostIds: ['lab-campus', 'xjtu-a100']`, and non-empty `hostId: 'lab-campus'`.
- [ ] **Step 2: Run unit test to verify failure**
  - Run: `npx vitest run tests/unit/contracts.test.ts`
  - Expected: FAIL on unknown keys `group`, `sidebarViewMode`, `groupCompletedNotification`, `group_completed`.
- [ ] **Step 3: Implement contract types and strict validators in `src/shared/contracts.ts` and `src/shared/validate.ts`**
  - Add `'group'` to `TaskRegistration` `exact(...)` keys; validate `group === null || (typeof group === 'string' && trimmed 1..128 && !CONTROL_CHARS)`.
  - Add `'sidebarViewMode'`, `'groupProgressModes'` to `validatePreferences`; `'group'` to `windowBounds`; `'groupCompletedNotification'` to `AlertPreferences`; `'group_completed'` to `ALERT_EVENT_KINDS`; `'groupId'`, `'hostIds'` to `validateAlertEvent`.
- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/unit/contracts.test.ts tests/unit/config-migration.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/shared/contracts.ts src/shared/validate.ts tests/unit/contracts.test.ts && git commit -m "feat(contracts): add tri-state task group, preferences, and group_completed alert fields"`

---

### Task 2: Pure Shared Group Projection Layer (`src/shared/groups.ts`)

**Files:**
- Create: `src/shared/groups.ts`
- Test: `tests/unit/groups.test.ts`

**Interfaces:**
- Consumes: `MonitorSnapshot`, `Registry`, `TaskRegistration`, `TaskSnapshot`, `HostSnapshot`, `AlertEvent`, `GroupProgressMode` from `./contracts` and `./api`.
- Produces in `src/shared/groups.ts`:
  - `export interface ResolvedTaskGroup { groupKey: string | null; source: 'explicit' | 'gpu_sharing' | 'ungrouped'; }`
  - `export function resolveTaskGroup(reg: Pick<TaskRegistration, 'group' | 'autoStart'>): ResolvedTaskGroup`
  - `export interface GroupProgressBucket { bucketKey: string; hostId: string; label: string; completedCount: number | null; targetCount: number | null; fraction: number | null; taskIds: string[]; }`
  - `export interface GroupProgressSummary { mode: GroupProgressMode; completedCount: number | null; targetCount: number | null; fraction: number | null; buckets: GroupProgressBucket[]; iterationsPerSecond: number | null; etaSeconds: number | null; }`
  - `export interface GroupGpuCardAttribution { hostId: string; deviceId: string; name: string | null; utilPct: number | null; tempC: number | null; powerDrawW: number | null; powerLimitW: number | null; totalBytes: number | null; cardUsedBytes: number | null; groupUsedBytes: number; otherUsedBytes: number; freeBytes: number; estimatedByCard: boolean; isGroupActive: boolean; workers: { taskId: string; label: string; pid: number | null; memoryBytes: number | null; status: 'running' | 'countdown'; }[]; }`
  - `export interface GroupHostGpuSection { hostId: string; hostLabel: string; connection: HostSnapshot['connection']; errorCode: string | null; cards: GroupGpuCardAttribution[]; activeCardCount: number; totalCardCount: number; }`
  - `export interface GroupAttentionItem { id: string; taskId: string; taskLabel: string; hostId: string; severity: 'critical' | 'warning'; kind: 'failed' | 'disconnected' | 'autostart_error' | 'alert'; summary: string; observedAt: string | null; canRearm: boolean; }`
  - `export interface TaskGroupProjection { groupId: string; label: string; hostIds: string[]; isCrossHost: boolean; members: { task: TaskSnapshot; registration: TaskRegistration; host: HostSnapshot | null; assignedDeviceIds: string[]; processVramBytes: number | null; }[]; counts: { total: number; running: number; waiting: number; completed: number; failed: number; stopped: number; disconnected: number; }; gpuSummary: { activeGpuCount: number; totalHostsWithGpus: number; groupVramUsedBytes: number; involvedCardsTotalBytes: number; }; progress: GroupProgressSummary; gpuHosts: GroupHostGpuSection[]; waitingMembers: { taskId: string; label: string; hostId: string; phase: 'waiting' | 'countdown' | 'starting'; errorCode: string | null; message: string | null; selectedDeviceId: string | null; retryCount?: number; maxRetries?: number; }[]; attentionItems: GroupAttentionItem[]; isAllCompleted: boolean; }`
  - `export function projectTaskGroups(input: { snapshot: MonitorSnapshot; registry: Registry; progressModes?: Record<string, GroupProgressMode>; recentAlerts?: AlertEvent[]; dismissedAlertIds?: ReadonlySet<string>; nowMs?: number }): { groups: TaskGroupProjection[]; ungroupedTaskIds: string[] }`

- [ ] **Step 1: Write comprehensive failing tests in `tests/unit/groups.test.ts`**
  - Test `resolveTaskGroup`: explicit `group` wins over `gpuSharing.groupId`; `group: null` returns `{ groupKey: null, source: 'ungrouped' }` even when `gpuSharing.groupId` is set; `group: undefined` falls back to `gpuSharing.groupId`.
  - Test cross-host merge & Review Focus #2: 8 `lab-campus` workers sharing `/data2/runs/div2k` (`target=11200`, currents `10976..10985`) + 8 `xjtu-a100` workers sharing `/var/tmp/runs/ffhq` (`target=5000`, currents `3584..3595`) under `group: 'Paper Table 1'` → `auto` produces `14580 / 16200` (2 buckets), `sum` sums all 16, `max` returns `10985 / 11200`, `tasks` returns completed task count / 16.
  - Test segmented VRAM: card total `24564 MiB`, card used `22860 MiB`, our worker PID `9544 MiB` → `groupUsedBytes + otherUsedBytes + freeBytes === totalBytes`, `otherUsedBytes = 13316 MiB`, `freeBytes = 1704 MiB`; clamp `groupUsedBytes <= cardUsedBytes` with zero negative values; test graceful `estimatedByCard: true` when `activeProcesses` lacks per-PID VRAM.
  - Test waiting workers strip & `attentionItems`: recent `cuda_oom` alert within 30 min appears in `attentionItems`, ignored when in `dismissedAlertIds`, ignored when older than 30 min or from a previous `runId`.
- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run tests/unit/groups.test.ts`
  - Expected: FAIL with module not found.
- [ ] **Step 3: Implement `src/shared/groups.ts`**
  - Implement all exported pure functions with deterministic sorting (`running > 0` first, then `attentionItems.length > 0`, then `localeCompare` numeric).
- [ ] **Step 4: Run test to verify pass**
  - Run: `npx vitest run tests/unit/groups.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/shared/groups.ts tests/unit/groups.test.ts && git commit -m "feat(groups): add pure multi-host group projection, progress deduplication, and segmented GPU attribution"`

---

### Task 3: Sticky Terminal Lifecycle & Final Progress for Log-Only Tasks (`src/domain/lifecycle.ts`)

**Files:**
- Modify: `src/domain/lifecycle.ts:420-520`
- Test: `tests/unit/lifecycle-sticky-terminal.test.ts`

**Interfaces:**
- Consumes & preserves `projectTask(input: ProjectTaskInput): TaskSnapshot` signature in `src/domain/lifecycle.ts`.
- Behavior change:
  - When no active process (`mainInstance == null`, `queueInstance == null`, `attributionConfidence !== 'log_only'`), no `status_json` record overrides lifecycle, AND `previous?.lifecycle === 'completed' || previous?.lifecycle === 'failed'`:
    - Retain `lifecycle = previous.lifecycle`, `confidence = previous.confidence`, `reason = previous.reason`, `exitCode = previous.exitCode ?? null`, `terminalSummary = previous.terminalSummary ?? null`, `statusObservedAt = previous.statusObservedAt`.
    - Also retain `progress` from `previous.progress` (with `iterationsPerSecond: null`, `etaSeconds: null`, `freshness: 'stale'`, `progressFreshness: 'stale'`) when transitioning from `running` → `completed`/`failed` AND across subsequent terminal polls when `previous.progress.global.completedCount !== null || previous.progress.lastStepIndex !== null`.
  - When a new active process appears (`mainInstance != null` or `attributionConfidence === 'log_only'` with a new `runId`) OR a fresh `status_json` reports a non-terminal state (`running`/`starting`/`waiting`/`paused`), normal projection takes over cleanly.

- [ ] **Step 1: Write failing tests in `tests/unit/lifecycle-sticky-terminal.test.ts`**
  - Simulate a log-only task (no `status_json`): Poll 1 `running` at step `100/100`; Poll 2 process exits with `managedExitCode: 0` → `lifecycle === 'completed'` and `progress.global.completedCount === 100`; Poll 3 (5s later, no process, no `managedExitCode`) → MUST remain `lifecycle === 'completed'` and `progress.global.completedCount === 100` (not `not_observed` / `null`!).
  - Same test for `failed` (exit code `1` + `OutOfMemoryError` tail line) persisting across Poll 3 & Poll 4.
  - Poll 5: new process starts with new PID / `runId` → resets cleanly to `running` with fresh progress.
- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run tests/unit/lifecycle-sticky-terminal.test.ts`
  - Expected: FAIL on Poll 3 reverting to `not_observed` and empty progress.
- [ ] **Step 3: Implement sticky terminal preservation in `src/domain/lifecycle.ts`**
  - Update the `else if` branch after line 430 and the terminal progress preservation block after line 487.
  - Verify no regressions in existing `tests/unit/` lifecycle tests; adjust only if an existing test explicitly asserted 1-poll expiry (inspect before changing any existing test!).
- [ ] **Step 4: Run full unit suite on domain**
  - Run: `npx vitest run tests/unit/lifecycle-sticky-terminal.test.ts tests/unit/`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/domain/lifecycle.ts tests/unit/lifecycle-sticky-terminal.test.ts && git commit -m "feat(lifecycle): persist terminal completed/failed states and final progress for log-only tasks"`

---

### Task 4: Batched Single-SSH Remote Cancel (`server_agent.py`, `transport.ts`, `reconcile.ts`)

**Files:**
- Modify: `src/launch/server_agent.py`
- Modify: `src/transport/types.ts`
- Modify: `src/transport/transport.ts`
- Modify: `src/launch/reconcile.ts`
- Test: `tests/launch/test_server_agent_batch_cancel.py`, `tests/launch/reconcile.test.ts`

**Interfaces:**
- Produces in `src/launch/server_agent.py`:
  - Operation `cancel_server_waits`: request `{ op: "cancel_server_waits", items: [ <cancel_server_wait request payload>, ... ] }` (capped at `1 <= len(items) <= 128`, each item validated with `_validate_manager_request` with `op: "cancel_server_wait"`).
  - Returns `{ ok: True, results: [ { taskId, armId, configHash, ...statusPayload } | { taskId, armId, configHash, errorCode, unconfirmed: True, state: "failed", ... } ] }` — one failed item never aborts the rest of the batch!
- Produces in `src/transport/types.ts` & `src/transport/transport.ts`:
  - `cancelServerWaits?(items: Array<{ task: TaskRegistration; configHash: string }>, signal: AbortSignal): Promise<Map<string, ServerWaitResult>>` (maps `taskId` → `ServerWaitResult`, scales timeout cleanly with batch size capped at 30s).
- Updates in `src/launch/reconcile.ts`:
  - Group `changed` tasks by `hostId`, execute hosts in parallel (`Promise.all`), use `transport.cancelServerWaits` when available (1 SSH call per host!), else fallback to bounded-parallel `concurrency = 2` calling `transport.cancelServerWait`.
  - Collect ALL unconfirmed items across ALL hosts before throwing `HOST_UNREACHABLE_RECONCILE` (never fail fast and drop remaining hosts' `affectedTasks`).

- [ ] **Step 1: Write failing Python & TypeScript tests**
  - In `tests/launch/test_server_agent_batch_cancel.py`: dispatch `cancel_server_waits` with 5 items (2 waiting, 1 already cancelled, 1 config_mismatch, 1 invalid/missing) in one call → assert all 5 per-item results returned accurately and waiting records marked `cancelled`.
  - In `tests/launch/reconcile.test.ts`: test 2 hosts (host A with 4 tasks succeeds via single `cancelServerWaits` call; host B with 3 tasks unreachable) → assert `cancelServerWaits` called once per host (not 4 times), and `HOST_UNREACHABLE_RECONCILE` reports `taskCount === 3` and all 3 `affectedTasks`; test `forceLocal: true` queues all 3 pending cancels; test fallback when `cancelServerWaits` is undefined.
- [ ] **Step 2: Run tests to verify failure**
  - Run: `npm run test:python -- tests/launch/test_server_agent_batch_cancel.py` and `npx vitest run tests/launch/reconcile.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement `cancel_server_waits` in `server_agent.py`, `cancelServerWaits` in `transport.ts`/`types.ts`, and per-host parallel batching in `reconcile.ts`**
- [ ] **Step 4: Run tests to verify pass**
  - Run: `npm run test:python` and `npx vitest run tests/launch/reconcile.test.ts tests/transport/`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/launch/server_agent.py src/transport/types.ts src/transport/transport.ts src/launch/reconcile.ts tests/launch/test_server_agent_batch_cancel.py tests/launch/reconcile.test.ts && git commit -m "feat(launch): batch remote server-wait cancels per host over single SSH call"`

---

### Task 5: Group Completion Alerts (`group_completed`) & `getRecentAlerts()` API

**Files:**
- Modify: `src/collector/alerts.ts`
- Modify: `src/collector/service.ts`
- Modify: `src/shared/api.ts`
- Modify: `src/mocks/api.ts`
- Test: `tests/unit/alerts-group.test.ts`

**Interfaces:**
- Consumes: `resolveTaskGroup` from `../shared/groups`.
- Produces:
  - `MonitorApi.getRecentAlerts?(): Promise<AlertEvent[]>` (and add `'getRecentAlerts'` to `MONITOR_API_KEYS`).
  - `AlertEngine.evaluateGroups(snapshot: MonitorSnapshot, registry: Registry): AlertEvent[]`:
    - For each resolved group with `>= 2` enabled tasks:
      - Track prior group completion state (first observation seeds baseline without firing, preventing false alerts on app startup for already-completed groups!).
      - When transitioning from `< total` completed to `all enabled tasks lifecycle === 'completed'`, emit one `AlertEvent` with `kind: 'group_completed'`, `severity: 'info'`, `groupId`, `hostIds`, `hostId: hostIds[0]`, `taskId: null`.
    - When `isGroupCompletedEnabled(prefs)` is true (`prefs.groupCompletedNotification ?? prefs.enabledKinds.includes('training_completed')`), suppress individual `training_completed` alerts for tasks belonging to a multi-member (`>= 2`) group; standalone tasks continue firing `training_completed`.
    - `buildWebhookPayload` formats multi-host `group_completed` alerts cleanly (`Hosts: lab-campus, xjtu-a100 | Group: ...`).

- [ ] **Step 1: Write failing tests in `tests/unit/alerts-group.test.ts`**
  - Test 2-host 4-task group: tasks 1..3 complete → 0 alerts (individual `training_completed` suppressed); task 4 completes → exactly 1 `group_completed` alert with `groupId`, `hostIds: ['host-a', 'host-b']`, `hostId: 'host-a'`, `taskId: null`.
  - Test startup seed: group already 4/4 `completed` on first poll → 0 alerts fired.
  - Test legacy preferences (`groupCompletedNotification: undefined`, `enabledKinds: ['training_completed']`) → fires `group_completed`; explicit `groupCompletedNotification: false` → suppresses `group_completed` and restores individual `training_completed`.
  - Test standalone task (no group) → still fires `training_completed`.
  - Test `ProductionMonitorApi.getRecentAlerts()` returns retained alerts.
- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run tests/unit/alerts-group.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement group completion alerts in `alerts.ts`, wire in `service.ts`, expose `getRecentAlerts` in `api.ts` and `mocks/api.ts`**
- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/unit/alerts-group.test.ts tests/unit/`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/collector/alerts.ts src/collector/service.ts src/shared/api.ts src/mocks/api.ts tests/unit/alerts-group.test.ts && git commit -m "feat(alerts): add group_completed summary alerts and getRecentAlerts API"`

---

### Task 6: Standalone Group Window & IPC Channels (`desktop/`)

**Files:**
- Modify: `src/desktop/channels.ts`
- Modify: `src/desktop/window.ts`
- Modify: `src/desktop/ipc.ts`
- Modify: `src/desktop/preload.ts`
- Modify: `src/desktop/main.ts`
- Modify: `src/shared/api.ts` (`DesktopApi`)
- Test: `tests/desktop/group-window-ipc.test.ts`

**Interfaces:**
- Produces in `src/desktop/channels.ts`:
  - `recentAlerts: 'monitor:get-recent-alerts'`
  - `openGroup: 'desktop:open-group'`
  - `groupSelected: 'desktop:group-selected'`
  - `focusGroup: 'desktop:focus-group'`
- Produces in `src/shared/api.ts` (`DesktopApi`):
  - `openGroupWindow?(groupId: string): Promise<void>;`
  - `onGroupSelected?(listener: (groupId: string) => void): () => void;`
  - `onFocusGroup?(listener: (groupId: string) => void): () => void;`
- Produces in `src/desktop/window.ts`:
  - `Surface = 'main' | 'gpu' | 'group'`
  - `createGroupWindowManager(geometry?: WindowGeometry)` — mirrors `createGpuWindowManager`, loads `?view=group&groupId=<encoded>`, sends `CHANNELS.groupSelected` when switching groups in an open window, persists bounds under `windowBounds.group`, enforces `will-navigate`/`will-redirect` origin lock & theme sync.
- Produces in `src/desktop/main.ts`:
  - Desktop notification click handler: when `alert.kind === 'group_completed'` (or `alert.groupId` present and `!alert.taskId`), show/focus main window and send `CHANNELS.focusGroup` with `{ groupId: alert.groupId }`.

- [ ] **Step 1: Write failing IPC & window tests in `tests/desktop/group-window-ipc.test.ts`**
  - Test `CHANNELS.recentAlerts` validates and returns `AlertEvent[]` (rejects unauthorized sender).
  - Test `CHANNELS.openGroup` validates non-empty groupId (`1..128`, no control chars) and invokes `windows.openGroupWindow(groupId)`.
  - Test `createWindowGeometry` saves/restores `group` surface bounds independently of `main` and `gpu`.
- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run tests/desktop/group-window-ipc.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement channels, `createGroupWindowManager`, IPC handlers, preload bindings, and notification click routing**
- [ ] **Step 4: Run full backend verification**
  - Run: `npm run typecheck && npm run test:python && npm run test:unit`
  - Expected: All pass with 0 errors.
- [ ] **Step 5: Commit**
  - `git add src/desktop/channels.ts src/desktop/window.ts src/desktop/ipc.ts src/desktop/preload.ts src/desktop/main.ts src/shared/api.ts tests/desktop/group-window-ipc.test.ts && git commit -m "feat(desktop): add standalone GroupMonitor window, focusGroup routing, and recentAlerts IPC"`

---

## Frontend Track (Tasks 7–13)

### Task 7: Renderer Hooks, Registry Sync, Narrow Error Banner Fix & i18n Scaffolding

**Files:**
- Modify: `src/renderer/global.d.ts`
- Modify: `src/renderer/hooks/useMonitor.ts`
- Modify: `src/renderer/styles/layout.css`
- Modify: `src/renderer/i18n/zh-CN.ts`, `src/renderer/i18n/en-US.ts`

**Interfaces:**
- Consumes: `MonitorApi.getRecentAlerts`, `DesktopApi.openGroupWindow`, `onGroupSelected`, `onFocusGroup`, `Preferences.sidebarViewMode`, `Preferences.groupProgressModes`, `AlertPreferences.groupCompletedNotification`.
- Produces in `useMonitor.ts`:
  - Hydrates `alerts` on mount via `window.monitor?.getRecentAlerts?.()` (deduped by `alertId` against live `alert` updates).
  - Adds `dismissedAlertIds: Set<string>` + `dismissAlert(alertId: string)` (distinct from `markAlertsRead` bell counter so bell click doesn't clear `CampaignCockpit` `attentionItems`).
  - Exposes `syncRegistryFromExternal(next: Registry)` / auto-syncs `registry` on `onRegistryChanged` while clearing stale `registryError`.
- CSS fix in `src/renderer/styles/layout.css`:
  - `.global-error-banner`: `flex-wrap: wrap; gap: 8px;`, message span `flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere;`, action buttons `flex-shrink: 0;` so `重新加载配置` is always visible from `700px` to `1440px+`.

- [ ] **Step 1: Update `global.d.ts`, `useMonitor.ts`, `layout.css`, and add all new `zh-CN` / `en-US` i18n keys**
- [ ] **Step 2: Run typecheck**
  - Run: `npm run typecheck`
  - Expected: EXIT 0.
- [ ] **Step 3: Commit**
  - `git add src/renderer/global.d.ts src/renderer/hooks/useMonitor.ts src/renderer/styles/layout.css src/renderer/i18n/zh-CN.ts src/renderer/i18n/en-US.ts && git commit -m "feat(renderer): hydrate cross-window alerts, fix narrow error banner wrap, add campaign/batch i18n"`

---

### Task 8: Sidebar `按主机 / 按训练组` Switch, Collapsible Groups, Waiting Sub-Badges & Multi-Select

**Files:**
- Modify: `src/renderer/components/TaskFleetTree.tsx`
- Modify: `src/renderer/styles/sidebar.css`
- Test: `tests/ui/sidebar-groups-and-badges.test.tsx`

**Interfaces:**
- Consumes: `TaskGroupProjection` from `../../shared/groups`.
- Props added to `TaskFleetTreeProps`:
  - `groups?: TaskGroupProjection[]`
  - `ungroupedTaskIds?: string[]`
  - `viewMode?: SidebarViewMode` (`'host' | 'group'`)
  - `onChangeViewMode?: (mode: SidebarViewMode) => void`
  - `activeGroupId?: string | null`
  - `onSelectGroup?: (groupId: string) => void`
  - `selectionMode?: boolean`
  - `selectedTaskIds?: ReadonlySet<string>`
  - `onToggleSelectionMode?: () => void`
  - `onToggleTaskSelection?: (taskId: string, opts?: { shiftKey?: boolean; orderedVisibleIds?: string[] }) => void`
  - `onQuickSelect?: (preset: 'completed' | 'failed' | 'group' | 'host' | 'clear', scopeId?: string) => void`

- [ ] **Step 1: Write failing UI tests in `tests/ui/sidebar-groups-and-badges.test.tsx`**
  - Render failed/paused task with `autoStart.phase === 'waiting'` (`GPU_SHARING_WAITING`) → assert both lifecycle badge AND orange waiting sub-badge (`等待空闲`) appear in sidebar.
  - Toggle `按主机` ↔ `按训练组` → assert cross-host group renders as single collapsible header showing `2 台主机`, active GPU count, running/total count, and progress%; clicking header invokes `onSelectGroup(groupId)`.
  - In `按主机` view, >=2 tasks in the same group collapse under a group sub-header.
  - Enable multi-select mode, click item 1 then Shift+click item 4 → assert items 1..4 all selected; click quick-select `全选已完成` → assert only completed tasks selected.
- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run tests/ui/sidebar-groups-and-badges.test.tsx`
  - Expected: FAIL.
- [ ] **Step 3: Implement updated `TaskFleetTree.tsx` and `sidebar.css`**
- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/ui/sidebar-groups-and-badges.test.tsx`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/renderer/components/TaskFleetTree.tsx src/renderer/styles/sidebar.css tests/ui/sidebar-groups-and-badges.test.tsx && git commit -m "feat(sidebar): add host/group view toggle, waiting sub-badges, and multi-select"`

---

### Task 9: Unified Campaign Cockpit & Segmented GPU Matrix (`CampaignCockpit.tsx`, `CampaignGpuMatrix.tsx`)

**Files:**
- Create: `src/renderer/components/CampaignCockpit.tsx`
- Create: `src/renderer/components/CampaignGpuMatrix.tsx`
- Create: `src/renderer/styles/campaign.css`
- Modify: `src/renderer/style.css` (import `./styles/campaign.css`)
- Test: `tests/ui/campaign-cockpit.test.tsx`

**Interfaces:**
- Consumes: `TaskGroupProjection`, `GroupHostGpuSection`, `GroupProgressMode` from `../../shared/groups`; `LogConsole` for inline quick log preview.
- Produces:
  - `CampaignCockpit` component:
    - Top header: group title, inline rename trigger, host status pills (click → host overview), progress mode selector (`auto` / `sum` / `max` / `tasks`), `批量调整自动启动`, optional `弹出独立窗口` (hidden inside standalone window), group actions menu (`重命名组` / `解散分组` / `全选本组`).
    - Conditional **Attention Strip** (`attentionItems.length > 0`): lists unhealthy workers with 1-click log peek, dismiss alert, and `一键重拉异常项`.
    - Conditional **All-Completed Banner** (`isAllCompleted`): green strip with `一键清理本组已完成任务`.
    - 4-cell KPI strip (`总任务数与状态分布`, `占用 GPU 与主机数`, `本组显存 / 涉及卡总显存`, `汇总进度与 ETA`) + multi-bucket progress bar.
    - `CampaignGpuMatrix`: `仅看本组卡 (N)` / `显示全部卡 (M)` toggle, grouped by host, each GPU card rendering a 3-segment VRAM bar (`本组` / `他人` / `空闲`), exact tabular GiB readout, worker chips (clicking highlights worker row below), plus compact Waiting Workers Strip underneath.
    - Compact Worker Table with status filter capsules (`全部 / 运行中 / 等待中 / 已完成 / 异常`), checkboxes syncing with `selectedTaskIds`, and clicking a row expands/updates an inline collapsible `LogConsole` preview drawer with an `进入完整详情` jump button.

- [ ] **Step 1: Write failing UI tests in `tests/ui/campaign-cockpit.test.tsx`**
  - Render cross-host 16-worker group (`lab-campus` + `xjtu-a100`): assert KPIs display total tasks, active GPUs across 2 hosts, deduplicated progress `14,580 / 16,200`, and segmented VRAM bars (`本组` / `他人` / `空闲`).
  - Toggle `仅看本组卡` ↔ `显示全部卡` and assert non-group idle cards appear/hide.
  - Verify Attention Strip renders OOM/failed workers and `一键重拉异常项` triggers re-arm only for failed tasks.
  - Verify clicking a worker row opens inline log preview and `进入完整详情` calls `onSelectTask`.
  - Verify `isAllCompleted` renders completion banner with cleanup button, and `解散分组` calls `onUngroupTasks` setting `group: null`.
- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run tests/ui/campaign-cockpit.test.tsx`
  - Expected: FAIL.
- [ ] **Step 3: Implement `CampaignGpuMatrix.tsx`, `CampaignCockpit.tsx`, and `campaign.css`**
- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/ui/campaign-cockpit.test.tsx`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/renderer/components/CampaignCockpit.tsx src/renderer/components/CampaignGpuMatrix.tsx src/renderer/styles/campaign.css src/renderer/style.css tests/ui/campaign-cockpit.test.tsx && git commit -m "feat(ui): add CampaignCockpit, segmented VRAM GPU matrix, and inline log drawer"`

---

### Task 10: Batch Action Bar & Modals (Delete, Group Assign, Re-Arm, Disable)

**Files:**
- Create: `src/renderer/components/BatchActionBar.tsx`
- Create: `src/renderer/components/BatchGroupModal.tsx`
- Create: `src/renderer/components/BatchConfirmModal.tsx`
- Modify: `src/renderer/styles/overlays.css`

**Interfaces:**
- `BatchActionBar`: floating bar anchored at bottom of main content when `selectedTaskIds.size > 0`, showing count, quick-select dropdown (`全选已完成 / 全选失败 / 全选当前组 / 清空`), and buttons: `批量清理`, `归入/移出组`, `重新等待`, `停用自动启动`, `调整自动启动`.
- `BatchConfirmModal`:
  - `kind: 'delete'`: displays breakdown (`已完成 / 失败 / 运行中 / 等待中`), explicit non-kill safety notice ("删除仅移出监控并取消未完成的远端等待，不会终止运行中进程"), extra warning banner if `runningCount > 0`.
  - `kind: 'rearm'`: defaults to targeting non-running SSH tasks with `autoStart`, displays skipped counts (`已跳过 N 个运行中任务`, `已跳过 M 个未配置/非 SSH 任务`), plus optional checkbox `同时刷新运行中任务的远端守护` (`includeRunning`).
  - `kind: 'disable_autostart'`: confirms count of enabled `autoStart` tasks to disable.
- `BatchGroupModal`: dropdown of existing group names + free-text new group input + explicit `移出训练组（设为独立任务）` action (writes `group: null`).

- [ ] **Step 1: Implement `BatchActionBar.tsx`, `BatchGroupModal.tsx`, `BatchConfirmModal.tsx`, and modal styles**
- [ ] **Step 2: Run typecheck**
  - Run: `npm run typecheck`
  - Expected: EXIT 0.
- [ ] **Step 3: Commit**
  - `git add src/renderer/components/BatchActionBar.tsx src/renderer/components/BatchGroupModal.tsx src/renderer/components/BatchConfirmModal.tsx src/renderer/styles/overlays.css && git commit -m "feat(batch): add floating BatchActionBar, BatchGroupModal, and BatchConfirmModal"`

---

### Task 11: Tri-State `BatchAutoStartModal` & Batch Registry Patching Logic

**Files:**
- Create: `src/renderer/components/BatchAutoStartModal.tsx`
- Create: `src/renderer/utils/batch-registry.ts` (pure helper functions for batch delete, batch group assign/disband, batch rearm, batch disable, and tri-state autoStart patching)
- Test: `tests/ui/batch-task-actions.test.tsx`

**Interfaces:**
- Produces in `src/renderer/utils/batch-registry.ts`:
  - `buildBatchRemoveRegistry(registry, taskIds): Registry`
  - `buildBatchGroupRegistry(registry, taskIds, nextGroup: string | null): Registry`
  - `buildBatchRearmRegistry(registry, taskIds, snapshots, opts: { includeRunning: boolean }): { registry: Registry; updatedIds: string[]; skippedRunningIds: string[]; skippedIneligibleIds: string[] }`
  - `buildBatchDisableAutoStartRegistry(registry, taskIds): { registry: Registry; updatedIds: string[] }`
  - `buildBatchPatchAutoStartRegistry(registry, taskIds, patch: BatchAutoStartPatch): { registry: Registry; updatedIds: string[]; skippedIneligibleIds: string[]; warnings: string[] }`
    - Invariant: setting `minFreeMemoryMiB` auto-sets `maxUtilizationPercent = 100` on tasks whose current `maxUtilizationPercent < 100` (prevents `idle_cap` deadlock).
    - Invariant: skips non-SSH hosts and skips non-`gpuSharing` tasks when only `gpuSharing.*` fields are patched; preserves each task's `autoStart.enabled` boolean; refreshes `armId` only on tasks whose `autoStart` payload actually changed; validates every modified task with `validateAutoStartConfig`.

- [ ] **Step 1: Write failing tests in `tests/ui/batch-task-actions.test.tsx`**
  - Test Review Focus #4: `BatchAutoStartModal` setting `minFreeMemoryMiB = 10000` on an `idle_cap` task (`maxUtilizationPercent: 5`) produces `maxUtilizationPercent: 100` and passes `validateRegistry`; non-SSH and non-sharing tasks are skipped and surfaced in preview; `autoStart.enabled === false` stays `false`.
  - Test batch re-arm default skips running tasks unless `includeRunning` is checked.
  - Test batch delete invokes single `updateRegistry`, and when `HOST_UNREACHABLE_RECONCILE:3` is thrown, opens `ForceLocalReconcileModal` and retries with `{ forceLocal: true }`.
  - Test batch ungroup writes `group: null` and keeps `gpuSharing.groupId` untouched.
- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run tests/ui/batch-task-actions.test.tsx`
  - Expected: FAIL.
- [ ] **Step 3: Implement `batch-registry.ts` and `BatchAutoStartModal.tsx`**
- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run tests/ui/batch-task-actions.test.tsx`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/renderer/utils/batch-registry.ts src/renderer/components/BatchAutoStartModal.tsx tests/ui/batch-task-actions.test.tsx && git commit -m "feat(batch): add tri-state BatchAutoStartModal and pure batch registry patchers"`

---

### Task 12: Wire Main App, `GroupMonitor` Pop-Out Window, `TaskEditor`, `SettingsModal`, `Header`

**Files:**
- Create: `src/renderer/components/GroupMonitor.tsx`
- Modify: `src/renderer/main.tsx` (`?view=group` → `<GroupMonitor />`)
- Modify: `src/renderer/App.tsx` — wire `activeGroupId`, `selectedTaskIds`, `selectionMode`, `projectTaskGroups`, `CampaignCockpit`, `BatchActionBar`, batch modals, `onFocusGroup`, `ForceLocalReconcileModal` for batch ops, auto-sync `registryChanged` when no edit modal open.
- Modify: `src/renderer/components/Header.tsx` — breadcrumb for active group, click routing for `group_completed` alerts (`onSelectAlertGroup`).
- Modify: `src/renderer/components/TaskEditor.tsx` & `src/renderer/components/task-form.ts` — add optional `训练组 (Group)` input field with datalist of existing groups.
- Modify: `src/renderer/components/SettingsModal.tsx` — add `训练组全部完成时合并通知` (`groupCompletedNotification`) toggle in Alerts tab.

- [ ] **Step 1: Implement `GroupMonitor.tsx` and update `main.tsx`, `App.tsx`, `Header.tsx`, `TaskEditor.tsx`, `task-form.ts`, `SettingsModal.tsx`**
- [ ] **Step 2: Run full typecheck & unit tests**
  - Run: `npm run typecheck && npm run test:unit`
  - Expected: PASS with 0 errors.
- [ ] **Step 3: Commit**
  - `git add src/renderer/ && git commit -m "feat(app): integrate CampaignCockpit, GroupMonitor popup window, and batch management"`

---

### Task 13: Update `DESIGN.md`, Build, and Visual Verification

**Files:**
- Modify: `DESIGN.md` — document Campaign Cockpit, segmented VRAM GPU cards, sidebar Host/Group switch & waiting sub-badges, multi-select batch toolbar, and standalone Group Monitor window.

- [ ] **Step 1: Update `DESIGN.md` accurately to reflect the shipped UI & tokens**
- [ ] **Step 2: Run full verification suite & Chromium visual check**
  - Run: `npm run typecheck && npm run test:python && npm run test:unit && npm run build`
  - Verify rendered screenshots in Chromium across Light & Dark themes × `zh-CN` & `en-US` × `1440×900`, `1280×800`, `960×650` (and narrow `700px` for `.global-error-banner` `重新加载配置` button visibility!).
- [ ] **Step 3: Commit**
  - `git add DESIGN.md && git commit -m "docs: update DESIGN.md with Campaign Cockpit and batch management specs"`

---

## Independent Audit Gate (Task 14 — `us-ai` `6.3 astra`)

- [ ] **Step 1: Dispatch `gpt-6.3-astra` on `us-ai` to perform a full security, concurrency, and bug audit** over the combined backend + frontend diff against `main`, specifically checking:
  - Python `server_agent.py` `cancel_server_waits` input validation, DoS/bound limits, symlink/path traversal, lock handling, partial failure reporting;
  - Electron IPC boundaries (`openGroup`, `recentAlerts`, `focusGroup`), preload exposure, `will-navigate` URL lockdown for `?view=group&groupId=...` (query-param injection / XSS);
  - `lifecycle.ts` sticky terminal state edge cases (stale progress, restart transitions, `status_json` precedence);
  - `groups.ts` division-by-zero / negative VRAM / NaN / prototype-pollution group names (`__proto__`, `constructor`);
  - `BatchAutoStartModal` & `reconcile.ts` `REVISION_CONFLICT`, `forceLocal` consistency, and non-SSH validation.
- [ ] **Step 2: Route every confirmed finding back to Backend (`6.2 sol max`) or Frontend (`opus 5.5 xhigh`) for remediation**
- [ ] **Step 3: Re-verify with `6.3 astra` until zero unresolved vulnerabilities/defects remain, run full `typecheck + test:python + test:unit + build`, and report to user.**
