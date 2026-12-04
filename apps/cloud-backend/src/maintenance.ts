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
