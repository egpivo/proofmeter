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
import {
  AEVUM_TESTNET,
  AuditRecordSchema,
  ExplorerError,
  type ExplorerErrorKind,
  type ExplorerLog,
  PAYMENT_HEADERS,
  PaymentOutcomeSchema,
  policyVaultAbi,
  type SettlementExplorer,
} from "@proofmeter/shared";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import { type Account, type Address, erc20Abi, type Hex, type PublicClient } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * H5 on local Anvil: the Provider cross-verifies RPC settlement evidence against an explorer before delivery.
 * The explorer here is an index derived from Anvil itself, with switchable failure modes; the HTTP adapter and
 * every field-level mismatch are covered by packages/shared/test/explorer-settlement.test.ts.
 */
type Mode = "agree" | ExplorerErrorKind | "tamper_amount";
class AnvilExplorer implements SettlementExplorer {
  readonly origin = "https://explorer.anvil.test";
  readonly adapter = "anvil-index";
  mode: Mode = "agree";
  constructor(private readonly c: PublicClient) {}
  private gate() {
    if (this.mode !== "agree" && this.mode !== "tamper_amount") throw new ExplorerError(this.mode, this.mode);
  }
  async transaction(hash: Hex) {
    this.gate();
    const r = await this.c.getTransactionReceipt({ hash });
    return {
      hash,
      status: r.status === "success" ? ("ok" as const) : ("error" as const),
      result: r.status === "success" ? "success" : "Reverted",
      blockNumber: r.blockNumber,
      from: r.from,
      to: r.to,
    };
  }
  async logs(hash: Hex): Promise<ExplorerLog[]> {
    this.gate();
    const r = await this.c.getTransactionReceipt({ hash });
    return r.logs.map((l) => {
      let data = l.data;
      // tamper: the Receipt's amount word (word 2) reads 1 higher on the explorer
      if (this.mode === "tamper_amount" && l.topics.length === 4) {
        const w = data.slice(2 + 128, 2 + 192);
        const bumped = (BigInt(`0x${w}`) + 1n).toString(16).padStart(64, "0");
        data = `0x${data.slice(2, 2 + 128)}${bumped}${data.slice(2 + 192)}` as Hex;
      }
      return {
        address: l.address,
        logIndex: l.logIndex,
        topics: l.topics as Hex[],
        data,
        blockNumber: l.blockNumber,
        blockHash: l.blockHash,
        txHash: l.transactionHash,
      };
    });
  }
  async tokenTransfers(hash: Hex) {
    this.gate();
    const r = await this.c.getTransactionReceipt({ hash });
    const { parseEventLogs } = await import("viem");
    return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: r.logs }).map((t) => ({
      token: t.address,
      from: t.args.from,
      to: t.args.to,
      valueRaw: t.args.value,
      logIndex: t.logIndex,
      blockNumber: t.blockNumber,
      blockHash: t.blockHash,
      txHash: t.transactionHash,
    }));
  }
  async block(n: bigint) {
    this.gate();
    const b = await this.c.getBlock({ blockNumber: n });
    return { number: b.number, hash: b.hash };
  }
}

let anvil: Anvil;
let fx: Fixture;
let dir: string;
let explorer: AnvilExplorer;
let provider: FastifyInstance;
let providerUrl: string;
let providerPort = 0;
let blockHashOverride: Hex | undefined;
const providerDb = () => join(dir, "provider.sqlite");

/** RPC client whose second-and-later receipt reads can report a different block (reorg simulation). */
function clientWithBlockOverride(c: PublicClient): PublicClient {
  return new Proxy(c, {
    get(t, k, r) {
      if (k === "getTransactionReceipt")
        return async (a: { hash: Hex }) => {
          const rc = await t.getTransactionReceipt(a);
          return blockHashOverride ? { ...rc, blockHash: blockHashOverride } : rc;
        };
      return Reflect.get(t, k, r);
    },
  });
}

async function startProvider() {
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: clientWithBlockOverride(fx.publicClient),
    serviceId: fx.serviceId,
    dbPath: providerDb(),
    explorer,
  });
  // a restart keeps the same origin (the journal pins the Provider URL of the original quote)
  await provider.listen({ port: providerPort, host: "127.0.0.1" });
  providerPort = (provider.server.address() as AddressInfo).port;
  providerUrl = `http://127.0.0.1:${providerPort}`;
}

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, { ownerCap: 100_000n, sessionCap: 60_000n });
  dir = mkdtempSync(join(tmpdir(), "proofmeter-h5-"));
  explorer = new AnvilExplorer(fx.publicClient);
  await startProvider();
}, 120_000);

afterAll(async () => {
  await provider?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function agentFor(acct: Account, dbFile: string) {
  return new ProofMeterAgent({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    signer: injectedAccountSigner(acct),
    runtime: "claude",
    providerUrl,
    audits: new AuditStore(join(dir, dbFile)),
    claimRetries: 1,
  });
}

async function chain(session: Address) {
  const [receipts, ownerSpent, nonce] = await Promise.all([
    fx.publicClient.getContractEvents({
      address: fx.cfg.vault,
      abi: policyVaultAbi,
      eventName: "Receipt",
      args: { session },
      fromBlock: fx.cfg.deploymentBlock,
    }),
    fx.publicClient.readContract({ address: fx.cfg.vault, abi: policyVaultAbi, functionName: "ownerSpent" }),
    fx.publicClient.getTransactionCount({ address: session }),
  ]);
  return { receipts: receipts.length, ownerSpent, nonce };
}
function quote(requestId: string) {
  const db = new DatabaseSync(providerDb(), { readOnly: true });
  try {
    return db
      .prepare("SELECT status, tx_hash FROM quotes WHERE request_id = ?")
      .get(requestId.toLowerCase()) as { status: string; tx_hash: string | null } | undefined;
  } finally {
    db.close();
  }
}

describe("H5: Aevum requires explorer agreement", () => {
  it("the Provider refuses to start on Aevum without an explorer (no RPC-only fallback)", () => {
    expect(() =>
      buildProviderApp({
        cfg: AEVUM_TESTNET,
        publicClient: fx.publicClient,
        serviceId: fx.serviceId,
        dbPath: ":memory:",
      }),
    ).toThrow(/explorer/);
  });
});

describe("H5: pending explorer evidence holds the original payment and recovers", () => {
  it("explorer unavailable → pending, never delivered, no re-pay; recovers after a restart once available", async () => {
    const claude = fx.accounts.claude.address;
    const before = await chain(claude);
    explorer.mode = "unavailable";
    const a1 = agentFor(fx.accounts.claude, "mcp-claude-1.sqlite");
    const err = (await a1.payAndCall("/v1/market-data/ETH").catch((e) => e)) as PaymentRefused;
    const outcome = PaymentOutcomeSchema.parse(err.outcome);
    expect(outcome).toMatchObject({ status: "pending", doNotSubmitAnotherPayment: true });
    const [row] = a1.journal.unresolved(claude);
    expect(row).toMatchObject({ state: "rpc_verified", reason: "provider_settlement_evidence_pending" });
    const { requestId, txHash } = row as { requestId: string; txHash: string };
    expect(quote(requestId)).toEqual({ status: "issued", tx_hash: null }); // nothing delivered or settled
    const paid = await chain(claude);
    expect(paid.receipts).toBe(before.receipts + 1);

    // explorer still lagging (not indexed): a retry stays pending and pays nothing more
    explorer.mode = "not_found";
    expect((await a1.reconcilePending())[0]).toMatchObject({ requestId, txHash, state: "rpc_verified" });

    // restart BOTH processes (same Provider DB, same journal file); explorer catches up
    await provider.close();
    await startProvider();
    explorer.mode = "agree";
    const a2 = agentFor(fx.accounts.claude, "mcp-claude-1.sqlite");
    const res = await a2.payAndCall("/v1/market-data/ETH");
    expect(res.recovered).toBe(true);
    expect(res.audit.requestId.toLowerCase()).toBe(requestId.toLowerCase());
    expect(res.audit.transactionHash.toLowerCase()).toBe(txHash.toLowerCase());
    const se = AuditRecordSchema.parse(res.audit).settlementEvidence;
    expect(se).toMatchObject({
      explorer: { status: "agree", chainIdentity: "not_independently_verified", origin: explorer.origin },
      rpc: { recheckedBeforeDelivery: true },
    });
    expect(se?.interpretation).toMatch(/not consensus/);

    // exactly one payment, one logical delivery
    const after = await chain(claude);
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.ownerSpent - before.ownerSpent).toBe(fx.price);
    expect(after.nonce).toBe(before.nonce + 1);
    expect(quote(requestId)?.status).toBe("delivered");

    // idempotent replay: the same stored response, H5 provenance unchanged, nothing re-verified or re-paid
    const replay = await fetch(`${providerUrl}/v1/market-data/ETH`, {
      headers: { [PAYMENT_HEADERS.requestId]: requestId, [PAYMENT_HEADERS.txHash]: txHash },
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-proofmeter-idempotent-replay")).toBe("true");
    expect(((await replay.json()) as { audit: unknown }).audit).toEqual(res.audit);
    expect((await chain(claude)).receipts).toBe(after.receipts);
  }, 120_000);
});

describe("H5: disagreement and block identity changes fail closed", () => {
  it("a confirmed mismatch holds the paid request for reconciliation: no delivery, no second payment", async () => {
    const codex = fx.accounts.codex.address;
    const before = await chain(codex);
    explorer.mode = "tamper_amount";
    const a = agentFor(fx.accounts.codex, "mcp-codex.sqlite");
    const err = (await a.payAndCall("/v1/market-data/BTC").catch((e) => e)) as PaymentRefused;
    expect(PaymentOutcomeSchema.parse(err.outcome)).toMatchObject({
      status: "reconciliation_required",
      doNotSubmitAnotherPayment: true,
    });
    const [row] = a.journal.unresolved(codex);
    expect(row?.state).toBe("reconciliation_required");
    expect(row?.reason).toBe("provider_rejected_claim:settlement_evidence_disagreement");
    expect(quote(row?.requestId as string)?.status).toBe("issued");
    // a later call never re-quotes, re-signs or resends while the paid request is held
    explorer.mode = "agree";
    await a.payAndCall("/v1/market-data/BTC").catch(() => undefined);
    expect((await chain(codex)).receipts).toBe(before.receipts + 1);
  }, 120_000);

  it("the RPC receipt moving to another block between verification and delivery is pending, not delivered", async () => {
    const claude = fx.accounts.claude.address;
    const before = await chain(claude);
    explorer.mode = "agree";
    // verifyPayment's first receipt read is real; the pre-delivery recheck sees a different block hash
    let reads = 0;
    blockHashOverride = undefined;
    const orig = fx.publicClient.getTransactionReceipt.bind(fx.publicClient);
    const spy = new Proxy(fx.publicClient, {
      get(t, k, r) {
        if (k === "getTransactionReceipt")
          return async (x: { hash: Hex }) => {
            const rc = await orig(x);
            return ++reads % 2 === 0 ? { ...rc, blockHash: `0x${"ab".repeat(32)}` as Hex } : rc;
          };
        return Reflect.get(t, k, r);
      },
    });
    await provider.close();
    provider = buildProviderApp({
      cfg: fx.cfg,
      publicClient: spy,
      serviceId: fx.serviceId,
      dbPath: providerDb(),
      explorer,
    });
    await provider.listen({ port: providerPort, host: "127.0.0.1" });
    const a = agentFor(fx.accounts.claude, "mcp-claude-2.sqlite");
    const err = (await a.payAndCall("/v1/market-data/SOL").catch((e) => e)) as PaymentRefused;
    expect(PaymentOutcomeSchema.parse(err.outcome).status).toBe("pending");
    const [row] = a.journal.unresolved(claude);
    expect(row).toMatchObject({ state: "rpc_verified", reason: "provider_settlement_evidence_pending" });
    expect(quote(row?.requestId as string)?.status).toBe("issued");
    expect((await chain(claude)).receipts).toBe(before.receipts + 1);
  }, 120_000);
});

describe("H5: pre-delivery canonical block recheck", () => {
  /** Restarts the Provider (same DB and origin) on a client whose getBlock is replaced. */
  async function providerWithBlock(
    getBlock: (t: PublicClient, a: { blockNumber: bigint }) => Promise<unknown>,
  ) {
    await provider.close();
    const c = new Proxy(fx.publicClient, {
      get(t, k, r) {
        if (k === "getBlock") return (a: { blockNumber: bigint }) => getBlock(t, a);
        return Reflect.get(t, k, r);
      },
    });
    provider = buildProviderApp({
      cfg: fx.cfg,
      publicClient: c,
      serviceId: fx.serviceId,
      dbPath: providerDb(),
      explorer,
    });
    await provider.listen({ port: providerPort, host: "127.0.0.1" });
  }

  for (const [name, getBlock, reason, resource] of [
    [
      "same receipt blockHash but a different canonical block at that height",
      async (t: PublicClient, a: { blockNumber: bigint }) => ({
        ...(await t.getBlock(a)),
        hash: `0x${"cd".repeat(32)}`,
      }),
      "rpc_canonical_block_changed",
      "/v1/market-data/ADA",
    ],
    [
      "canonical block unavailable",
      async () => {
        throw new Error("block unavailable");
      },
      "rpc_canonical_block_unavailable",
      "/v1/market-data/DOT",
    ],
  ] as const)
    it(`${name} → pending, no delivery, no second payment; delivers once the block is canonical`, async () => {
      const claude = fx.accounts.claude.address;
      explorer.mode = "agree";
      await providerWithBlock(getBlock);
      const a = agentFor(fx.accounts.claude, `mcp-claude-${reason}.sqlite`);
      const before = await chain(claude);
      const err = (await a.payAndCall(resource).catch((e) => e)) as PaymentRefused;
      expect(PaymentOutcomeSchema.parse(err.outcome)).toMatchObject({
        status: "pending",
        doNotSubmitAnotherPayment: true,
      });
      const [row] = a.journal.unresolved(claude);
      expect(row).toMatchObject({ state: "rpc_verified", reason: "provider_settlement_evidence_pending" });
      const { requestId, txHash } = row as { requestId: string; txHash: string };
      expect(quote(requestId)?.status).toBe("issued");
      const probe = await fetch(`${providerUrl}${resource}`, {
        headers: { [PAYMENT_HEADERS.requestId]: requestId, [PAYMENT_HEADERS.txHash]: txHash },
      });
      expect(probe.status).toBe(402);
      expect(((await probe.json()) as { explorer: { reason: string } }).explorer.reason).toBe(reason);

      // the canonical block becomes readable/consistent: the ORIGINAL payment is delivered, nothing re-paid
      await providerWithBlock((t, x) => t.getBlock(x));
      const res = await a.payAndCall(resource);
      expect(res.audit.requestId.toLowerCase()).toBe(requestId.toLowerCase());
      expect(res.audit.transactionHash.toLowerCase()).toBe(txHash.toLowerCase());
      const after = await chain(claude);
      expect(after.receipts).toBe(before.receipts + 1);
      expect(after.ownerSpent - before.ownerSpent).toBe(fx.price);
    }, 120_000);
});
