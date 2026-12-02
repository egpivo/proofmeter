import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  AuditStore,
  createMcpServer,
  injectedAccountSigner,
  PaymentRefused,
  ProofMeterAgent,
} from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import {
  AuditRecordSchema,
  PAYMENT_HEADERS,
  PaymentRequiredBodySchema,
  policyVaultAbi,
  serviceRegistryAbi,
  ZERO_ATTESTATION,
} from "@proofmeter/shared";
import { TelemetryStore } from "@proofmeter/shared/node";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import { type Account, createWalletClient, erc20Abi, type Hex, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let anvil: Anvil;
let fx: Fixture;
let provider: FastifyInstance;
let providerUrl: string;
let dir: string;
let telemetry: TelemetryStore;
let claude: ProofMeterAgent;
let codex: ProofMeterAgent;
let claudeKey: Hex;

async function quote(path = "/v1/market-data/ETH") {
  const r = await fetch(providerUrl + path);
  expect(r.status).toBe(402);
  return PaymentRequiredBodySchema.parse(await r.json()).requirement;
}

/** Direct PolicyVault.pay from a session account, bypassing the MCP agent (to craft bad payments). */
async function rawPay(
  acct: Account,
  args: { serviceId: Hex; requestId: Hex; price: bigint; version: number },
  opts: { gas?: bigint } = {},
) {
  const w = createWalletClient({ account: acct, chain: foundry, transport: http(fx.rpcUrl) });
  const hash = await w.writeContract({
    address: fx.cfg.vault,
    abi: policyVaultAbi,
    functionName: "pay",
    args: [args.serviceId, args.requestId, args.price, args.version, ZERO_ATTESTATION, "0x"],
    ...(opts.gas ? { gas: opts.gas } : {}),
  });
  return { hash, receipt: await fx.publicClient.waitForTransactionReceipt({ hash }) };
}

const claim = (path: string, requestId: Hex, txHash: Hex) =>
  fetch(providerUrl + path, {
    headers: { [PAYMENT_HEADERS.requestId]: requestId, [PAYMENT_HEADERS.txHash]: txHash },
  });

const balanceOf = (a: Hex) =>
  fx.publicClient.readContract({
    address: fx.cfg.token,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [a],
  });

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, {
    mint: 1_000_000n,
    deposit: 500_000n,
    ownerCap: 300_000n,
    sessionCap: 100_000n,
  });
  dir = mkdtempSync(join(tmpdir(), "proofmeter-it-"));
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

  // Claude's signer uses a key generated here so the test can assert it never leaks into outputs.
  claudeKey = generatePrivateKey();
  const claudeAcct = privateKeyToAccount(claudeKey);
  await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi, "revokeSession", [
    fx.accounts.claude.address,
  ]);
  fx.accounts.claude = claudeAcct;
  const { createTestClient, parseEther } = await import("viem");
  await createTestClient({ chain: foundry, mode: "anvil", transport: http(fx.rpcUrl) }).setBalance({
    address: claudeAcct.address,
    value: parseEther("1"),
  });
  const now = (await fx.publicClient.getBlock()).timestamp;
  await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi, "createSession", [
    claudeAcct.address,
    10_000n,
    100_000n,
    now + 86400n,
    [fx.serviceId],
  ]);

  const mk = (acct: Account, runtime: string) =>
    new ProofMeterAgent({
      capability: "owner_live",
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      signer: injectedAccountSigner(acct),
      runtime,
      providerUrl,
      audits: new AuditStore(join(dir, `mcp-${runtime}.sqlite`)),
      telemetry,
    });
  claude = mk(claudeAcct, "claude");
  codex = mk(fx.accounts.codex, "codex");
});

afterAll(async () => {
  await provider?.close();
  telemetry?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("x402-style provider flow on anvil", () => {
  it("1. unpaid request returns HTTP 402 with complete payment requirements", async () => {
    const req = await quote();
    expect(req.chainId).toBe(31337);
    expect(req.vault.toLowerCase()).toBe(fx.cfg.vault.toLowerCase());
    expect(req.token).toEqual({ address: fx.cfg.token, decimals: 6, symbol: "tUSD8" });
    expect(req.serviceId).toBe(fx.serviceId);
    expect(req.amountRaw).toBe("10000");
    expect(req.serviceVersion).toBe(1);
    expect(req.payee.toLowerCase()).toBe(fx.accounts.payee.address.toLowerCase());
    expect(req.requestId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(req.method.args.requestId).toBe(req.requestId);
    expect((await quote()).requestId).not.toBe(req.requestId); // unique per quote
  });

  it("2-3, 12. valid payment returns the resource with a verified audit whose Receipt matches the Transfer", async () => {
    const payeeBefore = await balanceOf(fx.accounts.payee.address);
    const out = await claude.payAndCall("/v1/market-data/ETH");
    expect((out.resource as { symbol: string }).symbol).toBe("ETH");
    expect(out.agentVerification).toEqual({
      status: "verified",
      failedChecks: [],
      contentSha256Matches: true,
    });

    const a = AuditRecordSchema.parse(out.audit);
    expect(a.verificationChecks.every((c) => c.ok)).toBe(true);
    expect(a.verificationChecks.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        "tx_confirmed_success",
        "chain_id",
        "tx_to_vault",
        "receipt_from_vault",
        "request_id",
        "service_id",
        "amount",
        "service_version",
        "session_is_sender",
        "payee",
        "token_transfer",
        "request_id_unclaimed",
      ]),
    );
    // 3. Receipt <-> exact tUSD8 Transfer
    expect(a.amountRaw).toBe("10000");
    expect(a.matchingTokenTransfer.from.toLowerCase()).toBe(fx.cfg.vault.toLowerCase());
    expect(a.matchingTokenTransfer.to.toLowerCase()).toBe(a.payee.toLowerCase());
    expect(a.matchingTokenTransfer.valueRaw).toBe(a.amountRaw);
    expect((await balanceOf(fx.accounts.payee.address)) - payeeBefore).toBe(10_000n);
    expect(a.session.toLowerCase()).toBe(claude.address.toLowerCase());
    expect(a.appliedTier).toBe(0);
    // 12. on-chain facts vs off-chain metadata vs unverified
    expect(a.evidence.onchainProves.length).toBeGreaterThan(0);
    expect(a.deliveryMetadata.recordedBy).toBe("provider-api");
    expect(a.evidence.offchainRecorded.join(" ")).toContain("contentSha256");
    expect(a.evidence.unverified.join(" ")).toContain("not API data correctness");
    expect(a.limitations.join(" ")).toContain("not an official x402 facilitator");
  });

  it("4. a payment for a different requestId is rejected", async () => {
    const a = await quote("/v1/market-data/BTC");
    const b = await quote("/v1/market-data/BTC");
    const { hash } = await rawPay(fx.accounts.codex, {
      serviceId: fx.serviceId,
      requestId: a.requestId as Hex,
      price: 10_000n,
      version: 1,
    });
    const r = await claim("/v1/market-data/BTC", b.requestId as Hex, hash);
    expect(r.status).toBe(402);
    const body = (await r.json()) as { error: string; failedChecks: string[] };
    expect(body.error).toBe("payment_verification_failed");
    expect(body.failedChecks).toEqual(["request_id"]);
    // the correct quote still settles with that tx
    expect((await claim("/v1/market-data/BTC", a.requestId as Hex, hash)).status).toBe(200);
  });

  it("5. wrong amount and version are rejected", async () => {
    const q = await quote("/v1/market-data/SOL"); // price 10000, version 1
    // Provider changes the price: registry bumps to version 2. Pay at the new price/version for q's requestId.
    await fx.write(fx.accounts.provider, fx.cfg.registry, serviceRegistryAbi, "updateService", [
      fx.serviceId,
      fx.accounts.payee.address,
      7_000n,
    ]);
    const { hash } = await rawPay(fx.accounts.codex, {
      serviceId: fx.serviceId,
      requestId: q.requestId as Hex,
      price: 7_000n,
      version: 2,
    });
    const r = await claim("/v1/market-data/SOL", q.requestId as Hex, hash);
    expect(r.status).toBe(402);
    expect(((await r.json()) as { failedChecks: string[] }).failedChecks).toEqual(
      expect.arrayContaining(["amount", "service_version", "token_transfer"]),
    );
    // restore price 10000 (version 3) for the remaining tests
    await fx.write(fx.accounts.provider, fx.cfg.registry, serviceRegistryAbi, "updateService", [
      fx.serviceId,
      fx.accounts.payee.address,
      10_000n,
    ]);
  });

  it("6. failed or unconfirmed payments do not deliver data", async () => {
    const q = await quote("/v1/market-data/ADA");
    const unknownTx = `0x${"ab".repeat(32)}` as Hex;
    const r1 = await claim("/v1/market-data/ADA", q.requestId as Hex, unknownTx);
    expect(r1.status).toBe(402);
    expect(((await r1.json()) as { error: string }).error).toBe("payment_not_confirmed");

    // A mined but reverted pay (stale version 1) must not deliver either.
    const { hash, receipt } = await rawPay(
      fx.accounts.codex,
      { serviceId: fx.serviceId, requestId: q.requestId as Hex, price: 10_000n, version: 1 },
      { gas: 400_000n },
    );
    expect(receipt.status).toBe("reverted");
    const r2 = await claim("/v1/market-data/ADA", q.requestId as Hex, hash);
    expect(r2.status).toBe(402);
    const body = (await r2.json()) as { error: string; failedChecks: string[] };
    expect(body.error).toBe("payment_verification_failed");
    expect(body.failedChecks).toEqual(["tx_confirmed_success"]);
  });

  it("7. repeated claims are idempotent; a settled tx cannot claim another quote", async () => {
    const q = await quote("/v1/market-data/DOT");
    const { hash } = await rawPay(fx.accounts.codex, {
      serviceId: fx.serviceId,
      requestId: q.requestId as Hex,
      price: 10_000n,
      version: 3,
    });
    const r1 = await claim("/v1/market-data/DOT", q.requestId as Hex, hash);
    expect(r1.status).toBe(200);
    const b1 = await r1.json();
    const r2 = await claim("/v1/market-data/DOT", q.requestId as Hex, hash);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-proofmeter-idempotent-replay")).toBe("true");
    expect(await r2.json()).toEqual(b1);
    const other = await quote("/v1/market-data/DOT");
    const r3 = await claim("/v1/market-data/DOT", other.requestId as Hex, hash);
    expect(r3.status).toBe(409);
    expect(((await r3.json()) as { error: string }).error).toBe("tx_already_claimed");
    // and the same requestId cannot be bound to a different resource
    expect((await claim("/v1/market-data/ETH", q.requestId as Hex, hash)).status).toBe(409);
  });
});

describe("Claude and Codex through the MCP agent", () => {
  it("8. both runtimes draw from the same Owner budget", async () => {
    const spent = () =>
      fx.publicClient.readContract({
        address: fx.cfg.vault,
        abi: policyVaultAbi,
        functionName: "ownerSpent",
      });
    const before = await spent();
    const a = await claude.payAndCall("/v1/market-data/ETH");
    const b = await codex.payAndCall("/v1/market-data/ETH");
    expect(a.audit.session.toLowerCase()).toBe(claude.address.toLowerCase());
    expect(b.audit.session.toLowerCase()).toBe(codex.address.toLowerCase());
    expect((await spent()) - before).toBe(20_000n);
    const [cb, xb] = await Promise.all([claude.getBudget(), codex.getBudget()]);
    expect(cb.ownerSpentRaw).toBe(xb.ownerSpentRaw); // one shared Owner counter
    expect(cb.session.address).not.toBe(xb.session.address); // separate session keys
  });

  it("9-10. revoking Claude blocks Claude; Codex keeps working", async () => {
    await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi, "revokeSession", [claude.address]);
    const err = await claude.payAndCall("/v1/market-data/ETH").catch((e) => e);
    expect(err).toBeInstanceOf(PaymentRefused);
    expect((err as PaymentRefused).reason).toBe("SessionRevoked");
    expect((err as PaymentRefused).stage).toBe("preflight");
    expect((await claude.getBudget()).session.revoked).toBe(true);
    const ok = await codex.payAndCall("/v1/market-data/ETH");
    expect(ok.agentVerification.status).toBe("verified");
    const blocked = telemetry.list().filter((t) => t.runtime === "claude" && t.outcome === "blocked");
    expect(blocked.at(-1)?.reason).toBe("SessionRevoked");
  });

  it("get_receipts returns re-verified audit JSON, not raw events", async () => {
    const r = await codex.getReceipts();
    expect(r.count).toBeGreaterThanOrEqual(2);
    for (const x of r.receipts) {
      expect(x.verification).toBe("verified");
      expect(x.audit.schemaVersion).toBe("proofmeter.audit/v1");
      expect(x.audit.session.toLowerCase()).toBe(codex.address.toLowerCase());
    }
  });

  it("fails closed on a provider that points at the wrong vault", async () => {
    const evil = new ProofMeterAgent({
      capability: "owner_live",
      cfg: { ...fx.cfg, vault: fx.cfg.registry },
      publicClient: fx.publicClient,
      signer: injectedAccountSigner(fx.accounts.codex),
      runtime: "codex",
      providerUrl,
      audits: new AuditStore(join(dir, "mcp-evil.sqlite")),
    });
    const err = await evil.payAndCall("/v1/market-data/ETH").catch((e) => e);
    expect((err as PaymentRefused).reason).toBe("wrong_vault");
  });

  it("refuses to sign on Aevum (live signing disabled by default)", async () => {
    const live = new ProofMeterAgent({
      capability: "owner_live",
      cfg: { ...fx.cfg, chainId: 44005 },
      publicClient: fx.publicClient,
      signer: injectedAccountSigner(fx.accounts.codex),
      runtime: "codex",
      providerUrl,
      audits: new AuditStore(join(dir, "mcp-live.sqlite")),
    });
    const err = await live.payAndCall("/v1/market-data/ETH").catch((e) => e);
    expect(err).toBeInstanceOf(PaymentRefused); // wrong_chain (requirement says 31337) - never signs
  });

  it("MCP server exposes exactly five tools and never leaks key material", async () => {
    const server = createMcpServer(claude);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "it", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["get_budget", "get_receipts", "list_services", "pay_and_call", "recover_payment"]);
    const outputs: string[] = [];
    for (const [name, args] of [
      ["list_services", {}],
      ["get_budget", {}],
      ["get_receipts", {}],
      ["pay_and_call", { resource: "/v1/market-data/ETH" }],
      ["recover_payment", { requestId: `0x${"ab".repeat(32)}`, txHash: `0x${"cd".repeat(32)}` }],
    ] as const) {
      const r = await client.callTool({ name, arguments: args });
      outputs.push(JSON.stringify(r));
    }
    const all = outputs.join("\n");
    expect(all).toContain("proofmeter.demo.market-data.v1");
    expect(all).toContain("SessionRevoked"); // Claude is revoked: pay_and_call refused, structured
    expect(all.toLowerCase()).not.toContain(claudeKey.slice(2).toLowerCase());
    await client.close();
  });
});

describe("velocity preflight telemetry", () => {
  it("11. a VelocityCapExceeded simulation is recorded as structured off-chain telemetry", async () => {
    const a2 = await startAnvil();
    try {
      const f2 = await deployFixture(a2.rpcUrl, { velocityCap: 15_000n, ownerCap: 100_000n });
      const t2 = new TelemetryStore(join(dir, "ops-velocity.sqlite"));
      const p2 = buildProviderApp({
        cfg: f2.cfg,
        publicClient: f2.publicClient,
        serviceId: f2.serviceId,
        dbPath: join(dir, "provider-velocity.sqlite"),
      });
      await p2.listen({ port: 0, host: "127.0.0.1" });
      const agent = new ProofMeterAgent({
        capability: "owner_live",
        cfg: f2.cfg,
        publicClient: f2.publicClient,
        signer: injectedAccountSigner(f2.accounts.codex),
        runtime: "codex",
        providerUrl: `http://127.0.0.1:${(p2.server.address() as AddressInfo).port}`,
        audits: new AuditStore(join(dir, "mcp-velocity.sqlite")),
        telemetry: t2,
      });
      await agent.payAndCall("/v1/market-data/ETH");
      const err = await agent.payAndCall("/v1/market-data/ETH").catch((e) => e);
      expect((err as PaymentRefused).reason).toBe("VelocityCapExceeded");
      expect((err as PaymentRefused).stage).toBe("simulation");
      const rows = t2.list().filter((r) => r.outcome === "blocked");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        source: "mcp-server",
        stage: "simulation",
        outcome: "blocked",
        runtime: "codex",
        reason: "VelocityCapExceeded",
        amountRaw: "10000",
      });
      // nothing was broadcast for the blocked attempt: one Receipt, ownerSpent 10000
      expect(
        await f2.publicClient.readContract({
          address: f2.cfg.vault,
          abi: policyVaultAbi,
          functionName: "ownerSpent",
        }),
      ).toBe(10_000n);
      await p2.close();
      t2.close();
    } finally {
      await a2.stop();
    }
  });
});

describe("owner-only actions", () => {
  it("15. a non-owner cannot revoke a session", async () => {
    const err = await fx.publicClient
      .simulateContract({
        account: fx.accounts.stranger,
        address: fx.cfg.vault,
        abi: policyVaultAbi,
        functionName: "revokeSession",
        args: [codex.address],
      })
      .catch((e) => e);
    const { revertErrorName } = await import("@proofmeter/shared");
    expect(revertErrorName(err)).toBe("UnauthorizedOwner");
  });
});
