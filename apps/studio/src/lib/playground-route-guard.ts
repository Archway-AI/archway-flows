export const MAX_PLAYGROUND_IN_FLIGHT = 4;
export const PLAYGROUND_RATE_LIMIT_MAX_REQUESTS = 30;
export const PLAYGROUND_RATE_LIMIT_WINDOW_MS = 60_000;
export const PLAYGROUND_BODY_READ_TIMEOUT_MS = 2_000;
export const PLAYGROUND_EVALUATION_TIMEOUT_MS = 5_000;

const MAX_RATE_BUCKETS = 2048;
const SHARED_CONSERVATIVE_BUCKET = 'public:shared';

interface RateBucket {
  count: number;
  resetAtMs: number;
}

export interface PlaygroundRouteLimitsConfig {
  readonly maxInFlight: number;
  readonly maxRequestsPerWindow: number;
  readonly windowMs: number;
  readonly bodyReadTimeoutMs: number;
  readonly timeoutMs: number;
}

const defaultConfig: PlaygroundRouteLimitsConfig = {
  maxInFlight: MAX_PLAYGROUND_IN_FLIGHT,
  maxRequestsPerWindow: PLAYGROUND_RATE_LIMIT_MAX_REQUESTS,
  windowMs: PLAYGROUND_RATE_LIMIT_WINDOW_MS,
  bodyReadTimeoutMs: PLAYGROUND_BODY_READ_TIMEOUT_MS,
  timeoutMs: PLAYGROUND_EVALUATION_TIMEOUT_MS,
};

let activeConfig: PlaygroundRouteLimitsConfig = { ...defaultConfig };
let inFlightCount = 0;
const rateBuckets = new Map<string, RateBucket>();
const testResetHooks = new Set<() => void>();

export function registerPlaygroundTestResetHook(hook: () => void): void {
  testResetHooks.add(hook);
}

export function configurePlaygroundRouteLimitsForTest(
  overrides?: Partial<PlaygroundRouteLimitsConfig>,
): void {
  activeConfig = { ...defaultConfig, ...overrides };
  inFlightCount = 0;
  rateBuckets.clear();
}

export function resetPlaygroundRouteLimitsForTest(): void {
  activeConfig = { ...defaultConfig };
  inFlightCount = 0;
  rateBuckets.clear();
  for (const hook of testResetHooks) {
    hook();
  }
}

export function getPlaygroundBodyReadTimeoutMs(): number {
  return activeConfig.bodyReadTimeoutMs;
}

export function getPlaygroundEvaluationTimeoutMs(): number {
  return activeConfig.timeoutMs;
}

export function getPlaygroundInFlightCountForTest(): number {
  return inFlightCount;
}

export function resolvePlaygroundRateBucket(
  headers: Pick<Headers, 'get'>,
  trustProxyHeaders = process.env.ARCHWAY_STUDIO_TRUST_PROXY_HEADERS === '1',
): string {
  if (!trustProxyHeaders) {
    return SHARED_CONSERVATIVE_BUCKET;
  }
  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    const firstHop = forwarded.split(',')[0]?.trim();
    if (firstHop && /^[0-9a-fA-F:.\-]{2,64}$/.test(firstHop)) {
      return `ip:${firstHop}`;
    }
  }
  const realIp = headers.get('x-real-ip')?.trim();
  if (realIp && /^[0-9a-fA-F:.\-]{2,64}$/.test(realIp)) {
    return `ip:${realIp}`;
  }
  return SHARED_CONSERVATIVE_BUCKET;
}

export function checkPlaygroundRateLimit(
  bucketKey: string,
  nowMs = Date.now(),
): { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSec: number } {
  const existing = rateBuckets.get(bucketKey);
  if (existing && nowMs < existing.resetAtMs) {
    if (existing.count >= activeConfig.maxRequestsPerWindow) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    existing.count += 1;
    return { allowed: true };
  }

  if (rateBuckets.size >= MAX_RATE_BUCKETS) {
    for (const [key, entry] of rateBuckets) {
      if (nowMs >= entry.resetAtMs) rateBuckets.delete(key);
    }
    while (rateBuckets.size >= MAX_RATE_BUCKETS) {
      const oldestKey = rateBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      rateBuckets.delete(oldestKey);
    }
  }

  rateBuckets.set(bucketKey, {
    count: 1,
    resetAtMs: nowMs + activeConfig.windowMs,
  });
  return { allowed: true };
}

export function tryAcquirePlaygroundSlot(): (() => void) | null {
  if (inFlightCount >= activeConfig.maxInFlight) {
    return null;
  }
  inFlightCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlightCount = Math.max(0, inFlightCount - 1);
  };
}

export class PlaygroundBodyReadTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Playground request body read exceeded the ${Math.max(1, Math.ceil(timeoutMs / 1000))}s limit.`);
    this.name = 'PlaygroundBodyReadTimeoutError';
  }
}

export class PlaygroundEvaluationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Playground evaluation exceeded the ${Math.max(1, Math.ceil(timeoutMs / 1000))}s execution budget.`);
    this.name = 'PlaygroundEvaluationTimeoutError';
  }
}
