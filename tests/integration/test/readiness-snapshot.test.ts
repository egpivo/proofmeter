import { newRequestId, policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { Abi } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { paymentReadiness } from "../src/payment-readiness.js";
import { readinessSnapshot } from "../src/readiness-snapshot.js";
import { VELOCITY_SCENARIO_FIXTURE } from "../src/velocity-scenario.js";

let anvil: Anvil;
let fx: Fixture;

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, VELOCITY_SCENARIO_FIXTURE); // velocity 30,000 raw per 120 s half-life
});
afterAll(async () => anvil?.stop());

const pay = () =>
  fx.write(fx.accounts.claude, fx.cfg.vault, policyVaultAbi as Abi, "pay", [
    fx.serviceId,
    newRequestId(),
    fx.price,
    1,
    ZERO_ATTESTATION,
    "0x",
  ]);

describe("readiness snapshot is pinned to one block (temporal consistency)", () => {
  it("agrees with pay() at a saturated block and after decay, and a mixed-block read would not", async () => {
    // Three 10,000 payments in consecutive blocks fill the 30,000 accumulator to just under the cap.
    for (let i = 0; i < 3; i++) await pay();
    const saturated = await readinessSnapshot(
      fx.publicClient,
      fx.cfg,
      fx.accounts.claude.address,
      fx.serviceId,
    );
    expect(saturated.readiness.canPayNow).toBe(false);
    expect(saturated.readiness.blockers).toEqual(["VelocityCapExceeded"]);
    expect(saturated.simulation).toEqual({ result: "reverts", error: "VelocityCapExceeded" });
    expect(saturated.consistent).toBe(true);

    // Two half-lives later the accumulator has decayed to ~1/4: payable again at the latest block.
    await fx.increaseTime(240);
    const decayed = await readinessSnapshot(
      fx.publicClient,
      fx.cfg,
      fx.accounts.claude.address,
      fx.serviceId,
    );
    expect(decayed.blockNumber).toBeGreaterThan(saturated.blockNumber);
    expect(decayed.readiness).toEqual({ canPayNow: true, blockers: [] });
    expect(decayed.simulation).toEqual({ result: "would succeed" });
    expect(decayed.consistent).toBe(true);

    // Re-reading the earlier block after the chain moved on still gives the earlier, self-consistent answer.
    const pinned = await readinessSnapshot(
      fx.publicClient,
      fx.cfg,
      fx.accounts.claude.address,
      fx.serviceId,
      saturated.blockNumber,
    );
    expect(pinned.readiness).toEqual(saturated.readiness);
    expect(pinned.simulation).toEqual(saturated.simulation);
    expect(pinned.input.velocity.currentAccumulatorUD60x18).toBe(
      saturated.input.velocity.currentAccumulatorUD60x18,
    );

    // The hazard the pinning removes: inputs from one block judged against a simulation from another disagree.
    expect(paymentReadiness(saturated.input).canPayNow).toBe(false);
    expect(decayed.simulation.result).toBe("would succeed");
  });

  it("reads the service's registry price and version for both readiness and simulation", async () => {
    const s = await readinessSnapshot(fx.publicClient, fx.cfg, fx.accounts.codex.address, fx.serviceId);
    expect(s.service).toMatchObject({ id: fx.serviceId, price: fx.price, version: 1, active: true });
    expect(s.input.amount).toBe(fx.price);
  });

  it("an RPC failure is reported as an error and is never consistent", async () => {
    const broken = new Proxy(fx.publicClient, {
      get(t, k, r) {
        if (k === "simulateContract") return async () => Promise.reject(new Error("socket hang up"));
        return Reflect.get(t, k, r);
      },
    });
    const s = await readinessSnapshot(broken, fx.cfg, fx.accounts.codex.address, fx.serviceId);
    expect(s.simulation.result).toBe("error");
    expect(s.simulation).toHaveProperty("error", expect.stringContaining("socket hang up"));
    expect(s.consistent).toBe(false);
  });
});
