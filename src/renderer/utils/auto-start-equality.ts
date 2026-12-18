import type { AutoStartConfig, AutoStartLaunchSpec } from '../../shared/contracts';

/** Server-agent defaults (`server_agent.py` / transport) for optional auto-start fields. */
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BACKOFF_SECONDS = 10;

export type LaunchMode = NonNullable<AutoStartLaunchSpec['mode']>;

/** Launch mode exactly as `validateAutoStartConfig` infers it when `mode` is omitted. */
export function effectiveLaunchMode(launch: Pick<AutoStartLaunchSpec, 'mode' | 'command' | 'moduleName'>): LaunchMode {
  if (launch.mode) return launch.mode;
  if (Array.isArray(launch.command) && launch.command.length > 0) return 'command';
  return launch.moduleName ? 'python_module' : 'python_script';
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, sortKeys(record[key])]),
    );
  }
  return value;
}

function emptyToUndefined<T>(value: T[] | undefined): T[] | undefined {
  return value && value.length > 0 ? value : undefined;
}

/** Launch spec with every documented default filled in, so `{}` and explicit defaults compare equal. */
export function normalizedLaunch(launch: AutoStartLaunchSpec): AutoStartLaunchSpec {
  const env = launch.env && Object.keys(launch.env).length > 0 ? launch.env : undefined;
  return {
    ...launch,
    mode: effectiveLaunchMode(launch),
    command: emptyToUndefined(launch.command),
    modules: emptyToUndefined(launch.modules),
    env,
    condaEnv: launch.condaEnv || undefined,
    venvPath: launch.venvPath || undefined,
    moduleName: launch.moduleName || undefined,
  };
}

/**
 * Stable key of the *effective* wait/launch behaviour: the arm identity (`armId`) and the on/off
 * switch (`enabled`, compared separately by callers) are ignored, and optional fields are
 * normalized to the defaults the server agent applies. Two configs with the same key launch the
 * same way, so neither may rotate `armId` nor rewrite the stored payload.
 */
export function effectiveAutoStartKey(
  config: Omit<AutoStartConfig, 'armId' | 'enabled'> & { armId?: string; enabled?: boolean },
): string {
  const { armId: _armId, enabled: _enabled, ...rest } = config;
  return JSON.stringify(
    sortKeys({
      ...rest,
      gpuExcludeIds: emptyToUndefined(rest.gpuExcludeIds),
      requiredGpuCount: rest.requiredGpuCount ?? 1,
      cudaVisibleDevicesMode: rest.cudaVisibleDevicesMode ?? 'index',
      minFreeMemoryMiB: rest.minFreeMemoryMiB || undefined,
      minFreeDiskMiB: rest.minFreeDiskMiB || undefined,
      retryOnExit: rest.retryOnExit === true,
      maxRetries: rest.maxRetries ?? DEFAULT_MAX_RETRIES,
      retryBackoffSeconds: rest.retryBackoffSeconds ?? DEFAULT_RETRY_BACKOFF_SECONDS,
      launch: normalizedLaunch(rest.launch),
    }),
  );
}
