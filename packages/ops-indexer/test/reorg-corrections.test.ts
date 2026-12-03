// Correction round B/C (Anvil only): RPC failure classification, chunk/reorg race, window boundary,
// crash during rewind, exact generation totals and schema migration.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { policyVaultAbi, verifyPayment, ZERO_ATTESTATION } from "@proofmeter/shared";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import {
  type Account,
  BlockNotFoundError,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  HttpRequestError,
  http,
  keccak256,
  type PublicClient,
  TimeoutError,
  toBytes,
} from "viem";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  classifyRpcError,
  EventIndexer,
  type EventIndexerOptions,
  ReorgDuringSyncError,
  TransientRpcError,
} from "../src/indexer.js";

let anvil: Anvil;
let fx: Fixture;
let dir: string;
let n = 0;
let snap: Hex;
let snapHead: bigint;
const test = () => createTestClient({ chain: foundry, mode: "anvil", transport: http(fx.rpcUrl) });
const head = () => fx.publicClient.getBlockNumber({ cacheTime: 0 });
const mine = (blocks: number) => test().mine({ blocks });

async function pay(acct: Account, tag: string): Promise<Hex> {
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
    await mine(1);
  }
  throw new Error(`fixture payment ${tag} reverted 3 times`);
}

const REWIND: EventIndexerOptions = {
  confirmations: 6n,
  journalMode: "delete",
  reorgRewind: true,
  chunkSize: 4n,
  retries: 0,
};
const dbFile = () => join(dir, `c-${++n}.sqlite`);
const reqIds = (i: EventIndexer) => i.receipts().map((r) => r.requestId);
const rid = (t: string) => keccak256(toBytes(t));

/** generation_totals must equal an exact BigInt recomputation from the receipts table. */
function assertTotalsExact(db: DatabaseSync) {
  const want = new Map<string, { t: bigint; c: number }>();
  for (const r of db
    .prepare("SELECT session, session_generation g, amount_raw a FROM receipts")
    .iterate() as Iterable<{
    session: string;
    g: string;
    a: string;
  }>) {
    const k = `${r.session.toLowerCase()}|${r.g}`;
    const cur = want.get(k) ?? { t: 0n, c: 0 };
    want.set(k, { t: cur.t + BigInt(r.a), c: cur.c + 1 });
  }
  const got = new Map<string, { t: bigint; c: number }>();
  for (const r of db.prepare("SELECT * FROM generation_totals").all() as Array<{
    session: string;
    generation: string;
    total_raw: string;
    receipt_count: number;
  }>)
    got.set(`${r.session}|${r.generation}`, { t: BigInt(r.total_raw), c: r.receipt_count });
  expect(got).toEqual(want);
}

/** A client whose getBlock fails with `err` while `fail.on` is set (everything else is real). */
function faultyClient(fail: { on: boolean; err: () => unknown }): PublicClient {
  return new Proxy(fx.publicClient, {
    get(t, k, r) {
      if (k === "getBlock")
        return async (args: unknown) => {
          if (fail.on) throw fail.err();
          return t.getBlock(args as never);
        };
      return Reflect.get(t, k, r);
    },
  });
}

function dumpHash(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  const h = createHash("sha256");
  for (const q of [
    "SELECT * FROM events ORDER BY block_number, log_index",
    "SELECT * FROM receipts ORDER BY block_number, log_index",
    "SELECT * FROM block_hashes ORDER BY block",
    "SELECT * FROM generation_totals ORDER BY session, generation",
    "SELECT chain_id, vault, last_block, last_block_hash, invalid_reason FROM checkpoint",
  ])
    h.update(JSON.stringify(db.prepare(q).all()));
  db.close();
  return h.digest("hex");
}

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
  dir = mkdtempSync(join(tmpdir(), "proofmeter-corr-"));
  snap = await test().snapshot();
  snapHead = await head();
});
beforeEach(async () => {
  await test().revert({ id: snap });
  expect(await head()).toBe(snapHead);
  snap = await test().snapshot();
});
afterAll(async () => {
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("C: RPC failure classification", () => {
  it("classifies missing block, timeout, 429, unavailable and unexpected", () => {
    expect(classifyRpcError(new BlockNotFoundError({ blockNumber: 5n }))).toBe("missing_block");
    expect(classifyRpcError(new TimeoutError({ body: {}, url: "http://x" }))).toBe("timeout");
    expect(classifyRpcError(new HttpRequestError({ url: "http://x", status: 429 }))).toBe("rate_limited");
    expect(classifyRpcError(new HttpRequestError({ url: "http://x", status: 503 }))).toBe("unavailable");
    expect(
      classifyRpcError(new HttpRequestError({ url: "http://x", cause: new TypeError("fetch failed") })),
    ).toBe("unavailable");
    expect(classifyRpcError(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {}))).toBe(
      "unavailable",
    );
    expect(classifyRpcError(new Error("weird payload"))).toBe("unexpected");
    // wrapped causes are followed
    expect(classifyRpcError(new Error("outer", { cause: new TimeoutError({ body: {}, url: "u" }) }))).toBe(
      "timeout",
    );
  });

  for (const [name, err, kind] of [
    ["C1 timeout", () => new TimeoutError({ body: {}, url: "http://rpc" }), "timeout"],
    ["C2 HTTP 429", () => new HttpRequestError({ url: "http://rpc", status: 429 }), "rate_limited"],
    [
      "unavailable",
      () => new HttpRequestError({ url: "http://rpc", cause: new TypeError("fetch failed") }),
      "unavailable",
    ],
    ["unexpected", () => new Error("malformed response"), "unexpected"],
  ] as const) {
    it(`${name}: a transient failure during the canonical-hash check never marks the index stale; it recovers`, async () => {
      await pay(fx.accounts.claude, `c-${name}`);
      await mine(10);
      const fail = { on: false, err };
      const p = dbFile();
      const idx = new EventIndexer(fx.cfg, faultyClient(fail), p, REWIND);
      await idx.sync();
      const cp = idx.checkpoint();
      const before = dumpHash(p);
      await mine(5);
      fail.on = true;
      const e = await idx.sync().catch((x) => x);
      expect(e).toBeInstanceOf(TransientRpcError);
      expect((e as TransientRpcError).kind).toBe(kind);
      expect(idx.status()).toMatchObject({ status: "ok", reason: null });
      expect(idx.checkpoint()).toBe(cp);
      expect(dumpHash(p)).toBe(before); // nothing touched
      fail.on = false;
      await idx.sync();
      expect(idx.status().status).toBe("ok");
      expect((idx.checkpoint() as bigint) > (cp as bigint)).toBe(true);
      expect(reqIds(idx)).toContain(rid(`c-${name}`));
      idx.close();
    });
  }

  it("a genuinely missing checkpoint block (chain got shorter) is still treated as a reorg", async () => {
    const s = await test().snapshot();
    await pay(fx.accounts.claude, "c-short");
    await mine(10);
    const idx = new EventIndexer(fx.cfg, fx.publicClient, dbFile(), REWIND);
    await idx.sync();
    await test().revert({ id: s }); // checkpoint block no longer exists at all
    await mine(1);
    // the chain is now shorter than the checkpoint: canonical lookup -> missing_block -> ancestor search
    await idx.sync().catch(() => undefined);
    expect(reqIds(idx)).not.toContain(rid("c-short"));
    expect(idx.status().status).toBe("ok");
    idx.close();
  });
});

describe("C3: retained-window boundary (W = 8, confirmations 6)", () => {
  for (const [label, extra, expectStale] of [
    ["fork point = oldest retained block (cp - W + 1): rewound", 12, false],
    ["fork point one below the window (cp - W): stale", 13, true],
  ] as const) {
    it(label, async () => {
      await mine(2);
      const s = await test().snapshot();
      const F = await head(); // last common block
      await pay(fx.accounts.claude, `w-${extra}`); // F + 1
      await mine(extra);
      const idx = new EventIndexer(fx.cfg, fx.publicClient, dbFile(), { ...REWIND, reorgWindow: 8 });
      await idx.sync();
      const cp = idx.checkpoint() as bigint;
      expect(cp - F).toBe(BigInt(extra - 5)); // 7 = W - 1, or 8 = W
      await test().revert({ id: s });
      await pay(fx.accounts.codex, `w-new-${extra}`);
      while ((await head()) < cp + 10n) await mine(1);
      if (expectStale) {
        await expect(idx.sync()).rejects.toThrow(/deeper_than_window/);
        expect(idx.status().status).toBe("stale");
      } else {
        await idx.sync();
        expect(idx.status().status).toBe("ok");
        expect(reqIds(idx)).not.toContain(rid(`w-${extra}`));
        expect(reqIds(idx)).toContain(rid(`w-new-${extra}`));
        assertTotalsExact(idx.db);
      }
      idx.close();
    });
  }
});

describe("C4: reorg between log retrieval and checkpoint persistence", () => {
  it("orphaned logs are never committed; the next sync indexes the canonical branch", async () => {
    await mine(2);
    const s = await test().snapshot();
    await pay(fx.accounts.claude, "race-orphan");
    await mine(10);
    let fired = false;
    const p = dbFile();
    const idx = new EventIndexer(fx.cfg, fx.publicClient, p, {
      ...REWIND,
      chunkSize: 1000n,
      hooks: {
        afterLogs: async () => {
          if (fired) return;
          fired = true;
          // the chain reorganises after the logs were read but before the chunk is stored
          const h = await head();
          await test().revert({ id: s });
          await pay(fx.accounts.codex, "race-canonical");
          while ((await head()) < h) await mine(1);
        },
      },
    });
    await expect(idx.sync()).rejects.toBeInstanceOf(ReorgDuringSyncError);
    expect(idx.status()).toMatchObject({ status: "ok", reason: null });
    expect(idx.checkpoint()).toBeUndefined(); // nothing committed
    expect(reqIds(idx)).toEqual([]);
    await mine(10);
    await idx.sync();
    expect(reqIds(idx)).not.toContain(rid("race-orphan"));
    expect(reqIds(idx)).toContain(rid("race-canonical"));
    assertTotalsExact(idx.db);
    idx.close();
  });
});

describe("C5: crash during reorg cleanup", () => {
  it("SIGKILL inside the rewind transaction leaves the old state; the next run reaches the new state", async () => {
    await mine(2);
    const s = await test().snapshot();
    for (let i = 0; i < 3; i++) await pay(fx.accounts.claude, `c5-old-${i}`);
    await mine(15);
    const cfgJson = JSON.stringify({ ...fx.cfg }, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
    const child = fileURLToPath(new URL("./crash-child.mjs", import.meta.url));
    const run = (db: string, mode: string) =>
      spawnSync(process.execPath, [child, cfgJson, db, mode, "0"], { encoding: "utf8", timeout: 60_000 });
    const p = dbFile();
    expect(run(p, "none").stdout).toContain("done");
    const oldState = dumpHash(p);

    await test().revert({ id: s });
    await pay(fx.accounts.codex, "c5-new");
    await mine(25);
    const k = run(p, "rewind");
    expect(k.signal).toBe("SIGKILL");
    // The rewind never committed: a rollback journal is left behind. Whether SQLite deems it "hot"
    // depends on how far the commit got; either way the database must read as the OLD state.
    expect(existsSync(`${p}-journal`)).toBe(true);
    const w = new DatabaseSync(p); // writer open: rolls back a hot journal if there is one
    w.prepare("SELECT count(*) FROM receipts").get();
    w.close();
    expect(dumpHash(p)).toBe(oldState);
    // the next run performs the rewind and resync: equal to a fresh index of the canonical chain
    expect(run(p, "none").stdout).toContain("done");
    expect(existsSync(`${p}-journal`)).toBe(false); // the next committed transaction cleared it
    const ref = dbFile();
    expect(run(ref, "none").stdout).toContain("done");
    expect(dumpHash(p)).toBe(dumpHash(ref));
    const db = new DatabaseSync(p, { readOnly: true });
    assertTotalsExact(db);
    db.close();
  });
});

describe("B: exact generation totals and migration", () => {
  it("totals are exact after inserts, across generations, and after a reorg deletion", async () => {
    await mine(2);
    const s = await test().snapshot();
    await pay(fx.accounts.claude, "t-g1a");
    await pay(fx.accounts.claude, "t-g1b");
    await pay(fx.accounts.codex, "t-b");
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
    await pay(fx.accounts.claude, "t-g2a");
    await mine(10);
    const idx = new EventIndexer(fx.cfg, fx.publicClient, dbFile(), REWIND);
    await idx.sync();
    assertTotalsExact(idx.db);
    const rows = idx.db
      .prepare("SELECT * FROM generation_totals ORDER BY session, generation")
      .all() as Array<{
      receipt_count: number;
      total_raw: string;
    }>;
    expect(rows.map((r) => [r.receipt_count, r.total_raw]).sort()).toEqual(
      [
        [1, "1000"],
        [1, "1000"],
        [2, "2000"],
      ].sort(),
    );
    // reorg away everything after the snapshot: totals must be reversed in the same transaction
    await test().revert({ id: s });
    await pay(fx.accounts.codex, "t-after");
    await mine(30);
    await idx.sync();
    assertTotalsExact(idx.db);
    expect(reqIds(idx)).toEqual([rid("t-after")]);
    idx.close();
  });

  it("migration: an index without totals/marker is rebuilt exactly; a legacy index is never touched", async () => {
    await pay(fx.accounts.claude, "m-1");
    await pay(fx.accounts.codex, "m-2");
    await mine(10);
    const p = dbFile();
    const idx = new EventIndexer(fx.cfg, fx.publicClient, p, REWIND);
    await idx.sync();
    idx.close();
    // simulate a database written by the previous code version
    const old = new DatabaseSync(p);
    old.exec("DROP TABLE generation_totals; DROP TABLE index_meta; DROP INDEX events_registry;");
    old.close();
    const again = new EventIndexer(fx.cfg, fx.publicClient, p, REWIND);
    assertTotalsExact(again.db);
    expect(
      (again.db.prepare("SELECT value FROM index_meta WHERE key='remote_schema'").get() as { value: string })
        .value,
    ).toBe("2");
    expect(
      again.db.prepare("SELECT name FROM sqlite_master WHERE name='events_registry'").get(),
    ).toBeTruthy();
    again.close();
    // legacy (default) mode: no remote tables, marker or index are created
    const legacy = new EventIndexer(fx.cfg, fx.publicClient, dbFile(), {});
    for (const name of ["generation_totals", "index_meta", "events_registry"])
      expect(legacy.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name)).toBeUndefined();
    legacy.close();
  });
});

describe("C4b: stale orphaned log for a transaction re-included on the canonical chain", () => {
  it("the per-log blockHash check alone rejects the stale log; nothing is committed; a canonical retry indexes it once", async () => {
    await mine(2);
    const s = await test().snapshot();
    // 1. old chain: a signed payment mined at block X
    const w = createWalletClient({ account: fx.accounts.claude, chain: foundry, transport: http(fx.rpcUrl) });
    const req = rid("c4b");
    const raw = await w.signTransaction(
      await w.prepareTransactionRequest({
        to: fx.cfg.vault,
        data: encodeFunctionData({
          abi: policyVaultAbi,
          functionName: "pay",
          args: [fx.serviceId, req, 1_000n, 1, ZERO_ATTESTATION, "0x"],
        }),
        gas: 600_000n,
      }),
    );
    const txHash = await fx.publicClient.sendRawTransaction({ serializedTransaction: raw });
    const oldRc = await fx.publicClient.waitForTransactionReceipt({ hash: txHash });
    expect(oldRc.status).toBe("success");
    const X = oldRc.blockNumber;
    // capture the old-chain (soon orphaned) logs of that block exactly as eth_getLogs returned them
    const staleLogs = (
      await fx.publicClient.getLogs({ address: fx.cfg.vault, fromBlock: X, toBlock: X })
    ).filter((l) => l.transactionHash === txHash);
    expect(staleLogs.length).toBeGreaterThan(0);
    const staleBlockHash = staleLogs[0]?.blockHash as Hex;

    // 2./3. reorg away block X, then re-include the SAME signed transaction later on the new chain
    await test().revert({ id: s });
    await pay(fx.accounts.codex, "c4b-filler"); // different content at height X: different hash
    await mine(2);
    await fx.publicClient.sendRawTransaction({ serializedTransaction: raw });
    const newRc = await fx.publicClient.waitForTransactionReceipt({ hash: txHash });
    expect(newRc.status).toBe("success");
    await mine(15);

    // preconditions: the stale log really is orphaned, and receipt lookup for its tx SUCCEEDS
    expect(newRc.blockNumber).not.toBe(X);
    const canonicalAtX = await fx.publicClient.getBlock({ blockNumber: X });
    expect(canonicalAtX.hash).not.toBe(staleBlockHash);
    await expect(fx.publicClient.getTransactionReceipt({ hash: txHash })).resolves.toMatchObject({
      status: "success",
    });

    // 4. an RPC whose eth_getLogs (vault) serves the stale orphaned log instead of the canonical one;
    //    blocks, hashes and receipts are real and canonical
    let stale = true;
    let staleServed = 0;
    const client = new Proxy(fx.publicClient, {
      get(t, k, r) {
        if (k === "getLogs")
          return async (args: { address?: string }) => {
            const real = await t.getLogs(args as never);
            if (!stale || args.address?.toLowerCase() !== fx.cfg.vault.toLowerCase()) return real;
            staleServed++;
            return [...real.filter((l) => l.transactionHash !== txHash), ...staleLogs];
          };
        return Reflect.get(t, k, r);
      },
    }) as PublicClient;

    const p = dbFile();
    let chunkEndChecked = 0;
    const idx = new EventIndexer(fx.cfg, client, p, {
      ...REWIND,
      chunkSize: 1000n, // one chunk: the pre/post chunk-end hash check sees NO change (no reorg during read)
      hooks: { afterLogs: () => void chunkEndChecked++ },
    });
    // 6. rejected specifically by the per-log canonical blockHash validation
    const err = await idx.sync().then(
      () => new Error("STALE ORPHANED LOG ACCEPTED: sync committed a log that is not on the canonical chain"),
      (e) => e,
    );
    expect(staleServed).toBeGreaterThan(0);
    expect(chunkEndChecked).toBe(1);
    expect(err).toBeInstanceOf(ReorgDuringSyncError);
    expect(String(err.message)).toMatch(new RegExp(`log ${txHash}:\\d+ is not on the canonical block ${X}`));
    // 7. nothing committed: no receipt, no generation total, no checkpoint, not stale
    expect(idx.checkpoint()).toBeUndefined();
    expect(idx.receipts()).toEqual([]);
    expect(idx.db.prepare("SELECT count(*) c FROM generation_totals").get()).toEqual({ c: 0 });
    expect(idx.db.prepare("SELECT count(*) c FROM events").get()).toEqual({ c: 0 });
    expect(idx.status()).toMatchObject({ status: "ok", reason: null });

    // 8. canonical logs: indexed exactly once, at the re-included position, totals exact
    stale = false;
    await idx.sync();
    const rows = idx.receipts().filter((r) => r.requestId === req);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.blockNumber).toBe(newRc.blockNumber);
    expect(rows[0]?.txHash).toBe(txHash.toLowerCase());
    assertTotalsExact(idx.db);
    expect(idx.status().status).toBe("ok");
    idx.close();
  });
});

describe("C6: reorg strictly between two chunk transactions of one sync", () => {
  it("orphaned rows of an already-committed chunk never survive under a later canonical checkpoint", async () => {
    await mine(2);
    const s = await test().snapshot();
    const F = await head(); // last common block
    const orphanTx = await pay(fx.accounts.claude, "c6-orphan"); // block F + 1
    const orphanBlock = (await fx.publicClient.getTransactionReceipt({ hash: orphanTx })).blockNumber;
    expect(orphanBlock).toBe(F + 1n); // the orphaned receipt sits directly above the common ancestor
    const oldHash = (await fx.publicClient.getBlock({ blockNumber: orphanBlock })).hash;
    await mine(20);
    const h0 = await head();

    let reorged = false;
    let commitsBeforeReorg = 0;
    const p = dbFile();
    const idx = new EventIndexer(fx.cfg, fx.publicClient, p, {
      ...REWIND,
      chunkSize: 4n,
      hooks: {
        // runs after a chunk's COMMIT and before the next chunk starts (awaited: deterministic)
        afterCommit: async (chunkEnd) => {
          commitsBeforeReorg += reorged ? 0 : 1;
          if (reorged || chunkEnd < orphanBlock) return;
          reorged = true;
          // the committed chunk contains the orphan receipt; replace its block on a new branch
          await test().revert({ id: s });
          await pay(fx.accounts.codex, "c6-canonical"); // new block F + 1: different content
          while ((await head()) < h0 + 2n) await mine(1); // the next chunk is still processable
        },
      },
    });
    const first = await idx.sync().then(
      () => "committed",
      (e) => e,
    );
    expect(reorged).toBe(true);
    expect(commitsBeforeReorg).toBeGreaterThan(0);
    // the replaced block really is different on the canonical chain
    expect((await fx.publicClient.getBlock({ blockNumber: orphanBlock })).hash).not.toBe(oldHash);

    // fail closed: the sync must not complete on top of a non-canonical committed chunk
    expect(first).toBeInstanceOf(ReorgDuringSyncError);
    expect(String((first as Error).message)).toMatch(
      /previously committed checkpoint .* no longer canonical/,
    );
    expect(idx.status()).toMatchObject({ status: "ok", reason: null });

    // the next sync repairs: identical to a fresh index of the canonical chain
    await idx.sync();
    const ref = new EventIndexer(fx.cfg, fx.publicClient, dbFile(), REWIND);
    await ref.sync();
    expect(idx.checkpoint()).toBe(ref.checkpoint());
    expect(reqIds(idx)).not.toContain(rid("c6-orphan"));
    expect(reqIds(idx)).toContain(rid("c6-canonical"));
    for (const q of [
      "SELECT * FROM receipts ORDER BY block_number, log_index",
      "SELECT * FROM events ORDER BY block_number, log_index",
      "SELECT * FROM block_hashes ORDER BY block",
      "SELECT * FROM generation_totals ORDER BY session, generation",
      "SELECT chain_id, vault, last_block, last_block_hash, invalid_reason FROM checkpoint",
    ])
      expect(idx.db.prepare(q).all(), q).toEqual(ref.db.prepare(q).all());
    assertTotalsExact(idx.db);
    // every retained hash, including the checkpoint, is canonical
    for (const r of idx.db.prepare("SELECT block, hash FROM block_hashes").all() as Array<{
      block: number;
      hash: string;
    }>)
      expect(r.hash).toBe(
        (await fx.publicClient.getBlock({ blockNumber: BigInt(r.block) })).hash?.toLowerCase(),
      );
    // the orphaned payment cannot be verified against the chain (its tx no longer exists)
    const v = await verifyPayment(
      fx.publicClient,
      fx.cfg,
      {
        requestId: rid("c6-orphan"),
        serviceId: fx.serviceId,
        amountRaw: 1_000n,
        serviceVersion: 1,
        payee: fx.accounts.payee.address,
      },
      orphanTx,
    );
    expect(v.status).not.toBe("verified");
    idx.close();
    ref.close();
  });
});

describe("legacy schema boundary", () => {
  it("default (legacy) mode creates exactly the 998c849 schema; remote objects only with reorgRewind", () => {
    const objects = (i: EventIndexer) =>
      (
        i.db.prepare("SELECT type, name FROM sqlite_master ORDER BY type, name").all() as Array<{
          type: string;
          name: string;
        }>
      ).map((r) => `${r.type}:${r.name}`);
    const columns = (i: EventIndexer, t: string) =>
      (i.db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    const legacy = new EventIndexer(fx.cfg, fx.publicClient, dbFile(), {});
    expect(objects(legacy)).toEqual([
      "index:events_name",
      "index:sqlite_autoindex_checkpoint_1",
      "index:sqlite_autoindex_events_1",
      "index:sqlite_autoindex_receipts_1",
      "index:sqlite_autoindex_receipts_2",
      "table:checkpoint",
      "table:events",
      "table:receipts",
    ]);
    expect(columns(legacy, "checkpoint")).toEqual([
      "id",
      "chain_id",
      "vault",
      "last_block",
      "last_block_hash",
      "invalid_reason",
    ]);
    expect((legacy.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe(
      "wal",
    );
    legacy.close();
    const remote = new EventIndexer(fx.cfg, fx.publicClient, dbFile(), REWIND);
    const extra = objects(remote);
    for (const o of [
      "index:receipts_session",
      "table:block_hashes",
      "table:generation_totals",
      "table:index_meta",
      "index:events_registry",
    ])
      expect(extra).toContain(o);
    remote.close();
  });
});
