import React from 'react';
import { MAX_RETRY_BACKOFF_SECONDS } from '../../shared/auto-start';
import type { AutoStartConfig, HostSnapshot, TaskRegistration } from '../../shared/contracts';
import { translate, useI18n, type Locale } from '../i18n';
import { effectiveAutoStartKey } from '../utils/auto-start-equality';
import { Icon } from './Icon';

export interface EnvKvPair {
  key: string;
  value: string;
}

/** Editable shape of the auto-start configuration; every field is text so the form stays lossless. */
export interface AutoStartDraft {
  enabled: boolean;
  retryOnExit?: boolean;
  maxRetries?: string;
  retryBackoffSeconds?: string;
  gpuText: string;
  gpuExcludeText?: string;
  requiredGpuCount?: string;
  cudaVisibleDevicesMode?: 'index' | 'uuid';
  thresholdMode?: 'idle_cap' | 'free_mem';
  idleSeconds: string;
  maxUtilizationPercent: string;
  maxMemoryMiB: string;
  minFreeMemoryMiB?: string;
  minFreeDiskMiB?: string;
  sharingGroup?: string;
  maxDevices?: string;
  maxWorkersPerDevice?: string;
  launchMode?: 'python_script' | 'python_module' | 'command';
  pythonPath: string;
  entryPath: string;
  moduleName?: string;
  commandText?: string;
  cwd: string;
  arguments: string;
  logSourceId: string;
  condaEnv?: string;
  venvPath?: string;
  modulesText?: string;
  envPairs?: EnvKvPair[];
}

export interface AutoStartContext {
  entryPaths: string[];
  allowedDirectories: string[];
  logSources: { sourceId: string; path: string }[];
  hasStatusSource?: boolean;
  defaultGpuText?: string;
}

export type AutoStartPayload = Omit<AutoStartConfig, 'armId' | 'enabled'>;

export const AUTO_START_DEFAULTS = {
  idleSeconds: '60',
  maxUtilizationPercent: '5',
  maxMemoryMiB: '1024',
  pythonPath: '/usr/bin/python3',
} as const;

export const AUTO_START_HELP = translate('zh-CN', 'autoStartForm.help');

/** The editor's default idle cap: only this inherited value (or an unset cap) is lifted to 100%. */
export const DEFAULT_IDLE_UTILIZATION_PERCENT = Number(AUTO_START_DEFAULTS.maxUtilizationPercent);

/**
 * Utilization cap a rule keeps on a genuine idle_cap -> free_memory transition, shared by the
 * single-task editor and the batch planner: an unset or inherited default cap (<= 5%) is lifted
 * to 100%, any explicit cap (e.g. 60%) is the user's choice and is kept. Never apply it to a rule
 * that is already in free-memory mode.
 */
export function freeMemoryTransitionCap(priorCap: number | null | undefined): number {
  return priorCap == null || !Number.isFinite(priorCap) || priorCap <= DEFAULT_IDLE_UTILIZATION_PERCENT ? 100 : priorCap;
}

/** Whether a stored rule already gates on free GPU memory (the editor's free-memory mode). */
export function usesFreeMemoryThreshold(config: Pick<AutoStartConfig, 'minFreeMemoryMiB'> | null | undefined): boolean {
  return !!config?.minFreeMemoryMiB && config.minFreeMemoryMiB > 0;
}

export interface AutoStartPayloadOptions {
  /**
   * The rule stored before this edit. When it is already in free-memory mode its hidden
   * utilization cap is kept as is; otherwise saving in free-memory mode is a mode transition and
   * `freeMemoryTransitionCap` applies.
   */
  prior?: Pick<AutoStartConfig, 'minFreeMemoryMiB'> | null;
}

const GPU_INDEX = /^(0|[1-9]\d{0,3})$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function newAutoStartArmId(): string {
  const cryptoRef = typeof globalThis !== 'undefined' ? (globalThis.crypto as Crypto | undefined) : undefined;
  if (cryptoRef && typeof cryptoRef.randomUUID === 'function') return cryptoRef.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoRef && typeof cryptoRef.getRandomValues === 'function') cryptoRef.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function deviceIdToIndex(deviceId: string): string {
  return deviceId.replace(/^GPU[-\s]?/, '');
}

export function normalizeGpuDeviceId(raw: string): string | null {
  const match = /^GPU[-\s]?(\d+)$/.exec(raw.trim());
  if (!match || !GPU_INDEX.test(match[1]!)) return null;
  return `GPU ${match[1]}`;
}

export interface GpuCard {
  deviceId: string;
  utilization: number | null;
  memoryUsedMiB: number | null;
}

export function hostGpuCards(hostSnapshots: HostSnapshot[] | undefined, hostId: string | undefined): GpuCard[] {
  if (!hostSnapshots || !hostId) return [];
  const host = hostSnapshots.find((item) => item.hostId === hostId);
  if (!host || host.connection !== 'connected' || host.gpu?.state !== 'available') return [];
  const cards = new Map<string, GpuCard>();
  for (const metric of host?.gpu?.metrics ?? []) {
    if (metric.scope !== 'device' || !metric.deviceId) continue;
    if (metric.freshness !== 'fresh' || metric.observedAt !== host?.gpu?.observedAt || metric.value === null || !Number.isFinite(metric.value) || metric.value < 0) continue;
    const deviceId = normalizeGpuDeviceId(metric.deviceId);
    if (!deviceId) continue;
    const card = cards.get(deviceId) ?? { deviceId, utilization: null, memoryUsedMiB: null };
    if (metric.name === 'gpu_utilization' && metric.unit === 'percent_device') card.utilization = metric.value;
    if (metric.name === 'gpu_memory_used' && metric.unit === 'bytes') card.memoryUsedMiB = metric.value / (1024 * 1024);
    cards.set(deviceId, card);
  }
  return Array.from(cards.values()).sort((a, b) => a.deviceId.localeCompare(b.deviceId, undefined, { numeric: true }));
}

export function parseGpuTokens(text: string): { ids: string[]; invalid: boolean } {
  const tokens = text
    .split(/[,;\s]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  const ids: string[] = [];
  let invalid = false;
  for (const token of tokens) {
    const digits = /^GPU[-\s]?(\d+)$/.test(token) ? RegExp.$1 : /^\d+$/.test(token) ? token : null;
    if (digits === null || !GPU_INDEX.test(digits)) {
      invalid = true;
      continue;
    }
    const id = `GPU ${digits}`;
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids, invalid };
}

/**
 * Command array -> command input text, the inverse of `parseCommandText`: an argument containing
 * whitespace, a quote or a backslash is quoted, so every element round-trips exactly.
 */
export function formatCommandText(command: readonly string[]): string {
  return command
    .map((arg) =>
      /^[^\s'"\\]+$/.test(arg) ? arg : arg.includes("'") ? `"${arg.replace(/["\\]/g, '\\$&')}"` : `'${arg}'`,
    )
    .join(' ');
}

/**
 * Command input text -> argument array, shell-style: whitespace separates arguments, `'...'` is
 * literal, and inside `"..."` a backslash escapes `"` or `\`. `null` for an unterminated quote.
 */
export function parseCommandText(text: string): string[] | null {
  const args: string[] = [];
  let current = '';
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === '\\' && (text[index + 1] === '"' || text[index + 1] === '\\')) current += text[++index];
      else current += char;
    } else if (/\s/.test(char)) {
      if (started) args.push(current);
      current = '';
      started = false;
    } else {
      if (char === "'" || char === '"') quote = char;
      else current += char;
      started = true;
    }
  }
  if (quote) return null;
  if (started) args.push(current);
  return args;
}

/** Draft fields that make up `launch`. */
const LAUNCH_DRAFT_KEYS = [
  'launchMode',
  'pythonPath',
  'entryPath',
  'moduleName',
  'commandText',
  'cwd',
  'arguments',
  'logSourceId',
  'condaEnv',
  'venvPath',
  'modulesText',
  'envPairs',
] as const satisfies readonly (keyof AutoStartDraft)[];

/** True when two drafts agree on every launch field (e.g. only the idle duration was edited). */
export function sameLaunchDraft(a: AutoStartDraft, b: AutoStartDraft): boolean {
  return LAUNCH_DRAFT_KEYS.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

export function createAutoStartDraft(config: AutoStartConfig | null | undefined, context: AutoStartContext): AutoStartDraft {
  if (config) {
    const inferredMode: 'python_script' | 'python_module' | 'command' =
      config.launch.mode ??
      (config.launch.command?.length ? 'command' : config.launch.moduleName ? 'python_module' : 'python_script');
    return {
      enabled: config.enabled,
      retryOnExit: config.retryOnExit ?? false,
      ...(config.maxRetries !== undefined ? { maxRetries: String(config.maxRetries) } : {}),
      ...(config.retryBackoffSeconds !== undefined ? { retryBackoffSeconds: String(config.retryBackoffSeconds) } : {}),
      gpuText: config.gpuDeviceIds.map(deviceIdToIndex).join(', '),
      ...(config.gpuExcludeIds?.length ? { gpuExcludeText: config.gpuExcludeIds.map(deviceIdToIndex).join(', ') } : {}),
      ...(config.requiredGpuCount !== undefined ? { requiredGpuCount: String(config.requiredGpuCount) } : {}),
      ...(config.cudaVisibleDevicesMode !== undefined ? { cudaVisibleDevicesMode: config.cudaVisibleDevicesMode } : {}),
      thresholdMode: config.minFreeMemoryMiB && config.minFreeMemoryMiB > 0 ? 'free_mem' : 'idle_cap',
      idleSeconds: String(config.idleSeconds),
      maxUtilizationPercent: String(config.maxUtilizationPercent),
      maxMemoryMiB: String(config.maxMemoryMiB),
      minFreeMemoryMiB: String(config.minFreeMemoryMiB ?? 0),
      minFreeDiskMiB: String(config.minFreeDiskMiB ?? 0),
      sharingGroup: config.gpuSharing?.groupId ?? '',
      maxDevices: String(config.gpuSharing?.maxDevices ?? 3),
      maxWorkersPerDevice: String(config.gpuSharing?.maxWorkersPerDevice ?? 2),
      launchMode: inferredMode,
      pythonPath: config.launch.pythonPath ?? AUTO_START_DEFAULTS.pythonPath,
      entryPath: config.launch.entryPath ?? context.entryPaths[0] ?? '',
      moduleName: config.launch.moduleName ?? '',
      commandText: formatCommandText(config.launch.command ?? []),
      cwd: config.launch.cwd,
      arguments: config.launch.arguments,
      logSourceId: config.launch.logSourceId,
      condaEnv: config.launch.condaEnv ?? '',
      venvPath: config.launch.venvPath ?? '',
      modulesText: config.launch.modules?.join(', ') ?? '',
      envPairs: config.launch.env
        ? Object.entries(config.launch.env).map(([key, value]) => ({ key, value }))
        : [],
    };
  }
  return {
    enabled: false,
    retryOnExit: false,
    gpuText: context.defaultGpuText ?? '',
    thresholdMode: 'idle_cap',
    idleSeconds: AUTO_START_DEFAULTS.idleSeconds,
    maxUtilizationPercent: AUTO_START_DEFAULTS.maxUtilizationPercent,
    maxMemoryMiB: AUTO_START_DEFAULTS.maxMemoryMiB,
    launchMode: 'python_script',
    pythonPath: AUTO_START_DEFAULTS.pythonPath,
    entryPath: context.entryPaths[0] ?? '',
    moduleName: '',
    commandText: '',
    cwd: context.allowedDirectories[0] ?? '',
    arguments: '',
    logSourceId: context.logSources[0]?.sourceId ?? '',
    condaEnv: '',
    venvPath: '',
    modulesText: '',
    envPairs: [],
  };
}

export function resolveAutoStartDraft(draft: AutoStartDraft, context: AutoStartContext): AutoStartDraft {
  return {
    ...draft,
    entryPath: draft.entryPath || context.entryPaths[0] || '',
    cwd: draft.cwd || context.allowedDirectories[0] || '',
    logSourceId: draft.logSourceId || context.logSources[0]?.sourceId || '',
  };
}

function withinAllowedDirectory(cwd: string, allowedDirectories: string[]): boolean {
  return allowedDirectories.some((dir) => cwd === dir || cwd.startsWith(dir.replace(/\/$/, '') + '/'));
}

export function buildAutoStartPayload(
  draft: AutoStartDraft,
  context: AutoStartContext,
  locale: Locale = 'zh-CN',
  options: AutoStartPayloadOptions = {},
): { payload: AutoStartPayload | null; error: string | null } {
  const err = (key: string, params?: Record<string, string | number | null | undefined>) =>
    translate(locale, `autoStartForm.validation.${key}`, params);

  const idleText = draft.idleSeconds.trim();
  const idleSeconds = Number(idleText);
  if (!/^\d+$/.test(idleText) || !Number.isSafeInteger(idleSeconds) || idleSeconds < 1 || idleSeconds > 86400) {
    return { payload: null, error: err('idleSeconds') };
  }

  const useFreeMem = draft.thresholdMode === 'free_mem' || (draft.thresholdMode === undefined && Number(draft.minFreeMemoryMiB ?? 0) > 0);
  const draftUtilizationText = draft.maxUtilizationPercent.trim();
  // The cap is hidden in free-memory mode: a rule already in that mode keeps its stored cap (e.g. a
  // batch-set 60%); only a genuine idle_cap -> free_memory transition applies the lift rule.
  const utilizationText = !useFreeMem
    ? draftUtilizationText
    : usesFreeMemoryThreshold(options.prior) && draftUtilizationText !== ''
      ? draftUtilizationText
      : String(freeMemoryTransitionCap(draftUtilizationText === '' ? null : Number(draftUtilizationText)));
  const maxUtilizationPercent = Number(utilizationText);
  if (!utilizationText || !Number.isFinite(maxUtilizationPercent) || maxUtilizationPercent < 0 || maxUtilizationPercent > 100) {
    return { payload: null, error: err('maxUtil') };
  }

  const memoryText = draft.maxMemoryMiB.trim();
  const maxMemoryMiB = Number(memoryText);
  if (!/^\d+$/.test(memoryText) || !Number.isSafeInteger(maxMemoryMiB) || maxMemoryMiB < 0 || maxMemoryMiB > 1048576) {
    return { payload: null, error: err('maxMem') };
  }

  const parsedGpus = parseGpuTokens(draft.gpuText ?? '');
  if (parsedGpus.invalid) {
    return { payload: null, error: err('gpuWhitelist') };
  }
  const parsedExcludes = parseGpuTokens(draft.gpuExcludeText ?? '');
  if (parsedExcludes.invalid) {
    return { payload: null, error: err('gpuExclude') };
  }

  let requiredGpuCount: number | undefined;
  if (draft.requiredGpuCount !== undefined && draft.requiredGpuCount.trim() !== '') {
    const reqText = draft.requiredGpuCount.trim();
    const n = Number(reqText);
    if (!/^\d+$/.test(reqText) || !Number.isSafeInteger(n) || n < 1 || n > 64) {
      return { payload: null, error: err('requiredGpuCount') };
    }
    if (n !== 1) requiredGpuCount = n;
  }

  let maxRetries: number | undefined;
  if (draft.maxRetries !== undefined && draft.maxRetries.trim() !== '') {
    const mrText = draft.maxRetries.trim();
    const n = Number(mrText);
    if (!/^\d+$/.test(mrText) || !Number.isSafeInteger(n) || n < 0 || n > 100) {
      return { payload: null, error: err('maxRetries') };
    }
    maxRetries = n;
  }

  let retryBackoffSeconds: number | undefined;
  if (draft.retryBackoffSeconds !== undefined && draft.retryBackoffSeconds.trim() !== '') {
    const rbText = draft.retryBackoffSeconds.trim();
    const n = Number(rbText);
    // Same inclusive 0..86400 range as the batch dialog and the main-process validator.
    if (!/^\d+$/.test(rbText) || !Number.isSafeInteger(n) || n < 0 || n > MAX_RETRY_BACKOFF_SECONDS) {
      return { payload: null, error: err('retryBackoff') };
    }
    retryBackoffSeconds = n;
  }

  const minFreeMemoryMiB = useFreeMem ? Number(draft.minFreeMemoryMiB ?? 0) : 0;
  const minFreeDiskMiB = Number(draft.minFreeDiskMiB ?? 0);
  const sharingGroup = draft.sharingGroup?.trim() ?? '';
  const maxDevices = Number(draft.maxDevices ?? 3);
  const maxWorkersPerDevice = Number(draft.maxWorkersPerDevice ?? 2);
  if (![minFreeMemoryMiB, minFreeDiskMiB].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1048576)) {
    return { payload: null, error: err('freeMemDisk') };
  }
  if (useFreeMem && minFreeMemoryMiB < 1) {
    return { payload: null, error: err('freeMemPositive') };
  }
  if (
    sharingGroup &&
    (!/^[A-Za-z0-9_-]{1,128}$/.test(sharingGroup) ||
      !minFreeMemoryMiB ||
      !Number.isInteger(maxDevices) ||
      maxDevices < 1 ||
      maxDevices > 64 ||
      !Number.isInteger(maxWorkersPerDevice) ||
      maxWorkersPerDevice < 1 ||
      maxWorkersPerDevice > 16)
  ) {
    return { payload: null, error: err('sharingGroup') };
  }

  const mode = draft.launchMode ?? 'python_script';
  const pythonPath = draft.pythonPath.trim();
  const launchSpec: AutoStartConfig['launch'] = {
    cwd: '',
    arguments: draft.arguments,
    logSourceId: draft.logSourceId,
  };
  if (mode !== 'python_script') launchSpec.mode = mode;

  if (mode === 'python_script' || mode === 'python_module') {
    if (!pythonPath.startsWith('/')) return { payload: null, error: err('pythonAbs') };
    if (pythonPath.split('/').includes('..')) return { payload: null, error: err('pythonDotDot') };
    const pythonName = pythonPath.split('/').filter(Boolean).pop() ?? '';
    if (!/^python(?:3(?:\.\d+)?)?$/.test(pythonName)) {
      return { payload: null, error: err('pythonName') };
    }
    launchSpec.pythonPath = pythonPath;
  }

  if (mode === 'python_script') {
    if (context.entryPaths.length === 0) return { payload: null, error: err('entryMissing') };
    if (!context.entryPaths.includes(draft.entryPath)) return { payload: null, error: err('entryUnregistered') };
    launchSpec.entryPath = draft.entryPath;
  } else if (mode === 'python_module') {
    const mod = (draft.moduleName ?? '').trim();
    if (!mod || !/^[A-Za-z_][A-Za-z0-9_.]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(mod)) {
      return { payload: null, error: err('moduleName') };
    }
    launchSpec.moduleName = mod;
  } else {
    const tokens = parseCommandText(draft.commandText ?? '');
    if (tokens === null) return { payload: null, error: err('commandQuote') };
    if (tokens.length === 0) {
      return { payload: null, error: err('commandRequired') };
    }
    launchSpec.command = tokens;
  }

  const cwd = draft.cwd.trim();
  if (!cwd.startsWith('/')) return { payload: null, error: err('cwdAbs') };
  if (cwd.split('/').includes('..')) return { payload: null, error: err('cwdDotDot') };
  if (!withinAllowedDirectory(cwd, context.allowedDirectories)) {
    return { payload: null, error: err('cwdAllowed') };
  }
  launchSpec.cwd = cwd;

  if (draft.arguments.length > 8192 || /[\u0000-\u001f\u007f]/.test(draft.arguments)) {
    return { payload: null, error: err('argsInvalid') };
  }

  if (context.logSources.length === 0) return { payload: null, error: err('logMissing') };
  if (!context.logSources.some((source) => source.sourceId === draft.logSourceId)) {
    return { payload: null, error: err('logUnregistered') };
  }

  const condaEnv = draft.condaEnv?.trim();
  if (condaEnv) launchSpec.condaEnv = condaEnv;
  const venvPath = draft.venvPath?.trim();
  if (venvPath) {
    if (!venvPath.startsWith('/')) return { payload: null, error: err('venvAbs') };
    launchSpec.venvPath = venvPath;
  }
  const modules = (draft.modulesText ?? '')
    .split(/[,;\s]+/)
    .map((m) => m.trim())
    .filter(Boolean);
  if (modules.length > 0) launchSpec.modules = modules;

  const envMap: Record<string, string> = {};
  for (const pair of draft.envPairs ?? []) {
    const k = pair.key.trim();
    if (!k) continue;
    if (!ENV_KEY_RE.test(k)) {
      return { payload: null, error: err('envKeyInvalid', { key: k }) };
    }
    envMap[k] = pair.value;
  }
  if (Object.keys(envMap).length > 0) launchSpec.env = envMap;

  return {
    payload: {
      execution: 'server_tmux',
      gpuDeviceIds: parsedGpus.ids,
      ...(parsedExcludes.ids.length > 0 ? { gpuExcludeIds: parsedExcludes.ids } : {}),
      ...(requiredGpuCount !== undefined ? { requiredGpuCount } : {}),
      ...(draft.cudaVisibleDevicesMode
        ? { cudaVisibleDevicesMode: draft.cudaVisibleDevicesMode }
        : {}),
      idleSeconds,
      maxUtilizationPercent,
      maxMemoryMiB,
      ...(minFreeMemoryMiB ? { minFreeMemoryMiB } : {}),
      ...(minFreeDiskMiB ? { minFreeDiskMiB } : {}),
      ...(sharingGroup ? { gpuSharing: { groupId: sharingGroup, maxDevices, maxWorkersPerDevice } } : {}),
      ...(draft.retryOnExit ? { retryOnExit: true } : {}),
      ...(maxRetries !== undefined ? { maxRetries } : {}),
      ...(retryBackoffSeconds !== undefined ? { retryBackoffSeconds } : {}),
      launch: launchSpec,
    },
    error: null,
  };
}

/**
 * Semantic equality of two auto-start payloads. Defaults are normalized first (e.g. an omitted
 * `launch.mode` equals an explicit `'python_script'`), so a form round-trip of an unchanged rule
 * never looks like an edit.
 */
export function sameAutoStartPayload(a: AutoStartPayload, b: AutoStartPayload): boolean {
  return effectiveAutoStartKey(a) === effectiveAutoStartKey(b);
}

export function autoStartScopeKey(
  task: Pick<TaskRegistration, 'hostId' | 'allowedDirectories' | 'entryPaths' | 'sources'>,
): string {
  return JSON.stringify({
    hostId: task.hostId,
    directories: task.allowedDirectories,
    entries: task.entryPaths,
    sources: task.sources,
  });
}

interface AutoStartFieldsProps {
  draft: AutoStartDraft;
  onChange: (draft: AutoStartDraft) => void;
  context: AutoStartContext;
  hostSnapshots?: HostSnapshot[];
  hostId?: string;
  sectionRef?: React.Ref<HTMLElement>;
  serverSupported?: boolean;
}

export function AutoStartFields({
  draft,
  onChange,
  context,
  sectionRef,
  serverSupported = true,
}: AutoStartFieldsProps) {
  const { t } = useI18n();
  const resolved = resolveAutoStartDraft(draft, context);
  const update = (patch: Partial<AutoStartDraft>) => onChange({ ...draft, ...patch });
  const entryOptions = context.entryPaths.includes(resolved.entryPath)
    ? context.entryPaths
    : [...context.entryPaths, resolved.entryPath].filter(Boolean);

  const thresholdMode = draft.thresholdMode ?? (Number(draft.minFreeMemoryMiB ?? 0) > 0 ? 'free_mem' : 'idle_cap');
  const launchMode = draft.launchMode ?? 'python_script';
  const envPairs = draft.envPairs ?? [];

  return (
    <section className="auto-start-section" aria-labelledby="auto-start-heading" ref={sectionRef}>
      <div className="auto-start-heading">
        <h3 id="auto-start-heading">{t('autoStartForm.heading')}</h3>
        <label className="auto-start-toggle">
          <input
            type="checkbox"
            checked={draft.enabled}
            disabled={!serverSupported && !draft.enabled}
            onChange={(event) =>
              update({
                enabled: event.target.checked,
                gpuText: event.target.checked && !draft.gpuText ? (context.defaultGpuText ?? '') : draft.gpuText,
              })
            }
          />
          {t('autoStartForm.enable')}
        </label>
      </div>
      <p className="auto-start-help">{serverSupported ? t('autoStartForm.help') : t('autoStartForm.sshOnlyHelp')}</p>

      {draft.enabled && (
        <div className="auto-start-body">
          {/* Block 1: Trigger Conditions */}
          <div className="auto-start-subblock">
            <div className="auto-start-subblock-title">
              <span>{t('autoStartForm.block1Title')}</span>
              <div className="segmented-control" role="group" aria-label={t('autoStartForm.thresholdModeAria')}>
                <button
                  type="button"
                  className={`segmented-btn ${thresholdMode === 'idle_cap' ? 'is-active' : ''}`}
                  aria-pressed={thresholdMode === 'idle_cap'}
                  onClick={() => update({ thresholdMode: 'idle_cap', minFreeMemoryMiB: '0' })}
                >
                  {t('autoStartForm.modeIdleCap')}
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${thresholdMode === 'free_mem' ? 'is-active' : ''}`}
                  aria-pressed={thresholdMode === 'free_mem'}
                  onClick={() =>
                    update({
                      thresholdMode: 'free_mem',
                      minFreeMemoryMiB: Number(draft.minFreeMemoryMiB) > 0 ? draft.minFreeMemoryMiB : '12000',
                    })
                  }
                >
                  {t('autoStartForm.modeFreeMem')}
                </button>
              </div>
            </div>

            <div className="auto-start-grid">
              <label className="form-label">
                {t('autoStartForm.fieldIdleSeconds')}
                <input
                  className="form-input is-mono"
                  type="number"
                  min={1}
                  max={86400}
                  step={1}
                  value={draft.idleSeconds}
                  onChange={(event) => update({ idleSeconds: event.target.value })}
                />
              </label>

              <label className="form-label">
                {t('autoStartForm.fieldRequiredGpuCount')}
                <input
                  className="form-input is-mono"
                  type="number"
                  min={1}
                  max={64}
                  step={1}
                  value={draft.requiredGpuCount ?? '1'}
                  onChange={(event) => update({ requiredGpuCount: event.target.value })}
                />
              </label>

              {thresholdMode === 'idle_cap' ? (
                <>
                  <label className="form-label">
                    {t('autoStartForm.fieldMaxUtil')}
                    <input
                      className="form-input is-mono"
                      type="number"
                      min={0}
                      max={100}
                      step={1}
                      value={draft.maxUtilizationPercent}
                      onChange={(event) => update({ maxUtilizationPercent: event.target.value })}
                    />
                  </label>
                  <label className="form-label">
                    {t('autoStartForm.fieldMaxMem')}
                    <input
                      className="form-input is-mono"
                      type="number"
                      min={0}
                      max={1048576}
                      step={1}
                      value={draft.maxMemoryMiB}
                      onChange={(event) => update({ maxMemoryMiB: event.target.value })}
                    />
                  </label>
                </>
              ) : (
                <label className="form-label full-span">
                  {t('autoStartForm.fieldMinFreeMem')}
                  <input
                    className="form-input is-mono"
                    type="number"
                    min={1}
                    max={1048576}
                    value={draft.minFreeMemoryMiB ?? '12000'}
                    onChange={(event) => update({ minFreeMemoryMiB: event.target.value })}
                  />
                </label>
              )}

              <label className="form-label">
                {t('autoStartForm.fieldGpuWhitelist')}
                <input
                  className="form-input is-mono"
                  placeholder={t('autoStartForm.placeholderGpuWhitelist')}
                  value={draft.gpuText}
                  onChange={(event) => update({ gpuText: event.target.value })}
                />
              </label>

              <label className="form-label">
                {t('autoStartForm.fieldGpuExclude')}
                <input
                  className="form-input is-mono"
                  placeholder={t('autoStartForm.placeholderGpuExclude')}
                  value={draft.gpuExcludeText ?? ''}
                  onChange={(event) => update({ gpuExcludeText: event.target.value })}
                />
              </label>
            </div>
          </div>

          {/* Block 2: Launch Command & Environment */}
          <div className="auto-start-subblock">
            <div className="auto-start-subblock-title">
              <span>{t('autoStartForm.block2Title')}</span>
              <div className="segmented-control" role="group" aria-label={t('autoStartForm.launchModeAria')}>
                {(
                  [
                    ['python_script', t('autoStartForm.modePythonScript')],
                    ['python_module', t('autoStartForm.modePythonModule')],
                    ['command', t('autoStartForm.modeCommand')],
                  ] as const
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    className={`segmented-btn ${launchMode === m ? 'is-active' : ''}`}
                    aria-pressed={launchMode === m}
                    onClick={() => update({ launchMode: m })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="auto-start-grid">
              {launchMode !== 'command' && (
                <label className="form-label full-span">
                  {t('autoStartForm.fieldPythonPath')}
                  <input
                    className="form-input is-mono"
                    value={draft.pythonPath}
                    onChange={(event) => update({ pythonPath: event.target.value })}
                  />
                </label>
              )}

              {launchMode === 'python_script' && (
                <label className="form-label full-span">
                  {t('autoStartForm.fieldEntryPath')}
                  <select
                    className="form-select"
                    value={resolved.entryPath}
                    onChange={(event) => update({ entryPath: event.target.value })}
                  >
                    {entryOptions.length === 0 && <option value="">{t('autoStartForm.optionNoEntry')}</option>}
                    {entryOptions.map((entry) => (
                      <option key={entry} value={entry}>
                        {entry}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {launchMode === 'python_module' && (
                <label className="form-label full-span">
                  {t('autoStartForm.fieldModuleName')}
                  <input
                    className="form-input is-mono"
                    placeholder={t('autoStartForm.placeholderModuleName')}
                    value={draft.moduleName ?? ''}
                    onChange={(event) => update({ moduleName: event.target.value })}
                  />
                </label>
              )}

              {launchMode === 'command' && (
                <label className="form-label full-span">
                  {t('autoStartForm.fieldCommand')}
                  <input
                    className="form-input is-mono"
                    placeholder={t('autoStartForm.placeholderCommand')}
                    value={draft.commandText ?? ''}
                    onChange={(event) => update({ commandText: event.target.value })}
                  />
                </label>
              )}

              <label className="form-label full-span">
                {t('autoStartForm.fieldCwd')}
                <input
                  className="form-input is-mono"
                  list="auto-start-cwd-options"
                  value={resolved.cwd}
                  onChange={(event) => update({ cwd: event.target.value })}
                />
                <datalist id="auto-start-cwd-options">
                  {context.allowedDirectories.map((dir) => (
                    <option key={dir} value={dir} />
                  ))}
                </datalist>
              </label>

              <label className="form-label full-span">
                {t('autoStartForm.fieldArguments')}
                <input
                  className="form-input is-mono"
                  value={draft.arguments}
                  placeholder={t('autoStartForm.placeholderArguments')}
                  onChange={(event) => update({ arguments: event.target.value })}
                />
              </label>

              <label className="form-label full-span">
                {t('autoStartForm.fieldLogSource')}
                <select
                  className="form-select"
                  value={resolved.logSourceId}
                  onChange={(event) => update({ logSourceId: event.target.value })}
                >
                  {context.logSources.length === 0 && <option value="">{t('autoStartForm.optionNoLog')}</option>}
                  {context.logSources.map((source) => (
                    <option key={source.sourceId} value={source.sourceId}>
                      {source.sourceId} · {source.path}
                    </option>
                  ))}
                </select>
              </label>

              <label className="form-label">
                {t('autoStartForm.fieldCondaEnv')}
                <input
                  className="form-input is-mono"
                  placeholder={t('autoStartForm.placeholderCondaEnv')}
                  value={draft.condaEnv ?? ''}
                  onChange={(event) => update({ condaEnv: event.target.value })}
                />
              </label>

              <label className="form-label">
                {t('autoStartForm.fieldVenvPath')}
                <input
                  className="form-input is-mono"
                  placeholder={t('autoStartForm.placeholderVenvPath')}
                  value={draft.venvPath ?? ''}
                  onChange={(event) => update({ venvPath: event.target.value })}
                />
              </label>

              <label className="form-label full-span">
                {t('autoStartForm.fieldModules')}
                <input
                  className="form-input is-mono"
                  placeholder={t('autoStartForm.placeholderModules')}
                  value={draft.modulesText ?? ''}
                  onChange={(event) => update({ modulesText: event.target.value })}
                />
              </label>
            </div>

            {/* Key-Value Environment Variables Editor */}
            <div className="env-kv-list">
              <div className="auto-start-subblock-title">
                <span className="text-secondary" style={{ fontWeight: 500 }}>
                  {t('autoStartForm.envHeading')}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => update({ envPairs: [...envPairs, { key: '', value: '' }] })}
                >
                  <Icon name="plus" size={12} />
                  <span>{t('autoStartForm.addEnvBtn')}</span>
                </button>
              </div>
              {envPairs.map((pair, idx) => (
                <div key={idx} className="env-kv-row">
                  <input
                    className="form-input form-input-sm is-mono"
                    placeholder="KEY"
                    aria-label={t('autoStartForm.envKeyAria', { index: idx + 1 })}
                    value={pair.key}
                    onChange={(e) => {
                      const next = envPairs.map((item, i) => (i === idx ? { ...item, key: e.target.value } : item));
                      update({ envPairs: next });
                    }}
                  />
                  <input
                    className="form-input form-input-sm is-mono"
                    placeholder="VALUE"
                    aria-label={t('autoStartForm.envValAria', { index: idx + 1 })}
                    value={pair.value}
                    onChange={(e) => {
                      const next = envPairs.map((item, i) => (i === idx ? { ...item, value: e.target.value } : item));
                      update({ envPairs: next });
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon-only"
                    aria-label={t('autoStartForm.envRemoveAria', { index: idx + 1 })}
                    onClick={() => update({ envPairs: envPairs.filter((_, i) => i !== idx) })}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Block 3: Collapsible Advanced Settings */}
          <details className="task-extra-fields">
            <summary>{t('autoStartForm.block3Summary')}</summary>
            <div className="task-extra-body">
              <label className="auto-start-toggle">
                <input
                  type="checkbox"
                  checked={!!draft.retryOnExit}
                  onChange={(event) => update({ retryOnExit: event.target.checked })}
                />
                {t('autoStartForm.fieldRetryOnExit')}
              </label>

              <div className="auto-start-grid">
                <label className="form-label">
                  {t('autoStartForm.fieldMaxRetries')}
                  <input
                    className="form-input is-mono"
                    type="number"
                    min={0}
                    max={100}
                    placeholder="3"
                    value={draft.maxRetries ?? ''}
                    onChange={(event) => update({ maxRetries: event.target.value })}
                  />
                </label>

                <label className="form-label">
                  {t('autoStartForm.fieldRetryBackoff')}
                  <input
                    className="form-input is-mono"
                    type="number"
                    min={0}
                    max={MAX_RETRY_BACKOFF_SECONDS}
                    placeholder="10"
                    value={draft.retryBackoffSeconds ?? ''}
                    onChange={(event) => update({ retryBackoffSeconds: event.target.value })}
                  />
                </label>

                <label className="form-label">
                  {t('autoStartForm.fieldMinFreeDisk')}
                  <input
                    className="form-input is-mono"
                    type="number"
                    min={0}
                    value={draft.minFreeDiskMiB ?? '0'}
                    onChange={(event) => update({ minFreeDiskMiB: event.target.value })}
                  />
                </label>

                <label className="form-label">
                  {t('autoStartForm.fieldCudaMode')}
                  <select
                    className="form-select"
                    value={draft.cudaVisibleDevicesMode ?? 'index'}
                    onChange={(event) =>
                      update({ cudaVisibleDevicesMode: event.target.value as 'index' | 'uuid' })
                    }
                  >
                    <option value="index">{t('autoStartForm.cudaModeIndex')}</option>
                    <option value="uuid">{t('autoStartForm.cudaModeUuid')}</option>
                  </select>
                </label>

                <label className="form-label">
                  {t('autoStartForm.fieldSharingGroup')}
                  <input
                    className="form-input is-mono"
                    placeholder={t('autoStartForm.placeholderSharingGroup')}
                    value={draft.sharingGroup ?? ''}
                    onChange={(event) => update({ sharingGroup: event.target.value })}
                  />
                </label>

                <label className="form-label">
                  {t('autoStartForm.fieldSharingLimits')}
                  <div className="form-row">
                    <input
                      className="form-input is-mono"
                      type="number"
                      min={1}
                      max={64}
                      aria-label={t('autoStartForm.sharingMaxDevicesAria')}
                      value={draft.maxDevices ?? '3'}
                      onChange={(event) => update({ maxDevices: event.target.value })}
                    />
                    <input
                      className="form-input is-mono"
                      type="number"
                      min={1}
                      max={16}
                      aria-label={t('autoStartForm.sharingMaxWorkersAria')}
                      value={draft.maxWorkersPerDevice ?? '2'}
                      onChange={(event) => update({ maxWorkersPerDevice: event.target.value })}
                    />
                  </div>
                </label>
              </div>
            </div>
          </details>
        </div>
      )}
    </section>
  );
}
