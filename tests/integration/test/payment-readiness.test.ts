import { describe, expect, it } from "vitest";
import { paymentReadiness, type ReadinessInput } from "../src/payment-readiness.js";

const WAD = 10n ** 18n;
const ready: ReadinessInput = {
  now: 1_000,
  amount: 10_000n,
  session: {
    generation: 2n,
    revoked: false,
    expiry: 2_000,
    perTxCap: 10_000n,
    sessionCap: 10_000n,
    spent: 0n,
  },
  serviceAllowed: true,
  serviceActive: true,
  ownerCap: 40_000n,
  ownerSpent: 30_000n,
  velocity: { halfLifeSec: 3_600, baseVelocityCap: 100_000n, currentAccumulatorUD60x18: 0n },
  vaultBalance: 20_000n,
};
const withSession = (p: Partial<ReadinessInput["session"]>): ReadinessInput => ({
  ...ready,
  session: { ...ready.session, ...p },
});

describe("payment readiness mirrors PolicyVault.pay checks 1-13", () => {
  it("reports ready for the pre-M1 Aevum state", () => {
    expect(paymentReadiness(ready)).toEqual({ canPayNow: true, blockers: [] });
  });

  // Regression: the post-M1 Aevum state (block 4,220,329) reported canPayNow=true while
  // the simulated pay() reverted with SessionCapExceeded.
  it("exhausted session cap is not ready (post-M1 state)", () => {
    const r = paymentReadiness({
      ...withSession({ spent: 10_000n }),
      ownerSpent: 40_000n,
      vaultBalance: 10_000n,
      velocity: { ...ready.velocity, currentAccumulatorUD60x18: 9_957_730_593_313_198_175_891n },
    });
    expect(r.canPayNow).toBe(false);
    expect(r.blockers[0]).toBe("SessionCapExceeded");
    expect(r.blockers).toContain("OwnerCapExceeded");
  });

  it("exhausted Owner cap alone is not ready", () => {
    const r = paymentReadiness({ ...ready, ownerSpent: 40_000n });
    expect(r).toEqual({ canPayNow: false, blockers: ["OwnerCapExceeded"] });
  });

  it("Owner headroom below one price is not ready", () => {
    expect(paymentReadiness({ ...ready, ownerSpent: 30_001n }).blockers).toEqual(["OwnerCapExceeded"]);
  });

  it("exact remaining headroom is ready (caps are inclusive)", () => {
    expect(
      paymentReadiness({ ...withSession({ spent: 0n }), ownerCap: 10_000n, ownerSpent: 0n }).canPayNow,
    ).toBe(true);
  });

  it("per-tx cap below the price is not ready", () => {
    expect(paymentReadiness(withSession({ perTxCap: 9_999n })).blockers).toEqual(["PerTxCapExceeded"]);
  });

  it("session state blockers in contract order", () => {
    expect(paymentReadiness(withSession({ generation: 0n })).blockers[0]).toBe("InvalidSession");
    expect(paymentReadiness(withSession({ revoked: true })).blockers[0]).toBe("SessionRevoked");
    expect(paymentReadiness(withSession({ expiry: 1_000 })).blockers[0]).toBe("SessionExpired");
  });

  it("service not allowlisted or inactive is not ready", () => {
    expect(paymentReadiness({ ...ready, serviceAllowed: false }).blockers).toEqual(["ServiceNotAllowed"]);
    expect(paymentReadiness({ ...ready, serviceActive: false }).blockers).toEqual(["ServiceUnavailable"]);
  });

  it("velocity: unconfigured, single amount over cap, and accumulated over cap", () => {
    const v = (p: Partial<ReadinessInput["velocity"]>) =>
      paymentReadiness({ ...ready, velocity: { ...ready.velocity, ...p } }).blockers;
    expect(v({ halfLifeSec: 0 })).toEqual(["VelocityNotConfigured"]);
    expect(v({ baseVelocityCap: 9_999n })).toEqual(["VelocityCapExceeded"]);
    expect(v({ currentAccumulatorUD60x18: 90_001n * WAD })).toEqual(["VelocityCapExceeded"]);
    expect(v({ currentAccumulatorUD60x18: 90_000n * WAD })).toEqual([]);
  });

  it("vault balance below the price is not ready", () => {
    expect(paymentReadiness({ ...ready, vaultBalance: 9_999n }).blockers).toEqual([
      "InsufficientVaultBalance",
    ]);
  });
});
