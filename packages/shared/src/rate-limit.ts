/**
 * In-process abuse controls for the public HTTP services (provider quote endpoint, tenant onboarding).
 *
 * Assumption: ONE process per service. Every counter lives in this process's memory, so N instances behind
 * a load balancer allow up to N times each limit, and a restart resets the windows. Running more than one
 * instance needs a shared store (for example Redis) behind the same interface.
 *
 * Keys must be server-observed values (the socket address, or an address resolved from forwarding
 * headers ONLY for explicitly configured trusted proxies) or verified identities (an Auth0 principal).
 * Never key on a client-chosen value alone.
 */

export interface RateLimitDecision {
  ok: boolean;
  /** Seconds until the current window ends (for Retry-After). */
  retryAfterSec: number;
}

export interface FixedWindowOptions {
  /** Requests allowed per key per window. */
  limit: number;
  windowMs: number;
  /** Upper bound on tracked keys; the oldest entries are dropped beyond it (state stays bounded). */
  maxKeys?: number;
  now?: () => number;
}

/** Fixed-window counter per key, with bounded memory. */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(private readonly o: FixedWindowOptions) {
    if (!Number.isInteger(o.limit) || o.limit < 1) throw new Error("rate limit must be a positive integer");
    if (!(o.windowMs > 0)) throw new Error("rate-limit window must be positive");
    this.maxKeys = o.maxKeys ?? 10_000;
    this.now = o.now ?? Date.now;
  }

  /** Counts one request for `key` and reports whether it is allowed. */
  hit(key: string): RateLimitDecision {
    const t = this.now();
    let w = this.windows.get(key);
    if (!w || t - w.start >= this.o.windowMs) {
      if (w) this.windows.delete(key);
      w = { start: t, count: 0 };
      this.evict(t);
      this.windows.set(key, w); // re-insert: Map order is oldest-first
    }
    w.count++;
    const retryAfterSec = Math.max(1, Math.ceil((w.start + this.o.windowMs - t) / 1000));
    return { ok: w.count <= this.o.limit, retryAfterSec };
  }

  get size(): number {
    return this.windows.size;
  }

  private evict(t: number): void {
    if (this.windows.size < this.maxKeys) return;
    for (const [k, w] of this.windows) {
      if (t - w.start >= this.o.windowMs) this.windows.delete(k);
      else break; // insertion order: later entries are newer
    }
    while (this.windows.size >= this.maxKeys) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}

export class GateTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`operation exceeded ${timeoutMs} ms`);
  }
}

/**
 * Bounded concurrency for expensive work (SQLite + RPC). `tryAcquire` never queues: when every slot is busy
 * it returns undefined at once and the caller answers "busy". The returned release function is idempotent.
 */
export class ConcurrencyGate {
  private active = 0;
  constructor(readonly max: number) {
    if (!Number.isInteger(max) || max < 1) throw new Error("concurrency must be a positive integer");
  }
  get inFlight(): number {
    return this.active;
  }
  tryAcquire(): (() => void) | undefined {
    if (this.active >= this.max) return undefined;
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
    };
  }
}

/**
 * A concurrency permit for one request that also covers every operation the request starts. It is released
 * only when BOTH the request has finished (response sent or aborted) AND every tracked operation has
 * settled. A caller that answers early on a timeout therefore cannot free capacity while the abandoned RPC
 * is still running: timed-out work stays inside the concurrency bound until it really ends.
 */
export interface Lease {
  /** Counts `p` against this lease until it settles (fulfilled or rejected); returns `p` unchanged. */
  track<T>(p: Promise<T>): Promise<T>;
  /** The request is done. The permit is released now, or when the last tracked operation settles. */
  finish(): void;
  readonly pending: number;
}

export function leaseFrom(release: () => void): Lease {
  let pending = 0;
  let finished = false;
  let released = false;
  const maybeRelease = () => {
    if (finished && pending === 0 && !released) {
      released = true;
      release();
    }
  };
  return {
    track<T>(p: Promise<T>): Promise<T> {
      pending++;
      p.then(
        () => {
          pending--;
          maybeRelease();
        },
        () => {
          pending--;
          maybeRelease();
        },
      );
      return p;
    },
    finish() {
      finished = true;
      maybeRelease();
    },
    get pending() {
      return pending;
    },
  };
}

/** Rejects with GateTimeoutError when `p` has not settled within `ms` (the operation itself is not aborted). */
export async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  p.catch(() => {}); // an abandoned operation must not surface as an unhandled rejection
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new GateTimeoutError(ms)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Validates a trusted-proxy list for Fastify's `trustProxy`. Empty or missing means "trust no proxy":
 * the client address is the socket peer and X-Forwarded-For is ignored. Wildcards are refused.
 */
export function parseTrustedProxies(raw: string | undefined): string[] | false {
  if (raw === undefined || raw.trim() === "") return false;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const p of list) {
    if (p === "*" || p === "true" || p === "0.0.0.0/0" || p === "::/0")
      throw new Error(`refusing to trust every proxy (${p}); list the reverse proxy addresses explicitly`);
    if (!/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(p)) throw new Error(`invalid trusted proxy address: ${p}`);
  }
  return list;
}
