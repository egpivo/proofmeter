/**
 * PR #14 adversarial round (R1-R4). Every critical path runs against a real local anvil: real signed
 * transactions, real reverts, real nonce replacement, anvil snapshot/revert as a reorganisation, and
 * anvil's `finalized` tag (latest - 64) as the finality source. Nothing here touches Aevum.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  AuditStore,
  bindSessionDatabase,
  injectedAccountSigner,
  PaymentJournal,
  PaymentRefused,
  ProofMeterAgent,
} from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import { PAYMENT_HEADERS, policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import { type Anvil, deployFixture, ephemeralAccount, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import {
  type Abi,
  type Account,
  type Address,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  http,
  keccak256,
  type PublicClient,
  parseEther,
  sha256,
  toBytes,
} from "viem";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PRICE = 100n;
let anvil: Anvil;
let fx: Fixture;
let provider: FastifyInstance;
let providerUrl: string;
let dir: string;
let test: ReturnType<typeof createTestClient>;
let quoteRequests = 0;
const countingFetch: typeof fetch = async (input, init) => {
  if (!new Headers(init?.headers).has(PAYMENT_HEADERS.requestId)) quoteRequests++;
  return fetch(input, init);
};
const providerDb = () => join(dir, "provider.sqlite");

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, {
    price: PRICE,
    perTxCap: 1_000n,
    sessionCap: 100_000n,
    ownerCap: 1_000_000n,
    deposit: 1_000_000n,
    mint: 2_000_000n,
    velocityCap: 1_000_000n,
  });
  test = createTestClient({ chain: foundry, mode: "anvil", transport: http(anvil.rpcUrl) });
  dir = mkdtempSync(join(tmpdir(), "proofmeter-adversarial-"));
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: providerDb(),
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  await provider?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ helpers
/** A fresh funded session key per test, so caps, nonces and journals never interact across tests. */
async function newSession(): Promise<Account> {
  const a = ephemeralAccount();
  await test.setBalance({ address: a.address, value: parseEther("10") });
  const now = (await fx.publicClient.getBlock()).timestamp;
  await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi as Abi, "createSession", [
    a.address,
    1_000n,
    100_000n,
    now + 30n * 86400n,
    [fx.serviceId],
  ]);
  return a;
}

function agentFor(
  acct: Account,
  dbFile: string,
  o: Partial<ConstructorParameters<typeof ProofMeterAgent>[0]> = {},
) {
  const audits = new AuditStore(join(dir, dbFile));
  const agent = new ProofMeterAgent({
    capability: "owner_live",
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    signer: injectedAccountSigner(acct),
    runtime: "adv",
    providerUrl,
    audits,
    fetchImpl: countingFetch,
    claimRetries: 2,
    receiptTimeoutMs: 5_000,
    ...o,
  });
  return { agent, audits };
}

async function quote(resource: string) {
  const r = await fetch(new URL(resource, providerUrl));
  return (
    (await r.json()) as {
      requirement: { requestId: Hex; serviceVersion: number; amountRaw: string; payee: string };
    }
  ).requirement;
}

/** Signs PolicyVault.pay locally (test key). `amount` != price makes it revert on-chain. */
async function signPay(
  acct: Account,
  o: { requestId: Hex; amount?: bigint; nonce: number; gasPrice?: bigint; version?: number },
): Promise<{ raw: Hex; hash: Hex }> {
  const w = createWalletClient({ account: acct, chain: foundry, transport: http(anvil.rpcUrl) });
  const data = encodeFunctionData({
    abi: policyVaultAbi,
    functionName: "pay",
    args: [fx.serviceId, o.requestId, o.amount ?? PRICE, o.version ?? 1, ZERO_ATTESTATION, "0x"],
  });
  const raw = await w.signTransaction({
    account: acct,
    chain: foundry,
    to: fx.cfg.vault,
    data,
    gas: 400_000n,
    gasPrice: o.gasPrice ?? (await fx.publicClient.getGasPrice()) * 2n,
    nonce: o.nonce,
    type: "legacy",
  } as never);
  return { raw, hash: keccak256(raw) };
}
const broadcast = (raw: Hex) => fx.publicClient.sendRawTransaction({ serializedTransaction: raw });

/** Journal left by a crashed process: a real quote, then a signed row with the given evidence. */
async function seedRow(
  dbFile: string,
  acct: Account,
  resource: string,
  q: Awaited<ReturnType<typeof quote>>,
  e: { txHash: Hex; nonce: number; signBlock: bigint },
) {
  const audits = new AuditStore(join(dir, dbFile));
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
    txHash: e.txHash,
    nonce: e.nonce,
    signBlock: e.signBlock.toString(),
  });
  j.transition(q.requestId, ["signed"], "broadcast_unknown", { reason: "broadcast_unknown" });
  audits.close();
}

const finalize = () => test.mine({ blocks: 70 }); // anvil: finalized = latest - 64
const used = (rid: Hex) =>
  fx.publicClient.readContract({
    address: fx.cfg.vault,
    abi: policyVaultAbi,
    functionName: "isRequestIdUsed",
    args: [rid],
  });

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
const receiptsFor = (rid: Hex) =>
  fx.publicClient.getContractEvents({
    address: fx.cfg.vault,
    abi: policyVaultAbi,
    eventName: "Receipt",
    args: { requestId: rid },
    fromBlock: fx.cfg.deploymentBlock,
  });
function providerRow(rid: string) {
  const db = new DatabaseSync(providerDb(), { readOnly: true });
  try {
    return db.prepare("SELECT status, tx_hash FROM quotes WHERE request_id = ?").get(rid.toLowerCase()) as
      | { status: string; tx_hash: string | null }
      | undefined;
  } finally {
    db.close();
  }
}
const refusal = (p: Promise<unknown>) => p.then(() => undefined).catch((e) => e as PaymentRefused);

/** Seeds a session whose single journaled attempt for `resource` is a mined, REVERTED pay. */
async function revertedAttempt(resource: string, dbFile: string) {
  const acct = await newSession();
  const q = await quote(resource);
  const nonce = await fx.publicClient.getTransactionCount({ address: acct.address });
  const signBlock = await fx.publicClient.getBlockNumber();
  const bad = await signPay(acct, { requestId: q.requestId, amount: PRICE + 1n, nonce }); // PriceMismatch
  await seedRow(dbFile, acct, resource, q, { txHash: bad.hash, nonce, signBlock });
  await broadcast(bad.raw);
  const rc = await fx.publicClient.waitForTransactionReceipt({ hash: bad.hash });
  expect(rc.status).toBe("reverted");
  return { acct, q, bad, nonce };
}

// ------------------------------------------------------------------ R1
describe("R1: reverted transactions release the hold only after finality, with the original requestId", () => {
  it("reverted receipt without finality stays unresolved and blocks every new quote", async () => {
    const { acct, q, bad } = await revertedAttempt("/v1/market-data/ETH", "r1-nofinal.sqlite");
    const { agent, audits } = agentFor(acct, "r1-nofinal.sqlite");
    const quotes = quoteRequests;
    const open = await agent.reconcilePending();
    expect(open).toEqual([
      { requestId: q.requestId.toLowerCase(), state: "reverted", txHash: bad.hash.toLowerCase() },
    ]);
    expect(agent.journal.get(q.requestId)?.reason).toBe("reverted_awaiting_finality");
    const same = await refusal(agent.payAndCall("/v1/market-data/ETH"));
    expect(same?.outcome).toMatchObject({
      status: "pending",
      transactionState: "reverted",
      doNotSubmitAnotherPayment: true,
      requestId: q.requestId.toLowerCase(),
      txHash: bad.hash.toLowerCase(),
    });
    const other = await refusal(agent.payAndCall("/v1/market-data/BTC"));
    expect(other?.outcome.reasonCode).toBe("unresolved_payment_exists");
    expect(quoteRequests).toBe(quotes);
    audits.close();
  }, 60_000);

  it("a reverted receipt that is reorganised away never releases the lock", async () => {
    const acct = await newSession();
    const resource = "/v1/market-data/SOL";
    const q = await quote(resource);
    const nonce = await fx.publicClient.getTransactionCount({ address: acct.address });
    const signBlock = await fx.publicClient.getBlockNumber();
    const bad = await signPay(acct, { requestId: q.requestId, amount: PRICE + 1n, nonce });
    await seedRow("r1-reorg.sqlite", acct, resource, q, { txHash: bad.hash, nonce, signBlock });
    const snap = await test.snapshot();
    await broadcast(bad.raw);
    await fx.publicClient.waitForTransactionReceipt({ hash: bad.hash });
    const { agent, audits } = agentFor(acct, "r1-reorg.sqlite");
    await agent.reconcilePending();
    expect(agent.journal.get(q.requestId)?.state).toBe("reverted");
    await test.revert({ id: snap }); // reorganisation: the reverted inclusion disappears
    await finalize();
    const open = await agent.reconcilePending();
    expect(open[0]?.state).toBe("broadcast_unknown");
    const states = agent.journal.transitions(q.requestId).map((t) => t.to);
    expect(states).not.toContain("retry_ready");
    expect(states).not.toContain("rejected");
    expect(agent.journal.transitions(q.requestId).some((t) => t.note === "receipt_disappeared")).toBe(true);
    const quotes = quoteRequests;
    expect((await refusal(agent.payAndCall("/v1/market-data/BTC")))?.outcome.status).toBe("pending");
    expect(quoteRequests).toBe(quotes);
    audits.close();
  }, 60_000);

  it("final revert + unused requestId: restart, then retry with the ORIGINAL requestId; exactly one payment", async () => {
    const resource = "/v1/market-data/ADA";
    const { acct, q, bad } = await revertedAttempt(resource, "r1-retry.sqlite");
    const before = await chainState(acct.address);
    // process 1 sees the revert (not final yet) and exits
    const p1 = agentFor(acct, "r1-retry.sqlite");
    await p1.agent.reconcilePending();
    expect(p1.agent.journal.get(q.requestId)?.state).toBe("reverted");
    p1.audits.close();
    await finalize();
    // process 2 (restart): startup reconciliation proves non-payment, keeps the requestId
    const p2 = agentFor(acct, "r1-retry.sqlite");
    const open = await p2.agent.reconcilePending();
    expect(open[0]).toMatchObject({ requestId: q.requestId.toLowerCase(), state: "retry_ready" });
    const quotes = quoteRequests;
    const res = await p2.agent.payAndCall(resource);
    expect(quoteRequests).toBe(quotes); // no new quote
    expect(res.recovered).toBe(true);
    expect(res.audit.requestId.toLowerCase()).toBe(q.requestId.toLowerCase());
    expect(res.outcome.status).toBe("delivered");
    const attempts = p2.agent.journal.attempts(q.requestId);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      txHash: bad.hash.toLowerCase(),
      receiptStatus: "reverted",
      outcome: "reverted_final",
    });
    expect(attempts[1]?.txHash).toBe(res.audit.transactionHash.toLowerCase());
    expect(attempts[1]?.receiptStatus).toBe("success");
    const after = await chainState(acct.address);
    expect(after.receipts.length - before.receipts.length).toBe(1);
    expect(after.ownerSpent - before.ownerSpent).toBe(PRICE);
    expect(after.nonce - before.nonce).toBe(1);
    expect((await receiptsFor(q.requestId)).length).toBe(1);
    expect(providerRow(q.requestId)?.status).toBe("delivered");
    const path = p2.agent.journal.transitions(q.requestId).map((t) => t.to);
    expect(path).toEqual([
      "quoted",
      "validated",
      "simulated",
      "signed",
      "broadcast_unknown",
      "reverted",
      "retry_ready",
      "validated",
      "simulated",
      "signed",
      "pending",
      "confirmed",
      "rpc_verified",
      "delivered",
    ]);
    p2.audits.close();
  }, 90_000);

  it("a requestId consumed after the revert never permits another payment", async () => {
    const resource = "/v1/market-data/XRP";
    const { acct, q, nonce } = await revertedAttempt(resource, "r1-used.sqlite");
    // someone with the session key pays the same requestId outside this journal
    const good = await signPay(acct, { requestId: q.requestId, nonce: nonce + 1 });
    await broadcast(good.raw);
    await fx.publicClient.waitForTransactionReceipt({ hash: good.hash });
    await finalize();
    const { agent, audits } = agentFor(acct, "r1-used.sqlite");
    const quotes = quoteRequests;
    const err = await refusal(agent.payAndCall(resource));
    expect(err?.outcome).toMatchObject({
      status: "reconciliation_required",
      reasonCode: "request_id_used_after_revert",
    });
    expect(await refusal(agent.payAndCall("/v1/market-data/BTC"))).toBeInstanceOf(PaymentRefused);
    expect(quoteRequests).toBe(quotes);
    expect((await receiptsFor(q.requestId)).length).toBe(1); // only the outside payment
    expect(agent.journal.attempts(q.requestId)).toHaveLength(1); // we never signed again
    audits.close();
  }, 60_000);
});

// ------------------------------------------------------------------ R2
describe("R2: nonce advancement alone never declares a payment not accepted", () => {
  /** A signed but never-broadcast payment journaled as broadcast_unknown (raw bytes kept only by the test). */
  async function ghost(resource: string, dbFile: string) {
    const acct = await newSession();
    const q = await quote(resource);
    const nonce = await fx.publicClient.getTransactionCount({ address: acct.address });
    const signBlock = await fx.publicClient.getBlockNumber();
    const tx = await signPay(acct, { requestId: q.requestId, nonce });
    await seedRow(dbFile, acct, resource, q, { txHash: tx.hash, nonce, signBlock });
    return { acct, q, tx, nonce };
  }

  it("nonce unchanged -> pending", async () => {
    const { acct, q } = await ghost("/v1/market-data/ETH", "r2-same.sqlite");
    await finalize();
    const { agent, audits } = agentFor(acct, "r2-same.sqlite");
    expect((await agent.reconcilePending())[0]).toMatchObject({
      requestId: q.requestId.toLowerCase(),
      state: "broadcast_unknown",
    });
    audits.close();
  }, 60_000);

  it("nonce advanced with no identifiable consuming transaction -> pending", async () => {
    const { acct, q, nonce } = await ghost("/v1/market-data/ETH", "r2-setnonce.sqlite");
    await test.mine({ blocks: 1 });
    await test.setNonce({ address: acct.address, nonce: nonce + 1 }); // nonce moves, no transaction
    await finalize();
    const { agent, audits } = agentFor(acct, "r2-setnonce.sqlite");
    await agent.reconcilePending();
    expect(agent.journal.get(q.requestId)).toMatchObject({
      state: "broadcast_unknown",
      reason: "nonce_consumer_unidentified",
    });
    audits.close();
  }, 60_000);

  it("another transaction consumes the nonce: pending until final, then retry with the original requestId", async () => {
    const resource = "/v1/market-data/BTC";
    const { acct, q, tx, nonce } = await ghost(resource, "r2-replaced.sqlite");
    const w = createWalletClient({ account: acct, chain: foundry, transport: http(anvil.rpcUrl) });
    const other = await w.sendTransaction({
      account: acct,
      chain: foundry,
      to: acct.address,
      value: 0n,
      nonce,
    });
    await fx.publicClient.waitForTransactionReceipt({ hash: other });
    const { agent, audits } = agentFor(acct, "r2-replaced.sqlite");
    await agent.reconcilePending();
    expect(agent.journal.get(q.requestId)).toMatchObject({
      state: "broadcast_unknown",
      reason: "nonce_consumed_awaiting_finality",
    });
    await finalize();
    await agent.reconcilePending();
    expect(agent.journal.get(q.requestId)).toMatchObject({
      state: "retry_ready",
      reason: `nonce_consumed_by_other_tx:${other.toLowerCase()}`,
    });
    expect(agent.journal.attempts(q.requestId)[0]?.outcome).toBe(
      `rejected:nonce_consumed_by:${other.toLowerCase()}`,
    );
    const quotes = quoteRequests;
    const res = await agent.payAndCall(resource);
    expect(quoteRequests).toBe(quotes);
    expect(res.audit.requestId.toLowerCase()).toBe(q.requestId.toLowerCase());
    expect(res.audit.transactionHash.toLowerCase()).not.toBe(tx.hash.toLowerCase());
    expect((await receiptsFor(q.requestId)).length).toBe(1);
    audits.close();
  }, 90_000);

  it("the original transaction found in a later reconciliation wins; no other payment", async () => {
    const resource = "/v1/market-data/SOL";
    const { acct, q, tx } = await ghost(resource, "r2-late.sqlite");
    const { agent, audits } = agentFor(acct, "r2-late.sqlite");
    await agent.reconcilePending();
    expect(agent.journal.get(q.requestId)?.state).toBe("broadcast_unknown");
    await broadcast(tx.raw); // the original bytes surface late (e.g. another node's mempool)
    await fx.publicClient.waitForTransactionReceipt({ hash: tx.hash });
    const before = await chainState(acct.address);
    const quotes = quoteRequests;
    const res = await agent.payAndCall(resource);
    expect(res.recovered).toBe(true);
    expect(res.audit.transactionHash.toLowerCase()).toBe(tx.hash.toLowerCase());
    expect(quoteRequests).toBe(quotes);
    const after = await chainState(acct.address);
    expect(after.nonce).toBe(before.nonce);
    expect(agent.journal.attempts(q.requestId)).toHaveLength(1);
    audits.close();
  }, 60_000);

  it("requestId used by a different transaction during reconciliation -> held, never rejected", async () => {
    const resource = "/v1/market-data/DOGE";
    const { acct, q, nonce } = await ghost(resource, "r2-used.sqlite");
    // same nonce, same requestId, different fee: a different hash consumes both nonce and requestId
    const rival = await signPay(acct, {
      requestId: q.requestId,
      nonce,
      gasPrice: (await fx.publicClient.getGasPrice()) * 3n,
    });
    await broadcast(rival.raw);
    await fx.publicClient.waitForTransactionReceipt({ hash: rival.hash });
    await finalize();
    const { agent, audits } = agentFor(acct, "r2-used.sqlite");
    const err = await refusal(agent.payAndCall(resource));
    expect(err?.outcome).toMatchObject({
      status: "reconciliation_required",
      reasonCode: "request_id_used_by_other_tx",
    });
    const path = agent.journal.transitions(q.requestId).map((t) => t.to);
    expect(path).not.toContain("rejected");
    expect(path).not.toContain("retry_ready");
    expect(await used(q.requestId)).toBe(true);
    audits.close();
  }, 60_000);
});

// ------------------------------------------------------------------ R3
describe("R3: one payment at a time per session across processes sharing the journal", () => {
  it("two agents, same session and journal, concurrent same and different resources: one quote, one signature", async () => {
    const acct = await newSession();
    await test.setAutomine(false);
    try {
      const a = agentFor(acct, "r3-shared.sqlite", { receiptTimeoutMs: 1_500 });
      const b = agentFor(acct, "r3-shared.sqlite", { receiptTimeoutMs: 1_500 });
      const c = agentFor(acct, "r3-shared.sqlite", { receiptTimeoutMs: 1_500 });
      const quotes = quoteRequests;
      const nonce0 = await fx.publicClient.getTransactionCount({
        address: acct.address,
        blockTag: "pending",
      });
      const results = await Promise.allSettled([
        a.agent.payAndCall("/v1/market-data/ETH"),
        b.agent.payAndCall("/v1/market-data/ETH"),
        c.agent.payAndCall("/v1/market-data/BTC"),
        a.agent.reconcilePending(),
      ]);
      expect(quoteRequests - quotes).toBe(1);
      expect(await fx.publicClient.getTransactionCount({ address: acct.address, blockTag: "pending" })).toBe(
        nonce0 + 1,
      );
      const rows = a.agent.journal.unresolved(acct.address);
      expect(rows).toHaveLength(1);
      expect(a.agent.journal.attempts(rows[0]?.requestId as string)).toHaveLength(1);
      for (const r of results.slice(0, 3)) {
        expect(r.status).toBe("rejected");
        const e = (r as PromiseRejectedResult).reason as PaymentRefused;
        expect(e.outcome.doNotSubmitAnotherPayment).toBe(true);
        expect(e.outcome.requestId).toBe(rows[0]?.requestId);
      }
      await test.mine({ blocks: 1 });
      await test.setAutomine(true);
      const res = await b.agent.payAndCall("/v1/market-data/ETH");
      expect(res.recovered).toBe(true);
      expect(res.audit.requestId.toLowerCase()).toBe(rows[0]?.requestId);
      expect(quoteRequests - quotes).toBe(1);
      for (const x of [a, b, c]) x.audits.close();
    } finally {
      await test.setAutomine(true);
    }
  }, 90_000);

  it("a killed process holding the lease blocks only until expiry; a live-but-expired holder is fenced out", async () => {
    const acct = await newSession();
    const db = join(dir, "r3-kill.sqlite");
    new AuditStore(db).close();
    const journalJs = fileURLToPath(new URL("../../../packages/mcp-server/dist/journal.js", import.meta.url));
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { DatabaseSync } from "node:sqlite";
         const { PaymentJournal } = await import(${JSON.stringify(journalJs)});
         const j = new PaymentJournal(new DatabaseSync(${JSON.stringify(db)}));
         if (!j.acquireLease(${JSON.stringify(acct.address)}, "child", 3000)) process.exit(2);
         console.log("held"); setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise<void>((res, rej) => {
      child.stdout?.on("data", (d) => String(d).includes("held") && res());
      child.once("exit", (c) => rej(new Error(`child exited ${c}`)));
    });
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    const quotes = quoteRequests;
    const early = agentFor(acct, "r3-kill.sqlite", { leaseWaitMs: 300 });
    const busy = await refusal(early.agent.payAndCall("/v1/market-data/ETH"));
    expect(busy?.outcome).toMatchObject({
      reasonCode: "session_busy",
      retryable: true,
      transactionState: "not_signed",
    });
    expect(quoteRequests).toBe(quotes);
    early.audits.close();
    // restart after the lease expired: proceeds normally
    const later = agentFor(acct, "r3-kill.sqlite", { leaseWaitMs: 10_000 });
    const res = await later.agent.payAndCall("/v1/market-data/ETH");
    expect(res.outcome.status).toBe("delivered");
    later.audits.close();

    // fencing: an owner whose lease expired (but is still running) cannot commit a quote or a signature
    const s2 = new AuditStore(join(dir, "r3-fence.sqlite"));
    const j = new PaymentJournal(s2.db);
    const sess = acct.address;
    expect(j.acquireLease(sess, "old", 60_000)).toBe(true);
    s2.db.exec("UPDATE session_leases SET expires_at_ms = 0");
    expect(j.acquireLease(sess, "new", 60_000)).toBe(true);
    const row = {
      requestId: `0x${"11".repeat(32)}`,
      session: sess,
      runtime: "x",
      resource: "/r",
      providerUrl,
      chainId: 31337,
      vault: fx.cfg.vault,
      serviceId: fx.serviceId,
      serviceVersion: 1,
      amountRaw: "100",
      payee: fx.accounts.payee.address,
    };
    expect(() => j.insertQuoted(row, "old")).toThrow(/not held/);
    j.insertQuoted(row, "new");
    j.transition(row.requestId, ["quoted"], "validated");
    j.transition(row.requestId, ["validated"], "simulated");
    expect(() =>
      j.transition(
        row.requestId,
        ["simulated"],
        "signed",
        { txHash: `0x${"22".repeat(32)}`, nonce: 0 },
        "old",
      ),
    ).toThrow(/not held/);
    expect(j.get(row.requestId)?.state).toBe("simulated");
    expect(j.attempts(row.requestId)).toHaveLength(0);
    s2.close();
  }, 90_000);

  it("R3-1: a stale lease holder paused mid-retry cannot mutate the new holder's retry row", async () => {
    const resource = "/v1/market-data/ETH";
    const db = "r3-stale-retry.sqlite";
    const { acct, q, bad } = await revertedAttempt(resource, db);
    await finalize();
    const prep = agentFor(acct, db);
    expect((await prep.agent.reconcilePending())[0]?.state).toBe("retry_ready");
    prep.audits.close();
    const before = await chainState(acct.address);

    /** Public client whose estimateContractGas parks until released (deterministic interleaving). */
    const gated = () => {
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const reached = new Promise<void>((r) => {
        entered = r;
      });
      const client = {
        ...fx.publicClient,
        estimateContractGas: async (args: Parameters<PublicClient["estimateContractGas"]>[0]) => {
          entered();
          await gate;
          return fx.publicClient.estimateContractGas(args);
        },
      } as PublicClient;
      return { client, release, reached };
    };
    const ga = gated();
    const gb = gated();
    const A = agentFor(acct, db, { publicClient: ga.client, leaseTtlMs: 600_000 });
    const B = agentFor(acct, db, { publicClient: gb.client, leaseTtlMs: 600_000, leaseWaitMs: 10_000 });

    // 1. A starts the retry and parks in estimateContractGas (row: validated, A holds the lease)
    const pA = A.agent.payAndCall(resource).then(
      (r) => ({ ok: true as const, r }),
      (e: PaymentRefused) => ({ ok: false as const, e }),
    );
    await ga.reached;
    expect(A.agent.journal.get(q.requestId)?.state).toBe("validated");
    // 2. A's lease expires while A is still alive (stalled)
    const raw = new DatabaseSync(join(dir, db));
    raw.exec("UPDATE session_leases SET expires_at_ms = 0");
    raw.close();
    // 3. B takes over and starts the SAME retry; it parks too (row: validated again, B holds the lease)
    const pB = B.agent.payAndCall(resource);
    await gb.reached;
    const rowB = B.agent.journal.get(q.requestId);
    expect(rowB?.state).toBe("validated");
    const historyAtB = B.agent.journal.transitions(q.requestId).length;
    // 4. resume A: every write it attempts is fenced out; it must not touch B's row
    ga.release();
    const a = await pA;
    expect(a.ok).toBe(false);
    const ea = (a as { e: PaymentRefused }).e;
    expect(ea.outcome).toMatchObject({ reasonCode: "session_busy", transactionState: "not_signed" });
    expect(B.agent.journal.get(q.requestId)?.state).toBe("validated");
    expect(B.agent.journal.transitions(q.requestId)).toHaveLength(historyAtB);
    // 5. resume B: it persists its signature and completes the payment with the original requestId
    gb.release();
    const res = await pB;
    expect(res.outcome.status).toBe("delivered");
    expect(res.audit.requestId.toLowerCase()).toBe(q.requestId.toLowerCase());
    const attempts = B.agent.journal.attempts(q.requestId);
    expect(attempts.map((x) => x.txHash)).toEqual([
      bad.hash.toLowerCase(),
      res.audit.transactionHash.toLowerCase(),
    ]);
    const after = await chainState(acct.address);
    expect(after.receipts.length - before.receipts.length).toBe(1);
    expect(after.transfers.length - before.transfers.length).toBe(1);
    expect(after.ownerSpent - before.ownerSpent).toBe(PRICE);
    expect(after.nonce - before.nonce).toBe(1);
    expect((await receiptsFor(q.requestId)).length).toBe(1);
    expect(providerRow(q.requestId)?.status).toBe("delivered");
    expect(B.agent.journal.get(q.requestId)?.state).toBe("delivered");
    A.audits.close();
    B.audits.close();
  }, 90_000);

  it("a second journal database for the same session is refused at startup", () => {
    const reg = join(dir, "registry");
    const sess = ephemeralAccount().address;
    bindSessionDatabase(reg, sess, join(dir, "a.sqlite"));
    expect(bindSessionDatabase(reg, sess, join(dir, "a.sqlite"))).toContain("a.sqlite");
    expect(() => bindSessionDatabase(reg, sess, join(dir, "b.sqlite"))).toThrow(/refusing to start/);
  });
});

// ------------------------------------------------------------------ R4
describe("R4: content integrity gates delivery", () => {
  type Tamper = (body: { data: unknown; audit: Record<string, unknown> }) => unknown;
  const tampering =
    (t: Tamper): typeof fetch =>
    async (input, init) => {
      const r = await countingFetch(input, init);
      if (!new Headers(init?.headers).has(PAYMENT_HEADERS.requestId) || r.status !== 200) return r;
      const body = (await r.json()) as { data: unknown; audit: Record<string, unknown> };
      return new Response(JSON.stringify(t(body)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
  const cases: Array<[string, Tamper, string]> = [
    [
      "provider returns modified data",
      (b) => ({ ...b, data: { ...(b.data as object), price: "0" } }),
      "audit_mismatch:content_sha256",
    ],
    [
      "valid payment but the audit's content hash disagrees",
      (b) => ({
        ...b,
        audit: {
          ...b.audit,
          deliveryMetadata: {
            ...(b.audit.deliveryMetadata as object),
            contentSha256: `0x${"00".repeat(32)}`,
          },
        },
      }),
      "audit_mismatch:content_sha256",
    ],
    ["malformed audit", (b) => ({ ...b, audit: { nope: true } }), "audit_mismatch:schema"],
  ];

  for (const [name, t, reason] of cases)
    it(`${name} -> no delivery, reconciliation hold survives restart, no new quote or signature`, async () => {
      const acct = await newSession();
      const db = `r4-${reason.replace(/\W/g, "")}-${name.length}.sqlite`;
      const { agent, audits } = agentFor(acct, db, { fetchImpl: tampering(t) });
      const before = await chainState(acct.address);
      const err = await refusal(agent.payAndCall("/v1/market-data/ETH"));
      expect(err).toBeInstanceOf(PaymentRefused);
      expect(err?.outcome).toMatchObject({
        status: "reconciliation_required",
        transactionState: "reconciliation_required",
        doNotSubmitAnotherPayment: true,
      });
      const row = agent.journal.get(err?.requestId as string);
      expect(row?.state).toBe("reconciliation_required");
      expect(row?.reason).toBe(reason);
      expect(row?.txHash).toBe(err?.txHash);
      expect(agent.journal.transitions(row?.requestId as string).map((x) => x.to)).not.toContain("delivered");
      expect(audits.listForSession(acct.address)).toHaveLength(0); // nothing accepted
      audits.close();
      // restart with an honest provider: the hold survives, nothing is paid or delivered again
      const again = agentFor(acct, db);
      const quotes = quoteRequests;
      const err2 = await refusal(again.agent.payAndCall("/v1/market-data/BTC"));
      expect(err2?.outcome.status).toBe("reconciliation_required");
      expect(err2?.outcome.requestId).toBe(row?.requestId);
      expect(quoteRequests).toBe(quotes);
      const after = await chainState(acct.address);
      expect(after.nonce - before.nonce).toBe(1);
      expect(after.receipts.length - before.receipts.length).toBe(1);
      again.audits.close();
    }, 60_000);

  // A lying Provider that keeps its response self-consistent: it recomputes contentSha256 over the data
  // it actually sends, so only binding to INDEPENDENT evidence (config, journal, chain) can catch it.
  // biome-ignore lint/suspicious/noExplicitAny: test mutates an untrusted response body
  type Body = { data: Record<string, unknown>; audit: Record<string, any> };
  const lying =
    (t: (b: Body) => void): typeof fetch =>
    async (input, init) => {
      const r = await countingFetch(input, init);
      if (!new Headers(init?.headers).has(PAYMENT_HEADERS.requestId) || r.status !== 200) return r;
      const b = (await r.json()) as Body;
      t(b);
      b.audit.deliveryMetadata.contentSha256 = sha256(toBytes(JSON.stringify(b.data)));
      return new Response(JSON.stringify(b), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
  const lies: Array<[string, (b: Body) => void, string[]]> = [
    [
      "wrong resource: ETH requested, BTC delivered",
      (b) => {
        b.data = { ...b.data, resource: "/v1/market-data/BTC", symbol: "BTC" };
        b.audit.deliveryMetadata.resource = "/v1/market-data/BTC";
      },
      ["resource", "data_resource"],
    ],
    [
      "falsified amountRaw",
      (b) => {
        b.audit.amountRaw = "1";
      },
      ["amount"],
    ],
    [
      "falsified payee",
      (b) => {
        b.audit.payee = "0x000000000000000000000000000000000000dEaD";
      },
      ["payee"],
    ],
    [
      "falsified chainId and vault",
      (b) => {
        b.audit.network.chainId = 1;
        b.audit.vault = "0x000000000000000000000000000000000000dEaD";
      },
      ["chain_id", "vault"],
    ],
    [
      "falsified matchingTokenTransfer.valueRaw",
      (b) => {
        b.audit.matchingTokenTransfer.valueRaw = "999999";
      },
      ["transfer_value"],
    ],
    [
      "falsified Receipt serviceVersion and sessionGeneration",
      (b) => {
        b.audit.serviceVersion = b.audit.serviceVersion + 1;
        b.audit.sessionGeneration = "99";
      },
      ["service_version", "session_generation"],
    ],
    [
      "mismatching data.resource only",
      (b) => {
        b.data = { ...b.data, resource: "/v1/market-data/BTC" };
      },
      ["data_resource"],
    ],
    [
      "missing data.resource",
      (b) => {
        delete b.data.resource;
      },
      ["data_resource"],
    ],
    [
      "null data",
      (b) => {
        b.data = null as unknown as Body["data"];
      },
      ["data_resource"],
    ],
    [
      "non-canonical amount (leading zero)",
      (b) => {
        b.audit.amountRaw = `0${b.audit.amountRaw}`;
      },
      ["amount"],
    ],
  ];
  for (const [name, t, expected] of lies)
    it(`lying Provider, ${name} -> held; no data, no verified audit, no new payment`, async () => {
      const acct = await newSession();
      const db = `r4-lie-${name.replace(/\W/g, "")}.sqlite`;
      const { agent, audits } = agentFor(acct, db, { fetchImpl: lying(t) });
      const before = await chainState(acct.address);
      const out = await agent.payAndCall("/v1/market-data/ETH").then(
        (r) => ({ ok: true as const, r }),
        (e: PaymentRefused) => ({ ok: false as const, e }),
      );
      expect(out.ok).toBe(false); // body.data never returned
      const err = (out as { e: PaymentRefused }).e;
      expect(err).toBeInstanceOf(PaymentRefused);
      expect(err.outcome).toMatchObject({
        status: "reconciliation_required",
        transactionState: "reconciliation_required",
        doNotSubmitAnotherPayment: true,
      });
      const row = agent.journal.get(err.requestId as string);
      expect(row?.state).toBe("reconciliation_required");
      const reasons = (row?.reason ?? "").replace(/^audit_mismatch:/, "").split(",");
      for (const x of expected) expect(reasons).toContain(x);
      expect(row?.txHash).toBe(err.txHash);
      expect(audits.listForSession(acct.address)).toHaveLength(0); // no authoritative audit stored
      expect(agent.journal.transitions(row?.requestId as string).map((x) => x.to)).not.toContain("delivered");
      const quotes = quoteRequests;
      const err2 = await refusal(agent.payAndCall("/v1/market-data/BTC"));
      expect(err2?.outcome.status).toBe("reconciliation_required");
      expect(quoteRequests).toBe(quotes);
      const after = await chainState(acct.address);
      expect(after.nonce - before.nonce).toBe(1);
      expect(after.receipts.length - before.receipts.length).toBe(1);
      expect(after.ownerSpent - before.ownerSpent).toBe(PRICE);
      audits.close();
    }, 60_000);

  it("valid audit and matching content hash -> delivered", async () => {
    const acct = await newSession();
    const { agent, audits } = agentFor(acct, "r4-ok.sqlite");
    const res = await agent.payAndCall("/v1/market-data/ETH");
    expect(res.outcome.status).toBe("delivered");
    expect(res.agentVerification.contentSha256Matches).toBe(true);
    expect(res.resource).toBeDefined();
    expect((res.resource as { resource?: string }).resource).toBe("/v1/market-data/ETH");
    expect(res.auditBinding?.independentlyBound).toContain("amountRaw");
    expect(res.auditBinding?.providerAsserted).toContain("verificationChecks");
    expect(res.auditBinding?.providerAsserted).toContain("schemaVersion");
    expect(res.auditBinding?.independentlyBound).not.toContain("schemaVersion");
    expect(audits.listForSession(acct.address)).toHaveLength(1);
    audits.close();
  }, 60_000);

  it("R3-2: a stale process cannot deliver after another process moved the payment to reconciliation_required", async () => {
    const acct = await newSession();
    const db = "r3-2-stale-delivery.sqlite";
    // A's claim parks after payment and Provider verification have succeeded, before it reads the response
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const reached = new Promise<void>((r) => {
      entered = r;
    });
    const gatedFetch: typeof fetch = async (input, init) => {
      const r = await countingFetch(input, init);
      if (new Headers(init?.headers).has(PAYMENT_HEADERS.requestId) && r.status === 200) {
        entered();
        await gate;
      }
      return r;
    };
    const A = agentFor(acct, db, { fetchImpl: gatedFetch });
    const before = await chainState(acct.address);
    const pA = A.agent.payAndCall("/v1/market-data/ETH").then(
      (r) => ({ ok: true as const, r }),
      (e: PaymentRefused) => ({ ok: false as const, e }),
    );
    await reached;
    const [row] = A.agent.journal.unresolved(acct.address);
    expect(row?.state).toBe("rpc_verified");
    // process B (own connection to the same journal) holds the payment for reconciliation
    const bStore = new AuditStore(join(dir, db));
    const jB = new PaymentJournal(bStore.db);
    expect(
      jB.transition(row?.requestId as string, ["rpc_verified"], "reconciliation_required", {
        reason: "operator_hold",
      }),
    ).toBe(true);
    bStore.close();
    // A resumes with an honest, fully valid response: its delivery must not commit
    release();
    const a = await pA;
    expect(a.ok).toBe(false); // the resource is never returned as delivered
    const err = (a as { e: PaymentRefused }).e;
    expect(err).toBeInstanceOf(PaymentRefused);
    expect(err.outcome).toMatchObject({
      status: "reconciliation_required",
      transactionState: "reconciliation_required",
      doNotSubmitAnotherPayment: true,
    });
    const final = A.agent.journal.get(row?.requestId as string);
    expect(final?.state).toBe("reconciliation_required");
    expect(final?.reason).toBe("operator_hold");
    expect(A.agent.journal.transitions(row?.requestId as string).map((x) => x.to)).not.toContain("delivered");
    expect(A.audits.listForSession(acct.address)).toHaveLength(0); // no audit persisted
    const after = await chainState(acct.address);
    expect(after.receipts.length - before.receipts.length).toBe(1);
    expect(after.ownerSpent - before.ownerSpent).toBe(PRICE);
    expect(after.nonce - before.nonce).toBe(1);
    A.audits.close();
  }, 60_000);
});
