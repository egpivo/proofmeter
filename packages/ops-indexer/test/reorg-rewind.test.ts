// Gate IG / acceptance RG-1..RG-10: EventIndexer reorg integrity on a local Anvil only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import { type Account, createTestClient, createWalletClient, type Hex, http, keccak256, toBytes } from "viem";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EventIndexer, type EventIndexerOptions } from "../src/indexer.js";

let anvil: Anvil;
let fx: Fixture;
let dir: string;
let n = 0;
const test = () => createTestClient({ chain: foundry, mode: "anvil", transport: http(fx.rpcUrl) });

async function pay(acct: Account, tag: string): Promise<Hex> {
  // must really succeed: a reverted tx emits no Receipt (bounded retry in a fresh block)
  const w = createWalletClient({ account: acct, chain: foundry, transport: http(fx.rpcUrl) });
  for (let attempt = 0; attempt < 3; attempt++) {
    const hash = await w.writeContract({
      address: fx.cfg.vault,
      abi: policyVaultAbi,
      functionName: "pay",
      args: [fx.serviceId, keccak256(toBytes(tag)), 1_000n, 1, ZERO_ATTESTATION, "0x"],
      gas: 600_000n,
    });
    const rc = await fx.publicClient.waitForTransactionReceipt({ hash });
    if (rc.status === "success") return hash;
    await test().mine({ blocks: 1 });
  }
  throw new Error(`fixture payment ${tag} reverted 3 times`);
}
const mine = (blocks: number) => test().mine({ blocks });
const head = () => fx.publicClient.getBlockNumber({ cacheTime: 0 });
const REWIND: EventIndexerOptions = {
  confirmations: 6n,
  journalMode: "delete",
  reorgRewind: true,
  chunkSize: 4n,
};
const fresh = (o: EventIndexerOptions = REWIND) =>
  new EventIndexer(fx.cfg, fx.publicClient, join(dir, `rg-${++n}.sqlite`), o);
const reqIds = (i: EventIndexer) => i.receipts().map((r) => r.requestId);

/** Ordered, deterministic dump of every table (RG-5/RG-6 comparison). */
function dumpHash(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const h = createHash("sha256");
  for (const q of [
    "SELECT * FROM events ORDER BY block_number, log_index",
    "SELECT * FROM receipts ORDER BY block_number, log_index",
    "SELECT * FROM block_hashes ORDER BY block",
    "SELECT chain_id, vault, last_block, last_block_hash, invalid_reason FROM checkpoint",
  ])
    h.update(JSON.stringify(db.prepare(q).all()));
  db.close();
  return h.digest("hex");
}

let snap: Hex;
let snapHead: bigint;
beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, {
    price: 1_000n,
    ownerCap: 100_000_000n,
    sessionCap: 10_000_000n,
    perTxCap: 1_000_000n,
    deposit: 100_000_000n,
    mint: 100_000_000n,
    velocityCap: 100_000_000n,
  });
  dir = mkdtempSync(join(tmpdir(), "proofmeter-rg-"));
  snap = await test().snapshot();
  snapHead = await head();
});
beforeEach(async () => {
  // every test starts from the same post-deployment chain
  await test().revert({ id: snap });
  expect(await head()).toBe(snapHead); // revert really happened
  snap = await test().snapshot();
});
afterAll(async () => {
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("Gate IG: EventIndexer reorg integrity (Anvil)", () => {
  it("RG-1: a reorg replacing an indexed Receipt block at the same height is detected", async () => {
    const s = await test().snapshot();
    await pay(fx.accounts.claude, "rg1-a");
    await mine(10);
    const idx = fresh();
    await idx.sync();
    expect(reqIds(idx)).toContain(keccak256(toBytes("rg1-a")));
    const cpBefore = idx.checkpoint() as bigint;
    const h0 = await head();

    await test().revert({ id: s });
    await pay(fx.accounts.codex, "rg1-b"); // different content -> different hashes
    while ((await head()) < h0) await mine(1);

    await idx.sync();
    expect(idx.status().status).toBe("ok");
    expect(reqIds(idx)).not.toContain(keccak256(toBytes("rg1-a")));
    expect(reqIds(idx)).toContain(keccak256(toBytes("rg1-b")));
    expect(idx.checkpoint()).toBe(cpBefore);
    idx.close();
  });

  it("RG-2: fork below a surviving-height checkpoint: orphan deleted, checkpoint rewound, replacement indexed", async () => {
    await mine(3);
    const s = await test().snapshot();
    const fork = await head();
    await pay(fx.accounts.claude, "rg2-orphan");
    await mine(20);
    const idx = fresh();
    await idx.sync();
    expect(reqIds(idx)).toContain(keccak256(toBytes("rg2-orphan")));

    await test().revert({ id: s });
    await mine(2);
    await pay(fx.accounts.codex, "rg2-new");
    await mine(25);
    // observe the rewind itself via a sync on a chain whose tip is still within the window
    const res = await idx.sync();
    expect(res?.from).toBeLessThanOrEqual(fork + 1n); // resumed from the common ancestor + 1
    expect(reqIds(idx)).not.toContain(keccak256(toBytes("rg2-orphan")));
    expect(reqIds(idx)).toContain(keccak256(toBytes("rg2-new")));
    const blocks = idx.db.prepare("SELECT block FROM block_hashes ORDER BY block").all() as Array<{
      block: number;
    }>;
    // every retained hash is canonical after repair
    for (const { block } of blocks) {
      const b = await fx.publicClient.getBlock({ blockNumber: BigInt(block) });
      const row = idx.db.prepare("SELECT hash FROM block_hashes WHERE block=?").get(block) as {
        hash: string;
      };
      expect(row.hash).toBe(b.hash?.toLowerCase());
    }
    // equals a from-scratch index of the canonical chain
    const ref = fresh();
    await ref.sync();
    expect(reqIds(idx)).toEqual(reqIds(ref));
    expect(idx.checkpoint()).toBe(ref.checkpoint());
    idx.close();
    ref.close();
  });

  it("RG-3: a Receipt tx re-included in a different block leaves exactly one row with the new position", async () => {
    const s = await test().snapshot();
    await test().setAutomine(false);
    const w = createWalletClient({ account: fx.accounts.claude, chain: foundry, transport: http(fx.rpcUrl) });
    const req = keccak256(toBytes("rg3"));
    const raw = await w.signTransaction(
      await w.prepareTransactionRequest({
        to: fx.cfg.vault,
        data: (await import("viem")).encodeFunctionData({
          abi: policyVaultAbi,
          functionName: "pay",
          args: [fx.serviceId, req, 1_000n, 1, ZERO_ATTESTATION, "0x"],
        }),
        gas: 600_000n,
      }),
    );
    await fx.publicClient.sendRawTransaction({ serializedTransaction: raw });
    await mine(1);
    await test().setAutomine(true);
    await mine(10);
    const idx = fresh();
    await idx.sync();
    const first = idx.receipts().filter((r) => r.requestId === req);
    expect(first).toHaveLength(1);

    await test().revert({ id: s });
    await mine(3); // the same signed tx now lands 3 blocks later
    await fx.publicClient.sendRawTransaction({ serializedTransaction: raw });
    await mine(15);
    await idx.sync();
    const after = idx.receipts().filter((r) => r.requestId === req);
    expect(after).toHaveLength(1);
    expect(after[0]?.blockNumber).toBe((first[0]?.blockNumber as bigint) + 3n);
    expect(after[0]?.txHash).toBe(first[0]?.txHash);
    idx.close();
  });

  it("RG-4: a reorg deeper than the retained window marks the index stale and repairs nothing", async () => {
    const s = await test().snapshot();
    await pay(fx.accounts.claude, "rg4");
    await mine(30);
    const idx = fresh({ ...REWIND, reorgWindow: 4 });
    await idx.sync();
    const rows = idx.receipts().length;
    await test().revert({ id: s });
    await pay(fx.accounts.codex, "rg4-b");
    await mine(40);
    await expect(idx.sync()).rejects.toThrow(/deeper_than_window/);
    expect(idx.status().status).toBe("stale");
    expect(idx.receipts()).toHaveLength(rows); // nothing silently rewritten
    await expect(idx.sync()).rejects.toThrow(/stale/);
    idx.close();
  });

  it("RG-5 / RG-6: SIGKILL inside and between chunk transactions recovers to the uninterrupted result", async () => {
    for (let i = 0; i < 4; i++) await pay(fx.accounts.claude, `rg5-${i}`);
    await mine(30);
    const ref = join(dir, `ref-${++n}.sqlite`);
    const cfgJson = JSON.stringify({ ...fx.cfg }, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
    const child = fileURLToPath(new URL("./crash-child.mjs", import.meta.url));
    const run = (db: string, mode: string, at: number) =>
      spawnSync(process.execPath, [child, cfgJson, db, mode, String(at)], {
        encoding: "utf8",
        timeout: 60_000,
      });

    const r0 = run(ref, "none", -1);
    expect(r0.stdout).toContain("done");
    const want = dumpHash(ref);

    // RG-5: killed mid-transaction (rows inserted, not committed) -> hot rollback journal on disk
    const crashed = join(dir, `crash-${++n}.sqlite`);
    const k = run(crashed, "before", 3);
    expect(k.signal).toBe("SIGKILL");
    expect(existsSync(`${crashed}-journal`)).toBe(true);
    const resumed = run(crashed, "none", -1);
    expect(resumed.stdout).toContain("done");
    expect(existsSync(`${crashed}-journal`)).toBe(false);
    expect(dumpHash(crashed)).toBe(want);

    // RG-6: killed between chunks at 5 random points
    for (let t = 0; t < 5; t++) {
      const db = join(dir, `between-${++n}.sqlite`);
      const at = Math.floor(Math.random() * 6);
      expect(run(db, "after", at).signal).toBe("SIGKILL");
      expect(run(db, "none", -1).stdout).toContain("done");
      expect(dumpHash(db)).toBe(want);
    }
    expect(readdirSync(dir).some((f) => f.endsWith("-wal") || f.endsWith("-shm"))).toBe(false);
  });

  it("RG-7: receipts of generations 1 and 2 of the same key are stored per generation", async () => {
    await pay(fx.accounts.claude, "rg7-g1a");
    await pay(fx.accounts.claude, "rg7-g1b");
    await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi, "revokeSession", [
      fx.accounts.claude.address,
    ]);
    const now = (await fx.publicClient.getBlock()).timestamp;
    await fx.write(fx.accounts.owner, fx.cfg.vault, policyVaultAbi, "createSession", [
      fx.accounts.claude.address,
      1_000_000n,
      10_000_000n,
      now + 86400n,
      [fx.serviceId],
    ]);
    await pay(fx.accounts.claude, "rg7-g2a");
    await mine(10);
    const idx = fresh();
    await idx.sync();
    const mine2 = idx
      .receipts()
      .filter((r) => r.session.toLowerCase() === fx.accounts.claude.address.toLowerCase());
    const by = (t: string) => mine2.find((r) => r.requestId === keccak256(toBytes(t)));
    const g1a = by("rg7-g1a");
    const g1b = by("rg7-g1b");
    const g2 = by("rg7-g2a");
    if (!g1a || !g1b || !g2)
      throw new Error(`missing rows: ${JSON.stringify(mine2.map((r) => r.requestId))}`);
    expect(mine2).toHaveLength(3); // nothing leaked from other tests
    expect(g1a.sessionGeneration).toBe(g1b.sessionGeneration);
    expect(g2.sessionGeneration > g1a.sessionGeneration).toBe(true);
    const sums = idx.db
      .prepare(
        "SELECT session_generation g, SUM(CAST(amount_raw AS INTEGER)) s FROM receipts WHERE session = ? GROUP BY g ORDER BY CAST(g AS INTEGER)",
      )
      .all(fx.accounts.claude.address) as Array<{ g: string; s: number }>;
    expect(sums.map((x) => x.g)).toEqual([g1a.sessionGeneration.toString(), g2.sessionGeneration.toString()]);
    expect(sums.map((x) => x.s)).toEqual([2_000, 1_000]);
    idx.close();
  });

  it("RG-8: default options keep the original halt-and-mark-stale behaviour", async () => {
    const s = await test().snapshot();
    await pay(fx.accounts.claude, "rg8");
    const idx = fresh({}); // legacy: WAL, no rewind, 0 confirmations
    await idx.sync();
    const rows = idx.receipts().length;
    await test().revert({ id: s });
    await mine(3);
    await expect(idx.sync()).rejects.toThrow(/not canonical/);
    expect(idx.status().status).toBe("stale");
    expect(idx.receipts()).toHaveLength(rows);
    expect((idx.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe(
      "wal",
    );
    idx.close();
  });

  it("RG-9: with 12 confirmations a 5-block head reorg never reaches the index", async () => {
    await mine(20);
    const s = await test().snapshot();
    await pay(fx.accounts.claude, "rg9");
    const idx = fresh({ journalMode: "delete", reorgRewind: true, chunkSize: 4n }); // default 12
    await idx.sync();
    expect(reqIds(idx)).not.toContain(keccak256(toBytes("rg9")));
    const cp = idx.checkpoint() as bigint;
    expect(cp).toBe((await head()) - 12n);
    await test().revert({ id: s });
    await mine(6);
    await idx.sync(); // no reorg below the checkpoint: nothing to rewind
    expect(idx.status().status).toBe("ok");
    expect((idx.checkpoint() as bigint) >= cp).toBe(true);
    expect(reqIds(idx)).not.toContain(keccak256(toBytes("rg9")));
    idx.close();
  });

  it("RG-10: reorgRewind refuses confirmations below 6", () => {
    for (const c of [0n, 1n, 5n])
      expect(() => fresh({ ...REWIND, confirmations: c })).toThrow(/confirmations >= 6/);
    expect(() => fresh({ ...REWIND, reorgWindow: 0 })).toThrow(/reorgWindow/);
    expect(() => fresh({ ...REWIND, confirmations: 6n })).not.toThrow();
  });

  it("journalMode delete: no -wal/-shm is ever created by the writer", async () => {
    await pay(fx.accounts.claude, "jm");
    await mine(10);
    const p = join(dir, `jm-${++n}.sqlite`);
    const idx = new EventIndexer(fx.cfg, fx.publicClient, p, REWIND);
    await idx.sync();
    expect((idx.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe(
      "delete",
    );
    idx.close();
    expect(existsSync(`${p}-wal`) || existsSync(`${p}-shm`)).toBe(false);
  });
});
