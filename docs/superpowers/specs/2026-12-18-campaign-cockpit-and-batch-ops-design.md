# Training Monitor 企划案：多任务多卡聚合总控台与任务批量管理

- **日期**：2026-12-18
- **状态**：待审核（Draft for Review）
- **适用仓库**：`training-monitor` (`D:\Project\Process Monitoring`)
- **选定方案**：方案 1（精简版，演进式 Registry v2 模型 + 共享领域投影层，不含自动强杀看门狗）

---

## 1. 背景与意图（Intent & Why）

在多卡、多 worker、甚至跨服务器拆分运行的批量实验场景中（例如同时在 `lab-campus` 跑 8 个 worker、在 `xjtu-a100` 跑 8 个 worker，合计 16 个子任务共同推进同一篇论文实验），当前监控器存在两类高频效率痛点：

1. **缺乏“一屏看全局”的训练组视图**：
   - 现有 `TaskCockpit` 一次只能查看单个 worker，需要来回切换 8–16 个侧边栏项才能确认整体进度、哪些卡在干活、每张卡上本任务与邻居进程各占多少显存。
   - 现有 `HostOverview` 只按单台主机展示 GPU，无法把同一实验的多个 worker 聚合成逻辑整体，也无法跨主机查看同一实验的总进度与资源分布。
2. **批量清理与批量运维成本高**：
   - 左侧任务列表目前仅支持逐条点开 `… → 删除任务`，一批 8–16 个已完成或作废的任务需要重复点击确认十多次。
   - 批量调整自动启动策略（如切换实验阶段时统一调高 `minFreeMemoryMiB`、放宽 `maxDevices`、开启 `retryOnExit` 或批量重新等待）目前只能逐个打开编辑弹窗或手工改 `registry.json`。
3. **实战暴露的周边体验缺口**：
   - 侧边栏只显示进程上次生命周期状态，处于 `GPU_SHARING_WAITING` 的热备 worker 在列表中显示为红色“失败”或灰色“就绪未启动”，容易被误判为没有排队。
   - 多 worker 组完工时会连续弹出 8–16 条独立通知；批量删除/重拉多个 `server_tmux` 任务时后端串行取消偏慢；窄窗下 `REVISION_CONFLICT` 提示条右侧的“重新加载配置”按钮会被裁切出可视区域。

---

## 2. 目标、非目标与反目标

### 目标（Goals）
1. **混合分组模型（兼容单机与跨主机）**：零迁移成本兼容现有 `gpuSharing.groupId` 自动归组，同时支持显式指定跨主机同名训练组与多选一键归组/改名。
2. **统一训练组总控台（主窗口内嵌 + 独立弹出窗）**：一屏展示本组任务总数与状态分布、涉及主机数、占用 GPU 数、每张卡上的 worker 归属与分段显存占用（本组 / 他人 / 空闲）、智能去重汇总进度、异常聚焦条，以及页内快速日志预览。
3. **双入口多选与全套批量管理**：左侧边栏与总控台 Worker 表均支持多选（含 `Shift` 连选与按状态快捷勾选），支持批量删除清理、批量归组/移出组、批量重新等待/停用自动启动、批量调整显存/重试/卡数阈值。
4. **4 项体验与性能加固**：侧边栏“等待空闲/倒计时”副徽章、聚合页顶部异常聚焦条、后端按主机有界并发取消加速与窄屏刷新条修复、组级完工汇总通知与一键清理已完成组快捷条。

### 非目标（Non-Goals）
- **不做自动强杀僵死进程的看门狗**（已明确排除，保持监控器对运行中训练进程默认不主动干预）。
- **不升级 `registry.json` 至 v3**，不引入需要破坏性迁移的新顶层 `groups[]` 存储格式。
- **不改造训练代码本身的任务调度逻辑**（只消费现有只读探针、日志解析和 `server_tmux` 状态）。
- **删除监控任务绝不终止远端正在运行的训练进程**（仅移出监控记录并取消未完成的远端 `server_tmux` 等待）。

### 反目标（Anti-Goals — 若发生即视为失败）
- **重复累加共享队列步数**：同主机 8 个 worker 共享同一个 11,200 步队列时，绝不能错误地把总步数显示为 `89,600`。
- **修改分组名称触发远端重启**：仅归组或改组名时，绝不能改变 `launchConfigHash` 导致远端 `server_tmux` 误取消或重拉。
- **配置破坏兼容性**：老版本 `registry.json` / `preferences.json` 必须零改动直接加载通过校验。
- **破坏既有设计系统与离线 CSP**：必须严格遵守 `DESIGN.md` 的 Light/Dark 双主题、中英双语、100% 离线字体与 `960×650` 可用性约束。

---

## 3. 架构约束与现状复用

- **技术栈**：Electron + React 18 + TypeScript + SQLite Store + 零依赖 Python 探针/托管代理；零外链 CSP（`default-src 'self'`）。
- **现有可复用基础设施**：
  - `HostSnapshot.gpu.devices` 已提供每张卡的 `utilizationPct`、`memoryUsedMiB`、`memoryTotalMiB`、`temperatureC`、`powerDrawW/LimitW` 与 `activeProcesses`（含 PID 和单进程显存）。
  - `TaskSnapshot` 已提供 `processes.main` / `workers`、`resources`、`progress.global` / `session` 与 `autoStart`（含 `phase`、`selectedDeviceId`、`retryCount`、`maxRetries`、`errorCode`）。
  - `saveRegistry` 已支持单次原子保存任意批量增删改，且通过 `cancelChangedServerWaits` 与 `ForceLocalReconcileModal` 统一处理离线主机的强制本地清理。
  - `src/desktop/window.ts` 已有 `createWindowGeometry`、`createSurfaceWindow` 和 `createGpuWindowManager`，可直接平行复用建设独立弹出训练组窗口。

---

## 4. 方案对比与定案理由（Approaches）

| 方案 | 架构方式 | 主要取舍 | 结论 |
| :--- | :--- | :--- | :--- |
| **方案 1（完整版）** | Registry v2 增量可选字段 + `src/shared/groups.ts` 共享投影层 + 主控端安全看门狗 | 覆盖全量功能含僵死自动强杀，但引入主动杀进程安全面 | 暂不纳入看门狗 |
| **方案 1（精简版）** | **Registry v2 增量可选字段 + `src/shared/groups.ts` 共享投影层 + 独立弹出窗 + 全套批量操作 + 并发加速 + 组级通知（不含看门狗）** | **零配置迁移、主窗与独立窗零重复逻辑、对在跑进程零误杀风险、可分阶段并行落地** | **已采纳** |
| 方案 2（前端轻量版） | 仅前端聚合、复用 `GpuMonitor` 弹窗，组级通知留二期 | 初期改动最小，但无法满足组级完工通知且 `GpuMonitor` 职责混杂 | 放弃 |
| 方案 3（v3 + 远端看门狗） | 升级 Registry v3 顶层 `groups[]` + 远端 Python 重写日志停滞检测 | 远端离线自治强，但 v2→v3 迁移与远端解析复杂度过高 | 放弃 |

---

## 5. 详细产品与技术设计

### 5.1 混合分组数据模型（Registry v2 向后兼容扩展）

1. **`TaskRegistration` 增量字段（`src/shared/contracts.ts` & `src/shared/validate.ts`）**：
   - **[设计定案] 新增可选三态字段 `group?: string | null`**：
     - `undefined`（未设置 / 老配置默认）：自动回退到 `task.autoStart?.gpuSharing?.groupId`；
     - 非空字符串（trim 后长度 `1..128`，不含控制字符 `[\u0000-\u001f\u007f]`）：显式归属该训练组（支持跨主机同名聚合，覆盖隐式 `gpuSharing.groupId`）；
     - `null`：显式“移出训练组 / 解散分组”哨兵值——**不再回退到 `gpuSharing.groupId`**，确保对带 GPU 共享组的任务执行“移出组 / 解散组”真实生效且不反弹。
     - 空字符串在校验/保存时规范化为 `undefined`（编辑框清空且无 `gpuSharing`）或 `null`（显式点击“移出训练组”）。
     - **重要不变量**：`launchConfigHash(host, task)`（`src/launch/controller.ts`）**不包含 `task.group`**。因此归组、移出组、解散组或重命名组时，不会改变 `launchConfigHash`，也不会触发远端 `server_tmux` 取消或重拉。
2. **分组解析规则（统一实现于 `src/shared/groups.ts`）**：
   - 给定 `TaskRegistration`：
     1. 若 `task.group === null` → 显式未分组（独立任务），不回退 `gpuSharing.groupId`；
     2. 否则若 `typeof task.group === 'string' && task.group.trim().length > 0` → `groupKey = task.group.trim()`，`groupSource = 'explicit'`；
     3. 否则若 `task.autoStart?.gpuSharing?.groupId` 非空 → `groupKey = task.autoStart.gpuSharing.groupId`，`groupSource = 'gpu_sharing'`；
     4. 否则归入“未分组（独立任务）”。
   - **跨主机归并**：不同主机上的任务只要 `groupKey` 字符串完全相同（trim 后区分大小写），即合并为同一个跨主机训练组。
   - **重命名 / 解散行为**：
     - **重命名**：将该组所有成员的 `task.group` 原子写入新名称（不改动底层 `gpuSharing.groupId`，零中断）。
     - **解散分组**：将该组所有成员的 `task.group` 原子设为 `null`（对原本依赖 `gpuSharing.groupId` 隐式成组的成员同样永久解散，不干扰远端运行与共享锁）。
3. **偏好设置与告警契约扩展（`src/shared/contracts.ts` & `src/shared/validate.ts`）**：
   - `windowBounds` 新增可选 `group?: WindowBounds`，用于记忆独立训练组窗口位置与最大化状态。
   - 新增可选 `sidebarViewMode?: 'host' | 'group'`（默认 `'host'`）与 `groupProgressModes?: Record<string, 'auto' | 'sum' | 'max' | 'tasks'>`（持久化于 `preferences.json`，切换汇总方式不递增 `registry.revision`）。
   - **[设计定案] 组级完工告警向后兼容模型**：
     - `AlertEventKind` 新增 `'group_completed'`；
     - `AlertPreferences` 新增可选布尔字段 `groupCompletedNotification?: boolean`（与老 6 项 `enabledKinds` 数组完全解耦：未设置 `undefined` 时自动跟随 `enabledKinds.includes('training_completed')` 生效；用户在设置中显式关闭时写入 `false`，彻底避免老配置与显式取消勾选无法区分的歧义）。
     - `AlertEvent` 新增可选 `groupId?: string` 与 `hostIds?: string[]`；跨主机组级通知中 `hostId` 保持非空（填主/首个主机 ID，满足 `validateAlertEvent` 既有非空约束），Webhook 摘要在存在多个 `hostIds` 时列出全部涉及主机；同时新增 IPC 通道 `CHANNELS.focusGroup`，点击桌面通知或顶栏铃铛里的 `group_completed` 告警时直接跳转并聚焦对应 `CampaignCockpit`。

### 5.1.1 核心生命周期终态保留增强（`src/domain/lifecycle.ts`）

- 为确保普通纯日志训练任务（无 `tm_status.json` 的 `generic`/`flow` 等脚本）同样完整支持“全选已完成 / 全选失败”、“组级完工通知”、“整组完工横幅”和智能进度不回退：
  - 当 `previous.lifecycle` 已进入终态 `'completed'` 或 `'failed'`，且后续轮询未观察到新运行进程（`currentRun === null`）且没有新的非终态状态记录覆盖时，**持久保留 `completed` / `failed` 终态、末次 `exitCode`/`terminalSummary`/`reason` 以及最终 `progress` 快照**（不再在 5 秒后的下一次轮询回退为 `not_observed` 并清空步数）。
  - 一旦观察到新进程启动（新 `runId`）、或用户重新触发自动启动（新 `armId` 进入 `starting`/`running`）、或状态文件出现新运行态记录时，自动清除旧终态并切换至新运行周期。

---

### 5.2 共享领域投影层（`src/shared/groups.ts`）

抽离纯 TypeScript 投影函数，供主窗口 `CampaignCockpit`、独立弹出窗 `GroupMonitor`、侧边栏 `TaskFleetTree` 和后端 `AlertEngine` 共同消费，确保所有界面与通知口径一致：

1. **组概览投影（`projectTaskGroups(snapshot, registry, progressModes)`）**：
   - 返回有序 `TaskGroupProjection[]`（默认按“有运行中任务优先 → 有异常优先 → 组名自然排序”）：
     - `groupId`、`label`、`hostIds: string[]`（去重有序）、`isCrossHost: boolean`
     - `tasks: GroupMemberView[]`（组合 `TaskSnapshot` + `TaskRegistration` + `HostSnapshot` + 归属 GPU 列表）
     - `counts`: `{ total, running, waiting, completed, failed, stopped, disconnected }`
       - 注：`waiting` 指非运行状态但 `autoStart.phase` 为 `'waiting' | 'countdown' | 'starting'` 的任务数，方便用户一眼看到热备队列规模。
     - `gpuSummary`: `{ activeGpuCount, totalHostsWithGpus, groupVramUsedBytes, involvedCardsTotalBytes }`
     - `attentionItems`: 汇总异常列表（包含 `failed`、`host.connection === 'disconnected'`、`autoStart.errorCode` 为 `DISK_SPACE_LOW` / `STATE_DISK_SPACE_LOW` / `MAX_RETRIES_EXCEEDED` / `LAUNCH_OUTCOME_AMBIGUOUS`，以及当前活跃 `runId` 近 30 分钟内的 `cuda_oom` / `loss_nan_inf` / `training_stalled` 告警）。
     - **[设计定案] 跨窗口告警同步与清除规则**：在 `MonitorApi` / `src/desktop/ipc.ts` / `preload.ts` / `mocks/api.ts` 新增 `getRecentAlerts(): Promise<AlertEvent[]>`，确保新弹出的独立 `GroupMonitor` 窗口首帧即可获取与主窗口完全一致的近期告警；`attentionItems` 中的告警**不因点击顶栏铃铛已读而消失**，仅在用户显式点击“忽略/清除告警”、或该任务开启新 `runId` / 推进新步数恢复健康、或超过 30 分钟时自动消退。
     - `progress`: 汇总进度对象（见下条算法）。

2. **智能进度汇总算法（4 种模式，默认 `'auto'`）**：
   - **共享队列识别（Bucket Partition）**：
     - 对组内每个任务提取队列归属键 `bucketKey`（同一 `hostId` 内）：
       1. 若存在 `kind === 'queue_lock'` 的 source → `hostId + '::lock::' + source.path`；
       2. 否则若存在 `autoStart.gpuSharing.groupId` 且同组内存在多个任务拥有相同 `targetCount`（`> 0`）→ `hostId + '::share::' + groupId + '::' + targetCount`；
       3. 否则若多个任务在同主机拥有相同运行目录（`allowedDirectories` 中路径最长且相同的目录，常见为 `.../runs/<campaign>`）且 `targetCount` 相同 → `hostId + '::dir::' + runDir + '::' + targetCount`；
       4. 否则每个任务独立成桶：`hostId + '::task::' + taskId`。
   - **聚合计算**：
     - **`auto`（默认）**：每个队列桶内取 `completed = max(member.completedCount)`、`target = bucket.targetCount`（防止同机 8 个 worker 重复相加）；不同队列桶之间求和（例如 `lab-campus 11,200 + xjtu-a100 5,000 = 16,200`）。同时保留每个桶的明细 `buckets[]` 供鼠标悬停展示分机进度。
     - **`sum`**：对所有有 `targetCount` 的任务直接累加 `completed / target`（适用于独立超参搜索）。
     - **`max`**：全组取单个最大进度（适用于跨机共享同一外部队列的场景）。
     - **`tasks`**：直接以 `completedTaskCount / totalTaskCount` 作为进度（如 `8 / 16`）。
   - **速率与 ETA**：基于各桶最近观测进度综合估算，无有效速率时显示“待更新”而非误导性的极端数值。

3. **跨主机分段显存 GPU 归属计算（`projectGroupGpuHosts`）**：
   - 按涉及的 `hostId` 分块遍历 `HostSnapshot.gpu.devices`：
     - 将每台主机的已注册本组任务 PID 集合（`processes.main` + `processes.queue` + `processes.workers`）与 `device.activeProcesses` 匹配，得到该卡上属于本组的 worker 列表及各自显存 `pidMemMiB`。
     - 若某张卡上尚无运行进程，但有本组 worker 的 `autoStart.selectedDeviceId === device.deviceId`（倒计时中），标注为“倒计时预占”。
     - 计算三段显存字节数：
       - `groupUsedBytes` = 卡上所有归属本组进程显存之和（上限夹紧到 `cardUsedBytes`）；
       - `otherUsedBytes` = `Math.max(0, cardUsedBytes - groupUsedBytes)`（同卡邻居/其他用户进程占用）；
       - `freeBytes` = `Math.max(0, cardTotalBytes - cardUsedBytes)`。
     - 若某任务进程被探针识别到但 `activeProcesses` 缺失单进程显存（如 WSL 或旧驱动受限），降级显示整卡占用并标注“按卡估算”，不伪造分进程显存。
   - **未分配卡的排队 worker**：收集 `autoStart.phase ∈ {'waiting', 'countdown', 'starting'}` 且未运行在任何卡上的成员，附带其等待原因码（如 `GPU_SHARING_WAITING`、`GPU_FREE_MEMORY_LOW`、`DISK_SPACE_LOW`）用于单独状态条展示。

---

### 5.3 导航、侧边栏与独立弹出窗口

1. **左侧边栏（`TaskFleetTree.tsx`）**：
   - 顶部工具行：标题 + **`按主机 / 按训练组`** 轻量分段胶囊 + **`多选`** 切换按钮 + **`+` 添加任务**。
   - **`按训练组` 视图**：
     - 每个训练组渲染为可折叠组头（显示组名、跨机胶囊如 `2 台主机`、占用卡数如 `12 卡`、状态计数如 `12/16 运行`、汇总进度%）；点击组头主区域选中该组并在右侧展示 `CampaignCockpit`；点击左侧折叠箭头展开/收起组内 worker 列表（按主机次序排列，显示简短主机标签）。
     - 无组任务放在底部“独立任务”分组中。
   - **`按主机` 视图**：
     - 保持现有主机分组；当同一主机下有 `>= 2` 个任务归属同一 `groupKey` 时，收纳在一个可折叠的组子标题下（默认展开或按用户点击记忆折叠态），点击组子标题同样进入该组的 `CampaignCockpit`。
   - **侧边栏“等待空闲/倒计时”副徽章**：
     - 当任务的 `lifecycle !== 'running'` 且 `autoStart?.enabled` 为真、远端 `autoStart.phase` 为 `'waiting' | 'countdown' | 'starting'` 时，在原有生命周期徽章旁并排显示紧凑橙色副徽章（如 `等待空闲`、`倒计时 18s`、`启动中`），tooltip 展示 `retryCount/maxRetries` 与原因消息。
   - 保持现有 `Ctrl+1~9` 快捷键与键盘树导航无障碍规范。

2. **独立弹出训练组窗口（`GroupMonitor` Surface）**：
   - 复用 `src/desktop/window.ts` 与 `src/renderer/main.tsx` 的 Surface 模式：
     - `Surface` 扩展为 `'main' | 'gpu' | 'group'`；URL 查询参数 `?view=group&groupId=<encoded>`。
     - `src/desktop/channels.ts` 新增 `openGroup: 'desktop:open-group'` 与 `groupSelected: 'desktop:group-selected'`。
     - `src/desktop/window.ts` 新增 `createGroupWindowManager(geometry)`（可复用单窗口切换组，窗内顶部提供轻量训练组下拉选择器，共享现有 collector 与主题/语言同步；窗口标题栏遵循 Windows `titleBarOverlay` 与 macOS `78px` 安全区规范）。
   - 独立窗内直接复用同一套 `CampaignCockpit` 组件（隐藏“弹出独立窗口”按钮，增加“返回主窗口聚焦任务”能力）。

---

### 5.4 统一训练组总控台（`CampaignCockpit.tsx`）

布局沿用 `DESIGN.md` 视觉系统，自上而下 5 个清晰层次：

1. **总控台顶栏**：
   - 左侧：训练组名称（支持快捷重命名）、涉及主机状态胶囊（每台主机显示名称 + 在线/断连点，点击可跳转主机总览）。
   - 右侧：进度汇总模式选择（`智能去重` / `全部累加` / `取最大值` / `按任务数`）、`批量调整自动启动`、`弹出独立窗口`、`整组菜单`（重命名组、解散分组、一键选中整组进入批量管理）。
2. **动态情境横幅（零干扰原则：正常时不占高度）**：
   - **异常聚焦条**：当 `attentionItems.length > 0` 时展示，列出异常 worker（如 `w03 (lab-campus): CUDA OOM`、`w07: DISK_SPACE_LOW`），每项可一键打开页内日志预览；右侧提供「一键重拉异常项」（对含 `autoStart` 的失败项生成新 `armId` 重拉）。
   - **整组完工横幅**：当 `counts.total > 0 && counts.completed === counts.total` 时展示成功绿条，提供「一键清理本组已完成任务」直接唤起批量删除确认框。
3. **汇总指标卡与总进度条**：
   - 4 格 tabular-nums KPI 卡：
     1. **任务总览**：总任务数 + `运行 / 等待 / 完成 / 异常` 细粒度着色计数；
     2. **占用卡数**：本组活跃 GPU 数 + 涉及主机数（如 `12 张卡 · 2 台主机`）；
     3. **显存占用**：本组进程总显存 / 涉及卡总显存（带占比%）；
     4. **汇总进度**：智能汇总步数 / 总步数（百分比）+ 聚合速率与 ETA。
   - 下方单条紧凑进度条，跨主机/多队列时悬停或副行展示各队列独立进度（如 `lab-campus: 11,200/11,200 · xjtu-a100: 5,000/5,000`）。
4. **分段显存 GPU 卡区（`CampaignGpuMatrix.tsx`）**：
   - 区头显示 `仅看本组卡 (N)` / `显示全部卡 (M)` 切换胶囊。
   - 按涉及主机分块展示 GPU 卡片（响应式网格：`<= 700px` 1 列、`701–1399px` 2 列、`>= 1400px` 3–4 列）：
     - 卡片头部：卡号（`GPU 2`）+ 型号短名 + 利用率 4 级色标 + 温度/功耗。
     - **三段式显存条**：
       - 主色段（`--accent-primary`）：本组进程占用；
       - 次色段（`--status-warning` 柔化色或中性深灰）：同卡其他用户进程占用；
       - 底槽（`--bg-inset`）：空闲显存。
       - 下方精确等宽读数：`本组 9.5 GiB · 他人 13.3 GiB · 空闲 1.2 GiB / 24.0 GiB`。
     - **卡内任务标签**：列出本卡上的每个本组 worker 徽章（如 `w01 · 9.5 GiB`、`w04 · 倒计时 18s`），点击高亮并定位到下方 Worker 表对应行。
   - **排队中 / 未分配卡状态条**：当存在尚未上卡的等待 worker 时，在 GPU 卡片区下方紧跟一条简洁胶囊带，列出每个等待 worker 及其等待原因（如 `w03 (lab-campus) · 共享槽位已满`）。
5. **紧凑 Worker 清单 + 页内快速日志抽屉**：
   - 支持按状态筛选胶囊（`全部` / `运行中` / `等待中` / `已完成` / `异常`）与表头全选复选框。
   - 表格列：`勾选 | Worker | 主机 | GPU & 本进程显存 | 状态（含托管副徽章）| 步数进度 | 重试次数 | 操作（日志 / 完整详情 / 终端）`。
   - **页内快速日志预览**：点击任意一行在表格下方展开可折叠日志抽屉（复用现有虚拟化 `LogConsole`，默认展示该 worker 的最新日志与末次报错），右上角提供「进入完整单任务页」按钮跳往 `TaskCockpit` 查看完整曲线和检查点。

---

### 5.5 双入口多选与全套批量操作

1. **统一选择状态与交互**：
   - 在 `App.tsx`（及独立组窗内）维护 `selectedTaskIds: Set<string>` 与 `selectionMode: boolean`；切换视图时自动剔除已不存在的 `taskId`。
   - **进入方式**：
     - 点击侧边栏顶部的「多选」按钮切换批量勾选模式；
     - 在 `CampaignCockpit` 的 Worker 表中勾选任意一行复选框即自动唤起底部浮动批量栏；
     - 在多选模式下支持 `Shift+Click` 连续区间选中、`Ctrl/Cmd+Click` 单项切换、`Esc` 清空并退出。
   - **快捷勾选菜单**（出现在批量栏与侧边栏多选顶条）：
     - `全选已完成`、`全选失败`、`全选当前组`（在组视图或组节点下）、`全选当前主机`、`清空选择`。
2. **浮动批量操作栏（`BatchActionBar.tsx`）** — 固定在主区底部（不遮挡日志底栏，含已选计数与 4 项动作）：
   - **① 批量删除清理**：
     - 弹出确认对话框，按状态汇总展示将移出的任务数量（例如 `即将移出 12 个任务：8 已完成 · 2 失败 · 2 运行中`），并在显眼位置标明：**“删除仅移出监控记录并取消未完成的远端等待，不会终止正在运行的训练进程”**；若包含 `running` 任务，额外以警告色提示。
     - 确认后通过**单次 `updateRegistry` 原子提交**移除全部选中 `taskId`；若其中存在离线主机上的 `server_tmux` 任务，直接复用现有 `ForceLocalReconcileModal` 一次性确认并强制本地清理。
   - **② 批量归入 / 移出训练组**：
     - 弹出轻量分组对话框：提供已有组名下拉快捷选择、自定义输入新组名，或选择“移出训练组（将 `task.group` 置为 `null`）”；单次 `updateRegistry` 原子生效，且**零触发远端 waiter 重建**。
   - **③ 批量重新等待 / 批量停用自动启动**：
     - 针对选中项中含有 `autoStart` 配置且所属主机为 `ssh` 的任务（自动跳过无 `autoStart` 或 `local`/`wsl` 非 SSH 任务并在预览中明确列出跳过数）：
       - **批量重新等待**：**默认仅作用于非运行中任务**（自动跳过 `lifecycle === 'running'` 任务并提示如 `将重拉 4 个非运行任务，自动跳过 4 个运行中任务`）；确认框内提供可选复选框 **`同时刷新运行中任务的远端守护`**（勾选后一并为运行中任务刷新新 `armId`，不中断运行进程，仅将远端守护切至最新配置）。
       - **批量停用自动启动**：统一置 `enabled: false`，一次原子保存取消远端等待。
   - **④ 批量调整自动启动参数（`BatchAutoStartModal.tsx`）**：
     - 采用“**留空/保持不变**”三态表单（每个字段标注当前选中任务的共同值或“多项不同”）：
       - 显存与磁盘门槛：`minFreeMemoryMiB`、`minFreeDiskMiB`、`idleSeconds`；
       - 共享组上限：`gpuSharing.maxDevices`、`gpuSharing.maxWorkersPerDevice`；
       - 异常自动重试：`retryOnExit`（保持不变 / 开启 / 关闭）、`maxRetries`（`0..100`）、`retryBackoffSeconds`（`0..86400`）。
     - **[设计定案] 混合配置合并与安全不变量**：
       1. 当表单修改了 `minFreeMemoryMiB`（且目标任务原为 `idle_cap` 模式、未显式提高利用率阈值）时，自动同步将 `maxUtilizationPercent` 设为 `100`（与单任务 `AutoStartFields.tsx` 保持一致），杜绝 `server_agent.py` 因旧 `maxUtilizationPercent=5` 导致的隐性死锁；
       2. 仅编辑参数时，保留各任务原有的 `autoStart.enabled` 状态（不会意外把原本停用的任务偷偷启用）；
       3. 修改 `gpuSharing.maxDevices` / `maxWorkersPerDevice` 时，自动跳过未启用 `gpuSharing` 的任务并在预览中清晰提示（不因混合勾选导致整批校验失败）；跳过 `local`/`wsl` 非 SSH 主机任务；
       4. 保存前展示受影响与跳过的任务明细，复核全量变更项通过 `validateAutoStartConfig` 校验；仅对配置确实发生变化的任务刷新 `armId` 并单次原子保存。

---

### 5.6 后端批量加速、组级完工通知与窄屏修复

1. **[设计定案] 单连接批量取消远端等待（`server_agent.py` + `transport.ts` + `reconcile.ts`）**：
   - 保持 `HostSessionPool` 严格只读探针的安全边界不变（不混入写控制命令），同时避免同主机同时发起多条并发 SSH 握手触发高校跳板机 `MaxStartups` 限流：
     - 在 `src/launch/server_agent.py` 新增批量操作 `cancel_server_waits`（接收同主机多个待取消任务列表，在单次 SSH 调用中依次/逐项原子取消并返回逐任务结果数组）；
     - 在 `Transport`（`src/transport/types.ts` & `src/transport/transport.ts`）新增可选方法 `cancelServerWaits(items, signal)`；
     - 在 `src/launch/reconcile.ts` 中按 `hostId` 跨主机并行调用 `cancelServerWaits`（单台主机 8 个任务仅需 1 次 SSH 往返，耗时从 ~8–15s 降至 ~0.5–1s）；若某 transport 实现未提供批量方法（如旧测试 mock），自动降级为单主机有界并发（`concurrency = 2`）调用 `cancelServerWait`。
   - 保持严格一致性：全部主机执行完成后汇总所有未确认项，若存在未确认项且非 `forceLocal`，统一抛出携带完整 `affectedTasks` 的 `HOST_UNREACHABLE_RECONCILE`。
2. **`src/collector/alerts.ts` 组级完工汇总通知（`group_completed`）**：
   - 跟踪每个含 `>= 2` 个启用成员的训练组的完成状态：
     - 当某组内所有启用任务均进入 `lifecycle === 'completed'`（且此前至少有一个成员处于非 `completed` 状态，防止重启软件时对历史已完成组误报），触发一条 `kind: 'group_completed'` 汇总通知（携带 `groupId`、`hostIds` 与主 `hostId`，标题如 `训练组已完成`，正文包含组名、涉及主机与成员总数 `16/16`，支持现有桌面通知与全部 Webhook 渠道）。
     - 对于归属多成员训练组的任务，当 `groupCompletedNotification` 生效（`!== false` 且启用了完工通知）时，默认抑制组内单个 worker 的 `training_completed` 刷屏通知；独立单任务保持原样触发 `training_completed`。
3. **窄屏 `REVISION_CONFLICT` 提示优化与配置同步**：
   - 修复 `src/renderer/styles/layout.css` 中 `.global-error-banner` 的布局：`flex-wrap: wrap`、消息文本 `min-width: 0; overflow-wrap: anywhere`、操作按钮 `flex-shrink: 0`，确保 `重新加载配置` 按钮在任意窗口宽度下都不会被挤出视野。
   - 当渲染端没有打开修改类弹窗（`!taskEditor && !settingsModal.open && !batchModal`）且收到新的 `registryChanged` 事件时自动同步最新 `registry` 并清除陈旧的 `REVISION_CONFLICT` 提示。

---

## 6. 建议分期实施与执行流水线

本设计天然解耦为清晰的后端与前端工作包，获批后将先生成详细实施计划（`writing-plans`），随后按用户指定流水线在 `us-ai` 上执行与闭环验收：

1. **后端工作包（`us-ai` · `gpt-6.2-sol` `max`）**：
   - `contracts.ts` / `validate.ts` / `groups.ts` 混合分组模型与纯函数投影层（含 `group?: string | null`、`groupCompletedNotification`、`AlertEvent.groupId/hostIds`）；
   - `src/domain/lifecycle.ts` 纯日志任务终态与最终进度持久保留（及全量域回归测试）；
   - `src/launch/server_agent.py` + `transport.ts` + `reconcile.ts` 单连接批量 `cancel_server_waits` 与跨主机并行取消；
   - `src/collector/alerts.ts` + `service.ts` 组级完工汇总通知与 `getRecentAlerts` API；
   - `src/desktop/channels.ts` / `ipc.ts` / `preload.ts` / `window.ts` / `main.ts` 新增 `GroupMonitor` 弹出窗与 `focusGroup` 通道 + `mocks/api.ts`。
2. **前端工作包（`us-ai` · `claude-opus-5-5` `xhigh`）**：
   - 侧边栏 `TaskFleetTree.tsx`：`按主机 / 按训练组` 切换、折叠分组、等待副徽章、多选与快捷勾选；
   - 统一训练组总控台：`CampaignCockpit.tsx`、`CampaignGpuMatrix.tsx`（分段显存卡 + 排队条）、异常聚焦条、整组完工横幅、页内快速 `LogConsole` 抽屉与独立 `GroupMonitor` 视图；
   - 批量管理交互：`BatchActionBar.tsx`、批量删除确认、批量归组、批量重拉（默认跳过运行中 + 可选刷新守护）与 `BatchAutoStartModal.tsx` 三态覆盖表单；
   - 窄屏 `REVISION_CONFLICT` 布局修复、`SettingsModal` 组级完工通知开关、`DESIGN.md` 更新、中英双语 i18n、全量 UI 测试与多分辨率 Light/Dark 截图验收。
3. **独立代码漏洞审查与修补闭环（`us-ai` · `gpt-6.3-astra`）**：
   - 后端与前端合并后，由 `6.3 astra` 对全部变更（含 Python 远端代理、IPC 边界、路径/分组输入校验、乐观锁并发、状态机与前端 XSS/安全边界）执行全面漏洞与缺陷审查；
   - 主控收集问题清单并派回修补，直至 `6.3 astra` 复核确认零遗留问题，再由主控统一向用户汇报验收结果。

---

## 7. 交由实现者决定的细节（Left to the Builder）

- 具体的 CSS 类名、新增独立样式文件（如 `src/renderer/styles/campaign.css`）的组织方式，只需遵守 `DESIGN.md` 的设计 Token 与零 `!important` 约定。
- `CampaignCockpit` 宽屏（`>= 1440px`）与窄屏（`<= 1050px`）下页内快速日志预览是在表格下方展开还是右侧分栏的具体断点微调。
- 独立训练组窗口的默认初始宽高（建议与 `gpu` 窗口相近，如 `1120×760`）以及托盘/菜单快捷入口细节。
- 组内大量任务（如 `> 50` 个）时的列表渲染性能优化细节。

---

## 8. 验证矩阵（Acceptance Criteria）

1. **后端、Python 与领域单测（`npm run test:unit` & `npm run test:python`）**：
   - 混合分组解析（`group: null` 显式移出不回退 `gpuSharing.groupId`；显式 `group` 跨主机合并；修改/清空 `group` 不改变 `launchConfigHash`）。
   - 核心状态机终态保留（无 `status_json` 的纯日志任务完成/失败后持久保留终态与末次进度，新 `runId` 启动时干净重置）。
   - 智能进度去重（同机 8 worker 共享队列取 max、跨机双队列求和、`sum/max/tasks` 切换）。
   - 分段显存归因（本组 + 他人 + 空闲之和精确等于卡总量，无负值、无单进程显存时优雅降级）。
   - `server_agent.py` `cancel_server_waits` 单连接批量取消、`reconcile.ts` 跨主机并行取消与全量离线 `affectedTasks` 收集。
   - `alerts.ts` `group_completed` 触发时机、老配置向后兼容、重启不误报、对组内单任务 `training_completed` 抑制与 `getRecentAlerts` 跨窗水合。
2. **UI 组件单测（Vitest + Testing Library）**：
   - 侧边栏 `按主机 / 按训练组` 切换、折叠、等待副徽章展示。
   - 多选（`Shift` 连选、全选已完成/失败/整组）、批量删除确认与 `forceLocal` 联动、批量归组、批量自动启动三态覆盖校验。
   - `CampaignCockpit` 异常聚焦条、分段显存卡切换、页内日志预览展开与跳转。
3. **打包与实机视觉验证**：
   - `npm run typecheck`、`npm run test:python`、`npm run test:unit`、`npm run build`、`npm run test:packaged` 全部通过；
   - Light / Dark 双主题 × `zh-CN / en-US` × `1440×900` / `1280×800` / `960×650` 截图验收，确认窄屏下 `REVISION_CONFLICT` 按钮与批量工具栏零裁切、零重叠。
