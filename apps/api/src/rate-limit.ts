export interface TenantRateLimiterOptions {
  readonly capacity: number;
  readonly refillPerSec: number;
  readonly maxTenants?: number;
  readonly nowMs?: () => number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSec: number;
}

export class TenantRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastRefillMs: number }>();
  private readonly maxTenants: number;
  private readonly nowMs: () => number;

  constructor(private readonly options: TenantRateLimiterOptions) {
    if (!Number.isFinite(options.capacity) || options.capacity < 1 || !Number.isFinite(options.refillPerSec) || options.refillPerSec <= 0) throw new Error('Invalid rate limiter capacity or refill rate');
    this.maxTenants = options.maxTenants ?? 10_000;
    if (!Number.isSafeInteger(this.maxTenants) || this.maxTenants <= 0) throw new Error('Invalid maxTenants');
    this.nowMs = options.nowMs ?? (() => performance.now());
  }

  get size(): number { return this.buckets.size; }

  consume(orgId: string, cost = 1): RateLimitDecision {
    if (!Number.isFinite(cost) || cost <= 0) throw new Error('Invalid rate limit cost');
    const now = this.nowMs();
    if (!Number.isFinite(now)) throw new Error('Invalid rate limiter clock');
    let bucket = this.buckets.get(orgId);
    if (bucket) {
      this.buckets.delete(orgId);
      const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
      bucket.tokens = Math.min(this.options.capacity, bucket.tokens + elapsedSec * this.options.refillPerSec);
      bucket.lastRefillMs = Math.max(bucket.lastRefillMs, now);
    } else {
      if (this.buckets.size >= this.maxTenants) this.buckets.delete(this.buckets.keys().next().value!);
      bucket = { tokens: this.options.capacity, lastRefillMs: now };
    }
    this.buckets.set(orgId, bucket);
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterSec: 0 };
    }
    return { allowed: false, remaining: Math.floor(bucket.tokens), retryAfterSec: Math.max(1, Math.ceil((cost - bucket.tokens) / this.options.refillPerSec)) };
  }
}
