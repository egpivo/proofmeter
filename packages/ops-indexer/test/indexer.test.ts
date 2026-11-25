import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OpsOverview,
  type OpsReceipt,
  type OpsSession,
  type OpsSummaries,
  policyVaultAbi,
  ZERO_ATTESTATION,
} from "@proofmeter/shared";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import { type Account, createTestClient, createWalletClient, http, keccak256, toBytes } from "viem";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildOpsApi } from "../src/api.js";
import { EventIndexer } from "../src/indexer.js";

let anvil: Anvil;
let fx: Fixture;
let dir: string;

async function pay(acct: Account, tag: string) {
  const w = createWalletClient({ account: acct, chain: foundry, transport: http(fx.rpcUrl) });
  const hash = await w.writeContract({
    address: fx.cfg.vault,
    abi: policyVaultAbi,
    functionName: "pay",
    args: [fx.serviceId, keccak256(toBytes(tag)), 10_000n, 1, ZERO_ATTESTATION, "0x"],
  });
  await fx.publicClient.waitForTransactionReceipt({ hash });
  return hash;
}

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl);
  dir = mkdtempSync(join(tmpdir(), "proofmeter-idx-"));
});
afterAll(async () => {
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("chunked event indexer", () => {
  it("indexes in small chunks, persists the checkpoint and never duplicates", async () => {
    const h1 = await pay(fx.accounts.claude, "r1");
    const db = join(dir, "idx.sqlite");
    const idx = new EventIndexer(fx.cfg, fx.publicClient, db, { chunkSize: 3n });
    const first = await idx.sync();
    expect(first?.from).toBe(fx.cfg.deploymentBlock);
    const head = await fx.publicClient.getBlockNumber({ cacheTime: 0 });
    expect(idx.checkpoint()).toBe(head);
    const names = idx.events().map((e) => e.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "ServiceRegistered",
        "OwnerCapSet",
        "VelocitySet",
        "SessionCreated",
        "Receipt",
      ]),
    );
    expect(idx.receipts()).toHaveLength(1);
    expect(idx.receipts()[0]?.txHash).toBe(h1.toLowerCase());
    expect(idx.receipts()[0]?.transferMatched).toBe(true);

    // nothing new -> no-op; then new blocks continue from the checkpoint
    expect(await idx.sync()).toBeUndefined();
    await pay(fx.accounts.codex, "r2");
    await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi, "revokeSession", [
      fx.accounts.claude.address,
    ]);
    const second = await idx.sync();
    expect(second?.from).toBe(head + 1n);
    idx.close();

    // a crash/restart replaying old ranges must not duplicate records
    const again = new EventIndexer(fx.cfg, fx.publicClient, db, { chunkSize: 1000n });
    // (a rewound checkpoint has no hash for its block: NULL = not checked, like a pre-hash database)
    again.db
      .prepare("UPDATE checkpoint SET last_block = ?, last_block_hash = NULL")
      .run(Number(fx.cfg.deploymentBlock) - 1);
    const total = again.events().length;
    await again.sync();
    expect(again.events().length).toBe(total);
    expect(again.receipts()).toHaveLength(2);
    expect(again.events("SessionKeyRevoked")).toHaveLength(1);
    again.close();
  });

  it("refuses a database that belongs to another vault", () => {
    const db = join(dir, "idx.sqlite");
    const other = new EventIndexer({ ...fx.cfg, vault: fx.cfg.registry }, fx.publicClient, db);
    expect(() => other.checkpoint()).toThrow(/different chain or vault/);
    other.close();
  });
});

describe("ops API (aggregated, no raw logs)", () => {
  it("serves overview, sessions, receipts and summaries with labelled sources", async () => {
    const idx = new EventIndexer(fx.cfg, fx.publicClient, join(dir, "idx.sqlite"));
    await idx.sync();
    const labels = { [fx.accounts.claude.address]: "Claude", [fx.accounts.codex.address]: "Codex" };
    const now = Number((await fx.publicClient.getBlock()).timestamp) + 1;
    const app = buildOpsApi({
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      indexer: idx,
      labels,
      now: () => now,
      attempts: () => [
        {
          ts: now - 30,
          source: "mcp-server",
          stage: "simulation",
          outcome: "blocked",
          runtime: "codex",
          session: fx.accounts.codex.address,
          reason: "VelocityCapExceeded",
        },
      ],
    });
    const get = async <T>(url: string) => (await app.inject({ method: "GET", url })).json() as T;

    const ov = await get<OpsOverview>("/ops/overview");
    expect(ov.network.owner).toBe(fx.accounts.owner.address);
    expect(ov.onchain.ownerSpentRaw).toBe("20000");
    expect(ov.onchain.ownerRemainingRaw).toBe("10000");
    expect(ov.onchain.vaultBalanceRaw).toBe("30000");
    expect(ov.derived.spentLast10mRaw).toBe("20000");

    const { sessions } = await get<{ sessions: OpsSession[] }>("/ops/sessions");
    const claude = sessions.find((s) => s.label === "Claude");
    const codex = sessions.find((s) => s.label === "Codex");
    expect(claude).toMatchObject({ status: "revoked", spentRaw: "10000", generation: "1" });
    expect(codex).toMatchObject({
      status: "active",
      spentRaw: "10000",
      remainingRaw: "20000",
      remainingPct: 66,
    });

    const { receipts } = await get<{ receipts: OpsReceipt[] }>("/ops/receipts");
    expect(receipts.map((r) => r.runtime).sort()).toEqual(["Claude", "Codex"]);
    expect(receipts.every((r) => r.verification === "verified")).toBe(true);
    expect(receipts[0]).not.toHaveProperty("topics");

    const s = await get<OpsSummaries>("/ops/summaries");
    const texts = s.items.map((i) => `${i.source}|${i.text}`);
    expect(texts).toContain("onchain|Claude session was revoked successfully.");
    expect(texts).toContain("derived|Codex has 66% of its session budget remaining.");
    expect(texts.some((t) => t.startsWith("derived|Claude: Insufficient baseline"))).toBe(true);
    expect(texts).toContain(
      "offchain-telemetry|1 payment attempt was blocked by VelocityCapExceeded (off-chain telemetry, last 60 min).",
    );
    await app.close();
    idx.close();
  });
});

// Runs last: it reverts the chain to a snapshot (a reorganisation) on the shared anvil.
describe("reorg detection (B4)", () => {
  it("a non-canonical checkpoint marks the index stale, stops advancing and keeps every row", async () => {
    const test = createTestClient({ chain: foundry, mode: "anvil", transport: http(fx.rpcUrl) });
    const db = join(dir, "reorg.sqlite");
    const idx = new EventIndexer(fx.cfg, fx.publicClient, db);
    await idx.sync();
    expect(idx.status()).toMatchObject({ status: "ok", reason: null });

    const snap = await test.snapshot();
    await pay(fx.accounts.codex, "reorg-a"); // mined at block N+1
    await idx.sync();
    const cp = idx.checkpoint() as bigint;
    const receipts = idx.receipts().length;
    const events = idx.events().length;

    // reorganise: drop block N+1 and replace it (and more) with different blocks
    await test.revert({ id: snap });
    await test.mine({ blocks: 3 });

    await expect(idx.sync()).rejects.toThrow(/not canonical/);
    expect(idx.status()).toMatchObject({ status: "stale", checkpointBlock: cp });
    expect(idx.status().reason).toMatch(/reorg/);
    // never silently discarded or rebuilt, and never advanced
    expect(idx.checkpoint()).toBe(cp);
    expect(idx.receipts()).toHaveLength(receipts);
    expect(idx.events()).toHaveLength(events);
    await test.mine({ blocks: 2 });
    await expect(idx.sync()).rejects.toThrow(/stale/);
    expect(idx.checkpoint()).toBe(cp);
    idx.close();

    // persisted across restarts and exposed by the ops API
    const again = new EventIndexer(fx.cfg, fx.publicClient, db);
    expect(again.status().status).toBe("stale");
    const app = buildOpsApi({
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      indexer: again,
      labels: {},
      attempts: () => [],
    });
    const ov = (await app.inject({ method: "GET", url: "/ops/overview" })).json() as OpsOverview;
    expect(ov.indexer).toMatchObject({ checkpointBlock: cp.toString(), status: "stale" });
    await app.close();
    again.close();

    // documented operator rebuild: a fresh database re-indexes the canonical chain from scratch
    const rebuilt = new EventIndexer(fx.cfg, fx.publicClient, join(dir, "rebuilt.sqlite"));
    await rebuilt.sync();
    expect(rebuilt.status().status).toBe("ok");
    expect(rebuilt.receipts().some((r) => r.requestId === keccak256(toBytes("reorg-a")))).toBe(false);
    rebuilt.close();
  });
});
