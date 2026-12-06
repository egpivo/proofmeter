/**
 * Per-invocation outbound request budget for the Durable Object (Cloudflare Workers Free: at most 50
 * subrequests per invocation). Every outbound fetch made while handling one request (RPC, JWKS, explorer) is
 * counted in an AsyncLocalStorage scope; past the budget, fetch rejects before anything is sent, so the
 * platform limit is never reached and the agent sees an ordinary transport failure (pre-sign: refused;
 * post-broadcast: pending with the original requestId/txHash for recover_payment). The maintenance alarm
 * runs in its own scope (ALARM_SUBREQUEST_BUDGET in maintenance.ts); calls outside any scope are not counted.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** Cloudflare Workers Free: subrequests per invocation. */
export const PLATFORM_SUBREQUEST_LIMIT = 50;
/** What one invocation may use; the margin covers anything the platform counts that we do not see. */
export const SUBREQUEST_BUDGET = 45;

export class SubrequestBudgetExceeded extends Error {
  constructor(limit: number) {
    super(`outbound request budget of ${limit} for this invocation is spent`);
    this.name = "SubrequestBudgetExceeded";
  }
}

const scope = new AsyncLocalStorage<{ used: number; limit: number }>();
let installed = false;

/** Wraps globalThis.fetch once; only calls inside withSubrequestBudget() are counted and capped. */
export function installSubrequestBudget(): void {
  if (installed) return;
  installed = true;
  const original = globalThis.fetch.bind(globalThis);
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const s = scope.getStore();
    if (s) {
      if (s.used >= s.limit) return Promise.reject(new SubrequestBudgetExceeded(s.limit));
      s.used++;
    }
    return original(input, init);
  }) as typeof fetch;
}

export function withSubrequestBudget<T>(fn: () => T, limit = SUBREQUEST_BUDGET): T {
  return scope.run({ used: 0, limit }, fn);
}

/** Remaining budget of the current invocation (Infinity outside a budget scope). */
export function subrequestsRemaining(): number {
  const s = scope.getStore();
  return s ? s.limit - s.used : Number.POSITIVE_INFINITY;
}
export function subrequestsUsed(): number {
  return scope.getStore()?.used ?? 0;
}
