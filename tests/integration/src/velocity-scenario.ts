import { PaymentRefused, type ProofMeterAgent } from "@proofmeter/mcp-server";
import type { Address } from "viem";

/** Local Anvil scenario parameters (raw 6-decimal units). */
export const VELOCITY_SCENARIO_FIXTURE = {
  price: 10_000n,
  ownerCap: 120_000n,
  velocityCap: 30_000n,
  halfLife: 120n,
  deposit: 100_000n,
  perTxCap: 10_000n,
  sessionCap: 60_000n,
  mint: 200_000n,
} as const;

export interface ScenarioCtx {
  claude: ProofMeterAgent;
  codex: ProofMeterAgent;
  /** Advance time: anvil evm_increaseTime in tests / fast mode, real sleep in the live-clock demo. */
  wait(seconds: number): Promise<void>;
  owner: {
    revoke(session: Address): Promise<unknown>;
    /** revokeSession + createSession: starts a new generation for the same key. */
    renew(session: Address): Promise<unknown>;
  };
  log(msg: string): void;
  checkpoint?(name: "spike" | "recovered" | "final"): Promise<void>;
}

const pay = (a: ProofMeterAgent) => a.payAndCall("/v1/market-data/ETH");

/**
 * Timeline (T = start, demo summary config: 5-min window, 15-min baseline):
 *  T+0      Claude pays; Codex baseline #1        (acc ~20,000)
 *  T+120    Codex baseline #2
 *  T+240    Codex baseline #3                      baseline = 30,000 over [now-1200, now-300)
 *  T+540..600  Codex burst x3 (30 s apart)         current window = 30,000 -> 3x
 *  T+600    Claude attempt -> VelocityCapExceeded (shared Owner-wide accumulator ~27,900 + 10,000 > 30,000)
 *  +retry   wait estimatedRetryAfterSec (from the MCP meter), Claude retries successfully
 *  then     Owner revokes Claude; Owner renews Codex (generation 2); Codex pays again after its own
 *           meter estimate -> "Codex session … made 1 payment after a different session, Claude session …, was revoked"
 * Real-clock duration to the spike: ~10 minutes.
 */
export async function runVelocityScenario(c: ScenarioCtx) {
  c.log("T+0: Claude pays; Codex baseline #1");
  await pay(c.claude);
  await pay(c.codex);
  for (const n of [2, 3]) {
    await c.wait(120);
    c.log(`Codex baseline #${n}`);
    await pay(c.codex);
  }
  await c.wait(300);
  for (const n of [1, 2, 3]) {
    if (n > 1) await c.wait(30);
    c.log(`Codex burst #${n}`);
    await pay(c.codex);
  }
  c.log("Claude attempts a payment against the shared velocity cap");
  const blocked = await pay(c.claude).then(
    () => {
      throw new Error("expected VelocityCapExceeded");
    },
    (e: unknown) => e,
  );
  if (!(blocked instanceof PaymentRefused) || blocked.reason !== "VelocityCapExceeded" || !blocked.meter)
    throw blocked;
  const retryAfter = blocked.meter.estimatedRetryAfterSec;
  if (retryAfter === null) throw new Error("no retry estimate");
  c.log(`Claude blocked: VelocityCapExceeded; estimatedRetryAfterSec=${retryAfter}`);
  await c.checkpoint?.("spike");

  await c.wait(retryAfter);
  c.log("Claude retries after the estimated decay");
  const retry = await pay(c.claude);
  await c.checkpoint?.("recovered");

  c.log("Owner revokes Claude; Owner renews Codex (generation 2)");
  await c.owner.revoke(c.claude.address);
  await c.owner.renew(c.codex.address);
  const est = (await c.codex.getBudget(VELOCITY_SCENARIO_FIXTURE.price)).meter.estimatedRetryAfterSec ?? 0;
  if (est > 0) await c.wait(est);
  c.log("Codex continues paying after Claude's revocation");
  await pay(c.codex);
  await c.checkpoint?.("final");
  return { blocked, retryAfter, retry };
}
