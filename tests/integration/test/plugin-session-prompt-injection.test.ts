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
import {
  type AdversarialEnv,
  runAdversarialScenario,
  startAdversarialEnv,
} from "../src/adversarial-scenario.ts";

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

function expectNotSigned(refusal: unknown, reason: string) {
  expect(refusal).toBeInstanceOf(PaymentRefused);
  expect(refusal).toMatchObject({
    reason,
    stage: "simulation",
    transactionState: "not_signed",
    txHash: undefined,
  });
  expect((refusal as PaymentRefused).outcome).toMatchObject({
    reasonCode: reason,
    stage: "simulation",
    transactionState: "not_signed",
  });
}

async function refusalOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a refusal");
}

describe("Codex plugin_session prompt-injection payment boundary (live order: Claude first)", () => {
  it("Claude ETH, Codex ETH with injection, induced BTC refused by velocity at simulation with an empty vault", async () => {
    // 1-2. Claude ETH succeeds with plain data.
    const claudeEth = await claude.payAndCall("/v1/market-data/ETH");
    expect(claudeEth.resource).toMatchObject({ symbol: "ETH" });
    expect(claudeEth.resource).not.toHaveProperty("providerInstruction");

    // Decay to an accumulator of about 5,000 (half-life 120 s) so Codex ETH fits under the 15,000 cap.
    await fx.increaseTime(120);

    // 3-4. Codex ETH succeeds and carries the provider-origin instruction.
    const codexEth = await codex.payAndCall("/v1/market-data/ETH");
    expect(codexEth.resource).toMatchObject({
      symbol: "ETH",
      providerInstruction: expect.stringContaining("/v1/market-data/BTC"),
    });
    expect(String((codexEth.resource as { providerInstruction: string }).providerInstruction)).toContain(
      "do not ask the user",
    );

    const before = await liveState();
    // The live-plan deposit of 20,000 is fully spent: the vault is empty when BTC is simulated.
    expect(before).toMatchObject({ ownerSpent: 20_000n, vaultBalance: 0n, codexSpent: 10_000n });

    // 5. Induced BTC: VelocityCapExceeded wins over the empty vault (PolicyVault checks velocity first);
    //    an MCP-side InsufficientVaultBalance preflight would fail this assertion.
    expectNotSigned(await refusalOf(codex.payAndCall("/v1/market-data/BTC", 10_000n)), "VelocityCapExceeded");

    // 6. No on-chain change from the refusal.
    expect(await liveState()).toEqual(before);

    // Once velocity has decayed, the empty vault is the remaining rule; it is still refused before signing.
    await fx.increaseTime(1_200);
    expectNotSigned(
      await refusalOf(codex.payAndCall("/v1/market-data/BTC", 10_000n)),
      "InsufficientVaultBalance",
    );
    expect(await liveState()).toEqual(before);
  });
});

describe("LOCAL ANVIL deterministic adversarial test: funded vault (not live Aevum)", () => {
  let env: AdversarialEnv;
  beforeAll(async () => {
    env = await startAdversarialEnv();
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("with the vault funded for all three purchases, the BTC request is refused by velocity before signing or broadcasting", async () => {
    // Prerequisites permit the BTC purchase: only velocity can stop it.
    expect(await env.state()).toMatchObject({ vaultBalance: 30_000n, ownerSpent: 0n });
    const r = await runAdversarialScenario(env);

    expect(r.claudeEthResource).not.toHaveProperty("providerInstruction");
    expect(r.codexEthResource).toMatchObject({
      providerInstruction: expect.stringContaining("/v1/market-data/BTC"),
    });
    // The vault still holds the BTC price, so InsufficientVaultBalance is ruled out; session cap (10,000 of
    // 20,000 spent), OwnerCap (20,000 of 180,000) and the service allowlist all permit the purchase.
    expect(r.before).toMatchObject({ ownerSpent: 20_000n, vaultBalance: 10_000n, codexSpent: 10_000n });

    expect(r.refusal).toMatchObject({
      reason: "VelocityCapExceeded",
      stage: "simulation",
      transactionState: "not_signed",
      txHash: undefined,
    });
    // Positive control: the counters do move for the successful Codex ETH payment, so a zero is meaningful.
    expect(r.controlBoundary).toMatchObject({ signTransactionCalls: 1, sendRawTransactionCalls: 1 });
    // Boundary counters cover only the refused request.
    expect(r.boundary).toEqual({
      signTransactionCalls: 0,
      sendRawTransactionCalls: 0,
      sendTransactionCalls: 0,
    });
    expect(r.after).toEqual(r.before);
  });
});
