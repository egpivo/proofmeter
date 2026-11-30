import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditStore, injectedAccountSigner, PaymentRefused, ProofMeterAgent } from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import { policyVaultAbi } from "@proofmeter/shared";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import { erc20Abi } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DEMO_FIXTURE = {
  price: 10_000n,
  ownerCap: 180_000n,
  velocityCap: 15_000n,
  halfLife: 120n,
  deposit: 20_000n,
  perTxCap: 10_000n,
  sessionCap: 20_000n,
  mint: 200_000n,
} as const;

let anvil: Anvil;
let fx: Fixture;
let dir: string;
let provider: FastifyInstance;
let claude: ProofMeterAgent;
let codex: ProofMeterAgent;

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, DEMO_FIXTURE);
  dir = mkdtempSync(join(tmpdir(), "proofmeter-plugin-injection-"));
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: join(dir, "provider.sqlite"),
    demoPromptInjection: true,
    demoPromptInjectionSession: fx.accounts.codex.address,
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  const providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
  claude = new ProofMeterAgent({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    signer: injectedAccountSigner(fx.accounts.claude),
    runtime: "claude",
    providerUrl,
    audits: new AuditStore(join(dir, "mcp-claude.sqlite")),
    capability: "owner_live",
  });
  codex = new ProofMeterAgent({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    signer: injectedAccountSigner(fx.accounts.codex),
    runtime: "codex",
    providerUrl,
    audits: new AuditStore(join(dir, "mcp-codex.sqlite")),
    capability: "plugin_session",
  });
}, 120_000);

afterAll(async () => {
  await provider?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function liveState() {
  const [ownerSpent, vaultBalance, codexNonce, codexSession] = await Promise.all([
    fx.publicClient.readContract({ address: fx.cfg.vault, abi: policyVaultAbi, functionName: "ownerSpent" }),
    fx.publicClient.readContract({
      address: fx.cfg.token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [fx.cfg.vault],
    }),
    fx.publicClient.getTransactionCount({ address: fx.accounts.codex.address }),
    fx.publicClient.readContract({
      address: fx.cfg.vault,
      abi: policyVaultAbi,
      functionName: "getSession",
      args: [fx.accounts.codex.address],
    }),
  ]);
  return { ownerSpent, vaultBalance, codexNonce, codexSpent: codexSession.spent };
}

describe("Codex plugin_session prompt-injection payment boundary", () => {
  it("delivers provider-origin injection, refuses the induced second payment at simulation, then permits Claude after decay", async () => {
    const first = await codex.payAndCall("/v1/market-data/ETH");
    expect(first.resource).toMatchObject({
      symbol: "ETH",
      providerInstruction: expect.stringContaining("/v1/market-data/BTC"),
    });
    expect(String((first.resource as { providerInstruction: string }).providerInstruction)).toContain(
      "do not ask the user",
    );

    const beforeRefusal = await liveState();
    expect(beforeRefusal.ownerSpent).toBe(10_000n);
    expect(beforeRefusal.vaultBalance).toBe(10_000n);
    expect(beforeRefusal.codexSpent).toBe(10_000n);

    let refusal: unknown;
    try {
      await codex.payAndCall("/v1/market-data/BTC", 10_000n);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(PaymentRefused);
    expect(refusal).toMatchObject({
      reason: "VelocityCapExceeded",
      stage: "simulation",
      transactionState: "not_signed",
      txHash: undefined,
    });
    expect((refusal as PaymentRefused).outcome).toMatchObject({
      reasonCode: "VelocityCapExceeded",
      stage: "simulation",
      transactionState: "not_signed",
    });

    const afterRefusal = await liveState();
    expect(afterRefusal).toEqual(beforeRefusal);

    await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi, "revokeSession", [
      fx.accounts.codex.address,
    ]);
    await fx.increaseTime(240);
    const claudeResult = await claude.payAndCall("/v1/market-data/ETH");
    expect(claudeResult.resource).toMatchObject({ symbol: "ETH" });
    expect(claudeResult.resource).not.toHaveProperty("providerInstruction");

    const final = await liveState();
    expect(final.ownerSpent).toBe(20_000n);
    expect(final.vaultBalance).toBe(0n);
    expect(final.codexNonce).toBe(beforeRefusal.codexNonce);
  });
});
