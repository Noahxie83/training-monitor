# Training Monitor — Design System & UI Specification

Training Monitor adopts a unified, bilingual (**zh-CN / en-US**) telemetry workstation design system built around two cohesive palettes — **Atelier Precision Light** and **Obsidian Telemetry Studio Dark** — sharing one single structural layout across light and dark themes.

---

## 1. Typography & Local Offline Fonts

- **UI Sans (`--font-sans`)**: `'Inter'` (`400 / 500 / 600 / 700`), locally bundled WOFF2 in `src/renderer/assets/fonts/` (`@font-face` in `src/renderer/styles/tokens.css`), falling back cleanly to `'PingFang SC'`, `'Noto Sans SC'`, `'Microsoft YaHei UI'`, `system-ui`, `-apple-system`, `sans-serif`.
- **Technical Monospace (`--font-mono`)**: `'JetBrains Mono'` (`400 / 500 / 600`), locally bundled WOFF2 in `src/renderer/assets/fonts/`, applied strictly to logs, numeric readouts, PIDs, step counters, file paths, regex inputs, and tmux commands.
- **100% Offline CSP Compliance**: Zero external Google Fonts or CDN links; `index.html` enforces `default-src 'self'; font-src 'self'`.
- **Tabular Numerals**: All dynamic numeric KPIs, percentages, clocks, VRAM counters, and log timestamps use `font-variant-numeric: tabular-nums` to prevent horizontal jitter during live updates.

### Type Scale (Tokens in `src/renderer/styles/tokens.css`)

| Role | Token | Size | Weight | Font |
| :--- | :--- | :---: | :---: | :--- |
| Page / Task Title | `--text-page-title` | `20px` (`16px` ≤ 1050px) | `600` | Inter |
| KPI Hero Figure | `--text-hero-kpi` | `22px` (`17px` cockpit / `14px` ≤ 1050px) | `600` | JetBrains Mono (`tabular-nums`) |
| Section Heading | `--text-section` | `14px` | `600` | Inter |
| Body / Controls | `--text-body` | `13px` | `400 / 500` | Inter |
| Meta / Log Stream | `--text-meta` | `12px` (`22px` log line-height) | `400 / 500` | Inter / JetBrains Mono |
| Log Timestamps / Dense Meta | `--text-log-meta` | `11.5px` | `400 / 500` | JetBrains Mono (`tabular-nums`) |

---

## 2. Color Palette & Surface Depth

Light and Dark themes use strictly matching surface tokens (`--bg-canvas`, `--bg-sidebar`, `--bg-surface`, `--bg-surface-hover`, `--bg-surface-active`, `--bg-inset`, `--bg-header`), recessed `--bg-inset` log wells, and high-contrast ink tokens (`--accent-ink`, `--danger-ink`) on solid accent/danger fills (WCAG AAA ≥ 7:1).

| Token | Atelier Light (`data-theme="light"`) | Obsidian Dark (`data-theme="dark"`) | Usage |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#F4F5F7` | `#0E1014` | App shell background & main canvas |
| `--bg-sidebar` | `#ECEEF2` | `#12151B` | Left fleet tree sidebar & GPU host tabs |
| `--bg-surface` | `#FFFFFF` | `#161A22` | Telemetry cards, GPU cards, popovers, modals |
| `--bg-surface-hover` | `#F8F9FB` | `#1D222D` | Interactive hover backgrounds |
| `--bg-surface-active` | `#E4E8F0` | `#232A38` | Selected/pressed host & control states |
| `--bg-inset` | `#F1F3F6` | `#0B0D11` | Recessed terminal log stream well, inputs, chart plot |
| `--bg-header` | `#FFFFFF` | `#161A22` | 44px integrated titlebar & GPU toolbar |
| `--border-subtle` | `rgba(15, 23, 42, 0.08)` | `rgba(255, 255, 255, 0.08)` | Card hairlines and panel dividers |
| `--border-strong` | `rgba(15, 23, 42, 0.16)` | `rgba(255, 255, 255, 0.15)` | Inputs, buttons, modal borders, active outlines |
| `--text-primary` | `#111827` | `#F1F5F9` | Primary headings & values |
| `--text-secondary` | `#4B5563` | `#94A3B8` | Labels, metadata, secondary copy |
| `--text-muted` | `#6B7280` | `#64748B` | Timestamps, placeholders, captions |
| `--accent-primary` | `#2563EB` | `#60A5FA` | Primary actions, active selections, focus rings |
| `--accent-primary-hover` | `#1D4ED8` | `#93C5FD` | Primary button hover fill |
| `--accent-ink` | `#FFFFFF` | `#0B1120` | Foreground text on `--accent-primary` fills |
| `--status-running` | `#059669` | `#34D399` | Active training, connected host |
| `--status-warning` | `#D97706` | `#FBBF24` | Queued, stale, countdown, high load |
| `--status-danger` | `#DC2626` | `#F87171` | Disconnected, OOM/crash, error logs, danger actions |
| `--danger-ink` | `#FFFFFF` | `#0B1120` | Foreground text on solid `--status-danger` fills (hover danger buttons, alert badge) |
| `--status-info` | `#2563EB` | `#60A5FA` | Confirmed attribution & informational notices |
| `--status-neutral` | `#6B7280` | `#94A3B8` | Stopped / ready / unobserved neutral states |

### 4-Tier GPU Load Color Scale

- **Idle (`0–10%`)**: `--load-idle` (`#059669` light / `#34D399` dark)
- **Active (`11–70%`)**: `--load-active` (`#2563EB` light / `#60A5FA` dark)
- **High (`71–90%`)**: `--load-high` (`#D97706` light / `#FBBF24` dark)
- **Critical (`91–100%`)**: `--load-critical` (`#DC2626` light / `#F87171` dark)
- **Unknown**: `--load-unknown` (`#94A3B8` light / `#475569` dark)

---

## 3. Optical Iconography & Chrome Integration

- **Icons**: All UI icons are rendered via `lucide-react` inside `src/renderer/components/Icon.tsx` (`strokeWidth={1.75}`, crisp `12–16px` sizing). Zero bare Unicode symbols (`↑`, `↓`, `⏳`, `✓`, `✕`, `●`, `⚙`, `▶`, `⏸`) appear in controls.
- **Electron Integrated Titlebar & Safe Area**:
  - `src/desktop/window.ts` enables frameless integrated chrome (`titleBarStyle: 'hidden'` + `titleBarOverlay` on Windows; `titleBarStyle: 'hiddenInset'` on macOS) with `-webkit-app-region: drag` on `.app-header` / `.gpu-monitor-toolbar` and `no-drag` on interactive controls.
  - Both `.app-header` and `.gpu-monitor-toolbar` (also reused by the pop-out training-group window as `.gpu-monitor-toolbar.group-monitor-toolbar`, whose group switcher `<select>` is `no-drag`; including `@media (max-width: 700px)`) preserve `env(titlebar-area-x)` / `env(titlebar-area-width)` and apply a `78px` left safe-area inset (`html.platform-darwin { --titlebar-inset-left: 78px }`) for macOS traffic-light buttons.
  - Window background color, `nativeTheme.themeSource`, and Windows `titleBarOverlay` colors synchronize automatically on startup and whenever preferences change (`syncWindowTheme`).
- **Anti-Flash Theme Switching**: Switching themes adds `.theme-switching` to `document.documentElement` for a single animation frame (`* { transition: none }`), completely eliminating white-flash transitions on dark buttons.
- **Custom Scrollbars**: Thin `6px` theme-adaptive custom scrollbars across sidebar, main scroll areas, log viewport, and modals.
- **Modular CSS Architecture**: `src/renderer/style.css` imports **11 focused modules** under `src/renderer/styles/` (`tokens.css`, `base.css`, `primitives.css`, `layout.css`, `sidebar.css`, `cockpit.css`, `gpu.css`, `logs.css`, `overlays.css`, `campaign.css`, `recovery.css`) with **zero `!important` overrides** and zero undefined class references.
- **Narrow-Safe Global Error Banner**: `.global-error-banner` uses `flex-wrap: wrap`; its message `<span>` has `min-width: 0` + `overflow-wrap: anywhere` and its action buttons `flex-shrink: 0`, so `重新加载配置` / `Reload config` wraps below long messages instead of being clipped, even at `700px`.

---

## 4. Unified Layout & Core Views

### Unified Structural Geometry (No Light/Dark Layout Mutation)

Both Light and Dark themes share the exact same layout hierarchy:
1. **44px Deduplicated Top Header (`Header.tsx`)**: Brand + subtle `DEMO` badge (demo mode only), active host breadcrumb (`PLATFORM` badge + display name + optional task name) + inline status pill opening a diagnostic popover, and right-aligned action cluster (Process Discovery, Standalone GPU Window, Refresh with spin feedback, Alert Bell + unread badge + popover — unread is a set of live alert IDs (badge = its size; hydrated history is not unread, matching the tray), so a dismissal or an `onAlertsChanged` history from another window drops exactly the removed IDs; opening it only marks alerts read (`desktop.markAlertsRead`), each entry has an `×` dismiss (`dismissAlert`) and `清空` clears the shared history (`clearAlerts`), both re-broadcast to every window via `onAlertsChanged` — `EN/中` Language Toggle, Theme Toggle, Settings).
2. **Collapsible Inline Host Alert Strip (`HostConnectionPanel.tsx`)**: `0px` height when the selected host is healthy and connected; automatically appears only for disconnects, disabled hosts (jumping directly to Host Settings), pending connections, or probe errors.
3. **232px Left Fleet Sidebar (`TaskFleetTree.tsx`, `210px` ≤ 1100px)**: Host groups (`role="group"` containing leaf `role="treeitem"` rows) with platform badge + display name, non-overlapping action buttons vs right summary badges, task list with pulsing running dot + algorithm subtitle + accessible portal menu, and a bottom fleet online/running status footer with quick `+ Add Host`.
   - **`按主机 / 按训练组` segmented toggle** (persisted as `preferences.sidebarViewMode`; group mode always renders its group sections plus the standalone section — with zero groups it shows a `暂无训练组` hint above `独立任务`). Host mode folds `>= 2` same-group tasks of a host under a collapsible, clickable group sub-header (`.fleet-cluster`); group mode renders collapsible cross-host group cards (`.fleet-group-header`) with host count, active GPU count, `running/total` and progress `%` chips plus an attention chip, followed by a `独立任务 / Standalone tasks` section. `Ctrl+1~9`, its row hints and Shift ranges all follow the same visible order (`fleetTaskOrder(…, collapsed)` skips collapsed groups/clusters; App owns the collapse state).
   - **Orange auto-start sub-badges** (`.task-waiting-badge`, `--status-warning`): `等待空闲` / `倒计时 Ns` / `启动中` only when `autoStart.enabled && phase ∈ {waiting, countdown, starting}`; the tooltip shows `重试 retryCount/maxRetries` and the localized `autoStart.errors.*` message.
   - **Multi-select**: header `ListChecks` toggle, row checkboxes, Shift+Click range, Ctrl/Cmd+Click toggle, `Esc` exits (shared `useSelectionEscape` in the main and pop-out windows: works from a focused checkbox, ignored in text inputs / textarea / select / contentEditable, during IME composition, and while a dialog or menu is open); quick-select chips `全选已完成 / 全选失败 / 全选当前组 / 全选当前主机 / 清空`. Row menus hide while selecting.
4. **Docked Batch Action Bar (`BatchActionBar.tsx`)**: Appears at the bottom of `.host-workspace` while selecting (it shrinks the workspace instead of covering the log footer) with the selected count, an upward quick-select menu, and `批量删除 / 分组 / 重新激活自动启动 / 停用自动启动 / 批量调整自动启动`.

### Campaign Cockpit (`CampaignCockpit.tsx`, `CampaignGpuMatrix.tsx`)

Opened from a sidebar group card / cluster header, a `group_completed` alert, or `desktop.onFocusGroup`; the header breadcrumb shows a `Layers` group pill.
- **Header**: `训练组 / 跨主机训练组` kicker, inline rename (validated with `validateGroupId`, the chosen progress mode follows the new name), clickable host status pills (jump to Host Overview), progress-mode `<select>` (`auto / sum / max / tasks`, persisted per group in `preferences.groupProgressModes`; every preference change is a field-level `desktop.patchPreferences` patch — a rename moves the mode with `groupProgressModesPatch: { old: null, new: mode }` — applied in `Preferences.revision` order with in-flight patches rebased, so concurrent windows and delayed saves never overwrite each other), `批量调整自动启动`, `弹出独立窗口` (hidden in the pop-out window), and a group menu (`重命名 / 选中全组任务 / 解散训练组` — disband writes `group: null` to every member after confirmation, never touching `autoStart.gpuSharing.groupId`).
- **Conditional Attention Strip** (`--status-warning-bg`): failed / disconnected / auto-start error members and recent (30 min, current run) `cuda_oom` / `loss_nan_inf` / `training_stalled` alerts with `一键重拉异常项 (N)` (single atomic re-arm save, offline force-local aware), per-item log peek, and per-item / all dismiss keyed to the incident, not the poll: alert IDs (also dismissed in the backend for every window), failures by failed run (`runId`, else `statusObservedAt`; a recovery or a new run resurfaces them), disconnects per outage (`lastSuccessAt`) and auto-start errors per arm. Opening the bell never clears it.
- **Conditional All-Completed Banner** (`.alert-success`): `全部 N 个任务已完成` + `一键清理本组已完成任务` (opens the batch delete confirmation).
- **KPI Strip + Multi-Bucket Progress**: 4 tiles (Tasks with running/waiting/done/failed breakdown, Active GPUs across hosts, Group VRAM vs involved cards — a percentage only from `memoryUsageFraction` when `capacityComplete`, otherwise an explicit `容量数据不完整` note, never > 100% — and Overall progress with mode chip, unit, `本次会话 / 当前阶段` scope chip, rate and ETA; when workers report incompatible units or scopes (e.g. epochs + steps) it falls back to completed tasks with a `进度单位或口径不一致（步, 步 · 本次会话）` note naming each unit/scope, and per-bucket units) in `JetBrains Mono` tabular figures; the progress bar splits into proportional per-bucket segments (deduplicated same-host queues, e.g. `14,580 / 16,200` for a 16-worker 2-host campaign).
- **GPU Matrix**: per-host blocks with status dot and `本组 a / 共 b 卡`; each card shows a 3-segment VRAM bar (`本组` accent / `他人` `--load-unknown` / `空闲` inset; an unreported free reading is a hatched `空闲 未知` remainder, never shown as free) with an exact `x.x GiB` legend and `role="img"` readout, 4-tier load pill, temperature/power, and clickable worker chips (PID tooltip, `估算` tag when only whole-card memory is known) that focus the worker row. `仅看本组卡 / 显示全部卡` toggle. A dashed orange Waiting Workers Strip lists waiting members with the localized reason. Grid: `1` column `<= 700px`, `2` columns `701–1399px`, `3` columns `>= 1400px`, `4` columns `>= 1800px`.
- **Worker Table**: status filter segmented control with counts, header tri-state checkbox and row checkboxes synced with the global batch selection (`Shift` range), lifecycle + orange waiting badge (the `等待` filter uses the shared non-running waiting predicate, so a failed worker waiting to retry is listed under both `等待` and `失败`), GPU + per-process VRAM, per-worker progress via `resolveTaskDisplayProgress` (unit suffix, `本次会话 / 当前阶段` chip when global progress is unknown) + mini-bar, retries and per-row log / full-detail / terminal actions. Host and retries columns hide `<= 1050px`; at `700px` the table scrolls horizontally.
- **Inline Log Drawer**: clicking a row (or a log action) opens a collapsible `LogConsole` preview (340px, 280px `<= 1050px`) with failure summary and `进入完整详情` (jumps to the single-task cockpit; in the pop-out window it calls `desktop.focusTaskInMain`, and the main window always leaves the group cockpit for it, even for the already-selected task).

### Pop-Out Training-Group Window (`GroupMonitor.tsx`, `?view=group&groupId=…`)

Reuses `CampaignCockpit` + the batch layer, scoped to the shown group's members. The integrated toolbar (`Layers` brand mark, `训练组监控`, group switcher, language/theme toggles, close) inherits the titlebar safe area (Windows `titleBarOverlay`, macOS `78px`). It follows `desktop.onGroupSelected` (deferred while a batch / force-local dialog is open, so a dialog always applies to the group it was opened for), falls back to the first group, shows a `训练组不存在` empty state after a rename or disband, and replaces the loading spinner with `无法读取监控配置` + `重试` (reload registry + snapshot) when the registry cannot be read.

### Batch Task Management (`utils/batch-registry.ts`, `Batch*Modal.tsx`)

Every batch action is one atomic `updateRegistry` save, with `HOST_UNREACHABLE_RECONCILE[:<count>[:<JSON>]]` routed to the shared `ForceLocalReconcileModal` (`useRegistryMutation`), which also lists waits the attempt cancelled on reachable hosts and could not restore (`unresolvedRestores`; they stay listed in a notice if the save is abandoned). `GUARD_TRANSFER_UNRESOLVED` / `GUARD_TRANSFER_ABORTED:<count>:<committed|aborted>:<JSON>` are never shown as a safe skip: a persistent notice names whether the change was saved (`committed`, warning; the dialog closes) or aborted (danger; the dialog keeps the same localized error) and lists the unconfirmed transfers and unrestored waits by label, task ID and host (`utils/reconcile-errors.ts`). Only Electron's `Error invoking remote method '…': ` and one leading `Error: ` are stripped; the structured code is the anchored leading token (or the error's declared code), its `<count>` / `<committed|aborted>` header fields are read positionally and the trailing JSON is parsed as one value, so a task ID such as `worker-HOST_UNREACHABLE_RECONCILE:8` inside the payload or localized text can never switch the recovery action. Task references are bounded at 1024 Unicode code points, the `validateTaskId` limit (a 600-emoji ID is kept). Registry auto-sync from other windows pauses while an editing or batch modal is open and applies the newest buffered revision afterwards; every registry result (load, reload, save, broadcast) passes one monotonic revision gate. Group-scoped requests carry `sourceGroupId` and are re-verified against the shown group on submit (and before the force-local retry). Every count in a batch preview expands (`<details>`) to the exact tasks — label, task ID, host — including per-reason skip lists.
- **Delete**: lifecycle breakdown chips (exclusive buckets), an explicit notice (`仅移除监控登记，不会终止远端训练进程…`) that also states pending remote waits (queued auto-starts) are cancelled, and a warning when running tasks are included.
- **Group** (`BatchGroupModal`): existing-group dropdown or a new name, or `移出训练组` (`group: null`); only `task.group` changes.
- **Re-arm / Disable auto-start** (`BatchConfirmModal`): re-arm skips running tasks by default (shows the skipped count) with an opt-in `同时刷新运行中任务的远端守护` that sends those IDs as `guardRefreshTaskIds`; after saving, every re-armed task is compared with the saved registry: running tasks whose previous `armId` the backend preserved are listed in a `守护未刷新` warning banner, and non-running tasks whose replacement it refused (previous rule and arm kept) in a separate `未能重新激活` list. The cockpit's attention-strip re-arm and the auto-start panel's single-task re-arm report refusals the same way.
- **Parameter edits of running tasks** (`BatchAutoStartModal`): updated tasks that are enabled and running (live snapshot) are sent as `guardRefreshTaskIds` (kept on the force-local retry) so the backend adopts the live attempt; the preview lists them, and after saving every updated task whose `armId` the backend kept is listed in a `自动启动参数未应用` banner. Re-arm reports re-enabled tasks; re-arm and disable skip non-SSH / no-auto-start tasks.
- **Tri-state Auto-Start editor** (`BatchAutoStartModal`): blank fields keep each task's value (`minFreeMemoryMiB`, `minFreeDiskMiB`, `idleSeconds`, `gpuSharing.maxDevices`, `gpuSharing.maxWorkersPerDevice`, `retryOnExit`, `maxRetries`, `retryBackoffSeconds`) with "current value / mixed" placeholders and inline range validation; setting `minFreeMemoryMiB` raises `maxUtilizationPercent` to `100` only when an idle-cap task with an unset or default (`<= 5`) cap switches to the free-memory rule (an explicitly raised cap such as `60`, and caps of free-memory tasks, are kept; `freeMemoryTransitionCap`, shared with the single-task editor); `retryBackoffSeconds` accepts integers `0–86400` inclusive (`MAX_RETRY_BACKOFF_SECONDS`, shared with the single-task editor and the validator); `gpuSharing.maxDevices` is labelled `共享组最多占用 GPU 数`; `enabled` is preserved; non-SSH / no-sharing tasks are skipped with a live preview; each changed task is validated with `validateAutoStartConfig`, and only tasks whose normalized effective config (server defaults filled in) changed receive a new `armId`.

### Task Cockpit (`TaskCockpit.tsx`)

- **Header**: Task name, lifecycle badge, attribution confidence pill (`已确认进程` / `进程树推断` / `仅日志追踪`), algorithm badge, working directory, and action cluster (Terminal split button with dropdown to copy `SSH` / `tmux attach` / `tail -f`, Auto-Start, optional Job Control `Stop` / `Kill (SIGKILL)` / `Restart` when `host.allowJobControl === true`, Copy Path, Task Details). At `<= 1050px`, secondary labels collapse to crisp icon buttons and title/location stay single-line so the log console remains generously visible above the fold even at `960×650`.
- **Compact Auto-Start Strip (`AutoStartPanel.tsx`)**: 2-row high-density banner with condition chips, `Continues offline` server-tmux indicator, live linear countdown bar, and collapsible copyable `tmux attach` command (via Electron IPC clipboard with fallback).
- **Unified 2-Column Telemetry Row**:
  - **Left Card**: Adaptive `DualProgressBar` (renders a single progress track unless resumed-session evidence exists) + 4-cell tabular monospace `KpiMetricsGrid` (Step, Loss / LR, 2-decimal throughput, humanized ETA) + compact Checkpoint row.
  - **Right Card**: Interactive SVG `TrainingChart` (`Loss` / `Eval Loss` / `LR` / `Throughput` with EMA smoothing & crosshair hover tooltip) and `ResourceMetrics` (process-attributed GPU cards + collapsible process tree). Displayed as accessible segmented tabs (`aria-controls` / `tabpanel`) on `< 1440px` or whenever no curve data is present, and side-by-side split (`.is-wide-split`) on `>= 1440px` once curve data is available.
- **Terminal-Grade Log Console (`LogConsole.tsx`)**: Always visible above the fold (`>= 5` lines visible even at `960×650`). Recessed `--bg-inset` surface, `JetBrains Mono`, virtualized dynamic rows (`@tanstack/react-virtual`), safe ANSI 16/256/TrueColor rendering (`src/renderer/utils/ansi.ts`, zero `dangerouslySetInnerHTML`), level filter capsules (`ALL` / `ERR` / `WARN` / `INFO`), bordered search with `Aa` case & `.*` regex toggles, cross-ANSI-segment `<mark>` highlighting, match counter + prev/next navigation, readable filename source tabs, `\r` in-place redraw, wrap/lock/export (native Save dialog with silent cancel)/clear/refresh controls, centered empty states, and bottom-right floating jump-to-bottom capsule.

### Host Overview & Standalone GPU Monitor (`HostOverview.tsx`, `GpuMonitor.tsx`)

- **Fleet Summary Strip (`FleetSummaryStrip.tsx`)**: 4 KPI tiles (Idle GPUs, Total VRAM Used/Total, Average Utilization, Peak Temperature), Host CPU / RAM / Disk micro-bars, and `All / Idle Only` filter toggle.
- **Natural-Height GPU Cards (`ResourceMetrics.tsx`)**: Eliminates artificial `min-height` whitespace; displays card ID + short model name, 4-tier load badge, temperature & power draw/limit, utilization meter + restored visible VRAM meter (`.gpu-memory-meter`), 15-minute dual-line SVG `Sparkline` (anchored cleanly across valid non-null samples), and active GPU process tags with click-to-jump to monitored tasks.
- **Responsive Breakpoints**: Standalone GPU window adapts cleanly across native `maximize`, `unmaximize`, and `setContentSize` (`<= 700px`: 1 col, `701–1499px`: 2 cols, `>= 1500px`: 4 cols).

### Settings, Forms & Technical Details

- **Tabbed Settings (`SettingsModal.tsx`)**: 3 accessible tabs (`aria-controls` / `tabpanel`) — **Appearance & Language** (theme cards with palette swatches, `zh-CN / en-US` toggle with live `document.title` sync, tray/autostart behavior), **Hosts** (card-based host management with SSH/WSL discovery, `IdentityFile`/`ProxyJump` editing, `pollIntervalMs` with clean reset to 5s default, revocable opt-in `allowJobControl`, centered focused delete-host confirmation modal, and offline `HOST_UNREACHABLE_RECONCILE` → `forceLocal` confirmation modal), and **Alerts & Webhooks** (desktop notifications, rule toggles, a `训练组全部完成通知` toggle that follows `training_completed` until explicitly set as `groupCompletedNotification`, string-draft numeric thresholds validated on save, webhook enabled toggle + label + URL editor + live test send).
- **Progressive Task Editor (`TaskEditor.tsx` & `AutoStartFields.tsx`)**: Quick-import banner from running GPU processes (`ProcessDiscoveryModal`), auto-slug `taskId`, optional `训练组` input with an existing-groups `<datalist>` and a `强制独立` checkbox (empty → field omitted so the GPU sharing group is inherited, checked → explicit `group: null`), full-width monospace path inputs with `allowedRoots` boundary validation, collapsible Advanced options (`<optgroup>` legacy formats, path mode, `allowCrossUidScan`, custom regexes), and 3-section Auto-Start configuration (`Trigger Conditions`, `Launch Command & Environment` with script/module/command switch, `Environment Modules`, & KV env editor, and `Collapsible Advanced`). Saving with an untouched auto-start section on an unchanged launch scope keeps the stored rule byte-identical (same `armId`, `launch.mode`, key order), so it never re-arms or cancels the remote waiter; equality checks compare normalized effective configs (`auto-start-equality.ts`). A group-only edit copies the stored registration and changes only the validated tri-state `group`; in mixed edits, list fields the user did not touch (`allowedDirectories`, `entryPaths`, `checkpointDirectories`) are reused verbatim instead of re-splitting their `; `-joined text (a path may contain a comma), so the launch hash stays unchanged. The group-only copy also applies to an enabled legacy desktop rule (`execution` omitted): it stays unconverted, with the same arm and hash; the explicit desktop → server conversion is any other save of the task, including one with no edits (fresh arm). In free-memory mode the hidden utilization cap of a rule that is already in that mode is kept (e.g. a batch-set `4096 MiB / 60%` survives an `idleSeconds`-only edit); only a genuine idle_cap → free_memory switch applies the shared `freeMemoryTransitionCap` rule. After a save the editor compares the requested and saved rule: when the backend kept the previous rule and arm (a confirmed refusal), the editor closes and the window shows a `自动启动设置未应用，原规则保持不变` warning naming the task (and whether its launch scope was kept too), never a silent success.
- **Streamlined Technical Details Drawer (`EvidenceDrawer.tsx`)**: Clean KV tables with one-click IPC copy chips for attribution, process tree, log cursors, checkpoint metadata, queue lock, and evidence chain.

---

## 5. Verification Matrix

All UI changes are verified via automated unit tests (`vitest`) and real Electron Playwright visual audits across **`1440×900`**, **`1280×800`**, and **`960×650`** (plus a **`700px`** narrow pass) in both **Light** and **Dark** themes and both **`zh-CN`** and **`en-US`** covering:
1. Host Overview (8 GPUs + Fleet Summary Strip + Sparklines + Empty-task onboarding)
2. Task Cockpit (Progress + Training Chart + Process GPU + ANSI Log Console + Auto-Start Countdown)
3. Task Editor & Auto-Start Modal
4. Settings Modal (all 3 tabs) & Process Discovery Modal
5. Standalone GPU Window (normal + native maximized)
6. Campaign Cockpit (Attention Strip, KPI + multi-bucket progress, GPU Matrix, Worker Table, inline log drawer), sidebar group mode + waiting badges, docked Batch Action Bar, Batch Auto-Start modal, pop-out Group window, and the narrow `.global-error-banner`
