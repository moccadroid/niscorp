import { SignalError, ErrorCode } from '../errors';

export const loadSdk = async (pkg: string): Promise<unknown> => {
  try {
    const mod = await import(/* @vite-ignore */ pkg);
    return mod.default ?? mod;
  } catch {
    throw new SignalError(
      `Missing dependency: ${pkg}. Install it with: pnpm add ${pkg}`,
      ErrorCode.MISSING_SDK,
      { package: pkg },
    );
  }
};

export type SdkConfig = {
  apiKey: string;
  baseUrl: string;
  client?: unknown;
};

const bindAt = <T>(obj: unknown, path: readonly string[]): T | undefined => {
  let parent: unknown;
  let current = obj;
  for (const key of path) {
    if (!current || typeof current !== 'object') return undefined;
    parent = current;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === 'function' ? ((current as (...args: unknown[]) => unknown).bind(parent) as T) : undefined;
};

const createSdkInstance = async (pkg: string, config: SdkConfig): Promise<unknown> => {
  const Sdk = await loadSdk(pkg);
  const Constructor = (typeof Sdk === 'function' ? Sdk : (Sdk as Record<string, unknown>)['default']) as
    new (params: { apiKey?: string; baseURL?: string; dangerouslyAllowBrowser?: boolean }) => unknown;

  return new Constructor({
    apiKey: config.apiKey,
    baseURL: config.baseUrl,
    dangerouslyAllowBrowser: typeof globalThis.window !== 'undefined',
  });
};

export const loadSdkFn = async <T>(
  pkg: string,
  config: SdkConfig,
  path: readonly string[],
  missing: { message: string; code: ErrorCode },
  strictClient: boolean,
): Promise<T> => {
  if (config.client) {
    const fn = bindAt<T>(config.client, path);
    if (fn) return fn;
    if (strictClient) {
      throw new SignalError(`Invalid client: expected client.${path.join('.')} to be a function`, ErrorCode.PROVIDER_ERROR);
    }
  }
  const fn = bindAt<T>(await createSdkInstance(pkg, config), path);
  if (!fn) throw new SignalError(missing.message, missing.code);
  return fn;
};
