import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuditStore,
  injectedAccountSigner,
  maxSignaturesFromEnv,
  PaymentRefused,
  ProofMeterAgent,
} from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import { policyVaultAbi } from "@proofmeter/shared";
import { TelemetryStore } from "@proofmeter/shared/node";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import type { LocalAccount } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Demo fuse: with maxSignatures = 1, a second payment whose simulation SUCCEEDS is still refused before any
 * signature is created (stage "signing", not_signed), so nothing can be broadcast.
 */
let anvil: Anvil;
let fx: Fixture;
let provider: FastifyInstance;
let providerUrl: string;
let dir: string;
let telemetry: TelemetryStore;

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, {
    mint: 1_000_000n,
    deposit: 500_000n,
    ownerCap: 300_000n,
    sessionCap: 100_000n,
  });
  dir = mkdtempSync(join(tmpdir(), "proofmeter-fuse-"));
  telemetry = new TelemetryStore(join(dir, "ops.sqlite"));
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: join(dir, "provider.sqlite"),
    telemetry,
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await provider?.close();
  telemetry?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("per-process signature fuse", () => {
  it("env parsing: unset is unlimited; only 1..1000 is accepted", () => {
    expect(maxSignaturesFromEnv(undefined)).toEqual({});
    expect(maxSignaturesFromEnv("")).toEqual({});
    expect(maxSignaturesFromEnv("1")).toEqual({ maxSignatures: 1 });
    for (const bad of ["0", "-1", "1.5", "abc", "1e2", "1001", " 1"])
      expect(() => maxSignaturesFromEnv(bad)).toThrow(/1 to 1000/);
  });

  it("the second payment simulates successfully but is refused before signing", async () => {
    const base = fx.accounts.codex as LocalAccount;
    let signed = 0;
    const counting: LocalAccount = {
      ...base,
      signTransaction: (tx, o) => {
        signed++;
        return base.signTransaction(tx, o);
      },
    };
    const agent = new ProofMeterAgent({
      capability: "owner_live",
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      signer: injectedAccountSigner(counting),
      runtime: "codex",
      providerUrl,
      audits: new AuditStore(join(dir, "mcp-codex.sqlite")),
      telemetry,
      maxSignatures: 1,
    });

    const first = await agent.payAndCall("/v1/market-data/ETH");
    expect(first.agentVerification.status).toBe("verified");
    expect(signed).toBe(1);

    const session = () =>
      fx.publicClient.readContract({
        address: fx.cfg.vault,
        abi: policyVaultAbi,
        functionName: "getSession",
        args: [base.address],
      });
    const nonceBefore = await fx.publicClient.getTransactionCount({ address: base.address });
    const spentBefore = (await session()).spent;

    const err = await agent.payAndCall("/v1/market-data/BTC").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentRefused);
    expect(err).toMatchObject({ reason: "signature_budget_exhausted", stage: "signing" });
    expect((err as PaymentRefused).transactionState).toBe("not_signed");

    // no signature, no broadcast, no on-chain change
    expect(signed).toBe(1);
    expect(await fx.publicClient.getTransactionCount({ address: base.address })).toBe(nonceBefore);
    expect((await session()).spent).toBe(spentBefore);
    // recorded as a blocked, off-chain observation
    const last = telemetry.list().find((a) => a.reason === "signature_budget_exhausted");
    expect(last).toMatchObject({ outcome: "blocked", stage: "signing" });
  });
});
