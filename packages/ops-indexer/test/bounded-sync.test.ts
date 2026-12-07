// Bounded incremental indexing (hosted runtimes with a per-invocation outbound request limit, e.g. Cloudflare
// Workers Free: 50). Local Anvil only. Every RPC request of the indexer is counted at the HTTP transport.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import {
  type Account,
  createPublicClient,
  createTestClient,
  createWalletClient,
  type Hex,
  http,
  keccak256,
  type PublicClient,
  toBytes,
} from "viem";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHUNK_FIXED_REQUESTS,
  EventIndexer,
  type EventIndexerOptions,
  SYNC_FIXED_REQUESTS,
  SYNC_MIN_REQUESTS,
} from "../src/indexer.js";

const FREE_LIMIT = 50; // Cloudflare Workers Free: subrequests per invocation
let anvil: Anvil;
let fx: Fixture;
let dir: string;
let n = 0;
let requests = 0;
let failNext = 0;
let counted: PublicClient;
const test = () => createTestClient({ chain: foundry, mode: "anvil", transport: http(fx.rpcUrl) });
const mine = (blocks: number) => test().mine({ blocks });
const head = () => fx.publicClient.getBlockNumber({ cacheTime: 0 });
const id = (tag: string) => keccak256(toBytes(tag));

async function pay(acct: Account, tag: string): Promise<Hex> {
  const w = createWalletClient({ account: acct, chain: foundry, transport: http(fx.rpcUrl) });
  for (let attempt = 0; attempt < 3; attempt++) {
    const hash = await w.writeContract({
      address: fx.cfg.vault,
      abi: policyVaultAbi,
      functionName: "pay",
      args: [fx.serviceId, id(tag), 1_000n, 1, ZERO_ATTESTATION, "0x"],
      gas: 600_000n,
    });
    const rc = await fx.publicClient.waitForTransactionReceipt({ hash });
    if (rc.status === "success") return hash;
    await mine(1);
  }
  throw new Error(`fixture payment ${tag} reverted 3 times`);
}

// the hosted configuration (packages/tenant VaultIndexers + apps/cloud-backend): remote mode, 6 confirmations
const HOSTED: EventIndexerOptions = {
  confirmations: 6n,
  journalMode: "delete",
  reorgRewind: true,
  retries: 0,
};
const fresh = (o: EventIndexerOptions = HOSTED, client: PublicClient = counted) =>
  new EventIndexer(fx.cfg, client, join(dir, `bs-${++n}.sqlite`), o);
const reqIds = (i: EventIndexer) => i.receipts().map((r) => r.requestId);
const tables = (i: EventIndexer) =>
  JSON.stringify(
    [
      "SELECT * FROM events ORDER BY block_number, log_index",
      "SELECT * FROM receipts ORDER BY block_number, log_index",
      "SELECT * FROM block_hashes ORDER BY block",
      "SELECT chain_id, vault, last_block, last_block_hash, invalid_reason FROM checkpoint",
    ].map((q) => i.db.prepare(q).all()),
  );
/** One call; returns the requests it really made. */
async function counting<T>(fn: () => Promise<T>): Promise<{ used: number; value?: T; error?: unknown }> {
  const before = requests;
  try {
    return { value: await fn(), used: requests - before };
  } catch (error) {
    return { error, used: requests - before };
  }
}
/** Bounded passes until the target is reached; returns the requests of every pass. */
async function catchUp(idx: EventIndexer, maxRequests: number, maxPasses = 400): Promise<number[]> {
  const used: number[] = [];
  for (let i = 0; i < maxPasses; i++) {
    const r = await counting(() => idx.sync({ maxRequests }));
    if (r.error) throw r.error;
    used.push(r.used);
    if (!r.value?.behind) return used;
  }
  throw new Error("did not catch up");
}

let snap: Hex;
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
  counted = createPublicClient({
    chain: foundry,
    transport: http(fx.rpcUrl, {
      retryCount: 0,
      onFetchRequest: () => {
        requests++;
        if (failNext > 0) {
          failNext--;
          throw new Error("fetch failed");
        }
      },
    }),
  }) as PublicClient;
  dir = mkdtempSync(join(tmpdir(), "proofmeter-bs-"));
  snap = await test().snapshot();
});
beforeEach(async () => {
  await test().revert({ id: snap });
  snap = await test().snapshot();
  failNext = 0;
});
afterAll(async () => {
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("bounded incremental indexing (Workers Free request limit)", () => {
  it("BS-1 (the defect): an unbounded pass costs one header per new block and exceeds the limit after a gap", async () => {
    const idx = fresh();
    await mine(20);
    await idx.sync();
    const steady: number[] = [];
    for (const gap of [30, 60, 120]) {
      await mine(gap);
      steady.push((await counting(() => idx.sync())).used);
    }
    // 30 s of 1 s blocks is already near the limit; one missed alarm (60) or a restart (120) is over it
    expect(steady[0]).toBeGreaterThan(30);
    expect(steady[1]).toBeGreaterThan(FREE_LIMIT);
    expect(steady[2]).toBeGreaterThan(2 * FREE_LIMIT);
    idx.close();
  });

  it("BS-2: every bounded pass stays within its allowance and the result equals an unbounded index", async () => {
    await pay(fx.accounts.claude, "bs2-a");
    await mine(70);
    await pay(fx.accounts.codex, "bs2-b");
    await mine(90);
    await pay(fx.accounts.claude, "bs2-c");
    await mine(40);
    const idx = fresh();
    const used = await catchUp(idx, 24);
    expect(used.length).toBeGreaterThan(3); // really incremental
    // planned allowance + the requests the logs themselves cause (receipt look-up; no extra header needed)
    expect(Math.max(...used)).toBeLessThanOrEqual(24 + 2);
    const ref = fresh(HOSTED, fx.publicClient as PublicClient);
    await ref.sync();
    expect(reqIds(idx).sort()).toEqual([id("bs2-a"), id("bs2-b"), id("bs2-c")].sort());
    expect(tables(idx)).toBe(tables(ref)); // no block skipped, same hash window, same checkpoint
    idx.close();
    ref.close();
  });

  it("BS-3: far behind (beyond the hash window) catches up in cheap chunks, still bounded", async () => {
    const o = { ...HOSTED, chunkSize: 100n, reorgWindow: 16 };
    await pay(fx.accounts.claude, "bs3-old");
    await mine(900);
    await pay(fx.accounts.codex, "bs3-new");
    await mine(10);
    const idx = fresh(o);
    const used = await catchUp(idx, 24);
    expect(Math.max(...used)).toBeLessThanOrEqual(24 + 3);
    expect(used.length).toBeLessThan(12); // ~1,000 blocks: chunks outside the window cost 6 requests each
    const ref = fresh(o, fx.publicClient as PublicClient);
    await ref.sync();
    expect(tables(idx)).toBe(tables(ref));
    idx.close();
    ref.close();
  });

  it("BS-4: the checkpoint is durable per pass: a new process continues where the last one stopped", async () => {
    await mine(80);
    const path = join(dir, `bs-${++n}.sqlite`);
    let idx = new EventIndexer(fx.cfg, counted, path, HOSTED);
    const first = await idx.sync({ maxRequests: 24 });
    expect(first?.behind).toBe(true);
    const cp = idx.checkpoint();
    expect(cp).toBe(first?.to);
    idx.close();
    idx = new EventIndexer(fx.cfg, counted, path, HOSTED); // restart
    const second = await idx.sync({ maxRequests: 24 });
    expect(second?.from).toBe((cp as bigint) + 1n);
    await catchUp(idx, 24);
    expect(idx.checkpoint()).toBe((await head()) - 6n);
    idx.close();
  });

  it("BS-5: an RPC failure in a pass commits nothing new and the next pass resumes from the checkpoint", async () => {
    await mine(60);
    const idx = fresh();
    await idx.sync({ maxRequests: 24 });
    const cp = idx.checkpoint();
    failNext = 1;
    requests = 0;
    const failed = await counting(() => idx.sync({ maxRequests: 24 }));
    expect(failed.error).toBeDefined();
    expect(idx.checkpoint()).toBe(cp);
    expect(idx.status().status).toBe("ok"); // a transport failure is never reorg evidence
    const next = await idx.sync({ maxRequests: 24 });
    expect(next?.from).toBe((cp as bigint) + 1n);
    idx.close();
  });

  it("BS-6: a reorg between bounded passes is repaired exactly as in an unbounded index", async () => {
    await mine(3);
    const s = await test().snapshot();
    await pay(fx.accounts.claude, "bs6-orphan");
    await mine(40);
    const idx = fresh();
    await catchUp(idx, 24);
    expect(reqIds(idx)).toContain(id("bs6-orphan"));
    const h0 = await head();

    await test().revert({ id: s });
    await mine(2);
    await pay(fx.accounts.codex, "bs6-new");
    while ((await head()) < h0 + 30n) await mine(1);

    const used = await catchUp(idx, 24);
    expect(idx.status().status).toBe("ok");
    expect(reqIds(idx)).toEqual([id("bs6-new")]);
    expect(used.length).toBeGreaterThan(1);
    for (const { block, hash } of idx.db.prepare("SELECT block, hash FROM block_hashes").all() as Array<{
      block: number;
      hash: string;
    }>)
      expect(hash).toBe((await fx.publicClient.getBlock({ blockNumber: BigInt(block) })).hash?.toLowerCase());
    const ref = fresh(HOSTED, fx.publicClient as PublicClient);
    await ref.sync();
    expect(reqIds(idx)).toEqual(reqIds(ref));
    expect(idx.checkpoint()).toBe(ref.checkpoint());
    idx.close();
    ref.close();
  });

  it("BS-9: a reorg deeper than one pass's allowance is searched across passes and a restart, then repaired", async () => {
    await mine(3);
    const s = await test().snapshot();
    await pay(fx.accounts.claude, "bs9-orphan");
    await mine(60);
    const path = join(dir, `bs-${++n}.sqlite`);
    let idx = new EventIndexer(fx.cfg, counted, path, HOSTED);
    await catchUp(idx, 40);
    expect(reqIds(idx)).toContain(id("bs9-orphan"));
    const cp0 = idx.checkpoint() as bigint;
    const h0 = await head();

    // the fork point is ~60 retained blocks below the checkpoint: far more than one smallest pass can check
    await test().revert({ id: s });
    await mine(2);
    await pay(fx.accounts.codex, "bs9-new");
    while ((await head()) < h0 + 20n) await mine(1);

    const cursor = () =>
      (
        idx.db.prepare("SELECT value FROM index_meta WHERE key='reorg_search'").get() as
          | { value: string }
          | undefined
      )?.value;
    const below: number[] = [];
    let searching = 0;
    for (let i = 0; i < 6; i++) {
      const r = await counting(() => idx.sync({ maxRequests: SYNC_MIN_REQUESTS }));
      expect(r.error).toBeUndefined();
      expect(r.used).toBeLessThanOrEqual(SYNC_MIN_REQUESTS);
      expect(r.value).toMatchObject({ behind: true, events: 0, to: cp0 }); // nothing indexed while searching
      searching++;
      below.push((JSON.parse(cursor() as string) as { below: number }).below);
    }
    // the search moves strictly down; progress is durable
    for (let i = 1; i < below.length; i++) expect(below[i]).toBeLessThan(below[i - 1] as number);

    // restart: a new process on the same database resumes below the saved cursor, never from the top
    idx.close();
    idx = new EventIndexer(fx.cfg, counted, path, HOSTED);
    const r = await counting(() => idx.sync({ maxRequests: SYNC_MIN_REQUESTS }));
    expect(r.used).toBeLessThanOrEqual(SYNC_MIN_REQUESTS);
    const after = cursor();
    if (after) expect((JSON.parse(after) as { below: number }).below).toBeLessThan(below.at(-1) as number);

    const used = await catchUp(idx, SYNC_MIN_REQUESTS, 2_000);
    // planned allowance + the requests the bs9-new receipt itself causes (as in BS-2)
    for (const u of used) expect(u).toBeLessThanOrEqual(SYNC_MIN_REQUESTS + 2);
    expect(searching).toBeGreaterThan(0);
    expect(cursor()).toBeUndefined(); // cleared in the rewind transaction
    expect(idx.status().status).toBe("ok");
    const ref = fresh(HOSTED, fx.publicClient as PublicClient);
    await ref.sync();
    expect(reqIds(idx)).toEqual([id("bs9-new")]);
    expect(reqIds(idx)).toEqual(reqIds(ref));
    expect(idx.checkpoint()).toBe(ref.checkpoint());
    expect(tables(idx)).toBe(tables(ref)); // identical to a full rebuild
    idx.close();
    ref.close();
  });

  it("BS-7: the smallest allowance advances one block per pass; a smaller one is refused", async () => {
    await mine(12);
    const idx = fresh();
    await expect(idx.sync({ maxRequests: SYNC_MIN_REQUESTS - 1 })).rejects.toThrow(/sync limit/);
    const a = await counting(() => idx.sync({ maxRequests: SYNC_MIN_REQUESTS }));
    expect(a.value?.to).toBe(a.value?.from);
    expect(a.used).toBeLessThanOrEqual(SYNC_FIXED_REQUESTS + CHUNK_FIXED_REQUESTS);
    idx.close();
  });

  it("BS-8: without a limit the result shape and behaviour are unchanged", async () => {
    await mine(15);
    const idx = fresh();
    const r = await idx.sync();
    expect(r && Object.keys(r).sort()).toEqual(["events", "from", "to"]);
    expect(r?.to).toBe((await head()) - 6n);
    expect(await idx.sync()).toBeUndefined();
    idx.close();
  });
});
