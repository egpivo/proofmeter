/**
 * Periodic work of the cloud backend, run from the Durable Object alarm (timers do not outlive a request):
 *  - the Provider's quote-retention sweep (same policy as the Node interval: proofmeterSweepQuotes()),
 *  - the Tenant API's T5 re-verification + per-vault indexing pass.
 * They are independent: a failing sync pass never stops the retention sweep, and vice versa.
 */
export interface MaintenanceResult {
  swept?: number;
  sweepError?: string;
  syncError?: string;
}

const msg = (e: unknown) => (e instanceof Error ? (e.message.split("\n")[0] ?? "error") : String(e));

export async function runMaintenance(o: {
  sweep: () => number;
  sync: () => Promise<void>;
}): Promise<MaintenanceResult> {
  const r: MaintenanceResult = {};
  try {
    r.swept = o.sweep();
  } catch (e) {
    r.sweepError = msg(e);
  }
  try {
    await o.sync();
  } catch (e) {
    r.syncError = msg(e);
  }
  return r;
}

/**
 * Alarm period: never longer than the Provider's sweep interval, so the retention invariant the Provider checks
 * at build time (quotes issuable between two sweeps < sweepBatch) still holds.
 */
export function alarmPeriodMs(syncIntervalSec: number, sweepIntervalMs: number): number {
  const sync = Number.isFinite(syncIntervalSec) && syncIntervalSec > 0 ? syncIntervalSec * 1000 : 30_000;
  return Math.min(sync, sweepIntervalMs);
}

// ------------------------------------------------------------------ bounded per-alarm indexing (Workers Free)
/**
 * One alarm is one invocation with a hard outbound request limit (Workers Free: 50). Unbounded, an index pass
 * costs one block header per new block per vault (up to the 256-block reorg window), so a missed alarm, a
 * restart, a slow pass or a second vault exceeds the limit; the failed pass commits nothing and the gap only
 * grows. Bounded: each vault gets a planned request allowance per alarm (EventIndexer.sync({ maxRequests })),
 * the checkpoint is committed per chunk, and an unfinished pass asks for an early next alarm. Nothing is
 * skipped and the indexer's canonical-chain / reorg checks are unchanged.
 */
/** Outbound requests one alarm may use (hard guard: withSubrequestBudget(.., ALARM_SUBREQUEST_BUDGET)). */
export const ALARM_SUBREQUEST_BUDGET = 40;
/** Planned requests for one vault's index pass in one alarm (2 fixed + 6 per chunk + 16 window headers). */
export const VAULT_SYNC_REQUESTS = 24;
/** Kept free for the requests the logs themselves cause (receipt look-up, log block header). */
export const LOG_REQUEST_MARGIN = 6;
/** Smallest allowance an index pass accepts (EventIndexer SYNC_MIN_REQUESTS: one chunk of one block). */
export const MIN_SYNC_REQUESTS = 8;
/** Next alarm when a pass stopped before its target. */
export const CATCH_UP_DELAY_MS = 2_000;

export interface BoundedSyncState {
  /** Index of the vault served first by the next pass (round-robin, so no vault is starved). */
  cursor: number;
  /** Per vault: how many times its allowance was halved after a pass ran out of requests. */
  shrink: Map<string, number>;
}
export const newBoundedSyncState = (): BoundedSyncState => ({ cursor: 0, shrink: new Map() });

export interface BoundedSyncResult {
  results: Record<string, string>;
  /** True when at least one vault has not reached its target: schedule the next alarm early. */
  behind: boolean;
}

export async function syncVaultsBounded<V extends { vaultAddress: string }>(o: {
  vaults: V[];
  /** One bounded index pass of one vault. */
  sync: (
    v: V,
    limit: { maxRequests: number },
  ) => Promise<{ from: bigint; to: bigint; behind?: boolean } | undefined>;
  /** Outbound requests left in this invocation. */
  remaining: () => number;
  state: BoundedSyncState;
}): Promise<BoundedSyncResult> {
  const out: BoundedSyncResult = { results: {}, behind: false };
  const n = o.vaults.length;
  if (n === 0) return out;
  const start = o.state.cursor % n;
  for (let i = 0; i < n; i++) {
    const v = o.vaults[(start + i) % n] as V;
    const shrink = o.state.shrink.get(v.vaultAddress) ?? 0;
    const want = Math.max(MIN_SYNC_REQUESTS, VAULT_SYNC_REQUESTS >> shrink);
    const limit = Math.min(want, o.remaining() - LOG_REQUEST_MARGIN);
    if (limit < MIN_SYNC_REQUESTS) {
      out.behind = true; // this vault is served first by the next alarm
      break;
    }
    o.state.cursor = (start + i + 1) % n;
    try {
      const r = await o.sync(v, { maxRequests: limit });
      o.state.shrink.delete(v.vaultAddress);
      out.results[v.vaultAddress] = r
        ? `indexed ${r.from}-${r.to}${r.behind ? " (catching up)" : ""}`
        : "up to date";
      if (r?.behind) out.behind = true;
    } catch (e) {
      out.results[v.vaultAddress] = `error: ${msg(e)}`;
      if (o.remaining() <= 0) {
        // the pass itself ran out of requests (many logs in few blocks): chunks already committed stay, the
        // unfinished chunk is retried with a smaller allowance, which leaves more room for its logs
        o.state.shrink.set(v.vaultAddress, shrink + 1);
        out.behind = true;
        break;
      }
    }
  }
  return out;
}

/** Delay until the next alarm: the normal period, or early while an index pass is catching up. */
export function nextAlarmDelayMs(everyMs: number, behind: boolean): number {
  return behind ? Math.min(everyMs, CATCH_UP_DELAY_MS) : everyMs;
}
