import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AuditStore,
  injectedAccountSigner,
  PaymentJournal,
  PaymentRefused,
  ProofMeterAgent,
} from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import { chainFor, PAYMENT_HEADERS, PaymentOutcomeSchema, policyVaultAbi } from "@proofmeter/shared";
import {
  type Anvil,
  deployFixture,
  type Fixture,
  type RpcProxy,
  startAnvil,
  startRpcProxy,
} from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import {
  type Account,
  type Address,
  createPublicClient,
  createTestClient,
  erc20Abi,
  type Hex,
  http,
  type PublicClient,
} from "viem";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let anvil: Anvil;
let fx: Fixture;
let proxy: RpcProxy;
let provider: FastifyInstance;
let providerUrl: string;
let dir: string;
let viaProxy: PublicClient;
const providerDb = () => join(dir, "provider.sqlite");
/** Unpaid GETs = quotes issued by the Provider (each mints a new requestId). */
let quoteRequests = 0;
const countingFetch: typeof fetch = async (input, init) => {
  const h = new Headers(init?.headers);
  if (!h.has(PAYMENT_HEADERS.requestId)) quoteRequests++;
  return fetch(input, init);
};

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl);
  proxy = await startRpcProxy(anvil.rpcUrl);
  dir = mkdtempSync(join(tmpdir(), "proofmeter-harness-"));
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: providerDb(),
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
  viaProxy = createPublicClient({
    chain: chainFor({ ...fx.cfg, rpcUrl: proxy.url }),
    transport: http(proxy.url, { retryCount: 0 }),
  }) as PublicClient;
}, 120_000);

afterAll(async () => {
  await provider?.close();
  await proxy?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function agentFor(acct: Account, runtime: string, dbFile: string, o: { receiptTimeoutMs?: number } = {}) {
  const audits = new AuditStore(join(dir, dbFile));
  const agent = new ProofMeterAgent({
    capability: "owner_live",
    cfg: { ...fx.cfg, rpcUrl: proxy.url },
    publicClient: viaProxy,
    signer: injectedAccountSigner(acct),
    runtime,
    providerUrl,
    audits,
    fetchImpl: countingFetch,
    claimRetries: 2,
    ...o,
  });
  return { agent, audits };
}

async function chainState(session: Address) {
  const [receipts, transfers, ownerSpent, nonce] = await Promise.all([
    fx.publicClient.getContractEvents({
      address: fx.cfg.vault,
      abi: policyVaultAbi,
      eventName: "Receipt",
      args: { session },
      fromBlock: fx.cfg.deploymentBlock,
    }),
    fx.publicClient.getContractEvents({
      address: fx.cfg.token,
      abi: erc20Abi,
      eventName: "Transfer",
      args: { from: fx.cfg.vault },
      fromBlock: fx.cfg.deploymentBlock,
    }),
    fx.publicClient.readContract({ address: fx.cfg.vault, abi: policyVaultAbi, functionName: "ownerSpent" }),
    fx.publicClient.getTransactionCount({ address: session }),
  ]);
  return { receipts, transfers, ownerSpent, nonce };
}

function providerRows() {
  const db = new DatabaseSync(providerDb(), { readOnly: true });
  try {
    return db.prepare("SELECT request_id, status, tx_hash FROM quotes").all() as Array<{
      request_id: string;
      status: string;
      tx_hash: string | null;
    }>;
  } finally {
    db.close();
  }
}

describe("harness: RPC accepts the payment but the acknowledgement is lost", () => {
  it("MCP returns pending with the original hash; a restarted MCP recovers from the journal; exactly one payment and one delivery", async () => {
    const claude = fx.accounts.claude.address;
    const before = await chainState(claude);
    const quotesBefore = quoteRequests;
    const rowsBefore = providerRows().length;
    const sendsBefore = proxy.stats().sendRawForwarded;

    // --- process 1: ack dropped after anvil accepted the transaction
    const p1 = agentFor(fx.accounts.claude, "claude", "mcp-claude.sqlite");
    proxy.dropSendAcks(1);
    const err = await p1.agent.payAndCall("/v1/market-data/ETH").catch((e) => e);
    expect(err).toBeInstanceOf(PaymentRefused);
    const pending = PaymentOutcomeSchema.parse((err as PaymentRefused).outcome);
    expect(pending).toMatchObject({
      status: "pending",
      reasonCode: "broadcast_unknown",
      stage: "broadcast",
      retryable: false,
      transactionState: "broadcast_unknown",
      doNotSubmitAnotherPayment: true,
    });
    expect(pending.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(pending.requestId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(pending.estimatedRetryAfterSec).toBeUndefined();
    expect(proxy.stats()).toMatchObject({ acksDropped: 1 });
    expect(proxy.stats().sendRawForwarded - sendsBefore).toBe(1);
    // the upstream really accepted and mined it: the hash derived locally is the on-chain hash
    const mined = await fx.publicClient.getTransactionReceipt({ hash: pending.txHash as Hex });
    expect(mined.status).toBe("success");
    p1.audits.close(); // process 1 "crashes"

    // --- process 2: fresh agent on the same journal database
    const p2 = agentFor(fx.accounts.claude, "claude", "mcp-claude.sqlite");
    const out = await p2.agent.payAndCall("/v1/market-data/ETH");
    expect(out.recovered).toBe(true);
    expect(out.outcome).toMatchObject({ status: "delivered", transactionState: "delivered" });
    expect(out.audit.requestId.toLowerCase()).toBe(pending.requestId);
    expect(out.audit.transactionHash.toLowerCase()).toBe(pending.txHash);
    expect(out.agentVerification.status).toBe("verified");
    expect((out.resource as { symbol: string }).symbol).toBe("ETH");

    // --- exactly-once assertions
    const after = await chainState(claude);
    expect(after.receipts.length - before.receipts.length).toBe(1);
    const newTransfers = after.transfers.slice(before.transfers.length);
    expect(newTransfers).toHaveLength(1);
    expect(newTransfers[0]?.transactionHash).toBe(pending.txHash);
    expect(newTransfers[0]?.args.value).toBe(fx.price);
    expect(after.ownerSpent - before.ownerSpent).toBe(fx.price);
    expect(after.nonce - before.nonce).toBe(1); // no second signed payment
    expect(quoteRequests - quotesBefore).toBe(1); // no second quote
    const rows = providerRows();
    expect(rows.length - rowsBefore).toBe(1); // no new requestId
    const delivered = rows.filter((r) => r.request_id === pending.requestId && r.status === "delivered");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.tx_hash).toBe(pending.txHash);
    expect(proxy.stats().sendRawForwarded - sendsBefore).toBe(1); // never rebroadcast

    expect(p2.agent.journal.transitions(pending.requestId as string).map((t) => t.to)).toEqual([
      "quoted",
      "validated",
      "simulated",
      "signed",
      "broadcast_unknown",
      "confirmed",
      "rpc_verified",
      "delivered",
    ]);
    p2.audits.close();
  }, 60_000);

  it("startup reconciliation settles the chain state but never consumes the payment; recovery-only delivers it (no new quote)", async () => {
    const codex = fx.accounts.codex.address;
    const before = await chainState(codex);
    const p1 = agentFor(fx.accounts.codex, "codex", "mcp-codex.sqlite");
    proxy.dropSendAcks(1);
    const err = (await p1.agent.payAndCall("/v1/market-data/BTC").catch((e) => e)) as PaymentRefused;
    expect(err.outcome.transactionState).toBe("broadcast_unknown");
    p1.audits.close();
    const quotes = quoteRequests;
    const p2 = agentFor(fx.accounts.codex, "codex", "mcp-codex.sqlite");
    // H6 P0: startup only reconciles from the chain; nobody would receive a delivery made here
    expect(await p2.agent.reconcilePending()).toMatchObject([
      { requestId: err.requestId, txHash: err.outcome.txHash, state: "rpc_verified" },
    ]);
    expect(providerRows().find((r) => r.request_id === err.requestId)?.status).toBe("issued");
    const out = await p2.agent.recoverPayment(err.requestId as string, err.outcome.txHash as string);
    expect(out.recovered).toBe(true);
    expect(out.audit.requestId.toLowerCase()).toBe(err.requestId);
    expect(p2.agent.journal.get(err.requestId as string)?.state).toBe("delivered");
    expect(quoteRequests).toBe(quotes);
    const after = await chainState(codex);
    expect(after.receipts.length - before.receipts.length).toBe(1);
    expect(after.ownerSpent - before.ownerSpent).toBe(fx.price);
    expect(
      providerRows().filter((r) => r.request_id === err.requestId && r.status === "delivered"),
    ).toHaveLength(1);
    p2.audits.close();
  }, 60_000);
});

describe("harness: unresolved payment blocks any new quote", () => {
  it("receipt wait times out -> pending; retries never re-quote or re-sign; mining later lets the same payment deliver", async () => {
    const test = createTestClient({ chain: foundry, mode: "anvil", transport: http(anvil.rpcUrl) });
    const stranger = fx.accounts.stranger;
    // give the stranger a session so it can pay
    const now = (await fx.publicClient.getBlock()).timestamp;
    await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi, "setOwnerCap", [100_000n]);
    await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi, "createSession", [
      stranger.address,
      10_000n,
      30_000n,
      now + 86_400n,
      [fx.serviceId],
    ]);
    const before = await chainState(stranger.address);
    const p = agentFor(stranger, "stranger", "mcp-stranger.sqlite", { receiptTimeoutMs: 600 });
    await test.setAutomine(false);
    try {
      const quotes0 = quoteRequests;
      const sends0 = proxy.stats().sendRawForwarded;
      const e1 = (await p.agent.payAndCall("/v1/market-data/SOL").catch((e) => e)) as PaymentRefused;
      expect(e1).toBeInstanceOf(PaymentRefused);
      expect(e1.outcome).toMatchObject({
        status: "pending",
        transactionState: "pending",
        reasonCode: "confirmation_timeout",
        doNotSubmitAnotherPayment: true,
        retryable: false,
      });
      expect(quoteRequests - quotes0).toBe(1);

      // same intent while unresolved: same requestId/hash back, no quote, no signature
      const e2 = (await p.agent.payAndCall("/v1/market-data/SOL").catch((e) => e)) as PaymentRefused;
      expect(e2.outcome).toMatchObject({ status: "pending", requestId: e1.requestId, txHash: e1.txHash });
      // a different intent is also held: the session has an unresolved payment
      const e3 = (await p.agent.payAndCall("/v1/market-data/ADA").catch((e) => e)) as PaymentRefused;
      expect(e3.outcome).toMatchObject({
        status: "pending",
        reasonCode: "unresolved_payment_exists",
        requestId: e1.requestId,
        doNotSubmitAnotherPayment: true,
      });
      expect(quoteRequests - quotes0).toBe(1);
      expect(proxy.stats().sendRawForwarded - sends0).toBe(1);
      expect((await chainState(stranger.address)).ownerSpent).toBe(before.ownerSpent);
    } finally {
      await test.mine({ blocks: 1 });
      await test.setAutomine(true);
    }
    const out = await p.agent.payAndCall("/v1/market-data/SOL");
    expect(out.recovered).toBe(true);
    const after = await chainState(stranger.address);
    expect(after.receipts.length - before.receipts.length).toBe(1);
    expect(after.ownerSpent - before.ownerSpent).toBe(fx.price);
    expect(after.nonce - before.nonce).toBe(1);
    p.audits.close();
  }, 60_000);
});

describe("harness: mismatched or ambiguous evidence never delivers", () => {
  /** Simulates a journal left by a crashed process: a real quote, then a signed row with given evidence. */
  async function crashedRow(db: string, acct: Account, resource: string, txHash: Hex, nonce: number) {
    const r = await fetch(new URL(resource, providerUrl));
    const q = (
      (await r.json()) as {
        requirement: { requestId: string; serviceVersion: number; amountRaw: string; payee: string };
      }
    ).requirement;
    const audits = new AuditStore(join(dir, db));
    const j = new PaymentJournal(audits.db);
    j.insertQuoted({
      requestId: q.requestId,
      session: acct.address,
      runtime: "crashed",
      resource,
      providerUrl,
      chainId: fx.cfg.chainId,
      vault: fx.cfg.vault,
      serviceId: fx.serviceId,
      serviceVersion: q.serviceVersion,
      amountRaw: q.amountRaw,
      payee: q.payee,
    });
    j.transition(q.requestId, ["quoted"], "validated");
    j.transition(q.requestId, ["validated"], "simulated");
    j.transition(q.requestId, ["simulated"], "signed", {
      txHash,
      nonce,
      signBlock: (await fx.publicClient.getBlockNumber()).toString(),
    });
    j.transition(q.requestId, ["signed"], "broadcast_unknown", { reason: "broadcast_unknown" });
    audits.close();
    return q.requestId;
  }

  it("a successful transaction whose Receipt does not match the quote -> reconciliation_required, no claim, no delivery", async () => {
    const acct = fx.accounts.payee; // has gas, no session: any successful non-payment tx
    const nonce = await fx.publicClient.getTransactionCount({ address: acct.address });
    const hash = await fx.write(acct, fx.cfg.token, erc20Abi, "approve", [fx.cfg.vault, 1n]);
    const requestId = await crashedRow("mcp-mismatch.sqlite", acct, "/v1/market-data/XRP", hash, nonce);
    const quotes = quoteRequests;
    const { agent, audits } = agentFor(acct, "mismatch", "mcp-mismatch.sqlite");
    const err = (await agent.payAndCall("/v1/market-data/XRP").catch((e) => e)) as PaymentRefused;
    expect(err.outcome).toMatchObject({
      status: "reconciliation_required",
      transactionState: "reconciliation_required",
      reasonCode: "receipt_mismatch",
      doNotSubmitAnotherPayment: true,
      retryable: false,
      requestId,
      txHash: hash,
    });
    expect(quoteRequests).toBe(quotes); // held: no new quote
    const row = providerRows().find((r) => r.request_id === requestId);
    expect(row?.status).toBe("issued"); // Provider never delivered
    expect(row?.tx_hash).toBeNull();
    expect(
      await fx.publicClient.readContract({
        address: fx.cfg.vault,
        abi: policyVaultAbi,
        functionName: "isRequestIdUsed",
        args: [requestId as Hex],
      }),
    ).toBe(false);
    // the hold persists across restarts
    audits.close();
    const again = agentFor(acct, "mismatch", "mcp-mismatch.sqlite");
    const err2 = (await again.agent.payAndCall("/v1/market-data/XRP").catch((e) => e)) as PaymentRefused;
    expect(err2.outcome.status).toBe("reconciliation_required");
    expect(quoteRequests).toBe(quotes);
    again.audits.close();
  }, 60_000);

  it("unknown hash, unconsumed nonce, unused requestId -> stays pending; no delivery, no new quote, no signature", async () => {
    const acct = fx.accounts.provider;
    const nonce = await fx.publicClient.getTransactionCount({ address: acct.address });
    const ghost = `0x${"cd".repeat(32)}` as Hex;
    const requestId = await crashedRow("mcp-ghost.sqlite", acct, "/v1/market-data/DOGE", ghost, nonce);
    const quotes = quoteRequests;
    const { agent, audits } = agentFor(acct, "ghost", "mcp-ghost.sqlite");
    const err = (await agent.payAndCall("/v1/market-data/DOGE").catch((e) => e)) as PaymentRefused;
    expect(err.outcome).toMatchObject({
      status: "pending",
      transactionState: "broadcast_unknown",
      doNotSubmitAnotherPayment: true,
      requestId,
      txHash: ghost,
    });
    expect(quoteRequests).toBe(quotes);
    expect(await fx.publicClient.getTransactionCount({ address: acct.address })).toBe(nonce);
    expect(providerRows().find((r) => r.request_id === requestId)?.status).toBe("issued");
    audits.close();
  }, 60_000);
});

describe("structured refusals", () => {
  it("permanent denials carry no retry estimate and are not retryable", async () => {
    // payee has no session at all: InvalidSession at preflight
    const { agent, audits } = agentFor(fx.accounts.payee, "nosession", "mcp-nosession.sqlite");
    // (the mismatch test left this journal's db separate; this one is clean)
    const err = (await agent.payAndCall("/v1/market-data/ETH").catch((e) => e)) as PaymentRefused;
    expect(err.outcome).toMatchObject({
      status: "blocked",
      reasonCode: "InvalidSession",
      retryable: false,
      transactionState: "not_signed",
    });
    expect(err.outcome.estimatedRetryAfterSec).toBeUndefined();
    expect(err.outcome.doNotSubmitAnotherPayment).toBeUndefined();
    expect(agent.journal.get(err.requestId as string)?.state).toBe("rejected");
    audits.close();
  });

  it("provider unreachable before quoting -> retryable, not_signed", async () => {
    const audits = new AuditStore(join(dir, "mcp-down.sqlite"));
    const agent = new ProofMeterAgent({
      capability: "owner_live",
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      signer: injectedAccountSigner(fx.accounts.claude),
      runtime: "down",
      providerUrl: "http://127.0.0.1:9",
      audits,
    });
    const err = (await agent.payAndCall("/v1/market-data/ETH").catch((e) => e)) as PaymentRefused;
    expect(err.outcome).toMatchObject({
      status: "blocked",
      reasonCode: "provider_unavailable",
      retryable: true,
      transactionState: "not_signed",
    });
    audits.close();
  });
});
