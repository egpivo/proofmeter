// Per-alarm bounded index pass (Workers Free: 50 outbound requests per invocation). Pure unit tests.
import { describe, expect, it } from "vitest";
import {
  ALARM_SUBREQUEST_BUDGET,
  alarmPeriodMs,
  CATCH_UP_DELAY_MS,
  LOG_REQUEST_MARGIN,
  MIN_SYNC_REQUESTS,
  newBoundedSyncState,
  nextAlarmDelayMs,
  syncVaultsBounded,
  VAULT_SYNC_REQUESTS,
} from "../src/maintenance.js";

const V = (a: string) => ({ vaultAddress: a });
/** A budget like subrequest-budget.ts: `used` grows with every simulated request. */
function budget(limit = ALARM_SUBREQUEST_BUDGET, used = 0) {
  const b = { used, remaining: () => limit - b.used };
  return b;
}

describe("syncVaultsBounded", () => {
  it("one vault: planned allowance fits the alarm budget after the deployment re-verification", async () => {
    const b = budget(ALARM_SUBREQUEST_BUDGET, 6); // reconcile() of one vault: 6 requests (measured)
    const limits: number[] = [];
    const r = await syncVaultsBounded({
      vaults: [V("a")],
      remaining: b.remaining,
      state: newBoundedSyncState(),
      sync: async (_v, l) => {
        limits.push(l.maxRequests);
        b.used += l.maxRequests;
        return { from: 1n, to: 17n, behind: true };
      },
    });
    expect(limits).toEqual([VAULT_SYNC_REQUESTS]);
    expect(b.used + LOG_REQUEST_MARGIN).toBeLessThanOrEqual(ALARM_SUBREQUEST_BUDGET);
    expect(r.behind).toBe(true);
    expect(r.results.a).toBe("indexed 1-17 (catching up)");
    expect(ALARM_SUBREQUEST_BUDGET).toBeLessThanOrEqual(40);
  });

  it("several vaults: never plans past the budget, serves the unserved vault first next time", async () => {
    const state = newBoundedSyncState();
    const vaults = [V("a"), V("b"), V("c")];
    const served: string[][] = [];
    for (let alarm = 0; alarm < 3; alarm++) {
      const b = budget();
      const now: string[] = [];
      const r = await syncVaultsBounded({
        vaults,
        remaining: b.remaining,
        state,
        sync: async (v, l) => {
          expect(l.maxRequests).toBeGreaterThanOrEqual(MIN_SYNC_REQUESTS);
          expect(l.maxRequests).toBeLessThanOrEqual(b.remaining() - LOG_REQUEST_MARGIN);
          now.push(v.vaultAddress);
          b.used += l.maxRequests;
          return undefined;
        },
      });
      expect(b.used).toBeLessThanOrEqual(ALARM_SUBREQUEST_BUDGET);
      expect(r.behind).toBe(true); // not every vault was served
      served.push(now);
    }
    expect(served[0]).toEqual(["a", "b"]);
    expect(served[1]).toEqual(["c", "a"]);
    expect(served[2]).toEqual(["b", "c"]);
  });

  it("up to date everywhere: not behind", async () => {
    const b = budget();
    const r = await syncVaultsBounded({
      vaults: [V("a")],
      remaining: b.remaining,
      state: newBoundedSyncState(),
      sync: async () => undefined,
    });
    expect(r).toEqual({ results: { a: "up to date" }, behind: false });
  });

  it("a pass that runs out of requests halves the vault's next allowance, down to the minimum, then resets", async () => {
    const state = newBoundedSyncState();
    const limits: number[] = [];
    for (let alarm = 0; alarm < 4; alarm++) {
      const b = budget();
      const r = await syncVaultsBounded({
        vaults: [V("a")],
        remaining: b.remaining,
        state,
        sync: async (_v, l) => {
          limits.push(l.maxRequests);
          b.used = ALARM_SUBREQUEST_BUDGET; // many logs: the guard rejected a fetch
          throw new Error("outbound request budget of 40 for this invocation is spent");
        },
      });
      expect(r.behind).toBe(true);
      expect(r.results.a).toMatch(/^error: /);
    }
    expect(limits).toEqual([24, 12, 8, 8]);
    const b = budget();
    await syncVaultsBounded({ vaults: [V("a")], remaining: b.remaining, state, sync: async () => undefined });
    expect(state.shrink.size).toBe(0);
  });

  it("an ordinary failure of one vault never stops the others and does not shrink anything", async () => {
    const state = newBoundedSyncState();
    const b = budget(1000);
    const r = await syncVaultsBounded({
      vaults: [V("a"), V("b")],
      remaining: b.remaining,
      state,
      sync: async (v) => {
        if (v.vaultAddress === "a") throw new Error("rpc unavailable\nstack");
        return { from: 5n, to: 9n, behind: false };
      },
    });
    expect(r).toEqual({ results: { a: "error: rpc unavailable", b: "indexed 5-9" }, behind: false });
    expect(state.shrink.size).toBe(0);
  });

  it("no room left: nothing is started and the alarm is asked to come back early", async () => {
    const b = budget(
      ALARM_SUBREQUEST_BUDGET,
      ALARM_SUBREQUEST_BUDGET - MIN_SYNC_REQUESTS - LOG_REQUEST_MARGIN + 1,
    );
    let calls = 0;
    const r = await syncVaultsBounded({
      vaults: [V("a")],
      remaining: b.remaining,
      state: newBoundedSyncState(),
      sync: async () => {
        calls++;
        return undefined;
      },
    });
    expect(calls).toBe(0);
    expect(r.behind).toBe(true);
  });
});

describe("nextAlarmDelayMs", () => {
  it("normal period when caught up, early when behind, never later than the period", () => {
    const every = alarmPeriodMs(30, 60_000);
    expect(nextAlarmDelayMs(every, false)).toBe(30_000);
    expect(nextAlarmDelayMs(every, true)).toBe(CATCH_UP_DELAY_MS);
    expect(nextAlarmDelayMs(1_000, true)).toBe(1_000);
  });
});
