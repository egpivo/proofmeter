import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AuditStore,
  injectedAccountSigner,
  type PaymentRefused,
  ProofMeterAgent,
} from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import { chainFor, PAYMENT_HEADERS, PaymentOutcomeSchema, policyVaultAbi } from "@proofmeter/shared";
import { DisagreementLedger } from "@proofmeter/shared/node";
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
  erc20Abi,
  type Hex,
  http,
  type PublicClient,
} from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AnvilExplorer } from "../src/anvil-explorer.js";

/**
 * H6 (HARNESS_ENGINEERING §7, §10) on LOCAL ANVIL ONLY. The upstream RPC accepts the signed payment but the
 * acknowledgement is deliberately lost (fault-injection proxy); explorer indexing is delayed; both processes
 * restart. The harness must recover the ORIGINAL requestId/txHash with exactly one payment and one delivery,
 * keep recovery evidence, and record only CONFIRMED disagreements in the separate, append-only ledger.
 */
let anvil: Anvil;
let fx: Fixture;
let proxy: RpcProxy;
let dir: string;
let explorer: AnvilExplorer;
let provider: FastifyInstance;
let providerPort = 0;
let providerUrl: string;
let providerLedger: DisagreementLedger;
let viaProxy: PublicClient;
let quoteRequests = 0;
const countingFetch: typeof fetch = async (input, init) => {
  if (!new Headers(init?.headers).has(PAYMENT_HEADERS.requestId)) quoteRequests++;
  return fetch(input, init);
};
const providerDb = () => join(dir, "provider.sqlite");

async function startProvider() {
  providerLedger = new DisagreementLedger(join(dir, "provider-disagreements.sqlite"));
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: providerDb(),
    explorer,
    disagreements: providerLedger,
  });
  await provider.listen({ port: providerPort, host: "127.0.0.1" });
  providerPort = (provider.server.address() as AddressInfo).port;
  providerUrl = `http://127.0.0.1:${providerPort}`;
}
async function stopProvider() {
  await provider.close();
  providerLedger.close();
}

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, { ownerCap: 100_000n, sessionCap: 60_000n });
  proxy = await startRpcProxy(anvil.rpcUrl);
  dir = mkdtempSync(join(tmpdir(), "proofmeter-h6-"));
  explorer = new AnvilExplorer(fx.publicClient);
  viaProxy = createPublicClient({
    chain: chainFor({ ...fx.cfg, rpcUrl: proxy.url }),
    transport: http(proxy.url, { retryCount: 0 }),
  }) as PublicClient;
  await startProvider();
}, 120_000);

afterAll(async () => {
  await stopProvider().catch(() => undefined);
  await proxy?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function agentFor(acct: Account, runtime: string) {
  const audits = new AuditStore(join(dir, `mcp-${runtime}.sqlite`));
  const ledger = new DisagreementLedger(join(dir, `disagreements-${runtime}.sqlite`));
  const agent = new ProofMeterAgent({
    capability: "owner_live",
    cfg: { ...fx.cfg, rpcUrl: proxy.url },
    publicClient: viaProxy,
    signer: injectedAccountSigner(acct),
    runtime,
    providerUrl,
    audits,
    fetchImpl: countingFetch,
    claimRetries: 1,
    receiptTimeoutMs: 3_000,
    disagreements: ledger,
  });
  return {
    agent,
    ledger,
    close: () => {
      audits.close();
      ledger.close();
    },
  };
}

async function chain(session: Address) {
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
function quotes() {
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

describe("H6 scenario 5: RPC accepts the payment, the acknowledgement is lost (local Anvil)", () => {
  it("recovers the original requestId/txHash across restarts: one Receipt, one Transfer, one ownerSpent increment, one delivery", async () => {
    const claude = fx.accounts.claude.address;
    const before = await chain(claude);
    const quotesBefore = quoteRequests;
    const rowsBefore = quotes().length;
    const sendsBefore = proxy.stats().sendRawForwarded;

    // process 1: the upstream accepts the signed transaction, the ack is dropped; explorer indexing is delayed
    explorer.mode = "not_found";
    const p1 = agentFor(fx.accounts.claude, "claude");
    proxy.dropSendAcks(1);
    const err = (await p1.agent.payAndCall("/v1/market-data/ETH").catch((e) => e)) as PaymentRefused;
    const pending = PaymentOutcomeSchema.parse(err.outcome);
    expect(pending).toMatchObject({
      status: "pending",
      reasonCode: "broadcast_unknown",
      doNotSubmitAnotherPayment: true,
    });
    const requestId = pending.requestId as Hex;
    const txHash = pending.txHash as Hex;
    expect(proxy.stats().acksDropped).toBeGreaterThanOrEqual(1);
    expect((await fx.publicClient.getTransactionReceipt({ hash: txHash })).status).toBe("success");
    p1.close(); // process 1 crashes

    // process 2 (Agent) and a restarted Provider; the explorer is STILL lagging: pending, not delivered
    await stopProvider();
    await startProvider();
    const p2 = agentFor(fx.accounts.claude, "claude");
    const stillPending = (await p2.agent.payAndCall("/v1/market-data/ETH").catch((e) => e)) as PaymentRefused;
    expect(PaymentOutcomeSchema.parse(stillPending.outcome)).toMatchObject({
      status: "pending",
      doNotSubmitAnotherPayment: true,
    });
    expect(p2.agent.journal.unresolved(claude)[0]).toMatchObject({
      requestId,
      txHash,
      state: "rpc_verified",
      reason: "provider_settlement_evidence_pending",
    });
    expect(quotes().find((q) => q.request_id === requestId)?.status).toBe("issued");
    p2.close();

    // process 3: explorer catches up; delivery of the ORIGINAL payment
    explorer.mode = "agree";
    const p3 = agentFor(fx.accounts.claude, "claude");
    const out = await p3.agent.payAndCall("/v1/market-data/ETH");
    expect(out.recovered).toBe(true);
    expect(out.audit.requestId.toLowerCase()).toBe(requestId);
    expect(out.audit.transactionHash.toLowerCase()).toBe(txHash);
    expect(out.audit.settlementEvidence?.explorer.status).toBe("agree");

    // exactly-once
    const after = await chain(claude);
    expect(after.receipts.length - before.receipts.length).toBe(1);
    const newTransfers = after.transfers.slice(before.transfers.length);
    expect(newTransfers).toHaveLength(1);
    expect(newTransfers[0]?.transactionHash).toBe(txHash);
    expect(newTransfers[0]?.args.value).toBe(fx.price);
    expect(after.ownerSpent - before.ownerSpent).toBe(fx.price);
    expect(after.nonce - before.nonce).toBe(1);
    expect(proxy.stats().sendRawForwarded - sendsBefore).toBe(1); // never rebroadcast or re-signed
    expect(quoteRequests - quotesBefore).toBe(1); // no re-quote
    const rows = quotes();
    expect(rows.length - rowsBefore).toBe(1); // no new requestId
    expect(rows.filter((r) => r.request_id === requestId && r.status === "delivered")).toEqual([
      { request_id: requestId, status: "delivered", tx_hash: txHash },
    ]);

    // persistent recovery evidence; lag and the lost ack are NOT disagreements
    expect(p3.ledger.recoveries(requestId)).toMatchObject([
      { txHash, fromState: "broadcast_unknown", toState: "delivered", method: "receipt_by_original_tx_hash" },
    ]);
    expect(p3.ledger.list()).toEqual([]);
    expect(providerLedger.list()).toEqual([]);
    expect(p3.agent.journal.transitions(requestId).map((t) => t.to)).toEqual([
      "quoted",
      "validated",
      "simulated",
      "signed",
      "broadcast_unknown",
      "confirmed",
      "rpc_verified",
      // held in rpc_verified while explorer evidence was pending (reason change is journaled, state unchanged)
      "rpc_verified",
      "delivered",
    ]);
    p3.close();

    // restart safety of the evidence itself
    const reopened = new DisagreementLedger(join(dir, "disagreements-claude.sqlite"));
    expect(reopened.recoveries(requestId)).toHaveLength(1);
    reopened.close();
  }, 120_000);
});

describe("H6 disagreements: confirmed conflicts are recorded, decisions stay fail-closed", () => {
  it("RPC vs explorer mismatch: Provider records rpc_vs_explorer; the Agent does NOT record legitimate H5 withholding; resolution never pays", async () => {
    const codex = fx.accounts.codex.address;
    const before = await chain(codex);
    explorer.mode = "tamper_amount";
    const a = agentFor(fx.accounts.codex, "codex");
    const err = (await a.agent.payAndCall("/v1/market-data/BTC").catch((e) => e)) as PaymentRefused;
    expect(PaymentOutcomeSchema.parse(err.outcome).status).toBe("reconciliation_required");
    const [row] = a.agent.journal.unresolved(codex);
    const { requestId, txHash } = row as { requestId: string; txHash: string };

    const [pd] = providerLedger.list({ requestId });
    expect(pd).toMatchObject({
      type: "rpc_vs_explorer",
      requestId,
      txHash,
      chainId: fx.cfg.chainId,
      recordedBy: "provider-api",
      reasonCode: "explorer_mismatch",
      status: "unresolved",
    });
    expect(pd?.sources).toEqual([
      { role: "expected", kind: "rpc", identity: new URL(fx.cfg.rpcUrl).origin },
      { role: "observed", kind: "explorer", identity: explorer.origin },
    ]);
    const amount = pd?.fields.find((f) => f.field === "receipt.amount");
    expect(amount).toEqual({ field: "receipt.amount", expected: "10000", observed: "10001" });
    expect(pd?.fields.map((f) => f.field)).toContain("logs.data");

    // The Provider legitimately withheld under H5: that is withholding, not a Provider-vs-chain conflict.
    expect(a.ledger.list({ requestId })).toEqual([]);
    expect(row?.reason).toBe("provider_rejected_claim:settlement_evidence_disagreement");

    // resolving the disagreement appends history and authorizes nothing: the payment stays held
    const res = providerLedger.resolve(pd?.id as string, {
      resolution: "operator_review",
      resolvedBy: "test",
    });
    expect(res.authorizesPayment).toBe(false);
    explorer.mode = "agree";
    await a.agent.payAndCall("/v1/market-data/BTC").catch(() => undefined);
    expect(a.agent.journal.unresolved(codex)[0]?.state).toBe("reconciliation_required");
    expect((await chain(codex)).receipts.length - before.receipts.length).toBe(1);
    expect(quotes().find((q) => q.request_id === requestId)?.status).toBe("issued");
    expect(providerLedger.list({ requestId })[0]?.resolutions).toHaveLength(1);
    a.close();
  }, 120_000);

  it("a client claim that the chain contradicts is agent_claim_vs_chain; a policy denial is not recorded", async () => {
    // a fresh quote, claimed with a REAL payment transaction that pays a different requestId
    const q = await fetch(`${providerUrl}/v1/market-data/SOL`);
    const { requirement } = (await q.json()) as { requirement: { requestId: Hex } };
    const paidElsewhere = providerLedger.list().find((d) => d.type === "rpc_vs_explorer")?.txHash as Hex;
    const before = providerLedger.list().length;
    const r = await fetch(`${providerUrl}/v1/market-data/SOL`, {
      headers: {
        [PAYMENT_HEADERS.requestId]: requirement.requestId,
        [PAYMENT_HEADERS.txHash]: paidElsewhere,
      },
    });
    expect(r.status).toBe(402);
    expect(((await r.json()) as { error: string }).error).toBe("payment_verification_failed");
    const [d] = providerLedger.list({ requestId: requirement.requestId });
    expect(d).toMatchObject({
      type: "agent_claim_vs_chain",
      reasonCode: "payment_verification_failed",
      txHash: paidElsewhere,
    });
    // the claimant is an unauthenticated HTTP client, never attributed to the transaction's sender
    expect(d?.sources[0]).toEqual({
      role: "expected",
      kind: "agent",
      identity: "http-claimant:unauthenticated",
    });
    expect(d?.fields.find((f) => f.field === "request_id")?.expected).toBe(
      requirement.requestId.toLowerCase(),
    );

    // ordinary denials (unknown requestId) and malformed headers are not disagreements
    const unknown = await fetch(`${providerUrl}/v1/market-data/SOL`, {
      headers: {
        [PAYMENT_HEADERS.requestId]: `0x${"ee".repeat(32)}`,
        [PAYMENT_HEADERS.txHash]: paidElsewhere,
      },
    });
    expect(unknown.status).toBe(400);
    expect(providerLedger.list().length).toBe(before + 1);
  }, 60_000);

  it("a malformed / misconfigured explorer fails closed without being recorded as a disagreement", async () => {
    explorer.mode = "malformed";
    const before = providerLedger.list().length;
    const a = agentFor(fx.accounts.claude, "claude-malformed");
    const err = (await a.agent.payAndCall("/v1/market-data/ADA").catch((e) => e)) as PaymentRefused;
    expect(PaymentOutcomeSchema.parse(err.outcome).status).toBe("reconciliation_required");
    expect(providerLedger.list().length).toBe(before); // a broken source is not a conflicting observation
    expect(a.ledger.list()).toEqual([]); // the Provider's withholding is not a Provider-vs-chain conflict
    explorer.mode = "agree";
    a.close();
  }, 60_000);
});

describe("H6: genuine provider_vs_chain, observable ledger failures, ack-drop semantics", () => {
  it("a Provider claiming the chain shows no valid payment (the Agent verified it) is provider_vs_chain with concrete values", async () => {
    explorer.mode = "agree";
    const claude = fx.accounts.claude.address;
    // a Provider that misreads the chain: every claim answer is rewritten to payment_verification_failed
    const lying: typeof fetch = async (input, init) => {
      const r = await countingFetch(input, init);
      if (!new Headers(init?.headers).has(PAYMENT_HEADERS.requestId)) return r;
      return new Response(
        JSON.stringify({
          error: "payment_verification_failed",
          checks: [{ id: "amount", ok: false, detail: "receipt 1, expected 10000" }],
        }),
        { status: 402, headers: { "content-type": "application/json" } },
      );
    };
    const audits = new AuditStore(join(dir, "mcp-liar.sqlite"));
    const ledger = new DisagreementLedger(join(dir, "disagreements-liar.sqlite"));
    const agent = new ProofMeterAgent({
      capability: "owner_live",
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      signer: injectedAccountSigner(fx.accounts.claude),
      runtime: "claude-liar",
      providerUrl,
      audits,
      fetchImpl: lying,
      claimRetries: 0,
      disagreements: ledger,
    });
    const err = (await agent.payAndCall("/v1/market-data/XRP").catch((e) => e)) as PaymentRefused;
    expect(PaymentOutcomeSchema.parse(err.outcome).status).toBe("reconciliation_required");
    const [d] = ledger.list();
    expect(d).toMatchObject({
      type: "provider_vs_chain",
      reasonCode: "provider_rejected_claim:payment_verification_failed",
      recordedBy: "mcp-agent:claude-liar",
    });
    expect(d?.sources.map((x) => x.kind)).toEqual(["rpc", "provider"]);
    expect(d?.fields).toEqual([
      {
        field: "provider.check.amount",
        expected: "pass (the agent's own chain read verified this payment)",
        observed: "receipt 1, expected 10000",
      },
    ]);
    expect(agent.journal.unresolved(claude)[0]?.state).toBe("reconciliation_required");
    audits.close();
    ledger.close();
  }, 60_000);

  it("a ledger write failure is observable but never changes the decision", async () => {
    await stopProvider();
    const broken = {
      record: (): string => {
        throw new Error("disk full");
      },
    };
    provider = buildProviderApp({
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      serviceId: fx.serviceId,
      dbPath: providerDb(),
      explorer,
      disagreements: broken,
    });
    await provider.listen({ port: providerPort, host: "127.0.0.1" });
    explorer.mode = "tamper_amount";
    const health = async () =>
      ((await (await fetch(`${providerUrl}/health`)).json()) as { ledgerWriteFailures: number })
        .ledgerWriteFailures;
    const h0 = await health();
    // re-claim codex's held BTC payment: H5 still disagrees → 409, nothing delivered, the failure is counted
    const db = new DatabaseSync(join(dir, "mcp-codex.sqlite"), { readOnly: true });
    const held = db
      .prepare(
        "SELECT request_id, tx_hash, resource FROM payment_journal WHERE state = 'reconciliation_required'",
      )
      .get() as { request_id: string; tx_hash: string; resource: string };
    db.close();
    const before = await chain(fx.accounts.codex.address);
    const claim = await fetch(`${providerUrl}${held.resource}`, {
      headers: { [PAYMENT_HEADERS.requestId]: held.request_id, [PAYMENT_HEADERS.txHash]: held.tx_hash },
    });
    expect(claim.status).toBe(409);
    expect(await health()).toBe(h0 + 1);
    expect(quotes().find((q) => q.request_id === held.request_id)?.status).toBe("issued");
    expect((await chain(fx.accounts.codex.address)).receipts.length).toBe(before.receipts.length);
    explorer.mode = "agree";
    await provider.close();
    providerLedger = new DisagreementLedger(join(dir, "provider-disagreements.sqlite"));
    provider = buildProviderApp({
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      serviceId: fx.serviceId,
      dbPath: providerDb(),
      explorer,
      disagreements: providerLedger,
    });
    await provider.listen({ port: providerPort, host: "127.0.0.1" });
  }, 60_000);

  it("the proxy drops ONLY a successful acceptance: an upstream rejection reaches the caller", async () => {
    proxy.dropSendAcks(1);
    const before = proxy.stats();
    const r = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_sendRawTransaction",
        params: ["0xdeadbeef"],
      }),
    });
    const j = (await r.json()) as { error?: unknown };
    expect(j.error).toBeDefined();
    expect(proxy.stats().acksDropped).toBe(before.acksDropped);
    proxy.dropSendAcks(0);
  }, 30_000);
});
